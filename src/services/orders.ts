import { emitAdminEvent } from '../config/socket.js';
import { Customer, ICustomer } from '../models/Customer.js';
import {
  IOrder,
  IOrderItem,
  Order,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
} from '../models/Order.js';
import { Product } from '../models/Product.js';
import { IStoreConfig, StoreConfig } from '../models/StoreConfig.js';
import { ApiError } from '../utils/ApiError.js';
import { recordAudit } from './audit.js';
import { refundRazorpayPayment } from './razorpay.js';
import { claimCouponUse, evaluateCoupon, releaseCouponUse } from './coupons.js';
import { logStockChanges, restockItems, takeStock, undoStock } from './inventory.js';
import { notifyStaff } from './notify.js';

export const VALID_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['confirmed', 'processing', 'cancelled'],
  confirmed: ['processing', 'shipped', 'cancelled'],
  processing: ['shipped', 'cancelled'],
  shipped: ['delivered', 'cancelled'],
  delivered: ['refunded'],
  cancelled: [],
  refunded: [],
};

export interface Actor {
  id: string;
  ip?: string;
}

function money(value: number): number {
  return Number(value.toFixed(2));
}

export function shippingFee(store: IStoreConfig | null, goodsTotal: number): number {
  const config = store?.shippingConfig;
  if (!config?.flatFee) return 0;
  return config.freeAbove > 0 && goodsTotal >= config.freeAbove ? 0 : config.flatFee;
}

async function saveWithOrderNumber(fields: Record<string, unknown>): Promise<IOrder> {
  const count = await Order.countDocuments();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await Order.create({ ...fields, orderNumber: `ORD-${10001 + count + attempt}` });
    } catch (err) {
      // Another order can take the number between counting and saving.
      const isDuplicate = (err as { code?: number }).code === 11000;
      if (!isDuplicate || attempt >= 50) throw err;
    }
  }
}

/** Recounted from the orders themselves, so cancellations and refunds are never missed. */
export async function refreshCustomerStats(customerId: string): Promise<void> {
  const customer = await Customer.findById(customerId).select('_id');
  if (!customer) return;
  const [stats] = await Order.aggregate([
    { $match: { customer: customer._id, status: { $ne: 'cancelled' } } },
    {
      $group: {
        _id: null,
        ordersCount: { $sum: 1 },
        totalSpent: { $sum: { $subtract: ['$pricing.grandTotal', '$payment.refundedAmount'] } },
        lastOrderAt: { $max: '$createdAt' },
      },
    },
  ]);
  await Customer.updateOne(
    { _id: customer._id },
    {
      $set: {
        'stats.ordersCount': stats?.ordersCount ?? 0,
        'stats.totalSpent': money(stats?.totalSpent ?? 0),
        'stats.lastOrderAt': stats?.lastOrderAt ?? null,
      },
    },
  );
}

/** Shared by the app's checkout and manual orders, so both price and take stock the same way. */
export async function placeOrder(params: {
  customer: ICustomer;
  lines: Array<{ productId: string; sku: string; quantity: number }>;
  shippingAddress: IOrder['shippingAddress'];
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  couponCode?: string;
  /** Extra money off, entered by staff. */
  manualDiscount?: number;
  /** Replaces the store's delivery fee. */
  shippingTotal?: number;
  internalNotes?: string;
  channel: 'app' | 'admin';
  actor: Actor;
}): Promise<IOrder> {
  const { customer, channel, actor } = params;

  // The same SKU on two lines must be checked against stock as one quantity.
  const lines = new Map<string, { productId: string; sku: string; quantity: number }>();
  for (const line of params.lines) {
    const sku = line.sku.trim().toUpperCase();
    const key = `${line.productId}:${sku}`;
    const quantity = (lines.get(key)?.quantity ?? 0) + line.quantity;
    lines.set(key, { productId: line.productId, sku, quantity });
  }

  const items: IOrderItem[] = [];
  for (const line of lines.values()) {
    const product = await Product.findOne({
      _id: line.productId,
      ...(channel === 'app' ? { status: 'active' } : {}),
    });
    const variant = product?.variants.find(
      (v) => v.sku === line.sku && (channel === 'admin' || v.isActive),
    );
    if (!product || !variant) {
      throw ApiError.badRequest(`Item ${line.sku} is no longer available`);
    }
    items.push({
      product: product._id,
      sku: variant.sku,
      title: product.title,
      variantTitle: variant.title,
      price: variant.price,
      quantity: line.quantity,
      subtotal: money(variant.price * line.quantity),
      imageUrl: variant.imageUrl || product.images[0],
    });
  }

  const store = await StoreConfig.findOne();
  const subtotal = money(items.reduce((sum, i) => sum + i.subtotal, 0));
  const coupon = params.couponCode
    ? await evaluateCoupon(params.couponCode, subtotal, customer._id.toString())
    : null;
  const discountTotal = money(
    Math.min(subtotal, (coupon?.discountAmount ?? 0) + (params.manualDiscount ?? 0)),
  );
  const taxable = subtotal - discountTotal;
  const taxTotal =
    store?.taxConfig.enabled && !store.taxConfig.pricesIncludeTax
      ? money((taxable * store.taxConfig.ratePercent) / 100)
      : 0;
  const shippingTotal = money(
    coupon?.freeShipping ? 0 : (params.shippingTotal ?? shippingFee(store, taxable)),
  );
  const grandTotal = money(taxable + taxTotal + shippingTotal);

  // Nothing is written until the whole order is known to be valid.
  const stock = await takeStock([...lines.values()]);
  let order: IOrder;
  try {
    if (coupon) await claimCouponUse(coupon.code);
    try {
      order = await saveWithOrderNumber({
        customer: customer._id,
        items,
        pricing: { subtotal, discountTotal, taxTotal, shippingTotal, grandTotal },
        couponCode: coupon?.code,
        channel,
        shippingAddress: params.shippingAddress,
        payment: {
          method: params.paymentMethod,
          status: params.paymentStatus,
          refundedAmount: 0,
          ...(params.paymentStatus === 'paid' ? { paidAt: new Date() } : {}),
        },
        status: 'pending',
        timeline: [
          channel === 'app'
            ? { status: 'pending', note: 'Order placed by customer' }
            : { status: 'pending', note: 'Order created', actor: actor.id },
        ],
        internalNotes: params.internalNotes,
      });
    } catch (err) {
      if (coupon) await releaseCouponUse(coupon.code);
      throw err;
    }
  } catch (err) {
    await undoStock(stock);
    throw err;
  }

  await Promise.all([
    logStockChanges(stock, {
      reason: 'sale',
      note: `${channel === 'app' ? 'Customer order' : 'Order'} ${order.orderNumber}`,
      actorId: actor.id,
    }),
    refreshCustomerStats(customer._id.toString()),
  ]);

  notifyStaff({
    type: 'order.created',
    title: `New Order ${order.orderNumber}`,
    body: `${customer.name} placed an order for ${store?.currencySymbol ?? ''}${grandTotal}`,
    data: { orderId: order._id.toString(), orderNumber: order.orderNumber },
  });
  emitAdminEvent('order:created', {
    orderNumber: order.orderNumber,
    orderId: order._id.toString(),
  });
  return order;
}

export async function changeOrderStatus(
  orderId: string,
  change: {
    status: OrderStatus;
    note?: string;
    carrier?: string;
    trackingNumber?: string;
  },
  actor: Actor,
): Promise<IOrder> {
  const order = await Order.findById(orderId);
  if (!order) throw ApiError.notFound('Order not found');

  const { status } = change;
  if (order.status !== status && !VALID_TRANSITIONS[order.status].includes(status)) {
    throw ApiError.badRequest(
      `${order.orderNumber}: cannot change from "${order.status}" to "${status}"`,
    );
  }

  const now = new Date();
  const set: Record<string, unknown> = { status };
  if (change.carrier !== undefined) set['fulfillment.carrier'] = change.carrier;
  if (change.trackingNumber !== undefined) {
    set['fulfillment.trackingNumber'] = change.trackingNumber;
  }
  if (status === 'shipped' && !order.fulfillment.shippedAt) set['fulfillment.shippedAt'] = now;
  if (status === 'delivered' && order.status !== 'delivered') {
    set['fulfillment.deliveredAt'] = now;
    if (order.payment.method === 'cod' && order.payment.status === 'pending') {
      set['payment.status'] = 'paid';
      set['payment.paidAt'] = now;
    }
  }

  // Matching on the old status means two people cancelling at once return the stock only once.
  const updated = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status },
    {
      $set: set,
      $push: {
        timeline: {
          status,
          note: change.note || `Status updated to ${status}`,
          actor: actor.id,
          createdAt: now,
        },
      },
    },
    { returnDocument: 'after' },
  ).populate('customer', 'name email phone');
  if (!updated) {
    throw ApiError.conflict(`${order.orderNumber} was just changed by someone else. Try again.`);
  }

  if (status === 'cancelled' && order.status !== 'cancelled') {
    await restockItems(order.items, `Order ${order.orderNumber} cancelled`, actor.id);
    if (order.couponCode) await releaseCouponUse(order.couponCode);
    await refreshCustomerStats(order.customer.toString());
  }

  recordAudit({
    actorId: actor.id,
    action: 'order.status_updated',
    resource: 'order',
    resourceId: order._id.toString(),
    summary: `Order ${order.orderNumber} status -> ${status}`,
    ip: actor.ip,
  });
  emitAdminEvent('order:updated', { orderId: order._id.toString(), status });
  return updated;
}

export async function refundOrder(
  orderId: string,
  refund: { amount: number; note?: string; restock?: boolean },
  actor: Actor,
): Promise<IOrder> {
  const order = await Order.findById(orderId);
  if (!order) throw ApiError.notFound('Order not found');
  if (order.payment.status !== 'paid' && order.payment.status !== 'partially_refunded') {
    throw ApiError.badRequest('Only a payment that has been received can be refunded');
  }

  const remaining = money(order.pricing.grandTotal - order.payment.refundedAmount);
  if (refund.amount > remaining) {
    throw ApiError.badRequest(
      `Refund amount exceeds remaining refundable balance (${remaining})`,
    );
  }

  const refundedAmount = money(order.payment.refundedAmount + refund.amount);
  const isFull = refundedAmount >= order.pricing.grandTotal;
  if (refund.restock && !isFull) {
    throw ApiError.badRequest('Items can only be returned to stock with a full refund');
  }
  const status: OrderStatus = isFull ? 'refunded' : order.status;

  if (order.payment.method === 'razorpay' && order.payment.razorpayPaymentId) {
    await refundRazorpayPayment(order.payment.razorpayPaymentId, refund.amount);
  }

  const updated = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: order.status,
      'payment.refundedAmount': order.payment.refundedAmount,
    },
    {
      $set: {
        status,
        'payment.refundedAmount': refundedAmount,
        'payment.status': isFull ? 'refunded' : 'partially_refunded',
      },
      $push: {
        timeline: {
          status,
          note: refund.note || `Refunded ${refund.amount}`,
          actor: actor.id,
          createdAt: new Date(),
        },
      },
    },
    { returnDocument: 'after' },
  ).populate('customer', 'name email phone');
  if (!updated) {
    throw ApiError.conflict(`${order.orderNumber} was just changed by someone else. Try again.`);
  }

  // A cancelled order already gave its items back.
  if (refund.restock && order.status !== 'cancelled') {
    await restockItems(order.items, `Order ${order.orderNumber} refunded`, actor.id);
  }
  await refreshCustomerStats(order.customer.toString());

  recordAudit({
    actorId: actor.id,
    action: 'order.refunded',
    resource: 'order',
    resourceId: order._id.toString(),
    summary: `Refunded ${refund.amount} on order ${order.orderNumber}`,
    ip: actor.ip,
  });
  notifyStaff({
    type: 'order.refunded',
    title: `Refund on ${order.orderNumber}`,
    body: `Refunded ${refund.amount}`,
    data: { orderId: order._id.toString(), orderNumber: order.orderNumber },
  });
  emitAdminEvent('order:updated', { orderId: order._id.toString(), status });
  return updated;
}
