import { z } from 'zod';
import { idParamSchema, objectId } from '../../utils/schemas.js';

const password = z.string().min(8, 'Password must be at least 8 characters').max(100);

export const createUserSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
  password,
  roleId: objectId,
  isActive: z.boolean().optional(),
});

export const updateUserSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  email: z.string().email().optional(),
  /** Sets a new password and signs the person out everywhere. */
  password: password.optional(),
  roleId: objectId.optional(),
  isActive: z.boolean().optional(),
});

export const userIdParamSchema = idParamSchema;
