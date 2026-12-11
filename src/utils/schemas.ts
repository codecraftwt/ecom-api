import { z } from 'zod';

export const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ID');

export const idParamSchema = z.object({ id: objectId });

export const bulkIds = z.array(objectId).min(1, 'Select at least one record').max(200);

/**
 * A PATCH schema. Zod 4 fills in defaults even for optional keys, so a plain `.partial()` would
 * turn `{ isActive: false }` into a full record and reset every field the caller left out.
 */
export function updateSchemaOf(schema: z.ZodObject) {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, field] of Object.entries(schema.shape)) {
    const inner = field instanceof z.ZodDefault ? field.unwrap() : field;
    shape[key] = (inner as z.ZodTypeAny).optional();
  }
  return z.object(shape);
}
