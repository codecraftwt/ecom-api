import bcrypt from 'bcryptjs';
import { Request, Response, Router } from 'express';
import { canGrant, isStaffRole, PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { endSessions, syncAccess } from '../../config/socket.js';
import { validate } from '../../middleware/validate.js';
import { IRole, Role } from '../../models/Role.js';
import { User } from '../../models/User.js';
import { revokeSessions } from '../../services/accounts.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { createUserSchema, updateUserSchema, userIdParamSchema } from './users.schema.js';

const router = Router();

async function findGrantableRole(req: Request, roleId: string): Promise<IRole> {
  const role = await Role.findById(roleId);
  if (!role) {
    throw ApiError.badRequest('Specified role does not exist');
  }
  if (!isStaffRole(role.permissions)) {
    throw ApiError.badRequest('Staff need a role with staff permissions');
  }
  if (!canGrant(req.user!.role.permissions, role.permissions)) {
    throw ApiError.forbidden('You cannot give someone more access than you have');
  }
  return role;
}

/** Staff can't change the account of someone who has more access than they do. */
async function findManageableUser(req: Request) {
  const user = await User.findById(req.params.id).populate<{ role: IRole }>('role');
  if (!user) {
    throw ApiError.notFound('User not found');
  }
  if (!isStaffRole(user.role.permissions)) {
    throw ApiError.badRequest('This is a customer account. Manage it under Customers.');
  }
  if (!canGrant(req.user!.role.permissions, user.role.permissions)) {
    throw ApiError.forbidden('This person has more access than you do');
  }
  return user;
}

router.use(authenticate);

// Staff only. Shoppers sign in with the same kind of account but are managed as customers.
router.get(
  '/',
  authorize(PERMISSIONS.USERS_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    const roles = await Role.find().select('permissions').lean();
    const staffRoles = roles.filter((r) => isStaffRole(r.permissions)).map((r) => r._id);
    const users = await User.find({ role: { $in: staffRoles } })
      .populate('role', 'name slug permissions')
      .sort({ createdAt: -1 });
    res.json({ success: true, data: users });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.USERS_WRITE),
  validate({ body: createUserSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, password, roleId, isActive } = req.body;
    const email = req.body.email.toLowerCase();

    if (await User.exists({ email })) {
      throw ApiError.conflict('A user with this email already exists');
    }
    const role = await findGrantableRole(req, roleId);

    const user = await User.create({
      name,
      email,
      passwordHash: await bcrypt.hash(password, 12),
      role: role._id,
      isActive: isActive ?? true,
    });
    recordAudit({
      actorId: req.user!.id,
      action: 'user.created',
      resource: 'user',
      resourceId: user._id.toString(),
      summary: `Added ${name} as ${role.name}`,
      ip: req.ip,
    });

    const populated = await user.populate('role', 'name slug permissions');
    res.status(201).json({ success: true, data: populated });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.USERS_WRITE),
  validate({ params: userIdParamSchema, body: updateUserSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const current = await findManageableUser(req);
    const id = current._id.toString();
    const isSelf = id === req.user!.id;
    const { name, password, roleId, isActive } = req.body;
    const email = req.body.email?.toLowerCase();

    if (isSelf && isActive === false) {
      throw ApiError.badRequest('You cannot deactivate your own account');
    }
    if (isSelf && roleId && roleId !== current.role._id.toString()) {
      throw ApiError.badRequest('You cannot change your own role');
    }
    if (isSelf && password) {
      throw ApiError.badRequest('Change your own password under My account');
    }
    if (email && (await User.exists({ _id: { $ne: id }, email }))) {
      throw ApiError.conflict('A user with this email already exists');
    }

    const set: Record<string, unknown> = {};
    if (name !== undefined) set.name = name;
    if (email !== undefined) set.email = email;
    if (isActive !== undefined) set.isActive = isActive;
    if (roleId) set.role = (await findGrantableRole(req, roleId))._id;
    if (password) set.passwordHash = await bcrypt.hash(password, 12);
    const user = await User.findByIdAndUpdate(
      id,
      { $set: set },
      { returnDocument: 'after' },
    ).populate('role', 'name slug permissions');
    if (password || isActive === false) await revokeSessions(id);
    // Open browsers pick up the new access now rather than at their next reload.
    if (password) void endSessions(id);
    else if (roleId !== undefined || isActive !== undefined) void syncAccess([id]);

    recordAudit({
      actorId: req.user!.id,
      action: 'user.updated',
      resource: 'user',
      resourceId: id,
      summary: `Updated staff member ${current.name} (${Object.keys(req.body).join(', ')})`,
      ip: req.ip,
    });
    res.json({ success: true, data: user });
  }),
);

router.post(
  '/:id/sign-out',
  authorize(PERMISSIONS.USERS_WRITE),
  validate({ params: userIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const user = await findManageableUser(req);
    await revokeSessions(user._id.toString());
    void endSessions(user._id.toString());
    recordAudit({
      actorId: req.user!.id,
      action: 'user.signed_out',
      resource: 'user',
      resourceId: user._id.toString(),
      summary: `Signed ${user.name} out on all devices`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Signed out on all devices' });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.USERS_WRITE),
  validate({ params: userIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const user = await findManageableUser(req);
    if (user._id.toString() === req.user!.id) {
      throw ApiError.badRequest('You cannot delete your own account');
    }
    await revokeSessions(user._id.toString());
    await User.deleteOne({ _id: user._id });
    void endSessions(user._id.toString());
    recordAudit({
      actorId: req.user!.id,
      action: 'user.deleted',
      resource: 'user',
      resourceId: user._id.toString(),
      summary: `Deleted staff member ${user.name} (${user.email})`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Staff member deleted' });
  }),
);

export const userRoutes = router;
