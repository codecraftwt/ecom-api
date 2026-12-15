import { Request, Response, Router } from 'express';
import multer from 'multer';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorizeAny } from '../../middleware/auth.js';
import { Banner } from '../../models/Banner.js';
import { Category } from '../../models/Category.js';
import { Product } from '../../models/Product.js';
import { StoreTheme } from '../../models/StoreTheme.js';
import { recordAudit } from '../../services/audit.js';
import { storageService } from '../../services/storage/GridFsStorageAdapter.js';
import {
  deleteImageVariants,
  getImageVariant,
  pickVariantWidth,
} from '../../services/storage/imageVariants.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { getPagination, paginationMeta, queryString, searchRegex } from '../../utils/query.js';

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/svg+xml',
  'image/x-icon',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter(_req, file, cb) {
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      cb(ApiError.badRequest(`Unsupported file type: ${file.mimetype}`));
      return;
    }
    cb(null, true);
  },
});

const router = Router();

/** Everyone who edits something that shows a picture. */
const canManageMedia = authorizeAny(
  PERMISSIONS.PRODUCTS_WRITE,
  PERMISSIONS.CATEGORIES_WRITE,
  PERMISSIONS.BANNERS_WRITE,
  PERMISSIONS.THEME_WRITE,
);

/** Where each picture is shown, so one that is still in use isn't deleted by accident. */
async function findUsage(urls: string[]): Promise<Map<string, string[]>> {
  const [products, categories, banners, theme] = await Promise.all([
    Product.find({ $or: [{ images: { $in: urls } }, { 'variants.imageUrl': { $in: urls } }] })
      .select('title images variants.imageUrl')
      .lean(),
    Category.find({ imageUrl: { $in: urls } }).select('name imageUrl').lean(),
    Banner.find({ imageUrl: { $in: urls } }).select('title imageUrl').lean(),
    StoreTheme.findOne().select('branding').lean(),
  ]);
  const usage = new Map<string, string[]>(urls.map((url) => [url, []]));
  const add = (url: string | undefined, label: string) => {
    const labels = url ? usage.get(url) : undefined;
    if (labels && !labels.includes(label)) labels.push(label);
  };
  products.forEach((p) =>
    [...p.images, ...p.variants.map((v) => v.imageUrl)].forEach((url) =>
      add(url, `Product: ${p.title}`),
    ),
  );
  categories.forEach((c) => add(c.imageUrl, `Category: ${c.name}`));
  banners.forEach((b) => add(b.imageUrl, `Banner: ${b.title}`));
  Object.values(theme?.branding ?? {}).forEach((url) => add(url, 'Store logo'));
  return usage;
}

router.get(
  '/',
  authenticate,
  canManageMedia,
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req, 40);
    const q = queryString(req, 'q');
    const { items, total } = await storageService.list({
      search: q ? searchRegex(q) : undefined,
      skip,
      limit,
    });
    const usage = await findUsage(items.map((i) => i.url));
    res.json({
      success: true,
      data: {
        items: items.map((item) => ({ ...item, usedBy: usage.get(item.url) ?? [] })),
        pagination: paginationMeta(page, limit, total),
      },
    });
  }),
);

router.post(
  '/upload',
  authenticate,
  canManageMedia,
  upload.single('file'),
  asyncHandler(async (req: Request, res: Response) => {
    if (!req.file) {
      throw ApiError.badRequest('File is required under field name "file"');
    }

    const stored = await storageService.upload({
      buffer: req.file.buffer,
      filename: req.file.originalname,
      contentType: req.file.mimetype,
      uploadedBy: req.user?.id,
    });

    res.status(201).json({
      success: true,
      data: stored,
    });
  }),
);

router.get(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    // `?w=320` asks for a copy about that wide; cards in the app never need the full upload.
    const width = pickVariantWidth(Number(req.query.w));
    if (width) {
      const variant = await getImageVariant(id, width).catch((err) => {
        console.error(`Could not resize media ${id}:`, err);
        return null;
      });
      if (variant) {
        res.setHeader('Content-Type', variant.contentType);
        res.setHeader('Content-Length', String(variant.size));
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        variant.stream.pipe(res);
        return;
      }
      // Pictures that can't be resized (GIF, SVG, icons) fall through to the original.
    }

    const file = await storageService.getStream(id);
    if (!file) {
      throw ApiError.notFound('Media file not found');
    }

    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(file.size));
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    file.stream.pipe(res);
  }),
);

router.delete(
  '/:id',
  authenticate,
  canManageMedia,
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const url = `/api/v1/media/${id}`;
    const usedBy = (await findUsage([url])).get(url) ?? [];
    if (usedBy.length > 0) {
      throw ApiError.conflict(`This image is still used by ${usedBy.slice(0, 3).join(', ')}`);
    }
    const deleted = await storageService.delete(id);
    if (!deleted) {
      throw ApiError.notFound('Media file not found');
    }
    void deleteImageVariants(id).catch((err) =>
      console.error(`Could not remove resized copies of ${id}:`, err),
    );

    recordAudit({
      actorId: req.user!.id,
      action: 'media.deleted',
      resource: 'media',
      resourceId: id,
      summary: 'Deleted an image',
      ip: req.ip,
    });
    res.json({ success: true, message: 'Media file deleted' });
  }),
);

export const mediaRoutes = router;
