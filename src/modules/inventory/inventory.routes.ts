import { Request, Response, Router } from 'express';
import { PipelineStage } from 'mongoose';
import { z } from 'zod';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { InventoryLog, InventoryReason } from '../../models/InventoryLog.js';
import { Product } from '../../models/Product.js';
import { recordAudit } from '../../services/audit.js';
import { adjustStock } from '../../services/inventory.js';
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
  queryList,
  queryObjectId,
  queryString,
  searchRegex,
} from '../../utils/query.js';
import { objectId } from '../../utils/schemas.js';

const router = Router();

const REASONS: InventoryReason[] = ['restock', 'sale', 'damaged', 'returned', 'adjustment'];

const bulkAdjustSchema = z
  .object({
    items: z
      .array(z.object({ productId: objectId, sku: z.string().min(1) }))
      .min(1)
      .max(200),
    /** "add" changes stock by the quantity, "set" replaces it, "threshold" sets the alert level. */
    mode: z.enum(['add', 'set', 'threshold']),
    quantity: z.number().int(),
    reason: z.enum(REASONS).default('adjustment'),
    note: z.string().max(300).optional(),
  })
  .refine((v) => (v.mode === 'add' ? v.quantity !== 0 : v.quantity >= 0), {
    message: 'Enter a valid quantity',
    path: ['quantity'],
  });

interface StockRow {
  title: string;
  status: string;
  sku: string;
  variantTitle: string;
  price: number;
  costPrice?: number;
  stockQty: number;
  lowStockThreshold: number;
  barcode?: string;
}

const STOCK_SORTS = {
  title: 'title',
  sku: 'sku',
  stock: 'stockQty',
  price: 'price',
};

const IS_LOW = {
  $and: [{ $gt: ['$stockQty', 0] }, { $lte: ['$stockQty', '$lowStockThreshold'] }],
};

/** One row per variant. The stock-level filter is separate so totals can ignore it. */
function buildStockStages(req: Request) {
  const match: Record<string, unknown> = {};
  const statuses = queryList(req, 'status', ['draft', 'active', 'archived']);
  match.status = statuses.length ? { $in: statuses } : { $ne: 'archived' };
  const category = queryObjectId(req, 'categoryId');
  if (category) match.categories = category;

  const rows: PipelineStage.FacetPipelineStage[] = [
    { $match: match },
    { $unwind: '$variants' },
    {
      $project: {
        _id: { $concat: [{ $toString: '$_id' }, ':', '$variants.sku'] },
        productId: '$_id',
        title: 1,
        status: 1,
        imageUrl: { $ifNull: ['$variants.imageUrl', { $first: '$images' }] },
        sku: '$variants.sku',
        variantTitle: '$variants.title',
        price: '$variants.price',
        costPrice: '$variants.costPrice',
        stockQty: '$variants.stockQty',
        lowStockThreshold: '$variants.lowStockThreshold',
        barcode: '$variants.barcode',
      },
    },
  ];
  const q = queryString(req, 'q');
  if (q) {
    const regex = searchRegex(q);
    rows.push({
      $match: {
        $or: [{ title: regex }, { sku: regex }, { barcode: regex }, { variantTitle: regex }],
      },
    });
  }

  const level: PipelineStage.FacetPipelineStage[] = [];
  const stock = queryString(req, 'stock');
  if (stock === 'out') level.push({ $match: { stockQty: 0 } });
  if (stock === 'low') level.push({ $match: { $expr: IS_LOW } });
  if (stock === 'ok') {
    level.push({ $match: { $expr: { $gt: ['$stockQty', '$lowStockThreshold'] } } });
  }
  return { rows, level };
}

async function buildLogFilter(req: Request): Promise<Record<string, unknown>> {
  const filter: Record<string, unknown> = {};
  const reasons = queryList(req, 'reason', REASONS);
  if (reasons.length) filter.reason = { $in: reasons };
  const product = queryObjectId(req, 'productId');
  if (product) filter.product = product;
  const direction = queryString(req, 'direction');
  if (direction === 'in') filter.delta = { $gt: 0 };
  if (direction === 'out') filter.delta = { $lt: 0 };
  const q = queryString(req, 'q');
  if (q) {
    const regex = searchRegex(q);
    const products = await Product.find({ title: regex }).select('_id').limit(500).lean();
    filter.$or = [
      { sku: regex },
      { note: regex },
      { product: { $in: products.map((p) => p._id) } },
    ];
  }
  const createdAt = await getDateFilter(req);
  if (createdAt) filter.createdAt = createdAt;
  return filter;
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const { rows, level } = buildStockStages(req);
    const [result] = await Product.aggregate([
      ...rows,
      {
        $facet: {
          items: [
            ...level,
            { $sort: getSort(req, STOCK_SORTS, { stockQty: 1 }) },
            { $skip: skip },
            { $limit: limit },
          ],
          total: [...level, { $count: 'count' }],
          summary: [
            {
              $group: {
                _id: null,
                skus: { $sum: 1 },
                units: { $sum: '$stockQty' },
                costValue: {
                  $sum: { $multiply: ['$stockQty', { $ifNull: ['$costPrice', 0] }] },
                },
                retailValue: { $sum: { $multiply: ['$stockQty', '$price'] } },
                missingCost: {
                  $sum: { $cond: [{ $eq: [{ $ifNull: ['$costPrice', null] }, null] }, 1, 0] },
                },
                low: { $sum: { $cond: [IS_LOW, 1, 0] } },
                out: { $sum: { $cond: [{ $eq: ['$stockQty', 0] }, 1, 0] } },
              },
            },
            { $project: { _id: 0 } },
          ],
        },
      },
    ]);

    res.json({
      success: true,
      data: {
        items: result.items,
        pagination: paginationMeta(page, limit, result.total[0]?.count ?? 0),
        summary: result.summary[0] ?? {
          skus: 0,
          units: 0,
          costValue: 0,
          retailValue: 0,
          missingCost: 0,
          low: 0,
          out: 0,
        },
      },
    });
  }),
);

router.get(
  '/export',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { rows, level } = buildStockStages(req);
    const items = await Product.aggregate<StockRow>([
      ...rows,
      ...level,
      { $sort: getSort(req, STOCK_SORTS, { stockQty: 1 }) },
      { $limit: EXPORT_LIMIT },
    ]);
    sendCsv(
      res,
      'inventory',
      [
        { label: 'Product', value: (r) => r.title },
        { label: 'Variant', value: (r) => r.variantTitle },
        { label: 'SKU', value: (r) => r.sku },
        { label: 'Barcode', value: (r) => r.barcode },
        { label: 'Product status', value: (r) => r.status },
        { label: 'Stock', value: (r) => r.stockQty },
        { label: 'Low stock at', value: (r) => r.lowStockThreshold },
        { label: 'Price', value: (r) => r.price },
        { label: 'Cost price', value: (r) => r.costPrice },
      ],
      items,
    );
  }),
);

router.post(
  '/bulk-adjust',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ body: bulkAdjustSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { items, mode, quantity, reason, note } = req.body as z.infer<typeof bulkAdjustSchema>;

    const result = await runBulk(
      items.map((i) => `${i.productId}:${i.sku.trim().toUpperCase()}`),
      async (key) => {
        const productId = key.slice(0, 24);
        const sku = key.slice(25);
        if (mode === 'threshold') {
          const updated = await Product.updateOne(
            { _id: productId, 'variants.sku': sku },
            { $set: { 'variants.$.lowStockThreshold': quantity } },
          );
          if (updated.matchedCount === 0) throw ApiError.notFound(`SKU "${sku}" no longer exists`);
          return;
        }
        let delta = quantity;
        if (mode === 'set') {
          const product = await Product.findById(productId);
          const variant = product?.variants.find((v) => v.sku === sku);
          if (!variant) throw ApiError.notFound(`SKU "${sku}" no longer exists`);
          delta = quantity - variant.stockQty;
        }
        if (delta === 0) return;
        await adjustStock({ productId, sku, delta, reason, note, actorId: req.user!.id });
      },
    );

    const target = mode === 'threshold' ? 'alert level' : 'stock';
    recordAudit({
      actorId: req.user!.id,
      action: mode === 'threshold' ? 'inventory.threshold_updated' : 'inventory.adjusted',
      resource: 'inventory',
      summary:
        mode === 'add'
          ? `Changed stock by ${quantity} on ${result.updated} SKU(s)`
          : `Set ${target} to ${quantity} on ${result.updated} SKU(s)`,
      metadata: req.body,
      ip: req.ip,
    });
    res.json({ success: true, data: result });
  }),
);

router.get(
  '/logs',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req, 30);
    const filter = await buildLogFilter(req);
    const [items, total] = await Promise.all([
      InventoryLog.find(filter)
        .populate('product', 'title')
        .populate('actor', 'name email')
        .sort(getSort(req, { createdAt: 'createdAt', delta: 'delta', sku: 'sku' }))
        .skip(skip)
        .limit(limit),
      InventoryLog.countDocuments(filter),
    ]);
    res.json({ success: true, data: { items, pagination: paginationMeta(page, limit, total) } });
  }),
);

router.get(
  '/logs/export',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const logs = await InventoryLog.find(await buildLogFilter(req))
      .populate<{ product: { title: string } | null }>('product', 'title')
      .populate<{ actor: { name: string } | null }>('actor', 'name')
      .sort({ createdAt: -1 })
      .limit(EXPORT_LIMIT)
      .lean();
    sendCsv(
      res,
      'stock-movements',
      [
        { label: 'Date', value: (l) => l.createdAt },
        { label: 'Product', value: (l) => l.product?.title ?? 'Deleted product' },
        { label: 'SKU', value: (l) => l.sku },
        { label: 'Change', value: (l) => l.delta },
        { label: 'Before', value: (l) => l.previousQty },
        { label: 'After', value: (l) => l.newQty },
        { label: 'Reason', value: (l) => l.reason },
        { label: 'Note', value: (l) => l.note },
        { label: 'By', value: (l) => l.actor?.name },
      ],
      logs,
    );
  }),
);

export const inventoryRoutes = router;
