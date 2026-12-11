import { Request, Response, Router } from 'express';
import { emitAdminEvent } from '../../config/socket.js';
import { Order } from '../../models/Order.js';
import {
  finalizePaidOrder,
  markOrderPaymentFailed,
} from '../../services/orderSettlement.js';
import { verifyRazorpayWebhookSignature } from '../../services/razorpay.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

router.post(
  '/razorpay',
  asyncHandler(async (req: Request, res: Response) => {
    const signature = req.get('x-razorpay-signature') || '';
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

    if (!verifyRazorpayWebhookSignature(rawBody, signature)) {
      throw ApiError.unauthorized('Invalid Razorpay webhook signature');
    }

    const event = JSON.parse(rawBody.toString('utf8')) as {
      event: string;
      payload?: {
        payment?: {
          entity?: {
            id: string;
            order_id?: string;
            error_description?: string;
          };
        };
        refund?: {
          entity?: {
            id: string;
            payment_id: string;
            amount: number;
          };
        };
      };
    };

    const paymentEntity = event.payload?.payment?.entity;
    const refundEntity = event.payload?.refund?.entity;

    if (
      (event.event === 'payment.captured' || event.event === 'order.paid') &&
      paymentEntity?.order_id
    ) {
      const order = await Order.findOne({
        'payment.razorpayOrderId': paymentEntity.order_id,
      });
      if (order) {
        await finalizePaidOrder(order, {
          razorpayPaymentId: paymentEntity.id,
          source: 'webhook',
        });
      }
    } else if (event.event === 'payment.failed' && paymentEntity?.order_id) {
      const order = await Order.findOne({
        'payment.razorpayOrderId': paymentEntity.order_id,
      });
      if (order) {
        await markOrderPaymentFailed(
          order,
          paymentEntity.error_description || 'Payment failed',
        );
      }
    } else if (event.event === 'refund.processed' && refundEntity?.payment_id) {
      const order = await Order.findOne({
        'payment.razorpayPaymentId': refundEntity.payment_id,
      });
      if (order && order.payment.status !== 'refunded') {
        const refundedRupees = Number((refundEntity.amount / 100).toFixed(2));
        order.payment.refundedAmount = Math.min(
          order.pricing.grandTotal,
          Number((order.payment.refundedAmount + refundedRupees).toFixed(2)),
        );
        const isFull = order.payment.refundedAmount >= order.pricing.grandTotal;
        order.payment.status = isFull ? 'refunded' : 'partially_refunded';
        if (isFull) order.status = 'refunded';
        order.timeline.push({
          status: isFull ? 'refunded' : order.status,
          note: `Razorpay refund processed (${refundEntity.id})`,
          createdAt: new Date(),
        });
        await order.save();
        emitAdminEvent('order:updated', {
          orderId: order._id.toString(),
          status: order.status,
        });
      }
    }

    res.json({ success: true, received: true });
  }),
);

export const razorpayWebhookRoutes = router;
