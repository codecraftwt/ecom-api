import { z } from 'zod';
import { ALL_PERMISSIONS } from '../../constants/permissions.js';
import { idParamSchema, updateSchemaOf } from '../../utils/schemas.js';

const permissionEnum = z.enum(['*', ...ALL_PERMISSIONS] as [string, ...string[]]);

export const createRoleSchema = z.object({
  name: z.string().trim().min(2).max(50),
  description: z.string().max(200).optional(),
  permissions: z.array(permissionEnum).default([]),
});

export const updateRoleSchema = updateSchemaOf(createRoleSchema);

export const roleIdParamSchema = idParamSchema;
