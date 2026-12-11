import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Category } from '../../models/Category.js';
import { Product } from '../../models/Product.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { runBulk } from '../../utils/bulk.js';
import { queryObjectId } from '../../utils/query.js';
import { generateUniqueSlug } from '../../utils/slug.js';
import {
  bulkCategorySchema,
  categoryIdParamSchema,
  createCategorySchema,
  reorderCategoriesSchema,
  updateCategorySchema,
} from './categories.schema.js';

const router = Router();

async function assertValidParent(parentId: string, id?: string): Promise<void> {
  let current: string | undefined = parentId;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    if (current === id) {
      throw ApiError.badRequest('A category cannot be placed inside itself');
    }
    seen.add(current);
    const parent: { parentId?: { toString(): string } | null } | null = await Category.findById(
      current,
    ).select('parentId');
    if (!parent) throw ApiError.badRequest('Parent category not found');
    current = parent.parentId?.toString();
  }
}

async function deleteCategory(id: string, reassignTo?: string): Promise<string> {
  const category = await Category.findById(id);
  if (!category) {
    throw ApiError.notFound('Category not found');
  }
  if (await Category.exists({ parentId: id })) {
    throw ApiError.conflict(`"${category.name}" still has categories inside it`);
  }
  if (reassignTo) {
    if (reassignTo === id || !(await Category.exists({ _id: reassignTo }))) {
      throw ApiError.badRequest('Choose another category to move the products to');
    }
    await Product.updateMany({ categories: id }, { $addToSet: { categories: reassignTo } });
    await Product.updateMany({ categories: id }, { $pull: { categories: id } });
  } else if (await Product.exists({ categories: id })) {
    throw ApiError.conflict(`"${category.name}" still has products. Move them first.`);
  }
  await category.deleteOne();
  return category.name;
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.CATEGORIES_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const filter: Record<string, unknown> = {};
    if (req.query.isActive === 'true') filter.isActive = true;
    if (req.query.isActive === 'false') filter.isActive = false;

    const [categories, counts] = await Promise.all([
      Category.find(filter).populate('parentId', 'name slug').sort({ sortOrder: 1, name: 1 }),
      Product.aggregate<{ _id: string; count: number }>([
        { $unwind: '$categories' },
        { $group: { _id: '$categories', count: { $sum: 1 } } },
      ]),
    ]);
    const countById = new Map(counts.map((c) => [String(c._id), c.count]));

    res.json({
      success: true,
      data: categories.map((c) => ({
        ...c.toObject(),
        productCount: countById.get(c._id.toString()) ?? 0,
      })),
    });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.CATEGORIES_WRITE),
  validate({ body: createCategorySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, description, parentId, imageUrl, sortOrder, isActive } = req.body;
    if (parentId) await assertValidParent(parentId);

    const category = await Category.create({
      name,
      slug: await generateUniqueSlug(Category, name, 'category'),
      description,
      parentId: parentId || null,
      imageUrl,
      sortOrder,
      isActive,
    });
    recordAudit({
      actorId: req.user!.id,
      action: 'category.created',
      resource: 'category',
      resourceId: category._id.toString(),
      summary: `Created category "${name}"`,
      ip: req.ip,
    });

    const populated = await category.populate('parentId', 'name slug');
    res.status(201).json({ success: true, data: populated });
  }),
);

router.post(
  '/bulk',
  authorize(PERMISSIONS.CATEGORIES_WRITE),
  validate({ body: bulkCategorySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { ids, action } = req.body;
    const result = await runBulk(ids, async (id) => {
      if (action === 'delete') {
        await deleteCategory(id);
        return;
      }
      const updated = await Category.updateOne(
        { _id: id },
        { $set: { isActive: action === 'activate' } },
      );
      if (updated.matchedCount === 0) throw ApiError.notFound('Category not found');
    });
    recordAudit({
      actorId: req.user!.id,
      action: `category.bulk_${action}`,
      resource: 'category',
      summary: `Bulk "${action}" on ${result.updated} categories`,
      metadata: req.body,
      ip: req.ip,
    });
    res.json({ success: true, data: result });
  }),
);

// The list is in display order, so its positions become the sort order
router.post(
  '/reorder',
  authorize(PERMISSIONS.CATEGORIES_WRITE),
  validate({ body: reorderCategoriesSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    await Category.bulkWrite(
      (req.body.ids as string[]).map((id, sortOrder) => ({
        updateOne: { filter: { _id: id }, update: { $set: { sortOrder } } },
      })),
    );
    res.json({ success: true });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.CATEGORIES_WRITE),
  validate({ params: categoryIdParamSchema, body: updateCategorySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const category = await Category.findById(id);
    if (!category) {
      throw ApiError.notFound('Category not found');
    }

    if (req.body.parentId !== undefined) {
      if (req.body.parentId) await assertValidParent(req.body.parentId, id);
      category.parentId = req.body.parentId || null;
    }
    if (req.body.name !== undefined && req.body.name !== category.name) {
      category.name = req.body.name;
      category.slug = await generateUniqueSlug(Category, req.body.name, 'category', id);
    }
    if (req.body.description !== undefined) category.description = req.body.description;
    if (req.body.imageUrl !== undefined) category.imageUrl = req.body.imageUrl;
    if (req.body.sortOrder !== undefined) category.sortOrder = req.body.sortOrder;
    if (req.body.isActive !== undefined) category.isActive = req.body.isActive;

    await category.save();
    recordAudit({
      actorId: req.user!.id,
      action: 'category.updated',
      resource: 'category',
      resourceId: id,
      summary: `Updated category "${category.name}" (${Object.keys(req.body).join(', ')})`,
      ip: req.ip,
    });
    const populated = await category.populate('parentId', 'name slug');
    res.json({ success: true, data: populated });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.CATEGORIES_WRITE),
  validate({ params: categoryIdParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const name = await deleteCategory(id, queryObjectId(req, 'reassignTo')?.toString());
    recordAudit({
      actorId: req.user!.id,
      action: 'category.deleted',
      resource: 'category',
      resourceId: id,
      summary: `Deleted category "${name}"`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Category deleted' });
  }),
);

export const categoryRoutes = router;
