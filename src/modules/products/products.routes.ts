import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { InventoryLog } from '../../models/InventoryLog.js';
import { Product } from '../../models/Product.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  adjustInventorySchema,
  createProductSchema,
  productIdParamSchema,
  updateProductSchema,
} from './products.schema.js';

const router = Router();

function toSlug(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

async function generateUniqueSlug(title: string, excludeId?: string): Promise<string> {
  const base = toSlug(title) || 'product';
  let candidate = base;
  let counter = 1;

  while (true) {
    const existing = await Product.findOne({
      slug: candidate,
      ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    });
    if (!existing) return candidate;
    counter += 1;
    candidate = `${base}-${counter}`;
  }
}

router.use(authenticate);

// List products with search, status, category, and lowStock filters
router.get(
  '/',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : '';
    const lowStock = req.query.lowStock === 'true';

    const filter: Record<string, unknown> = {};
    if (status && ['draft', 'active', 'archived'].includes(status)) {
      filter.status = status;
    }
    if (categoryId) {
      filter.categories = categoryId;
    }
    if (q) {
      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { title: regex },
        { tags: regex },
        { 'variants.sku': regex },
        { 'variants.barcode': regex },
      ];
    }
    if (lowStock) {
      filter.$expr = {
        $gt: [
          {
            $size: {
              $filter: {
                input: '$variants',
                as: 'v',
                cond: { $lte: ['$$v.stockQty', '$$v.lowStockThreshold'] },
              },
            },
          },
          0,
        ],
      };
    }

    const [items, total] = await Promise.all([
      Product.find(filter)
        .populate('categories', 'name slug')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Product.countDocuments(filter),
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

// Fast SKU / Barcode lookup for mobile scanner
router.get(
  '/lookup/:code',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const code = String(req.params.code).trim();
    const upper = code.toUpperCase();

    const product = await Product.findOne({
      $or: [{ 'variants.sku': upper }, { 'variants.barcode': code }],
    }).populate('categories', 'name slug');

    if (!product) {
      throw ApiError.notFound(`No product found for SKU or barcode "${code}"`);
    }

    res.json({ success: true, data: product });
  }),
);

router.get(
  '/:id',
  authorize(PERMISSIONS.PRODUCTS_READ),
  validate({ params: productIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const product = await Product.findById(req.params.id).populate('categories', 'name slug');
    if (!product) {
      throw ApiError.notFound('Product not found');
    }
    res.json({ success: true, data: product });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ body: createProductSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const normalizedVariants = req.body.variants.map((v: { sku: string }) => ({
      ...v,
      sku: v.sku.trim().toUpperCase(),
    }));

    const skus = normalizedVariants.map((v: { sku: string }) => v.sku);
    if (new Set(skus).size !== skus.length) {
      throw ApiError.badRequest('Duplicate SKU within product variants');
    }

    const skuConflict = await Product.findOne({ 'variants.sku': { $in: skus } });
    if (skuConflict) {
      throw ApiError.conflict('One or more SKUs already exist on another product');
    }

    const slug = await generateUniqueSlug(req.body.title);
    const product = await Product.create({
      ...req.body,
      slug,
      variants: normalizedVariants,
    });

    // Log initial stock for each variant with stockQty > 0
    const initialLogs = product.variants
      .filter((v) => v.stockQty > 0)
      .map((v) => ({
        product: product._id,
        sku: v.sku,
        delta: v.stockQty,
        previousQty: 0,
        newQty: v.stockQty,
        reason: 'restock' as const,
        note: 'Initial stock on product creation',
        actor: req.user!.id,
      }));

    if (initialLogs.length > 0) {
      await InventoryLog.insertMany(initialLogs);
    }

    const populated = await product.populate('categories', 'name slug');
    res.status(201).json({ success: true, data: populated });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ params: productIdParamSchema, body: updateProductSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const product = await Product.findById(id);
    if (!product) {
      throw ApiError.notFound('Product not found');
    }

    if (req.body.variants) {
      const normalizedVariants = req.body.variants.map((v: { sku: string }) => ({
        ...v,
        sku: v.sku.trim().toUpperCase(),
      }));
      const skus = normalizedVariants.map((v: { sku: string }) => v.sku);
      if (new Set(skus).size !== skus.length) {
        throw ApiError.badRequest('Duplicate SKU within product variants');
      }
      const skuConflict = await Product.findOne({
        _id: { $ne: id },
        'variants.sku': { $in: skus },
      });
      if (skuConflict) {
        throw ApiError.conflict('One or more SKUs already exist on another product');
      }
      product.variants = normalizedVariants;
    }

    if (req.body.title !== undefined && req.body.title !== product.title) {
      product.title = req.body.title;
      product.slug = await generateUniqueSlug(req.body.title, id);
    }
    if (req.body.description !== undefined) product.description = req.body.description;
    if (req.body.categories !== undefined) product.categories = req.body.categories;
    if (req.body.tags !== undefined) product.tags = req.body.tags;
    if (req.body.images !== undefined) product.images = req.body.images;
    if (req.body.hasVariants !== undefined) product.hasVariants = req.body.hasVariants;
    if (req.body.status !== undefined) product.status = req.body.status;
    if (req.body.seo !== undefined) product.seo = req.body.seo;

    await product.save();
    const populated = await product.populate('categories', 'name slug');
    res.json({ success: true, data: populated });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ params: productIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const product = await Product.findById(req.params.id);
    if (!product) {
      throw ApiError.notFound('Product not found');
    }

    await product.deleteOne();
    res.json({ success: true, message: 'Product deleted' });
  }),
);

// Adjust stock for a specific variant SKU + record InventoryLog
router.post(
  '/:id/inventory',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ params: productIdParamSchema, body: adjustInventorySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const product = await Product.findById(req.params.id);
    if (!product) {
      throw ApiError.notFound('Product not found');
    }

    const sku = req.body.sku.trim().toUpperCase();
    const variant = product.variants.find((v) => v.sku === sku);
    if (!variant) {
      throw ApiError.notFound(`Variant SKU "${sku}" not found on this product`);
    }

    const previousQty = variant.stockQty;
    const newQty = previousQty + req.body.delta;
    if (newQty < 0) {
      throw ApiError.badRequest(
        `Insufficient stock for ${sku}: current ${previousQty}, requested change ${req.body.delta}`,
      );
    }

    variant.stockQty = newQty;
    await product.save();

    const log = await InventoryLog.create({
      product: product._id,
      sku,
      delta: req.body.delta,
      previousQty,
      newQty,
      reason: req.body.reason,
      note: req.body.note,
      actor: req.user!.id,
    });

    res.json({
      success: true,
      data: {
        product,
        log,
      },
    });
  }),
);

router.get(
  '/:id/inventory-logs',
  authorize(PERMISSIONS.PRODUCTS_READ),
  validate({ params: productIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const logs = await InventoryLog.find({ product: req.params.id })
      .populate('actor', 'name email')
      .sort({ createdAt: -1 })
      .limit(50);

    res.json({ success: true, data: logs });
  }),
);

export const productRoutes = router;
