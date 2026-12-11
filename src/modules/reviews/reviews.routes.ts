import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Customer } from '../../models/Customer.js';
import { Product } from '../../models/Product.js';
import { Review, REVIEW_STATUSES } from '../../models/Review.js';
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
  paginationMeta,
  queryBoolean,
  queryList,
  queryObjectId,
  queryString,
  searchRegex,
} from '../../utils/query.js';
import { bulkIds, idParamSchema } from '../../utils/schemas.js';

const router = Router();

const updateReviewSchema = z.object({
  status: z.enum(REVIEW_STATUSES).optional(),
  /** An empty reply removes the one that is there. */
  reply: z.string().trim().max(1000).optional(),
});

const bulkReviewSchema = z.object({
  ids: bulkIds,
  action: z.enum(['approve', 'reject', 'delete']),
});

const REVIEW_SORTS = { createdAt: 'createdAt', rating: 'rating' };

async function buildReviewFilter(req: Request): Promise<Record<string, unknown>> {
  const filter: Record<string, unknown> = {};
  const statuses = queryList(req, 'status', REVIEW_STATUSES);
  if (statuses.length) filter.status = { $in: statuses };
  const ratings = queryList(req, 'rating', ['1', '2', '3', '4', '5']);
  if (ratings.length) filter.rating = { $in: ratings.map(Number) };
  const product = queryObjectId(req, 'productId');
  if (product) filter.product = product;
  const replied = queryBoolean(req, 'replied');
  if (replied !== undefined) filter.repliedAt = { $exists: replied };
  const createdAt = await getDateFilter(req);
  if (createdAt) filter.createdAt = createdAt;

  const q = queryString(req, 'q');
  if (q) {
    const regex = searchRegex(q);
    const [products, customers] = await Promise.all([
      Product.find({ title: regex }).select('_id').limit(500).lean(),
      Customer.find({ $or: [{ name: regex }, { email: regex }] })
        .select('_id')
        .limit(500)
        .lean(),
    ]);
    filter.$or = [
      { title: regex },
      { body: regex },
      { product: { $in: products.map((p) => p._id) } },
      { customer: { $in: customers.map((c) => c._id) } },
    ];
  }
  return filter;
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.REVIEWS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const filter = await buildReviewFilter(req);
    const { status: _status, ...withoutStatus } = filter;

    const [items, total, statusCounts] = await Promise.all([
      Review.find(filter)
        .populate('product', 'title images')
        .populate('customer', 'name email')
        .sort(getSort(req, REVIEW_SORTS))
        .skip(skip)
        .limit(limit),
      Review.countDocuments(filter),
      Review.aggregate<{ _id: string; count: number }>([
        { $match: withoutStatus },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);
    res.json({
      success: true,
      data: {
        items,
        pagination: paginationMeta(page, limit, total),
        statusCounts: Object.fromEntries(statusCounts.map((s) => [s._id, s.count])),
      },
    });
  }),
);

router.get(
  '/export',
  authorize(PERMISSIONS.REVIEWS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const reviews = await Review.find(await buildReviewFilter(req))
      .populate<{ product: { title: string } | null }>('product', 'title')
      .populate<{ customer: { name: string; email: string } | null }>('customer', 'name email')
      .sort(getSort(req, REVIEW_SORTS))
      .limit(EXPORT_LIMIT)
      .lean();
    sendCsv(
      res,
      'reviews',
      [
        { label: 'Date', value: (r) => r.createdAt },
        { label: 'Product', value: (r) => r.product?.title },
        { label: 'Customer', value: (r) => r.customer?.name },
        { label: 'Email', value: (r) => r.customer?.email },
        { label: 'Rating', value: (r) => r.rating },
        { label: 'Title', value: (r) => r.title },
        { label: 'Review', value: (r) => r.body },
        { label: 'Status', value: (r) => r.status },
        { label: 'Reply', value: (r) => r.reply },
      ],
      reviews,
    );
  }),
);

router.post(
  '/bulk',
  authorize(PERMISSIONS.REVIEWS_WRITE),
  validate({ body: bulkReviewSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { ids, action } = req.body;
    const result = await runBulk(ids, async (id) => {
      const found =
        action === 'delete'
          ? await Review.findByIdAndDelete(id)
          : await Review.findByIdAndUpdate(id, {
              $set: { status: action === 'approve' ? 'approved' : 'rejected' },
            });
      if (!found) throw ApiError.notFound('Review not found');
    });
    recordAudit({
      actorId: req.user!.id,
      action: `review.bulk_${action}`,
      resource: 'review',
      summary: `Bulk "${action}" on ${result.updated} review(s)`,
      metadata: req.body,
      ip: req.ip,
    });
    res.json({ success: true, data: result });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.REVIEWS_WRITE),
  validate({ params: idParamSchema, body: updateReviewSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const review = await Review.findById(req.params.id);
    if (!review) {
      throw ApiError.notFound('Review not found');
    }
    if (req.body.status) review.status = req.body.status;
    if (req.body.reply !== undefined) {
      review.reply = req.body.reply || undefined;
      review.repliedAt = req.body.reply ? new Date() : undefined;
    }
    await review.save();
    recordAudit({
      actorId: req.user!.id,
      action: 'review.updated',
      resource: 'review',
      resourceId: review._id.toString(),
      summary: `Changed ${Object.keys(req.body).join(' and ')} on a ${review.rating}-star review`,
      ip: req.ip,
    });
    res.json({ success: true, data: review });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.REVIEWS_WRITE),
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const review = await Review.findByIdAndDelete(req.params.id);
    if (!review) {
      throw ApiError.notFound('Review not found');
    }
    recordAudit({
      actorId: req.user!.id,
      action: 'review.deleted',
      resource: 'review',
      resourceId: review._id.toString(),
      summary: `Deleted a ${review.rating}-star review`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Review deleted' });
  }),
);

export const reviewRoutes = router;
