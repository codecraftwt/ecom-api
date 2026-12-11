import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Banner, BANNER_COLORS, BANNER_LINK_TYPES, IBanner } from '../../models/Banner.js';
import { Category } from '../../models/Category.js';
import { Product } from '../../models/Product.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { idParamSchema, objectId, updateSchemaOf } from '../../utils/schemas.js';

const router = Router();

const createBannerSchema = z.object({
  title: z.string().trim().min(2).max(80),
  subtitle: z.string().trim().max(120).optional(),
  ctaLabel: z.string().trim().min(1).max(24).default('Shop now'),
  imageUrl: z.string().optional(),
  color: z.enum(BANNER_COLORS).default('violet'),
  linkType: z.enum(BANNER_LINK_TYPES).default('none'),
  linkValue: z.string().trim().max(120).optional(),
  isActive: z.boolean().default(true),
  startsAt: z.coerce.date().nullable().optional(),
  endsAt: z.coerce.date().nullable().optional(),
});
const updateBannerSchema = updateSchemaOf(createBannerSchema);
const reorderSchema = z.object({ ids: z.array(objectId).min(1).max(200) });

async function assertValid(
  banner: Pick<IBanner, 'linkType' | 'linkValue' | 'startsAt' | 'endsAt'>,
): Promise<void> {
  if (banner.startsAt && banner.endsAt && banner.startsAt >= banner.endsAt) {
    throw ApiError.badRequest('The end date must be after the start date');
  }
  if (banner.linkType === 'search' && !banner.linkValue) {
    throw ApiError.badRequest('Enter what the banner should search for');
  }
  if (banner.linkType === 'product' || banner.linkType === 'category') {
    const id = objectId.safeParse(banner.linkValue);
    const exists =
      id.success &&
      (banner.linkType === 'product'
        ? await Product.exists({ _id: id.data })
        : await Category.exists({ _id: id.data }));
    if (!exists) throw ApiError.badRequest(`Choose the ${banner.linkType} the banner opens`);
  }
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.BANNERS_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    const banners = await Banner.find().sort({ sortOrder: 1, createdAt: -1 });
    res.json({ success: true, data: banners });
  }),
);

router.post(
  '/',
  authorize(PERMISSIONS.BANNERS_WRITE),
  validate({ body: createBannerSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    await assertValid(req.body);
    const banner = await Banner.create({ ...req.body, sortOrder: await Banner.countDocuments() });
    recordAudit({
      actorId: req.user!.id,
      action: 'banner.created',
      resource: 'banner',
      resourceId: banner._id.toString(),
      summary: `Created banner "${banner.title}"`,
      ip: req.ip,
    });
    res.status(201).json({ success: true, data: banner });
  }),
);

router.post(
  '/reorder',
  authorize(PERMISSIONS.BANNERS_WRITE),
  validate({ body: reorderSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    await Banner.bulkWrite(
      (req.body.ids as string[]).map((id, sortOrder) => ({
        updateOne: { filter: { _id: id }, update: { $set: { sortOrder } } },
      })),
    );
    res.json({ success: true });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.BANNERS_WRITE),
  validate({ params: idParamSchema, body: updateBannerSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const banner = await Banner.findById(req.params.id);
    if (!banner) {
      throw ApiError.notFound('Banner not found');
    }
    for (const [key, value] of Object.entries(req.body)) {
      banner.set(key, value === null ? undefined : value);
    }
    // Switching a banner off must work even if what it linked to is gone.
    if (Object.keys(req.body).some((key) => key !== 'isActive')) await assertValid(banner);
    await banner.save();
    recordAudit({
      actorId: req.user!.id,
      action: 'banner.updated',
      resource: 'banner',
      resourceId: banner._id.toString(),
      summary: `Updated banner "${banner.title}"`,
      ip: req.ip,
    });
    res.json({ success: true, data: banner });
  }),
);

router.delete(
  '/:id',
  authorize(PERMISSIONS.BANNERS_WRITE),
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const banner = await Banner.findByIdAndDelete(req.params.id);
    if (!banner) {
      throw ApiError.notFound('Banner not found');
    }
    recordAudit({
      actorId: req.user!.id,
      action: 'banner.deleted',
      resource: 'banner',
      resourceId: banner._id.toString(),
      summary: `Deleted banner "${banner.title}"`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Banner deleted' });
  }),
);

export const bannerRoutes = router;
