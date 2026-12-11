import bcrypt from 'bcryptjs';
import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Cart } from '../../models/Cart.js';
import { Customer } from '../../models/Customer.js';
import { Order } from '../../models/Order.js';
import { Review } from '../../models/Review.js';
import { User } from '../../models/User.js';
import { findCustomerLogin, revokeSessions, setCustomerActive } from '../../services/accounts.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { runBulk } from '../../utils/bulk.js';
import { sendCsv } from '../../utils/csv.js';
import {
  EXPORT_LIMIT,
  getDateFilter,
  getPagination,
  getSort,
  numberRange,
  paginationMeta,
  queryBoolean,
  queryNumber,
  queryString,
  searchRegex,
} from '../../utils/query.js';
import {
  bulkCustomerSchema,
  createCustomerSchema,
  customerIdParamSchema,
  resetPasswordSchema,
  updateCustomerSchema,
} from './customers.schema.js';

const router = Router();

const CUSTOMER_SORTS = {
  createdAt: 'createdAt',
  name: 'name',
  orders: 'stats.ordersCount',
  spent: 'stats.totalSpent',
  lastOrderAt: 'stats.lastOrderAt',
};

async function buildCustomerFilter(req: Request): Promise<Record<string, unknown>> {
  const filter: Record<string, unknown> = {};
  const isActive = queryBoolean(req, 'isActive');
  if (isActive !== undefined) filter.isActive = isActive;
  const tag = queryString(req, 'tag');
  if (tag) filter.tags = tag;

  const spent = numberRange(queryNumber(req, 'minSpent'), queryNumber(req, 'maxSpent'));
  if (spent) filter['stats.totalSpent'] = spent;
  const orders = queryString(req, 'orders');
  if (orders === 'none') filter['stats.ordersCount'] = 0;
  if (orders === 'one') filter['stats.ordersCount'] = 1;
  if (orders === 'repeat') filter['stats.ordersCount'] = { $gte: 2 };

  const createdAt = await getDateFilter(req);
  if (createdAt) filter.createdAt = createdAt;
  const q = queryString(req, 'q');
  if (q) {
    const regex = searchRegex(q);
    filter.$or = [{ name: regex }, { email: regex }, { phone: regex }, { tags: regex }];
  }
  return filter;
}

async function deleteCustomer(id: string): Promise<string> {
  const customer = await Customer.findById(id);
  if (!customer) throw ApiError.notFound('Customer not found');
  if (await Order.exists({ customer: customer._id })) {
    throw ApiError.conflict(`${customer.name} has orders. Block the customer instead.`);
  }
  const login = await findCustomerLogin(customer);
  if (login) {
    await revokeSessions(login._id.toString());
    await Promise.all([Cart.deleteOne({ user: login._id }), login.deleteOne()]);
  }
  await Review.deleteMany({ customer: customer._id });
  await customer.deleteOne();
  return customer.name;
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.CUSTOMERS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const filter = await buildCustomerFilter(req);

    const [items, total] = await Promise.all([
      Customer.find(filter).sort(getSort(req, CUSTOMER_SORTS)).skip(skip).limit(limit),
      Customer.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: { items, pagination: paginationMeta(page, limit, total) },
    });
  }),
);

router.get(
  '/tags',
  authorize(PERMISSIONS.CUSTOMERS_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    const tags = await Customer.distinct('tags');
    res.json({ success: true, data: tags.filter(Boolean).sort() });
  }),
);

router.get(
  '/export',
  authorize(PERMISSIONS.CUSTOMERS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const customers = await Customer.find(await buildCustomerFilter(req))
      .sort(getSort(req, CUSTOMER_SORTS))
      .limit(EXPORT_LIMIT)
      .lean();
    sendCsv(
      res,
      'customers',
      [
        { label: 'Name', value: (c) => c.name },
        { label: 'Email', value: (c) => c.email },
        { label: 'Phone', value: (c) => c.phone },
        { label: 'Status', value: (c) => (c.isActive ? 'Active' : 'Blocked') },
        { label: 'Tags', value: (c) => c.tags.join('; ') },
        { label: 'Orders', value: (c) => c.stats.ordersCount },
        { label: 'Total spent', value: (c) => c.stats.totalSpent },
        { label: 'Last order', value: (c) => c.stats.lastOrderAt },
        { label: 'Joined', value: (c) => c.createdAt },
      ],
      customers,
    );
  }),
);

router.post(
  '/bulk',
  authorize(PERMISSIONS.CUSTOMERS_WRITE),
  validate({ body: bulkCustomerSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { ids, action, tag } = req.body;
    const result = await runBulk(ids, async (id) => {
      if (action === 'delete') {
        await deleteCustomer(id);
        return;
      }
      const customer = await Customer.findById(id);
      if (!customer) throw ApiError.notFound('Customer not found');
      if (action === 'addTag') {
        await Customer.updateOne({ _id: id }, { $addToSet: { tags: tag } });
      } else if (action === 'removeTag') {
        await Customer.updateOne({ _id: id }, { $pull: { tags: tag } });
      } else {
        await setCustomerActive(customer, action === 'activate');
      }
    });
    recordAudit({
      actorId: req.user!.id,
      action: `customer.bulk_${action}`,
      resource: 'customer',
      summary: `Bulk "${action}" on ${result.updated} customer(s)`,
      metadata: req.body,
      ip: req.ip,
    });
    res.json({ success: true, data: result });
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

    const [recentOrders, reviews, login, saved] = await Promise.all([
      Order.find({ customer: customer._id }).sort({ createdAt: -1 }).limit(20),
      Review.find({ customer: customer._id })
        .populate('product', 'title')
        .sort({ createdAt: -1 })
        .limit(20),
      findCustomerLogin(customer),
      Customer.findById(customer._id).select('wishlist').populate('wishlist', 'title status'),
    ]);

    res.json({
      success: true,
      data: {
        customer,
        recentOrders,
        reviews,
        wishlist: saved?.wishlist ?? [],
        login: login
          ? { email: login.email, isActive: login.isActive, lastLoginAt: login.lastLoginAt }
          : null,
      },
    });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.CUSTOMERS_WRITE),
  validate({ body: createCustomerSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const email = req.body.email.toLowerCase();
    if (await Customer.exists({ email })) {
      throw ApiError.conflict('A customer with this email already exists');
    }

    const customer = await Customer.create({ ...req.body, email });
    recordAudit({
      actorId: req.user!.id,
      action: 'customer.created',
      resource: 'customer',
      resourceId: customer._id.toString(),
      summary: `Added customer ${customer.name}`,
      ip: req.ip,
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

    const email = req.body.email?.toLowerCase();
    if (email && email !== customer.email) {
      if (await Customer.exists({ _id: { $ne: customer._id }, email })) {
        throw ApiError.conflict('Another customer already uses this email');
      }
      customer.email = email;
    }

    if (req.body.name !== undefined) customer.name = req.body.name;
    if (req.body.phone !== undefined) customer.phone = req.body.phone;
    if (req.body.addresses !== undefined) customer.addresses = req.body.addresses;
    if (req.body.tags !== undefined) customer.tags = req.body.tags;
    if (req.body.notes !== undefined) customer.notes = req.body.notes;
    await customer.save();

    if (req.body.isActive !== undefined && req.body.isActive !== customer.isActive) {
      await setCustomerActive(customer, req.body.isActive);
      customer.isActive = req.body.isActive;
    }
    recordAudit({
      actorId: req.user!.id,
      action: 'customer.updated',
      resource: 'customer',
      resourceId: customer._id.toString(),
      summary: `Updated customer ${customer.name} (${Object.keys(req.body).join(', ')})`,
      ip: req.ip,
    });
    res.json({ success: true, data: customer });
  }),
);

router.post(
  '/:id/reset-password',
  authorize(PERMISSIONS.CUSTOMERS_WRITE),
  validate({ params: customerIdParamSchema, body: resetPasswordSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
      throw ApiError.notFound('Customer not found');
    }
    const login = await findCustomerLogin(customer);
    if (!login) {
      throw ApiError.badRequest('This customer has no app account');
    }

    const passwordHash = await bcrypt.hash(req.body.password, 12);
    await User.updateOne({ _id: login._id }, { $set: { passwordHash } });
    await revokeSessions(login._id.toString());
    recordAudit({
      actorId: req.user!.id,
      action: 'customer.password_reset',
      resource: 'customer',
      resourceId: customer._id.toString(),
      summary: `Reset the app password of ${customer.name}`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Password updated' });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.CUSTOMERS_WRITE),
  validate({ params: customerIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const name = await deleteCustomer(id);
    recordAudit({
      actorId: req.user!.id,
      action: 'customer.deleted',
      resource: 'customer',
      resourceId: id,
      summary: `Deleted customer ${name}`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Customer deleted' });
  }),
);

export const customerRoutes = router;
