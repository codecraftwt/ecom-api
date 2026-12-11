import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Coupon, ICoupon } from '../../models/Coupon.js';
import { Order } from '../../models/Order.js';
import { recordAudit } from '../../services/audit.js';
import { evaluateCoupon } from '../../services/coupons.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { runBulk } from '../../utils/bulk.js';
import { queryList, queryString, searchRegex } from '../../utils/query.js';
import {
  bulkCouponSchema,
  couponIdParamSchema,
  createCouponSchema,
  updateCouponSchema,
  validateCouponSchema,
} from './coupons.schema.js';

const router = Router();

const EXHAUSTED = {
  $and: [{ $gt: ['$usageLimit', 0] }, { $gte: ['$usedCount', '$usageLimit'] }],
};

function stateFilter(state: string): Record<string, unknown> {
  const now = new Date();
  const started = { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] };
  const notEnded = { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] };
  switch (state) {
    case 'live':
      return { isActive: true, $and: [started, notEnded, { $expr: { $not: EXHAUSTED } }] };
    case 'scheduled':
      return { isActive: true, startsAt: { $gt: now } };
    case 'expired':
      return { endsAt: { $lt: now } };
    case 'exhausted':
      return { $expr: EXHAUSTED };
    case 'disabled':
      return { isActive: false };
    default:
      return {};
  }
}

function assertSensible(coupon: Pick<ICoupon, 'type' | 'value' | 'startsAt' | 'endsAt'>): void {
  if (coupon.type === 'percentage' && coupon.value > 100) {
    throw ApiError.badRequest('A percentage discount cannot be more than 100');
  }
  if (coupon.type !== 'free_shipping' && coupon.value <= 0) {
    throw ApiError.badRequest('Enter how much the coupon takes off');
  }
  if (coupon.startsAt && coupon.endsAt && coupon.startsAt >= coupon.endsAt) {
    throw ApiError.badRequest('The end date must be after the start date');
  }
}

/** Optional limits are stored as missing, not null. */
function withoutNulls(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null));
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.COUPONS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const and: Record<string, unknown>[] = [stateFilter(queryString(req, 'state'))];
    const q = queryString(req, 'q');
    if (q) {
      const regex = searchRegex(q);
      and.push({ $or: [{ code: regex }, { description: regex }] });
    }
    const types = queryList(req, 'type', ['percentage', 'fixed', 'free_shipping']);
    if (types.length) and.push({ type: { $in: types } });

    const coupons = await Coupon.find({ $and: and }).sort({ createdAt: -1 });
    const results = await Order.aggregate<{ _id: string; revenue: number; discount: number }>([
      {
        $match: { couponCode: { $in: coupons.map((c) => c.code) }, status: { $ne: 'cancelled' } },
      },
      {
        $group: {
          _id: '$couponCode',
          revenue: { $sum: { $subtract: ['$pricing.grandTotal', '$payment.refundedAmount'] } },
          discount: { $sum: '$pricing.discountTotal' },
        },
      },
    ]);
    const byCode = new Map(results.map((r) => [r._id, r]));

    res.json({
      success: true,
      data: coupons.map((c) => ({
        ...c.toObject(),
        revenue: byCode.get(c.code)?.revenue ?? 0,
        discountGiven: byCode.get(c.code)?.discount ?? 0,
      })),
    });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.COUPONS_WRITE),
  validate({ body: createCouponSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const code = req.body.code.toUpperCase();
    assertSensible(req.body);
    if (await Coupon.exists({ code })) {
      throw ApiError.conflict(`Coupon code "${code}" already exists`);
    }

    const coupon = await Coupon.create({ ...withoutNulls(req.body), code });
    recordAudit({
      actorId: req.user!.id,
      action: 'coupon.created',
      resource: 'coupon',
      resourceId: coupon._id.toString(),
      summary: `Created coupon ${code}`,
      ip: req.ip,
    });
    res.status(201).json({ success: true, data: coupon });
  }),
);

router.post(
  '/bulk',
  authorize(PERMISSIONS.COUPONS_WRITE),
  validate({ body: bulkCouponSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { ids, action } = req.body;
    const result = await runBulk(ids, async (id) => {
      const found =
        action === 'delete'
          ? await Coupon.findByIdAndDelete(id)
          : await Coupon.findByIdAndUpdate(id, { $set: { isActive: action === 'activate' } });
      if (!found) throw ApiError.notFound('Coupon not found');
    });
    recordAudit({
      actorId: req.user!.id,
      action: `coupon.bulk_${action}`,
      resource: 'coupon',
      summary: `Bulk "${action}" on ${result.updated} coupon(s)`,
      metadata: req.body,
      ip: req.ip,
    });
    res.json({ success: true, data: result });
  }),
);

router.post(
  '/validate',
  authorize(PERMISSIONS.COUPONS_READ),
  validate({ body: validateCouponSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const result = await evaluateCoupon(req.body.code, req.body.orderSubtotal);
    res.json({ success: true, data: result });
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

    const { code: rawCode, ...fields } = req.body;
    if (rawCode) {
      const code = rawCode.toUpperCase();
      if (await Coupon.exists({ _id: { $ne: coupon._id }, code })) {
        throw ApiError.conflict(`Coupon code "${code}" already exists`);
      }
      if (code !== coupon.code && coupon.usedCount > 0) {
        throw ApiError.badRequest('A code that has been used cannot be renamed');
      }
      coupon.code = code;
    }
    for (const [key, value] of Object.entries(fields)) {
      coupon.set(key, value === null ? undefined : value);
    }
    assertSensible(coupon);

    await coupon.save();
    recordAudit({
      actorId: req.user!.id,
      action: 'coupon.updated',
      resource: 'coupon',
      resourceId: coupon._id.toString(),
      summary: `Updated coupon ${coupon.code} (${Object.keys(req.body).join(', ')})`,
      ip: req.ip,
    });
    res.json({ success: true, data: coupon });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.COUPONS_WRITE),
  validate({ params: couponIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const coupon = await Coupon.findByIdAndDelete(req.params.id);
    if (!coupon) {
      throw ApiError.notFound('Coupon not found');
    }
    recordAudit({
      actorId: req.user!.id,
      action: 'coupon.deleted',
      resource: 'coupon',
      resourceId: coupon._id.toString(),
      summary: `Deleted coupon ${coupon.code}`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Coupon deleted' });
  }),
);

export const couponRoutes = router;
