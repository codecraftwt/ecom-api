import { z } from 'zod';
import { bulkIds, idParamSchema, objectId, updateSchemaOf } from '../../utils/schemas.js';

export const createCategorySchema = z.object({
  name: z.string().min(2).max(100),
  description: z.string().max(500).optional(),
  parentId: objectId.nullable().optional(),
  imageUrl: z.string().optional(),
  sortOrder: z.number().int().default(0),
  isActive: z.boolean().default(true),
});

export const updateCategorySchema = updateSchemaOf(createCategorySchema);

export const bulkCategorySchema = z.object({
  ids: bulkIds,
  action: z.enum(['activate', 'deactivate', 'delete']),
});

export const reorderCategoriesSchema = z.object({ ids: z.array(objectId).min(1).max(1000) });

export const categoryIdParamSchema = idParamSchema;
