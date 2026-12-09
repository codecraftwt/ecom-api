import { Request, Response, Router } from 'express';
import { emitAdminEvent } from '../../config/socket.js';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Customer } from '../../models/Customer.js';
import { InventoryLog } from '../../models/InventoryLog.js';
import { Notification } from '../../models/Notification.js';
import { IOrderItem, Order, OrderStatus } from '../../models/Order.js';
import { Product } from '../../models/Product.js';
import { StoreConfig } from '../../models/StoreConfig.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  createOrderSchema,
  orderIdParamSchema,
  refundOrderSchema,
  updateOrderStatusSchema,
} from './orders.schema.js';

const router = Router();

const VALID_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['confirmed', 'processing', 'cancelled'],
  confirmed: ['processing', 'shipped', 'cancelled'],
  processing: ['shipped', 'cancelled'],
  shipped: ['delivered', 'cancelled'],
  delivered: ['refunded'],
  cancelled: [],
  refunded: [],
};

async function generateOrderNumber(): Promise<string> {
  const count = await Order.countDocuments();
  return `ORD-${10001 + count}`;
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.ORDERS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

    const filter: Record<string, unknown> = {};
    if (status) {
      filter.status = status;
    }
    if (q) {
      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ orderNumber: regex }, { 'shippingAddress.name': regex }];
    }

    const [items, total] = await Promise.all([
      Order.find(filter)
        .populate('customer', 'name email phone')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Order.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: {
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 1,
        },
      },
    });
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
    const {
      customerId,
      items,
      shippingAddress,
      paymentMethod,
      paymentStatus,
      discountTotal,
      shippingTotal,
      internalNotes,
    } = req.body;

    const customer = await Customer.findById(customerId);
    if (!customer) {
      throw ApiError.notFound('Customer not found');
    }

    const orderItems: IOrderItem[] = [];
    const stockAdjustments: Array<{
      productId: string;
      sku: string;
      qty: number;
      previousQty: number;
      newQty: number;
    }> = [];

    // Validate all items and stock first
    for (const reqItem of items) {
      const product = await Product.findById(reqItem.productId);
      if (!product) {
        throw ApiError.badRequest(`Product ${reqItem.productId} not found`);
      }

      const sku = reqItem.sku.trim().toUpperCase();
      const variant = product.variants.find((v) => v.sku === sku);
      if (!variant) {
        throw ApiError.badRequest(`SKU ${sku} not found on product "${product.title}"`);
      }

      if (variant.stockQty < reqItem.quantity) {
        throw ApiError.badRequest(
          `Insufficient stock for ${sku}: available ${variant.stockQty}, requested ${reqItem.quantity}`,
        );
      }

      const previousQty = variant.stockQty;
      const newQty = previousQty - reqItem.quantity;
      variant.stockQty = newQty;
      await product.save();

      stockAdjustments.push({
        productId: product._id.toString(),
        sku,
        qty: reqItem.quantity,
        previousQty,
        newQty,
      });

      orderItems.push({
        product: product._id,
        sku,
        title: product.title,
        variantTitle: variant.title,
        price: variant.price,
        quantity: reqItem.quantity,
        subtotal: Number((variant.price * reqItem.quantity).toFixed(2)),
        imageUrl: variant.imageUrl || product.images[0],
      });
    }

    const subtotal = Number(orderItems.reduce((sum, i) => sum + i.subtotal, 0).toFixed(2));
    const storeConfig = await StoreConfig.findOne();
    const taxRate = storeConfig?.taxConfig.enabled ? storeConfig.taxConfig.ratePercent : 0;
    const taxableAmount = Math.max(0, subtotal - discountTotal);
    const taxTotal = storeConfig?.taxConfig.pricesIncludeTax
      ? 0
      : Number(((taxableAmount * taxRate) / 100).toFixed(2));
    const grandTotal = Number(
      Math.max(0, taxableAmount + taxTotal + shippingTotal).toFixed(2),
    );

    const orderNumber = await generateOrderNumber();

    const order = await Order.create({
      orderNumber,
      customer: customer._id,
      items: orderItems,
      pricing: {
        subtotal,
        discountTotal,
        taxTotal,
        shippingTotal,
        grandTotal,
      },
      shippingAddress,
      payment: {
        method: paymentMethod,
        status: paymentStatus,
        refundedAmount: 0,
      },
      status: 'pending',
      timeline: [
        {
          status: 'pending',
          note: 'Order created',
          actor: req.user!.id,
        },
      ],
      internalNotes,
    });

    // Record inventory logs & update customer stats
    await Promise.all([
      InventoryLog.insertMany(
        stockAdjustments.map((adj) => ({
          product: adj.productId,
          sku: adj.sku,
          delta: -adj.qty,
          previousQty: adj.previousQty,
          newQty: adj.newQty,
          reason: 'sale',
          note: `Order ${orderNumber}`,
          actor: req.user!.id,
        })),
      ),
      Customer.updateOne(
        { _id: customer._id },
        {
          $inc: { 'stats.ordersCount': 1, 'stats.totalSpent': grandTotal },
          $set: { 'stats.lastOrderAt': new Date() },
        },
      ),
    ]);

    const populated = await order.populate('customer', 'name email phone');

    recordAudit({
      actorId: req.user!.id,
      action: 'order.created',
      resource: 'order',
      resourceId: order._id.toString(),
      summary: `Created order ${orderNumber} (${grandTotal})`,
      ip: req.ip,
    });
    void Notification.create({
      type: 'order.created',
      title: `New Order ${orderNumber}`,
      body: `${customer.name} placed an order for ${grandTotal}`,
      data: { orderId: order._id.toString(), orderNumber },
    });
    emitAdminEvent('order:created', { orderNumber, orderId: order._id.toString() });

    res.status(201).json({ success: true, data: populated });
  }),
);

router.patch(
  '/:id/status',
  authorize(PERMISSIONS.ORDERS_WRITE),
  validate({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await Order.findById(req.params.id);
    if (!order) {
      throw ApiError.notFound('Order not found');
    }

    const nextStatus = req.body.status as OrderStatus;
    if (order.status !== nextStatus && !VALID_TRANSITIONS[order.status].includes(nextStatus)) {
      throw ApiError.badRequest(
        `Cannot transition order from "${order.status}" to "${nextStatus}"`,
      );
    }

    // Restore inventory when transitioning to cancelled
    if (nextStatus === 'cancelled' && order.status !== 'cancelled') {
      for (const item of order.items) {
        const product = await Product.findById(item.product);
        const variant = product?.variants.find((v) => v.sku === item.sku);
        if (product && variant) {
          const previousQty = variant.stockQty;
          variant.stockQty += item.quantity;
          await product.save();

          await InventoryLog.create({
            product: product._id,
            sku: item.sku,
            delta: item.quantity,
            previousQty,
            newQty: variant.stockQty,
            reason: 'returned',
            note: `Order ${order.orderNumber} cancelled`,
            actor: req.user!.id,
          });
        }
      }
    }

    if (nextStatus === 'shipped') {
      order.fulfillment.shippedAt = order.fulfillment.shippedAt || new Date();
    }
    if (nextStatus === 'delivered') {
      order.fulfillment.deliveredAt = new Date();
      if (order.payment.method === 'cod' && order.payment.status === 'pending') {
        order.payment.status = 'paid';
      }
    }
    if (req.body.carrier !== undefined) order.fulfillment.carrier = req.body.carrier;
    if (req.body.trackingNumber !== undefined) {
      order.fulfillment.trackingNumber = req.body.trackingNumber;
    }

    order.status = nextStatus;
    order.timeline.push({
      status: nextStatus,
      note: req.body.note || `Status updated to ${nextStatus}`,
      actor: req.user!.id as unknown as typeof order.customer,
      createdAt: new Date(),
    });

    await order.save();
    const populated = await order.populate('customer', 'name email phone');

    recordAudit({
      actorId: req.user!.id,
      action: 'order.status_updated',
      resource: 'order',
      resourceId: order._id.toString(),
      summary: `Order ${order.orderNumber} status -> ${nextStatus}`,
      ip: req.ip,
    });
    emitAdminEvent('order:updated', { orderId: order._id.toString(), status: nextStatus });

    res.json({ success: true, data: populated });
  }),
);

router.post(
  '/:id/refund',
  authorize(PERMISSIONS.ORDERS_REFUND),
  validate({ params: orderIdParamSchema, body: refundOrderSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const order = await Order.findById(req.params.id);
    if (!order) {
      throw ApiError.notFound('Order not found');
    }

    const maxRefundable = Number(
      (order.pricing.grandTotal - order.payment.refundedAmount).toFixed(2),
    );
    if (req.body.amount > maxRefundable) {
      throw ApiError.badRequest(
        `Refund amount exceeds remaining refundable balance (${maxRefundable})`,
      );
    }

    order.payment.refundedAmount = Number(
      (order.payment.refundedAmount + req.body.amount).toFixed(2),
    );
    const isFullRefund = order.payment.refundedAmount >= order.pricing.grandTotal;
    order.payment.status = isFullRefund ? 'refunded' : 'partially_refunded';

    if (isFullRefund) {
      order.status = 'refunded';
    }

    order.timeline.push({
      status: isFullRefund ? 'refunded' : order.status,
      note: req.body.note || `Refunded ${req.body.amount}`,
      actor: req.user!.id as unknown as typeof order.customer,
      createdAt: new Date(),
    });

    await order.save();
    const populated = await order.populate('customer', 'name email phone');

    recordAudit({
      actorId: req.user!.id,
      action: 'order.refunded',
      resource: 'order',
      resourceId: order._id.toString(),
      summary: `Refunded ${req.body.amount} on order ${order.orderNumber}`,
      ip: req.ip,
    });
    void Notification.create({
      type: 'order.refunded',
      title: `Refund on ${order.orderNumber}`,
      body: `Refunded ${req.body.amount}`,
      data: { orderId: order._id.toString(), orderNumber: order.orderNumber },
    });
    emitAdminEvent('order:updated', { orderId: order._id.toString(), status: order.status });

    res.json({ success: true, data: populated });
  }),
);

export const orderRoutes = router;
