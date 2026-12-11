import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { bulkIds, idParamSchema, updateSchemaOf } from '../../utils/schemas.js';

const addressSchema = z.object({
  id: z.string().min(1).default(() => randomUUID()),
  label: z.string().min(1).max(40).default('Home'),
  name: z.string().max(120).default(''),
  phone: z.string().max(30).optional(),
  line1: z.string().min(2).max(200),
  line2: z.string().max(200).optional(),
  city: z.string().min(1).max(80),
  state: z.string().min(1).max(80),
  postalCode: z.string().min(2).max(20),
  country: z.string().min(2).max(80),
  isDefault: z.boolean().default(false),
});

export const createCustomerSchema = z.object({
  name: z.string().min(2).max(120),
  email: z.string().email(),
  phone: z.string().max(30).optional(),
  addresses: z.array(addressSchema).default([]),
  tags: z.array(z.string().trim().min(1).max(40)).default([]),
  notes: z.string().max(1000).optional(),
  isActive: z.boolean().default(true),
});

export const updateCustomerSchema = updateSchemaOf(createCustomerSchema);

export const bulkCustomerSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['activate', 'block', 'delete']), ids: bulkIds }),
  z.object({
    action: z.enum(['addTag', 'removeTag']),
    ids: bulkIds,
    tag: z.string().trim().min(1).max(40),
  }),
]);

export const resetPasswordSchema = z.object({
  password: z.string().min(8, 'Password must be at least 8 characters').max(100),
});

export const customerIdParamSchema = idParamSchema;
