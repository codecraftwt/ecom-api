import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { emitAdminEvent } from '../../config/socket.js';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Order, PaymentStatus } from '../../models/Order.js';
import { recordAudit } from '../../services/audit.js';
import { Actor } from '../../services/orders.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { runBulk } from '../../utils/bulk.js';
import { sendCsv } from '../../utils/csv.js';
import { EXPORT_LIMIT, getPagination, getSort, paginationMeta } from '../../utils/query.js';
import { bulkIds, idParamSchema } from '../../utils/schemas.js';
import { buildOrderFilter } from '../orders/orders.filter.js';

/** Every order carries one payment, so payments are a money-first view of the orders. */
const router = Router();

const paymentStatus = z.enum(['pending', 'paid', 'failed']);

const updatePaymentSchema = z.object({
  status: paymentStatus,
  transactionId: z.string().max(120).optional(),
});

const bulkPaymentSchema = z.object({ ids: bulkIds, status: paymentStatus });

const PAYMENT_SORTS = {
  createdAt: 'createdAt',
  paidAt: 'payment.paidAt',
  total: 'pricing.grandTotal',
  refunded: 'payment.refundedAmount',
};

async function setPayment(
  id: string,
  change: { status: PaymentStatus; transactionId?: string },
  actor: Actor,
) {
  const order = await Order.findById(id);
  if (!order) throw ApiError.notFound('Order not found');
  if (order.payment.refundedAmount > 0) {
    throw ApiError.badRequest(`${order.orderNumber} already has a refund`);
  }

  const updated = await Order.findOneAndUpdate(
    { _id: id, 'payment.refundedAmount': 0 },
    {
      $set: {
        'payment.status': change.status,
        ...(change.transactionId !== undefined
          ? { 'payment.transactionId': change.transactionId }
          : {}),
        ...(change.status === 'paid'
          ? { 'payment.paidAt': order.payment.paidAt ?? new Date() }
          : {}),
      },
      ...(change.status === 'paid' ? {} : { $unset: { 'payment.paidAt': '' } }),
    },
    { returnDocument: 'after' },
  ).populate('customer', 'name email phone');
  if (!updated) {
    throw ApiError.conflict(`${order.orderNumber} was just changed by someone else. Try again.`);
  }

  recordAudit({
    actorId: actor.id,
    action: 'payment.updated',
    resource: 'order',
    resourceId: id,
    summary: `Payment for ${order.orderNumber}: ${order.payment.status} -> ${change.status}`,
    ip: actor.ip,
  });
  emitAdminEvent('order:updated', { orderId: id, status: order.status });
  return updated;
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.ORDERS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const filter = await buildOrderFilter(req);

    const received = { $in: ['$payment.status', ['paid', 'refunded', 'partially_refunded']] };
    const due = {
      $and: [{ $eq: ['$payment.status', 'pending'] }, { $ne: ['$status', 'cancelled'] }],
    };
    const [items, total, [summary]] = await Promise.all([
      Order.find(filter)
        .select('orderNumber customer pricing payment status shippingAddress createdAt')
        .populate('customer', 'name email phone')
        .sort(getSort(req, PAYMENT_SORTS))
        .skip(skip)
        .limit(limit),
      Order.countDocuments(filter),
      Order.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            collected: { $sum: { $cond: [received, '$pricing.grandTotal', 0] } },
            refunded: { $sum: '$payment.refundedAmount' },
            outstanding: { $sum: { $cond: [due, '$pricing.grandTotal', 0] } },
            failed: {
              $sum: { $cond: [{ $eq: ['$payment.status', 'failed'] }, '$pricing.grandTotal', 0] },
            },
          },
        },
        { $project: { _id: 0 } },
      ]),
    ]);

    res.json({
      success: true,
      data: {
        items,
        pagination: paginationMeta(page, limit, total),
        summary: summary ?? { collected: 0, refunded: 0, outstanding: 0, failed: 0 },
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
      .sort(getSort(req, PAYMENT_SORTS))
      .limit(EXPORT_LIMIT)
      .lean();
    sendCsv(
      res,
      'payments',
      [
        { label: 'Order', value: (o) => o.orderNumber },
        { label: 'Order date', value: (o) => o.createdAt },
        { label: 'Customer', value: (o) => o.customer?.name ?? o.shippingAddress.name },
        { label: 'Email', value: (o) => o.customer?.email },
        { label: 'Method', value: (o) => o.payment.method },
        { label: 'Payment status', value: (o) => o.payment.status },
        { label: 'Transaction ID', value: (o) => o.payment.transactionId },
        { label: 'Paid at', value: (o) => o.payment.paidAt },
        { label: 'Amount', value: (o) => o.pricing.grandTotal },
        { label: 'Refunded', value: (o) => o.payment.refundedAmount },
        { label: 'Order status', value: (o) => o.status },
      ],
      orders,
    );
  }),
);

router.post(
  '/bulk-status',
  authorize(PERMISSIONS.ORDERS_WRITE),
  validate({ body: bulkPaymentSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { ids, status } = req.body;
    const result = await runBulk(ids, (id) =>
      setPayment(id, { status }, { id: req.user!.id, ip: req.ip }),
    );
    res.json({ success: true, data: result });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.ORDERS_WRITE),
  validate({ params: idParamSchema, body: updatePaymentSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await setPayment(String(req.params.id), req.body, {
      id: req.user!.id,
      ip: req.ip,
    });
    res.json({ success: true, data: order });
  }),
);

export const paymentRoutes = router;
