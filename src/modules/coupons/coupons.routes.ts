import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Coupon } from '../../models/Coupon.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  couponIdParamSchema,
  createCouponSchema,
  updateCouponSchema,
  validateCouponSchema,
} from './coupons.schema.js';

const router = Router();

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.COUPONS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const filter: Record<string, unknown> = {};
    if (q) {
      filter.code = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }

    const coupons = await Coupon.find(filter).sort({ createdAt: -1 });
    res.json({ success: true, data: coupons });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.COUPONS_WRITE),
  validate({ body: createCouponSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const code = req.body.code.trim().toUpperCase();
    const existing = await Coupon.findOne({ code });
    if (existing) {
      throw ApiError.conflict(`Coupon code "${code}" already exists`);
    }

    const coupon = await Coupon.create({ ...req.body, code });
    res.status(201).json({ success: true, data: coupon });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.COUPONS_WRITE),
  validate({ params: couponIdParamSchema, body: updateCouponSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const coupon = await Coupon.findById(req.params.id);
    if (!coupon) {
      throw ApiError.notFound('Coupon not found');
    }

    if (req.body.code) {
      const code = req.body.code.trim().toUpperCase();
      const conflict = await Coupon.findOne({ _id: { $ne: coupon._id }, code });
      if (conflict) {
        throw ApiError.conflict(`Coupon code "${code}" already exists`);
      }
      coupon.code = code;
    }

    const fields = [
      'description',
      'type',
      'value',
      'minOrderAmount',
      'maxDiscountAmount',
      'usageLimit',
      'startsAt',
      'endsAt',
      'isActive',
    ] as const;

    for (const key of fields) {
      if (req.body[key] !== undefined) {
        (coupon as unknown as Record<string, unknown>)[key] = req.body[key];
      }
    }

    await coupon.save();
    res.json({ success: true, data: coupon });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.COUPONS_WRITE),
  validate({ params: couponIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const coupon = await Coupon.findById(req.params.id);
    if (!coupon) {
      throw ApiError.notFound('Coupon not found');
    }
    await coupon.deleteOne();
    res.json({ success: true, message: 'Coupon deleted' });
  }),
);

router.post(
  '/validate',
  authorize(PERMISSIONS.COUPONS_READ),
  validate({ body: validateCouponSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const code = req.body.code.trim().toUpperCase();
    const subtotal = Number(req.body.orderSubtotal);

    const coupon = await Coupon.findOne({ code });
    if (!coupon || !coupon.isActive) {
      throw ApiError.badRequest('Coupon is invalid or inactive');
    }

    const now = new Date();
    if (coupon.startsAt && coupon.startsAt > now) {
      throw ApiError.badRequest('Coupon is not active yet');
    }
    if (coupon.endsAt && coupon.endsAt < now) {
      throw ApiError.badRequest('Coupon has expired');
    }
    if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
      throw ApiError.badRequest('Coupon usage limit reached');
    }
    if (subtotal < coupon.minOrderAmount) {
      throw ApiError.badRequest(`Minimum order amount is ${coupon.minOrderAmount}`);
    }

    let discountAmount = 0;
    if (coupon.type === 'percentage') {
      discountAmount = (subtotal * coupon.value) / 100;
      if (coupon.maxDiscountAmount !== undefined) {
        discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
      }
    } else if (coupon.type === 'fixed') {
      discountAmount = Math.min(subtotal, coupon.value);
    }

    res.json({
      success: true,
      data: {
        code: coupon.code,
        type: coupon.type,
        discountAmount: Number(discountAmount.toFixed(2)),
        freeShipping: coupon.type === 'free_shipping',
      },
    });
  }),
);

export const couponRoutes = router;
