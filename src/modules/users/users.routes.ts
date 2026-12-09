import bcrypt from 'bcryptjs';
import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Role } from '../../models/Role.js';
import { User } from '../../models/User.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { createUserSchema, updateUserSchema, userIdParamSchema } from './users.schema.js';

const router = Router();

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.USERS_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    const users = await User.find()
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
    const { name, email, password, roleId, isActive } = req.body;

    const existing = await User.findOne({ email: email.toLowerCase() });
    if (existing) {
      throw ApiError.conflict('A user with this email already exists');
    }

    const role = await Role.findById(roleId);
    if (!role) {
      throw ApiError.badRequest('Specified role does not exist');
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const user = await User.create({
      name,
      email: email.toLowerCase(),
      passwordHash,
      role: role._id,
      isActive: isActive ?? true,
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
    const user = await User.findById(req.params.id);
    if (!user) {
      throw ApiError.notFound('User not found');
    }

    if (req.params.id === req.user!.id && req.body.isActive === false) {
      throw ApiError.badRequest('You cannot deactivate your own account');
    }

    if (req.body.roleId) {
      const role = await Role.findById(req.body.roleId);
      if (!role) {
        throw ApiError.badRequest('Specified role does not exist');
      }
      user.role = role._id;
    }

    if (req.body.name !== undefined) user.name = req.body.name;
    if (req.body.isActive !== undefined) user.isActive = req.body.isActive;
    await user.save();

    const populated = await user.populate('role', 'name slug permissions');
    res.json({ success: true, data: populated });
  }),
);

export const userRoutes = router;
