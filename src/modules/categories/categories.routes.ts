import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Category } from '../../models/Category.js';
import { Product } from '../../models/Product.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import {
  categoryIdParamSchema,
  createCategorySchema,
  updateCategorySchema,
} from './categories.schema.js';

const router = Router();

function toSlug(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

async function generateUniqueSlug(name: string, excludeId?: string): Promise<string> {
  const base = toSlug(name) || 'category';
  let candidate = base;
  let counter = 1;

  while (true) {
    const existing = await Category.findOne({
      slug: candidate,
      ...(excludeId ? { _id: { $ne: excludeId } } : {}),
    });
    if (!existing) return candidate;
    counter += 1;
    candidate = `${base}-${counter}`;
  }
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.CATEGORIES_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const filter: Record<string, unknown> = {};
    if (req.query.isActive === 'true') filter.isActive = true;
    if (req.query.isActive === 'false') filter.isActive = false;

    const categories = await Category.find(filter)
      .populate('parentId', 'name slug')
      .sort({ sortOrder: 1, name: 1 });

    res.json({ success: true, data: categories });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.CATEGORIES_WRITE),
  validate({ body: createCategorySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { name, description, parentId, imageUrl, sortOrder, isActive } = req.body;

    if (parentId) {
      const parent = await Category.findById(parentId);
      if (!parent) {
        throw ApiError.badRequest('Parent category not found');
      }
    }

    const slug = await generateUniqueSlug(name);
    const category = await Category.create({
      name,
      slug,
      description,
      parentId: parentId || null,
      imageUrl,
      sortOrder,
      isActive,
    });

    const populated = await category.populate('parentId', 'name slug');
    res.status(201).json({ success: true, data: populated });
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
      if (req.body.parentId === id) {
        throw ApiError.badRequest('Category cannot be its own parent');
      }
      if (req.body.parentId) {
        const parent = await Category.findById(req.body.parentId);
        if (!parent) {
          throw ApiError.badRequest('Parent category not found');
        }
      }
      category.parentId = req.body.parentId || null;
    }

    if (req.body.name !== undefined && req.body.name !== category.name) {
      category.name = req.body.name;
      category.slug = await generateUniqueSlug(req.body.name, id);
    }
    if (req.body.description !== undefined) category.description = req.body.description;
    if (req.body.imageUrl !== undefined) category.imageUrl = req.body.imageUrl;
    if (req.body.sortOrder !== undefined) category.sortOrder = req.body.sortOrder;
    if (req.body.isActive !== undefined) category.isActive = req.body.isActive;

    await category.save();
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
    const category = await Category.findById(id);
    if (!category) {
      throw ApiError.notFound('Category not found');
    }

    const childCount = await Category.countDocuments({ parentId: id });
    if (childCount > 0) {
      throw ApiError.conflict('Cannot delete a category that has child categories');
    }

    const productCount = await Product.countDocuments({ categories: id });
    if (productCount > 0) {
      throw ApiError.conflict('Cannot delete a category assigned to existing products');
    }

    await category.deleteOne();
    res.json({ success: true, message: 'Category deleted' });
  }),
);

export const categoryRoutes = router;
