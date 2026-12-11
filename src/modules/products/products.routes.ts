import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Category } from '../../models/Category.js';
import { Customer } from '../../models/Customer.js';
import { InventoryLog } from '../../models/InventoryLog.js';
import { IProductVariant, Product } from '../../models/Product.js';
import { Review } from '../../models/Review.js';
import { recordAudit } from '../../services/audit.js';
import { adjustStock, logStockChanges } from '../../services/inventory.js';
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
  queryList,
  queryNumber,
  queryObjectId,
  queryString,
  searchRegex,
} from '../../utils/query.js';
import { generateUniqueSlug } from '../../utils/slug.js';
import {
  adjustInventorySchema,
  bulkProductSchema,
  createProductSchema,
  productIdParamSchema,
  updateProductSchema,
} from './products.schema.js';

const router = Router();

const PRODUCT_SORTS = {
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  title: 'title',
  price: 'variants.price',
  stock: 'variants.stockQty',
  status: 'status',
};

function anyVariant(condition: Record<string, unknown>) {
  return {
    $expr: { $anyElementTrue: { $map: { input: '$variants', as: 'v', in: condition } } },
  };
}

async function buildProductFilter(req: Request): Promise<Record<string, unknown>> {
  const and: Record<string, unknown>[] = [];

  const statuses = queryList(req, 'status', ['draft', 'active', 'archived']);
  if (statuses.length) and.push({ status: { $in: statuses } });

  if (queryString(req, 'categoryId') === 'none') {
    and.push({ categories: { $size: 0 } });
  } else {
    const category = queryObjectId(req, 'categoryId');
    if (category) and.push({ categories: category });
  }

  const tag = queryString(req, 'tag');
  if (tag) and.push({ tags: tag });

  const q = queryString(req, 'q');
  if (q) {
    const regex = searchRegex(q);
    and.push({
      $or: [
        { title: regex },
        { tags: regex },
        { 'variants.sku': regex },
        { 'variants.barcode': regex },
      ],
    });
  }

  const stock = queryString(req, 'stock');
  if (stock === 'low' || req.query.lowStock === 'true') {
    and.push(anyVariant({ $lte: ['$$v.stockQty', '$$v.lowStockThreshold'] }));
  }
  if (stock === 'out') and.push({ variants: { $not: { $elemMatch: { stockQty: { $gt: 0 } } } } });
  if (stock === 'in') and.push({ 'variants.stockQty': { $gt: 0 } });

  const price = numberRange(queryNumber(req, 'minPrice'), queryNumber(req, 'maxPrice'));
  if (price) and.push({ variants: { $elemMatch: { price } } });
  if (req.query.onSale === 'true') {
    and.push(anyVariant({ $gt: [{ $ifNull: ['$$v.compareAtPrice', 0] }, '$$v.price'] }));
  }
  if (req.query.noImage === 'true') and.push({ images: { $size: 0 } });

  const createdAt = await getDateFilter(req);
  if (createdAt) and.push({ createdAt });

  return and.length ? { $and: and } : {};
}

async function assertSkusAvailable(variants: Array<{ sku: string }>, excludeId?: string) {
  const skus = variants.map((v) => v.sku);
  const repeated = skus.find((sku, i) => skus.indexOf(sku) !== i);
  if (repeated) {
    throw ApiError.badRequest(`SKU ${repeated} is used twice on this product`);
  }
  const conflict = await Product.findOne({
    ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    'variants.sku': { $in: skus },
  });
  if (conflict) {
    const taken = conflict.variants.find((v) => skus.includes(v.sku))?.sku;
    throw ApiError.conflict(`SKU ${taken} already belongs to "${conflict.title}"`);
  }
}

async function removeProduct(id: string): Promise<string> {
  const product = await Product.findById(id);
  if (!product) throw ApiError.notFound('Product not found');
  await product.deleteOne();
  await Promise.all([
    Review.deleteMany({ product: product._id }),
    Customer.updateMany({ wishlist: product._id }, { $pull: { wishlist: product._id } }),
  ]);
  return product.title;
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const filter = await buildProductFilter(req);

    const [items, total] = await Promise.all([
      Product.find(filter)
        .populate('categories', 'name slug')
        .sort(getSort(req, PRODUCT_SORTS))
        .skip(skip)
        .limit(limit),
      Product.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: { items, pagination: paginationMeta(page, limit, total) },
    });
  }),
);

router.get(
  '/tags',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    const tags = await Product.distinct('tags');
    res.json({ success: true, data: tags.filter(Boolean).sort() });
  }),
);

// One line per variant, because price and stock belong to the variant
router.get(
  '/export',
  authorize(PERMISSIONS.PRODUCTS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const products = await Product.find(await buildProductFilter(req))
      .populate<{ categories: Array<{ name: string }> }>('categories', 'name')
      .sort(getSort(req, PRODUCT_SORTS))
      .limit(EXPORT_LIMIT)
      .lean();
    sendCsv(
      res,
      'products',
      [
        { label: 'Product', value: (r) => r.product.title },
        { label: 'Status', value: (r) => r.product.status },
        { label: 'Categories', value: (r) => r.product.categories.map((c) => c.name).join('; ') },
        { label: 'Tags', value: (r) => r.product.tags.join('; ') },
        { label: 'SKU', value: (r) => r.variant.sku },
        { label: 'Variant', value: (r) => r.variant.title },
        { label: 'Price', value: (r) => r.variant.price },
        { label: 'Compare at price', value: (r) => r.variant.compareAtPrice },
        { label: 'Cost price', value: (r) => r.variant.costPrice },
        { label: 'Stock', value: (r) => r.variant.stockQty },
        { label: 'Low stock at', value: (r) => r.variant.lowStockThreshold },
        { label: 'Barcode', value: (r) => r.variant.barcode },
        { label: 'Created at', value: (r) => r.product.createdAt },
      ],
      products.flatMap((product) => product.variants.map((variant) => ({ product, variant }))),
    );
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

router.post(
  '/bulk',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ body: bulkProductSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { body } = req;
    if (body.action === 'addCategory' && !(await Category.exists({ _id: body.categoryId }))) {
      throw ApiError.badRequest('Category not found');
    }

    const result = await runBulk(body.ids, async (id) => {
      if (body.action === 'delete') {
        await removeProduct(id);
        return;
      }
      const product = await Product.findById(id);
      if (!product) throw ApiError.notFound('Product not found');

      // Only the changed fields are written, so a sale happening meanwhile keeps its stock count.
      switch (body.action) {
        case 'status':
          await Product.updateOne({ _id: id }, { $set: { status: body.status } });
          break;
        case 'addCategory':
          await Product.updateOne({ _id: id }, { $addToSet: { categories: body.categoryId } });
          break;
        case 'removeCategory':
          await Product.updateOne({ _id: id }, { $pull: { categories: body.categoryId } });
          break;
        case 'addTag':
          await Product.updateOne({ _id: id }, { $addToSet: { tags: body.tag } });
          break;
        case 'removeTag':
          await Product.updateOne({ _id: id }, { $pull: { tags: body.tag } });
          break;
        case 'price':
          for (const { sku, price, compareAtPrice } of product.variants) {
            const set: Record<string, number> = {
              'variants.$.price': Number((price * (1 + body.percent / 100)).toFixed(2)),
            };
            if (body.markAsSale && body.percent < 0) {
              set['variants.$.compareAtPrice'] = Math.max(compareAtPrice ?? 0, price);
            }
            await Product.updateOne({ _id: id, 'variants.sku': sku }, { $set: set });
          }
          break;
        case 'endSale':
          for (const { sku, price, compareAtPrice } of product.variants) {
            if (!compareAtPrice || compareAtPrice <= price) continue;
            await Product.updateOne(
              { _id: id, 'variants.sku': sku },
              {
                $set: { 'variants.$.price': compareAtPrice },
                $unset: { 'variants.$.compareAtPrice': '' },
              },
            );
          }
          break;
      }
    });

    recordAudit({
      actorId: req.user!.id,
      action: `product.bulk_${body.action}`,
      resource: 'product',
      summary: `Bulk "${body.action}" on ${result.updated} product(s)`,
      metadata: body,
      ip: req.ip,
    });
    res.json({ success: true, data: result });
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
    const variants = req.body.variants.map((v: IProductVariant) => ({
      ...v,
      sku: v.sku.toUpperCase(),
    }));
    await assertSkusAvailable(variants);

    const product = await Product.create({
      ...req.body,
      slug: await generateUniqueSlug(Product, req.body.title, 'product'),
      variants,
    });

    await logStockChanges(
      product.variants
        .filter((v) => v.stockQty > 0)
        .map((v) => ({
          productId: product._id.toString(),
          sku: v.sku,
          delta: v.stockQty,
          previousQty: 0,
          newQty: v.stockQty,
        })),
      {
        reason: 'restock',
        note: 'Initial stock on product creation',
        actorId: req.user!.id,
      },
    );
    recordAudit({
      actorId: req.user!.id,
      action: 'product.created',
      resource: 'product',
      resourceId: product._id.toString(),
      summary: `Created product "${product.title}"`,
      ip: req.ip,
    });

    const populated = await product.populate('categories', 'name slug');
    res.status(201).json({ success: true, data: populated });
  }),
);

router.post(
  '/:id/duplicate',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ params: productIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const source = await Product.findById(req.params.id).lean();
    if (!source) {
      throw ApiError.notFound('Product not found');
    }

    const title = `${source.title} (Copy)`;
    const variants: IProductVariant[] = [];
    for (const variant of source.variants) {
      let n = 1;
      let sku = `${variant.sku}-COPY`;
      while (
        variants.some((v) => v.sku === sku) ||
        (await Product.exists({ 'variants.sku': sku }))
      ) {
        n += 1;
        sku = `${variant.sku}-COPY${n}`;
      }
      // Barcodes identify one physical item, and the copy starts with nothing on the shelf.
      variants.push({ ...variant, sku, stockQty: 0, barcode: undefined });
    }

    const product = await Product.create({
      title,
      slug: await generateUniqueSlug(Product, title, 'product'),
      description: source.description,
      categories: source.categories,
      tags: source.tags,
      images: source.images,
      hasVariants: source.hasVariants,
      seo: source.seo,
      variants,
      status: 'draft',
    });
    recordAudit({
      actorId: req.user!.id,
      action: 'product.duplicated',
      resource: 'product',
      resourceId: product._id.toString(),
      summary: `Duplicated product "${source.title}"`,
      ip: req.ip,
    });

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

    const stockBefore = new Map(product.variants.map((v) => [v.sku, v.stockQty]));
    if (req.body.variants) {
      const variants = req.body.variants.map((v: IProductVariant) => {
        const sku = v.sku.toUpperCase();
        return { ...v, sku, stockQty: v.stockQty ?? stockBefore.get(sku) ?? 0 };
      });
      await assertSkusAvailable(variants, id);
      product.variants = variants;
    }

    if (req.body.title !== undefined && req.body.title !== product.title) {
      product.title = req.body.title;
      product.slug = await generateUniqueSlug(Product, req.body.title, 'product', id);
    }
    if (req.body.description !== undefined) product.description = req.body.description;
    if (req.body.categories !== undefined) product.categories = req.body.categories;
    if (req.body.tags !== undefined) product.tags = req.body.tags;
    if (req.body.images !== undefined) product.images = req.body.images;
    if (req.body.hasVariants !== undefined) product.hasVariants = req.body.hasVariants;
    if (req.body.status !== undefined) product.status = req.body.status;
    if (req.body.seo !== undefined) product.seo = req.body.seo;

    await product.save();

    await logStockChanges(
      product.variants
        .map((v) => {
          const previousQty = stockBefore.get(v.sku) ?? 0;
          return {
            productId: id,
            sku: v.sku,
            delta: v.stockQty - previousQty,
            previousQty,
            newQty: v.stockQty,
          };
        })
        .filter((change) => change.delta !== 0),
      { reason: 'adjustment', note: 'Changed in the product editor', actorId: req.user!.id },
    );
    recordAudit({
      actorId: req.user!.id,
      action: 'product.updated',
      resource: 'product',
      resourceId: id,
      summary: `Updated product "${product.title}" (${Object.keys(req.body).join(', ')})`,
      ip: req.ip,
    });

    const populated = await product.populate('categories', 'name slug');
    res.json({ success: true, data: populated });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ params: productIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const title = await removeProduct(id);
    recordAudit({
      actorId: req.user!.id,
      action: 'product.deleted',
      resource: 'product',
      resourceId: id,
      summary: `Deleted product "${title}"`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Product deleted' });
  }),
);

// Adjust stock for a specific variant SKU + record InventoryLog
router.post(
  '/:id/inventory',
  authorize(PERMISSIONS.PRODUCTS_WRITE),
  validate({ params: productIdParamSchema, body: adjustInventorySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const productId = String(req.params.id);
    const sku = req.body.sku.trim().toUpperCase();
    await adjustStock({
      productId,
      sku,
      delta: req.body.delta,
      reason: req.body.reason,
      note: req.body.note,
      actorId: req.user!.id,
    });

    const [product, log] = await Promise.all([
      Product.findById(productId),
      InventoryLog.findOne({ product: productId, sku }).sort({ createdAt: -1 }),
    ]);
    res.json({ success: true, data: { product, log } });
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
