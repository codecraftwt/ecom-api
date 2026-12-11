import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { AuditLog } from '../../models/AuditLog.js';
import { User } from '../../models/User.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendCsv } from '../../utils/csv.js';
import {
  EXPORT_LIMIT,
  getDateFilter,
  getPagination,
  paginationMeta,
  queryObjectId,
  queryString,
  searchRegex,
} from '../../utils/query.js';

const router = Router();

async function buildAuditFilter(req: Request): Promise<Record<string, unknown>> {
  const filter: Record<string, unknown> = {};
  const resource = queryString(req, 'resource');
  if (resource) filter.resource = resource;
  const resourceId = queryString(req, 'resourceId');
  if (resourceId) filter.resourceId = resourceId;
  const actor = queryObjectId(req, 'actorId');
  if (actor) filter.actor = actor;
  const q = queryString(req, 'q');
  if (q) {
    const regex = searchRegex(q);
    filter.$or = [{ summary: regex }, { action: regex }, { ip: regex }];
  }
  const createdAt = await getDateFilter(req);
  if (createdAt) filter.createdAt = createdAt;
  return filter;
}

router.use(authenticate);

router.get(
  '/',
  authorize(PERMISSIONS.AUDIT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req, 30);
    const filter = await buildAuditFilter(req);

    const [items, total] = await Promise.all([
      AuditLog.find(filter)
        .populate('actor', 'name email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      AuditLog.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: { items, pagination: paginationMeta(page, limit, total) },
    });
  }),
);

// The values that actually occur, for the filter menus
router.get(
  '/facets',
  authorize(PERMISSIONS.AUDIT_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    const [resources, actorIds] = await Promise.all([
      AuditLog.distinct('resource'),
      AuditLog.distinct('actor'),
    ]);
    const actors = await User.find({ _id: { $in: actorIds } })
      .select('name email')
      .sort({ name: 1 });
    res.json({ success: true, data: { resources: resources.sort(), actors } });
  }),
);

router.get(
  '/export',
  authorize(PERMISSIONS.AUDIT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const logs = await AuditLog.find(await buildAuditFilter(req))
      .populate<{ actor: { name: string; email: string } | null }>('actor', 'name email')
      .sort({ createdAt: -1 })
      .limit(EXPORT_LIMIT)
      .lean();
    sendCsv(
      res,
      'audit-log',
      [
        { label: 'Date', value: (l) => l.createdAt },
        { label: 'Who', value: (l) => l.actor?.name },
        { label: 'Email', value: (l) => l.actor?.email },
        { label: 'Action', value: (l) => l.action },
        { label: 'Summary', value: (l) => l.summary },
        { label: 'IP address', value: (l) => l.ip },
      ],
      logs,
    );
  }),
);

export const auditRoutes = router;
