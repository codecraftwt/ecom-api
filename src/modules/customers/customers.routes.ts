import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Customer } from '../../models/Customer.js';
import { Order } from '../../models/Order.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  createCustomerSchema,
  customerIdParamSchema,
  updateCustomerSchema,
} from './customers.schema.js';

const router = Router();

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.CUSTOMERS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

    const filter: Record<string, unknown> = {};
    if (req.query.isActive === 'true') filter.isActive = true;
    if (req.query.isActive === 'false') filter.isActive = false;
    if (q) {
      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: regex }, { email: regex }, { phone: regex }, { tags: regex }];
    }

    const [items, total] = await Promise.all([
      Customer.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Customer.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: {
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit) || 1,
        },
      },
    });
  }),
);

router.get(
  '/:id',
  authorize(PERMISSIONS.CUSTOMERS_READ),
  validate({ params: customerIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      throw ApiError.notFound('Customer not found');
    }

    const recentOrders = await Order.find({ customer: customer._id })
      .sort({ createdAt: -1 })
      .limit(20);

    res.json({
      success: true,
      data: { customer, recentOrders },
    });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.CUSTOMERS_WRITE),
  validate({ body: createCustomerSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const existing = await Customer.findOne({ email: req.body.email.toLowerCase() });
    if (existing) {
      throw ApiError.conflict('A customer with this email already exists');
    }

    const customer = await Customer.create({
      ...req.body,
      email: req.body.email.toLowerCase(),
    });
    res.status(201).json({ success: true, data: customer });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.CUSTOMERS_WRITE),
  validate({ params: customerIdParamSchema, body: updateCustomerSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      throw ApiError.notFound('Customer not found');
    }

    if (req.body.email && req.body.email.toLowerCase() !== customer.email) {
      const conflict = await Customer.findOne({
        _id: { $ne: customer._id },
        email: req.body.email.toLowerCase(),
      });
      if (conflict) {
        throw ApiError.conflict('Another customer already uses this email');
      }
      customer.email = req.body.email.toLowerCase();
    }

    if (req.body.name !== undefined) customer.name = req.body.name;
    if (req.body.phone !== undefined) customer.phone = req.body.phone;
    if (req.body.addresses !== undefined) customer.addresses = req.body.addresses;
    if (req.body.tags !== undefined) customer.tags = req.body.tags;
    if (req.body.notes !== undefined) customer.notes = req.body.notes;
    if (req.body.isActive !== undefined) customer.isActive = req.body.isActive;

    await customer.save();
    res.json({ success: true, data: customer });
  }),
);

export const customerRoutes = router;
