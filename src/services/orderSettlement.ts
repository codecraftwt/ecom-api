import { emitAdminEvent } from '../config/socket.js';
import { Cart } from '../models/Cart.js';
import { Notification } from '../models/Notification.js';
import { IOrder, Order } from '../models/Order.js';
import { changeOrderStatus } from './orders.js';

/**
 * Idempotently marks a Razorpay-paid order as paid and confirmed.
 * Stock and coupon usage were already reserved when the pending order was created via placeOrder().
 */
export async function finalizePaidOrder(
  order: IOrder,
  details: {
    razorpayPaymentId: string;
    razorpaySignature?: string;
    actorUserId?: string;
    source: 'client_verify' | 'webhook';
  },
): Promise<IOrder> {
  if (order.payment.status === 'paid') {
    return order;
  }

  const updated = await Order.findOneAndUpdate(
    { _id: order._id, 'payment.status': { $ne: 'paid' } },
    {
      $set: {
        status: 'confirmed',
        'payment.status': 'paid',
        'payment.transactionId': details.razorpayPaymentId,
        'payment.razorpayPaymentId': details.razorpayPaymentId,
        ...(details.razorpaySignature
          ? { 'payment.razorpaySignature': details.razorpaySignature }
          : {}),
        'payment.paidAt': new Date(),
      },
      $push: {
        timeline: {
          status: 'confirmed',
          note:
            details.source === 'webhook'
              ? `Payment captured via Razorpay webhook (${details.razorpayPaymentId})`
              : `Razorpay payment verified (${details.razorpayPaymentId})`,
          createdAt: new Date(),
        },
      },
    },
    { returnDocument: 'after' },
  );

  if (!updated) {
    return order;
  }

  await Promise.all([
    details.actorUserId
      ? Cart.updateOne({ user: details.actorUserId }, { $set: { items: [] } })
      : Promise.resolve(),
    Notification.create({
      type: 'order.created',
      title: `Paid Order ${updated.orderNumber}`,
      body: `Razorpay payment ${details.razorpayPaymentId} (${updated.pricing.grandTotal})`,
      data: { orderId: updated._id.toString(), orderNumber: updated.orderNumber },
    }),
  ]);

  emitAdminEvent('order:updated', {
    orderId: updated._id.toString(),
    status: updated.status,
  });

  return updated;
}

export async function markOrderPaymentFailed(
  order: IOrder,
  reason: string,
  actorUserId?: string,
): Promise<IOrder> {
  if (order.payment.status === 'paid' || order.payment.status === 'failed') {
    return order;
  }

  // Cancel via changeOrderStatus so reserved stock and coupon usage are restored cleanly.
  const cancelled =
    order.status === 'cancelled'
      ? order
      : await changeOrderStatus(
          order._id.toString(),
          { status: 'cancelled', note: `Razorpay payment failed: ${reason}` },
          { id: actorUserId || order.customer.toString() },
        );

  await Order.updateOne(
    { _id: order._id },
    {
      $set: {
        'payment.status': 'failed',
        'payment.failureReason': reason,
      },
    },
  );

  emitAdminEvent('order:updated', {
    orderId: order._id.toString(),
    status: cancelled.status,
  });

  return (await Order.findById(order._id)) || cancelled;
}
