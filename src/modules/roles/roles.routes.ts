import { Request, Response, Router } from 'express';
import { syncAccess } from '../../config/socket.js';
import { ALL_PERMISSIONS, canGrant, isStaffRole, PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Role } from '../../models/Role.js';
import { User } from '../../models/User.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { createRoleSchema, roleIdParamSchema, updateRoleSchema } from './roles.schema.js';

const router = Router();

/** A role only makes sense here if it opens at least part of the admin panel. */
function assertStaffAccess(permissions: string[]): void {
  if (!isStaffRole(permissions)) {
    throw ApiError.badRequest('Give the role access to at least one part of the admin panel');
  }
}

function assertCanGrant(req: Request, permissions: string[]): void {
  if (!canGrant(req.user!.role.permissions, permissions)) {
    throw ApiError.forbidden('A role cannot have more access than you do');
  }
}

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
    const [roles, counts] = await Promise.all([
      Role.find().sort({ isSystem: -1, name: 1 }),
      User.aggregate<{ _id: string; count: number }>([
        { $group: { _id: '$role', count: { $sum: 1 } } },
      ]),
    ]);
    const countById = new Map(counts.map((c) => [String(c._id), c.count]));
    res.json({
      success: true,
      data: roles.map((r) => ({
        ...r.toObject(),
        userCount: countById.get(r._id.toString()) ?? 0,
      })),
    });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.ROLES_WRITE),
  validate({ body: createRoleSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, description, permissions } = req.body;
    assertCanGrant(req, permissions);
    assertStaffAccess(permissions);
    const slug = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
    const existing = await Role.findOne({ slug });
    if (existing) {
      throw ApiError.conflict(`Role with slug "${slug}" already exists`);
    }

    const role = await Role.create({ name, slug, description, permissions, isSystem: false });
    recordAudit({
      actorId: req.user!.id,
      action: 'role.created',
      resource: 'role',
      resourceId: role._id.toString(),
      summary: `Created role "${name}"`,
      ip: req.ip,
    });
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

    assertCanGrant(req, role.permissions);
    const changesAccess =
      req.body.permissions !== undefined &&
      [...req.body.permissions].sort().join() !== [...role.permissions].sort().join();
    if (changesAccess && role._id.toString() === req.user!.role.id) {
      // One wrong click could lock the only admin out of this very page.
      throw ApiError.badRequest("You can't change the access of your own role. Ask another admin.");
    }
    if (req.body.permissions) {
      assertCanGrant(req, req.body.permissions);
      // Every shopper has this role, so a staff permission here would go to all of them.
      if (role.slug === 'customer') {
        throw ApiError.badRequest('The permissions of the Customer role are fixed');
      }
    }
    if (role.slug === 'super-admin' && req.body.permissions && !req.body.permissions.includes('*')) {
      throw ApiError.badRequest('Super Admin role must retain wildcard "*" permission');
    }
    if (req.body.permissions && role.slug !== 'customer') assertStaffAccess(req.body.permissions);

    if (req.body.name !== undefined) role.name = req.body.name;
    if (req.body.description !== undefined) role.description = req.body.description;
    const before = role.permissions;
    if (req.body.permissions !== undefined) role.permissions = req.body.permissions;
    const added = role.permissions.filter((p) => !before.includes(p));
    const removed = before.filter((p) => !role.permissions.includes(p));
    await role.save();
    if (changesAccess) {
      const members = await User.find({ role: role._id }).select('_id').lean();
      void syncAccess(members.map((m) => m._id.toString()));
    }

    recordAudit({
      actorId: req.user!.id,
      action: 'role.updated',
      resource: 'role',
      resourceId: role._id.toString(),
      summary: [
        `Updated role "${role.name}"`,
        added.length ? `added ${added.join(', ')}` : '',
        removed.length ? `removed ${removed.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; '),
      ip: req.ip,
    });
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

    assertCanGrant(req, role.permissions);
    await role.deleteOne();
    recordAudit({
      actorId: req.user!.id,
      action: 'role.deleted',
      resource: 'role',
      resourceId: role._id.toString(),
      summary: `Deleted role "${role.name}"`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Role deleted' });
  }),
);

export const roleRoutes = router;
