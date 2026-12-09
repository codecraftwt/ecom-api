import { z } from 'zod';

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ID');

export const variantSchema = z.object({
  sku: z.string().min(1).max(64),
  title: z.string().min(1).max(120).default('Default'),
  options: z.record(z.string(), z.string()).default({}),
  price: z.number().min(0),
  compareAtPrice: z.number().min(0).optional(),
  costPrice: z.number().min(0).optional(),
  stockQty: z.number().int().min(0).default(0),
  lowStockThreshold: z.number().int().min(0).default(5),
  barcode: z.string().max(64).optional(),
  imageUrl: z.string().optional(),
  isActive: z.boolean().default(true),
});

export const createProductSchema = z.object({
  title: z.string().min(2).max(200),
  description: z.string().max(5000).optional(),
  categories: z.array(objectId).default([]),
  tags: z.array(z.string().max(50)).default([]),
  images: z.array(z.string()).default([]),
  hasVariants: z.boolean().default(false),
  variants: z.array(variantSchema).min(1, 'At least one variant is required'),
  status: z.enum(['draft', 'active', 'archived']).default('draft'),
  seo: z
    .object({
      metaTitle: z.string().max(160).optional(),
      metaDescription: z.string().max(320).optional(),
    })
    .optional(),
});

export const updateProductSchema = createProductSchema.partial();

export const adjustInventorySchema = z.object({
  sku: z.string().min(1),
  delta: z.number().int().refine((n) => n !== 0, 'Delta cannot be 0'),
  reason: z.enum(['restock', 'sale', 'damaged', 'returned', 'adjustment']),
  note: z.string().max(300).optional(),
});

export const productIdParamSchema = z.object({
  id: objectId,
});
