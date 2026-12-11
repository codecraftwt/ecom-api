import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Cart } from '../../models/Cart.js';
import { Customer } from '../../models/Customer.js';
import { Notification } from '../../models/Notification.js';
import { Product } from '../../models/Product.js';
import { User } from '../../models/User.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  getPagination,
  getSort,
  paginationMeta,
  queryNumber,
  queryString,
  searchRegex,
} from '../../utils/query.js';
import { idParamSchema } from '../../utils/schemas.js';

const router = Router();

const HOUR_MS = 60 * 60 * 1000;

const reminderSchema = z.object({
  title: z.string().trim().min(2).max(120),
  body: z.string().trim().min(2).max(500),
});

router.use(authenticate);

// Bags that still have something in them, so staff can follow up on the ones left behind
router.get(
  '/',
  authorize(PERMISSIONS.CUSTOMERS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const filter: Record<string, unknown> = { 'items.0': { $exists: true } };
    const idleHours = queryNumber(req, 'idleHours');
    if (idleHours) filter.updatedAt = { $lte: new Date(Date.now() - idleHours * HOUR_MS) };
    const q = queryString(req, 'q');
    if (q) {
      const regex = searchRegex(q);
      const users = await User.find({ $or: [{ name: regex }, { email: regex }] })
        .select('_id')
        .limit(500)
        .lean();
      filter.user = { $in: users.map((u) => u._id) };
    }

    const [carts, total] = await Promise.all([
      Cart.find(filter)
        .populate('user', 'name email customerProfile')
        .sort(getSort(req, { updatedAt: 'updatedAt' }, { updatedAt: -1 }))
        .skip(skip)
        .limit(limit)
        .lean(),
      Cart.countDocuments(filter),
    ]);
    const products = await Product.find({
      _id: { $in: carts.flatMap((cart) => cart.items.map((i) => i.product)) },
    }).lean();
    const productById = new Map(products.map((p) => [p._id.toString(), p]));

    const items = carts.map((cart) => {
      const lines = cart.items.map((item) => {
        const product = productById.get(item.product.toString());
        const variant = product?.variants.find((v) => v.sku === item.sku);
        return {
          productId: item.product,
          title: product?.title ?? 'Deleted product',
          variantTitle: variant?.title,
          sku: item.sku,
          quantity: item.quantity,
          price: variant?.price ?? 0,
          available: Boolean(
            product?.status === 'active' && variant?.isActive && variant.stockQty >= item.quantity,
          ),
        };
      });
      return {
        _id: cart._id,
        user: cart.user,
        updatedAt: cart.updatedAt,
        items: lines,
        value: Number(lines.reduce((sum, l) => sum + l.price * l.quantity, 0).toFixed(2)),
      };
    });

    res.json({ success: true, data: { items, pagination: paginationMeta(page, limit, total) } });
  }),
);

router.post(
  '/:id/remind',
  authorize(PERMISSIONS.NOTIFICATIONS_SEND),
  validate({ params: idParamSchema, body: reminderSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const cart = await Cart.findById(req.params.id);
    const user = cart && (await User.findById(cart.user));
    if (!user) {
      throw ApiError.notFound('Cart not found');
    }
    const customer = user.customerProfile
      ? await Customer.findById(user.customerProfile)
      : await Customer.findOne({ email: user.email });
    if (!customer) {
      throw ApiError.badRequest('This account has no customer profile yet');
    }

    await Notification.create({
      type: 'message',
      title: req.body.title,
      body: req.body.body,
      audience: 'customers',
      recipients: [customer._id],
      segment: `Cart reminder to ${customer.name}`,
      sentBy: req.user!.id,
    });
    recordAudit({
      actorId: req.user!.id,
      action: 'cart.reminder_sent',
      resource: 'customer',
      resourceId: customer._id.toString(),
      summary: `Sent a cart reminder to ${customer.name}`,
      ip: req.ip,
    });
    res.status(201).json({ success: true, message: 'Reminder sent' });
  }),
);

export const cartRoutes = router;
