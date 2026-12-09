import { z } from 'zod';

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ID');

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
  shippingAddress: z.object({
    name: z.string().min(1),
    phone: z.string().optional(),
    line1: z.string().min(2),
    line2: z.string().optional(),
    city: z.string().min(1),
    state: z.string().min(1),
    postalCode: z.string().min(2),
    country: z.string().min(2),
  }),
  paymentMethod: z.enum(['cod', 'stripe', 'razorpay']).default('cod'),
  paymentStatus: z.enum(['pending', 'paid']).default('pending'),
  discountTotal: z.number().min(0).default(0),
  shippingTotal: z.number().min(0).default(0),
  internalNotes: z.string().max(1000).optional(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled']),
  note: z.string().max(500).optional(),
  carrier: z.string().max(80).optional(),
  trackingNumber: z.string().max(120).optional(),
});

export const refundOrderSchema = z.object({
  amount: z.number().positive(),
  note: z.string().max(500).optional(),
});

export const orderIdParamSchema = z.object({
  id: objectId,
});
