import { Request, Response, Router } from 'express';
import multer from 'multer';
import { authenticate } from '../../middleware/auth.js';
import { storageService } from '../../services/storage/GridFsStorageAdapter.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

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

router.post(
  '/upload',
  authenticate,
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
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const deleted = await storageService.delete(id);
    if (!deleted) {
      throw ApiError.notFound('Media file not found');
    }

    res.json({ success: true, message: 'Media file deleted' });
  }),
);

export const mediaRoutes = router;
