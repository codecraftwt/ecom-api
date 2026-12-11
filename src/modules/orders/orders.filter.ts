import { Request } from 'express';
import { Customer } from '../../models/Customer.js';
import { OrderStatus, PaymentMethod, PaymentStatus } from '../../models/Order.js';
import {
  getDateFilter,
  numberRange,
  queryList,
  queryNumber,
  queryObjectId,
  queryString,
  searchRegex,
} from '../../utils/query.js';

export const ORDER_STATUSES: OrderStatus[] = [
  'pending',
  'confirmed',
  'processing',
  'shipped',
  'delivered',
  'cancelled',
  'refunded',
];
const PAYMENT_METHODS: PaymentMethod[] = ['cod', 'stripe', 'razorpay'];
const PAYMENT_STATUSES: PaymentStatus[] = [
  'pending',
  'paid',
  'failed',
  'refunded',
  'partially_refunded',
];

export const ORDER_SORTS = {
  createdAt: 'createdAt',
  orderNumber: 'orderNumber',
  total: 'pricing.grandTotal',
  status: 'status',
};

/** Filters shared by the order list, the payment list and both exports. */
export async function buildOrderFilter(req: Request): Promise<Record<string, unknown>> {
  const filter: Record<string, unknown> = {};

  const statuses = queryList(req, 'status', ORDER_STATUSES);
  if (statuses.length) filter.status = { $in: statuses };
  const paymentStatuses = queryList(req, 'paymentStatus', PAYMENT_STATUSES);
  if (paymentStatuses.length) filter['payment.status'] = { $in: paymentStatuses };
  const methods = queryList(req, 'paymentMethod', PAYMENT_METHODS);
  if (methods.length) filter['payment.method'] = { $in: methods };

  const channel = queryString(req, 'channel');
  if (channel === 'app' || channel === 'admin') filter.channel = channel;
  const couponCode = queryString(req, 'couponCode');
  if (couponCode) filter.couponCode = couponCode.toUpperCase();
  const customer = queryObjectId(req, 'customerId');
  if (customer) filter.customer = customer;
  const product = queryObjectId(req, 'productId');
  if (product) filter['items.product'] = product;

  const total = numberRange(queryNumber(req, 'minTotal'), queryNumber(req, 'maxTotal'));
  if (total) filter['pricing.grandTotal'] = total;
  const createdAt = await getDateFilter(req);
  if (createdAt) filter.createdAt = createdAt;

  const q = queryString(req, 'q');
  if (q) {
    const regex = searchRegex(q);
    const customers = await Customer.find({
      $or: [{ name: regex }, { email: regex }, { phone: regex }],
    })
      .select('_id')
      .limit(500)
      .lean();
    filter.$or = [
      { orderNumber: regex },
      { 'shippingAddress.name': regex },
      { 'shippingAddress.phone': regex },
      { 'items.sku': regex },
      { 'items.title': regex },
      { 'fulfillment.trackingNumber': regex },
      { 'payment.transactionId': regex },
      { customer: { $in: customers.map((c) => c._id) } },
    ];
  }
  return filter;
}
