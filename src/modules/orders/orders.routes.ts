import { Request, Response, Router } from 'express';
import { emitAdminEvent } from '../../config/socket.js';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Customer } from '../../models/Customer.js';
import { Order } from '../../models/Order.js';
import { recordAudit } from '../../services/audit.js';
import { changeOrderStatus, placeOrder, refundOrder } from '../../services/orders.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { runBulk } from '../../utils/bulk.js';
import { sendCsv } from '../../utils/csv.js';
import { EXPORT_LIMIT, getPagination, getSort, paginationMeta } from '../../utils/query.js';
import { buildOrderFilter, ORDER_SORTS } from './orders.filter.js';
import {
  bulkOrderStatusSchema,
  createOrderSchema,
  orderIdParamSchema,
  refundOrderSchema,
  updateOrderSchema,
  updateOrderStatusSchema,
} from './orders.schema.js';

const router = Router();

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.ORDERS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const filter = await buildOrderFilter(req);
    // Counts for the status tabs: every filter applies except the status itself.
    const { status: _status, ...withoutStatus } = filter;

    const [items, total, statusCounts] = await Promise.all([
      Order.find(filter)
        .populate('customer', 'name email phone')
        .sort(getSort(req, ORDER_SORTS))
        .skip(skip)
        .limit(limit),
      Order.countDocuments(filter),
      Order.aggregate<{ _id: string; count: number }>([
        { $match: withoutStatus },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);

    res.json({
      success: true,
      data: {
        items,
        pagination: paginationMeta(page, limit, total),
        statusCounts: Object.fromEntries(statusCounts.map((s) => [s._id, s.count])),
      },
    });
  }),
);

router.get(
  '/export',
  authorize(PERMISSIONS.ORDERS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const orders = await Order.find(await buildOrderFilter(req))
      .populate<{ customer: { name: string; email: string } | null }>('customer', 'name email')
      .sort(getSort(req, ORDER_SORTS))
      .limit(EXPORT_LIMIT)
      .lean();

    sendCsv(
      res,
      'orders',
      [
        { label: 'Order', value: (o) => o.orderNumber },
        { label: 'Placed at', value: (o) => o.createdAt },
        { label: 'Status', value: (o) => o.status },
        { label: 'Customer', value: (o) => o.customer?.name ?? o.shippingAddress.name },
        { label: 'Email', value: (o) => o.customer?.email },
        { label: 'Phone', value: (o) => o.shippingAddress.phone },
        {
          label: 'Items',
          value: (o) => o.items.map((i) => `${i.quantity} x ${i.title} (${i.sku})`).join('; '),
        },
        { label: 'Units', value: (o) => o.items.reduce((sum, i) => sum + i.quantity, 0) },
        { label: 'Subtotal', value: (o) => o.pricing.subtotal },
        { label: 'Discount', value: (o) => o.pricing.discountTotal },
        { label: 'Coupon', value: (o) => o.couponCode },
        { label: 'Tax', value: (o) => o.pricing.taxTotal },
        { label: 'Delivery', value: (o) => o.pricing.shippingTotal },
        { label: 'Total', value: (o) => o.pricing.grandTotal },
        { label: 'Refunded', value: (o) => o.payment.refundedAmount },
        { label: 'Payment method', value: (o) => o.payment.method },
        { label: 'Payment status', value: (o) => o.payment.status },
        { label: 'Carrier', value: (o) => o.fulfillment?.carrier },
        { label: 'Tracking number', value: (o) => o.fulfillment?.trackingNumber },
        {
          label: 'Address',
          value: ({ shippingAddress: a }) =>
            [a.line1, a.line2, a.city, a.state, a.postalCode, a.country].filter(Boolean).join(', '),
        },
      ],
      orders,
    );
  }),
);

router.post(
  '/bulk-status',
  authorize(PERMISSIONS.ORDERS_WRITE),
  validate({ body: bulkOrderStatusSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { ids, status, note } = req.body;
    const result = await runBulk(ids, (id) =>
      changeOrderStatus(id, { status, note }, { id: req.user!.id, ip: req.ip }),
    );
    res.json({ success: true, data: result });
  }),
);

router.get(
  '/:id',
  authorize(PERMISSIONS.ORDERS_READ),
  validate({ params: orderIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await Order.findById(req.params.id)
      .populate('customer', 'name email phone tags')
      .populate('timeline.actor', 'name email');

    if (!order) {
      throw ApiError.notFound('Order not found');
    }

    res.json({ success: true, data: order });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.ORDERS_WRITE),
  validate({ body: createOrderSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await Customer.findById(req.body.customerId);
    if (!customer) {
      throw ApiError.notFound('Customer not found');
    }

    const order = await placeOrder({
      customer,
      lines: req.body.items,
      shippingAddress: req.body.shippingAddress,
      paymentMethod: req.body.paymentMethod,
      paymentStatus: req.body.paymentStatus,
      couponCode: req.body.couponCode || undefined,
      manualDiscount: req.body.discountTotal,
      shippingTotal: req.body.shippingTotal,
      internalNotes: req.body.internalNotes,
      channel: 'admin',
      actor: { id: req.user!.id, ip: req.ip },
    });

    recordAudit({
      actorId: req.user!.id,
      action: 'order.created',
      resource: 'order',
      resourceId: order._id.toString(),
      summary: `Created order ${order.orderNumber} (${order.pricing.grandTotal})`,
      ip: req.ip,
    });

    const populated = await order.populate('customer', 'name email phone');
    res.status(201).json({ success: true, data: populated });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.ORDERS_WRITE),
  validate({ params: orderIdParamSchema, body: updateOrderSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await Order.findById(req.params.id);
    if (!order) {
      throw ApiError.notFound('Order not found');
    }

    const { shippingAddress, internalNotes, carrier, trackingNumber } = req.body;
    if (shippingAddress) {
      if (!['pending', 'confirmed', 'processing'].includes(order.status)) {
        throw ApiError.badRequest('The address can only be changed before the order ships');
      }
      order.shippingAddress = shippingAddress;
    }
    if (internalNotes !== undefined) order.internalNotes = internalNotes;
    if (carrier !== undefined) order.fulfillment.carrier = carrier;
    if (trackingNumber !== undefined) order.fulfillment.trackingNumber = trackingNumber;
    await order.save();

    recordAudit({
      actorId: req.user!.id,
      action: 'order.updated',
      resource: 'order',
      resourceId: order._id.toString(),
      summary: `Edited ${Object.keys(req.body).join(', ')} on order ${order.orderNumber}`,
      ip: req.ip,
    });
    emitAdminEvent('order:updated', { orderId: order._id.toString(), status: order.status });

    const populated = await order.populate('customer', 'name email phone');
    res.json({ success: true, data: populated });
  }),
);

router.patch(
  '/:id/status',
  authorize(PERMISSIONS.ORDERS_WRITE),
  validate({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await changeOrderStatus(String(req.params.id), req.body, {
      id: req.user!.id,
      ip: req.ip,
    });
    res.json({ success: true, data: order });
  }),
);

router.post(
  '/:id/refund',
  authorize(PERMISSIONS.ORDERS_REFUND),
  validate({ params: orderIdParamSchema, body: refundOrderSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await refundOrder(String(req.params.id), req.body, {
      id: req.user!.id,
      ip: req.ip,
    });
    res.json({ success: true, data: order });
  }),
);

export const orderRoutes = router;
