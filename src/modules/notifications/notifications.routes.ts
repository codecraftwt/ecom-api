import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { hiddenNotificationTypes, isStaffRole, PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize, requireStaff } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Customer } from '../../models/Customer.js';
import { Notification, NOTIFICATION_TYPES } from '../../models/Notification.js';
import { User } from '../../models/User.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { getPagination, paginationMeta, queryBoolean, queryList } from '../../utils/query.js';
import { bulkIds, idParamSchema } from '../../utils/schemas.js';

const router = Router();

const broadcastSchema = z.object({
  title: z.string().trim().min(2).max(120),
  body: z.string().trim().min(2).max(500),
  segment: z.discriminatedUnion('type', [
    z.object({ type: z.enum(['all', 'noOrders', 'repeat']) }),
    z.object({ type: z.literal('tag'), tag: z.string().min(1) }),
    z.object({ type: z.literal('customers'), ids: bulkIds }),
  ]),
});
type Segment = z.infer<typeof broadcastSchema>['segment'];

/** Staff share one feed. Customers only see messages sent to them. */
async function visibleTo(req: Request): Promise<Record<string, unknown>> {
  const user = req.user!;
  if (isStaffRole(user.role.permissions)) {
    const hidden = hiddenNotificationTypes(user.role.permissions);
    return { audience: { $ne: 'customers' }, ...(hidden.length ? { type: { $nin: hidden } } : {}) };
  }
  const account = await User.findById(user.id).select('createdAt').lean();
  return {
    audience: 'customers',
    // Offers sent to everyone before the account existed would be stale news.
    createdAt: { $gte: account?.createdAt ?? new Date() },
    $or: [{ recipients: { $size: 0 } }, { recipients: user.customerProfileId }],
  };
}

async function resolveSegment(segment: Segment) {
  if (segment.type === 'all') {
    return { label: 'All customers', recipients: [], count: await Customer.countDocuments() };
  }
  const filters: Record<Exclude<Segment['type'], 'all'>, [string, Record<string, unknown>]> = {
    noOrders: ['Customers who have not ordered yet', { 'stats.ordersCount': 0 }],
    repeat: ['Repeat customers', { 'stats.ordersCount': { $gte: 2 } }],
    tag: [
      `Tagged "${segment.type === 'tag' ? segment.tag : ''}"`,
      { tags: segment.type === 'tag' ? segment.tag : '' },
    ],
    customers: ['Selected customers', { _id: { $in: segment.type === 'customers' ? segment.ids : [] } }],
  };
  const [label, filter] = filters[segment.type];
  const customers = await Customer.find({ ...filter, isActive: true }).select('_id').lean();
  return { label, recipients: customers.map((c) => c._id), count: customers.length };
}

router.use(authenticate);

router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = req.user!.id;
    const { page, limit, skip } = getPagination(req, 30);
    const visible = await visibleTo(req);
    const filter: Record<string, unknown> = { ...visible };
    const types = queryList(req, 'type', NOTIFICATION_TYPES);
    // Kept alongside the types this person may not see, never in place of them.
    if (types.length) filter.type = { ...(filter.type as object | undefined), $in: types };
    if (queryBoolean(req, 'unread')) filter.readBy = { $ne: userId };

    const [docs, total, unreadCount] = await Promise.all([
      Notification.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      Notification.countDocuments(filter),
      Notification.countDocuments({ ...visible, readBy: { $ne: userId } }),
    ]);

    const items = docs.map((doc) => ({
      _id: doc._id,
      type: doc.type,
      title: doc.title,
      body: doc.body,
      data: doc.data,
      isRead: doc.readBy.some((id) => id.toString() === userId),
      createdAt: doc.createdAt,
    }));

    res.json({
      success: true,
      data: { items, unreadCount, pagination: paginationMeta(page, limit, total) },
    });
  }),
);

router.patch(
  '/:id/read',
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    await Notification.updateOne(
      { ...(await visibleTo(req)), _id: req.params.id },
      { $addToSet: { readBy: req.user!.id } },
    );
    res.json({ success: true });
  }),
);

router.post(
  '/read-all',
  asyncHandler(async (req: Request, res: Response) => {
    await Notification.updateMany(await visibleTo(req), { $addToSet: { readBy: req.user!.id } });
    res.json({ success: true });
  }),
);

// Messages from the store to its customers, shown in the app under Notifications
router.get(
  '/broadcasts',
  requireStaff,
  authorize(PERMISSIONS.NOTIFICATIONS_SEND),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const filter = { audience: 'customers' as const };
    const [docs, total] = await Promise.all([
      Notification.find(filter)
        .populate('sentBy', 'name')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Notification.countDocuments(filter),
    ]);
    const items = docs.map((doc) => ({
      _id: doc._id,
      title: doc.title,
      body: doc.body,
      segment: doc.segment,
      sentBy: doc.sentBy,
      recipientCount: doc.recipients.length || null,
      readCount: doc.readBy.length,
      createdAt: doc.createdAt,
    }));
    res.json({ success: true, data: { items, pagination: paginationMeta(page, limit, total) } });
  }),
);

router.post(
  '/broadcasts',
  authorize(PERMISSIONS.NOTIFICATIONS_SEND),
  validate({ body: broadcastSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { title, body, segment } = req.body as z.infer<typeof broadcastSchema>;
    const { label, recipients, count } = await resolveSegment(segment);
    // An empty recipient list means everyone, so an empty segment must never be saved.
    if (count === 0) throw ApiError.badRequest('No customers match this audience');

    const doc = await Notification.create({
      type: 'message',
      title,
      body,
      audience: 'customers',
      recipients,
      segment: label,
      sentBy: req.user!.id,
    });
    recordAudit({
      actorId: req.user!.id,
      action: 'notification.sent',
      resource: 'notification',
      resourceId: doc._id.toString(),
      summary: `Sent "${title}" to ${label} (${count})`,
      ip: req.ip,
    });
    res.status(201).json({ success: true, data: { _id: doc._id, recipientCount: count } });
  }),
);

router.delete(
  '/broadcasts/:id',
  authorize(PERMISSIONS.NOTIFICATIONS_SEND),
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const doc = await Notification.findOneAndDelete({ _id: req.params.id, audience: 'customers' });
    if (!doc) {
      throw ApiError.notFound('Message not found');
    }
    recordAudit({
      actorId: req.user!.id,
      action: 'notification.withdrawn',
      resource: 'notification',
      resourceId: doc._id.toString(),
      summary: `Withdrew the message "${doc.title}"`,
      ip: req.ip,
    });
    res.json({ success: true, message: 'Message withdrawn' });
  }),
);

export const notificationRoutes = router;
