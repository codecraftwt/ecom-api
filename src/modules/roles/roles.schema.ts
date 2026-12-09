import { z } from 'zod';
import { ALL_PERMISSIONS } from '../../constants/permissions.js';

const permissionEnum = z.enum(['*', ...ALL_PERMISSIONS] as [string, ...string[]]);

export const createRoleSchema = z.object({
  name: z.string().min(2).max(50),
  description: z.string().max(200).optional(),
  permissions: z.array(permissionEnum).default([]),
});

export const updateRoleSchema = createRoleSchema.partial();

export const roleIdParamSchema = z.object({
  id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid role ID'),
});
