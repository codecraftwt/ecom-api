import { z } from 'zod';
import { bulkIds, idParamSchema, updateSchemaOf } from '../../utils/schemas.js';

// null removes a limit that was set earlier.
const couponFields = z.object({
  code: z.string().trim().min(2).max(40),
  description: z.string().max(300).optional(),
  type: z.enum(['percentage', 'fixed', 'free_shipping']),
  value: z.number().min(0),
  minOrderAmount: z.number().min(0).default(0),
  maxDiscountAmount: z.number().min(0).nullable().optional(),
  usageLimit: z.number().int().min(1).nullable().optional(),
  perCustomerLimit: z.number().int().min(1).nullable().optional(),
  startsAt: z.coerce.date().nullable().optional(),
  endsAt: z.coerce.date().nullable().optional(),
  isActive: z.boolean().default(true),
});

export const createCouponSchema = couponFields;
export const updateCouponSchema = updateSchemaOf(couponFields);

export const bulkCouponSchema = z.object({
  ids: bulkIds,
  action: z.enum(['activate', 'deactivate', 'delete']),
});

export const validateCouponSchema = z.object({
  code: z.string().min(1),
  orderSubtotal: z.number().min(0),
});

export const couponIdParamSchema = idParamSchema;
