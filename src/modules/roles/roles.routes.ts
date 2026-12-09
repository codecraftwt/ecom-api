import { Request, Response, Router } from 'express';
import { ALL_PERMISSIONS, PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Role } from '../../models/Role.js';
import { User } from '../../models/User.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { createRoleSchema, roleIdParamSchema, updateRoleSchema } from './roles.schema.js';

const router = Router();

router.use(authenticate);

router.get(
  '/permissions',
  authorize(PERMISSIONS.ROLES_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: ALL_PERMISSIONS });
  }),
);

router.get(
  '/',
  authorize(PERMISSIONS.ROLES_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    const roles = await Role.find().sort({ isSystem: -1, name: 1 });
    res.json({ success: true, data: roles });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.ROLES_WRITE),
  validate({ body: createRoleSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, description, permissions } = req.body;
    const slug = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
    const existing = await Role.findOne({ slug });
    if (existing) {
      throw ApiError.conflict(`Role with slug "${slug}" already exists`);
    }

    const role = await Role.create({ name, slug, description, permissions, isSystem: false });
    res.status(201).json({ success: true, data: role });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.ROLES_WRITE),
  validate({ params: roleIdParamSchema, body: updateRoleSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const role = await Role.findById(req.params.id);
    if (!role) {
      throw ApiError.notFound('Role not found');
    }

    if (role.slug === 'super-admin' && req.body.permissions && !req.body.permissions.includes('*')) {
      throw ApiError.badRequest('Super Admin role must retain wildcard "*" permission');
    }

    if (req.body.name !== undefined) role.name = req.body.name;
    if (req.body.description !== undefined) role.description = req.body.description;
    if (req.body.permissions !== undefined) role.permissions = req.body.permissions;
    await role.save();

    res.json({ success: true, data: role });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.ROLES_WRITE),
  validate({ params: roleIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const role = await Role.findById(req.params.id);
    if (!role) {
      throw ApiError.notFound('Role not found');
    }
    if (role.isSystem) {
      throw ApiError.badRequest('System roles cannot be deleted');
    }

    const assignedCount = await User.countDocuments({ role: role._id });
    if (assignedCount > 0) {
      throw ApiError.conflict('Cannot delete a role that is assigned to active users');
    }

    await role.deleteOne();
    res.json({ success: true, message: 'Role deleted' });
  }),
);

export const roleRoutes = router;
