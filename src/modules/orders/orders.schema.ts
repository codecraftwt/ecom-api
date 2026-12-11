import { z } from 'zod';
import { bulkIds, idParamSchema, objectId } from '../../utils/schemas.js';

export const shippingAddressSchema = z.object({
  name: z.string().min(1).max(120),
  phone: z.string().max(30).optional(),
  line1: z.string().min(2).max(200),
  line2: z.string().max(200).optional(),
  city: z.string().min(1).max(80),
  state: z.string().min(1).max(80),
  postalCode: z.string().min(2).max(20),
  country: z.string().min(2).max(80),
});

export const createOrderSchema = z.object({
  customerId: objectId,
  items: z
    .array(
      z.object({
        productId: objectId,
        sku: z.string().min(1),
        quantity: z.number().int().min(1),
      }),
    )
    .min(1, 'Order must contain at least one item'),
  shippingAddress: shippingAddressSchema,
  paymentMethod: z.enum(['cod', 'stripe', 'razorpay']).default('cod'),
  paymentStatus: z.enum(['pending', 'paid']).default('pending'),
  couponCode: z.string().max(40).optional(),
  discountTotal: z.number().min(0).default(0),
  /** Left out, the store's delivery fee applies. */
  shippingTotal: z.number().min(0).optional(),
  internalNotes: z.string().max(1000).optional(),
});

const orderStatus = z.enum([
  'pending',
  'confirmed',
  'processing',
  'shipped',
  'delivered',
  'cancelled',
]);

export const updateOrderStatusSchema = z.object({
  status: orderStatus,
  note: z.string().max(500).optional(),
  carrier: z.string().max(80).optional(),
  trackingNumber: z.string().max(120).optional(),
});

export const bulkOrderStatusSchema = z.object({
  ids: bulkIds,
  status: orderStatus,
  note: z.string().max(500).optional(),
});

export const updateOrderSchema = z.object({
  shippingAddress: shippingAddressSchema.optional(),
  internalNotes: z.string().max(1000).optional(),
  carrier: z.string().max(80).optional(),
  trackingNumber: z.string().max(120).optional(),
});

export const refundOrderSchema = z.object({
  amount: z.number().positive(),
  note: z.string().max(500).optional(),
  restock: z.boolean().optional(),
});

export const orderIdParamSchema = idParamSchema;
