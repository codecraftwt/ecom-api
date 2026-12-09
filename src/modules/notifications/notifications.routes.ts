import { Request, Response, Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { Notification } from '../../models/Notification.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

router.use(authenticate);

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const docs = await Notification.find().sort({ createdAt: -1 }).limit(30);

    const items = docs.map((doc) => ({
      _id: doc._id,
      type: doc.type,
      title: doc.title,
      body: doc.body,
      data: doc.data,
      isRead: doc.readBy.some((id) => id.toString() === userId),
      createdAt: doc.createdAt,
    }));

    const unreadCount = items.filter((i) => !i.isRead).length;

    res.json({
      success: true,
      data: { items, unreadCount },
    });
  }),
);

router.patch(
  '/:id/read',
  asyncHandler(async (req: Request, res: Response) => {
    await Notification.updateOne(
      { _id: req.params.id },
      { $addToSet: { readBy: req.user!.id } },
    );
    res.json({ success: true });
  }),
);

router.post(
  '/read-all',
  asyncHandler(async (req: Request, res: Response) => {
    await Notification.updateMany({}, { $addToSet: { readBy: req.user!.id } });
    res.json({ success: true });
  }),
);

export const notificationRoutes = router;
