import { z } from 'zod';

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ID');

const addressSchema = z.object({
  label: z.string().min(1).max(40).default('Home'),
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
  tags: z.array(z.string().max(40)).default([]),
  notes: z.string().max(1000).optional(),
  isActive: z.boolean().default(true),
});

export const updateCustomerSchema = createCustomerSchema.partial();

export const customerIdParamSchema = z.object({
  id: objectId,
});
