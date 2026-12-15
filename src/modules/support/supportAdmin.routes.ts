import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize, requireStaff } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Customer } from '../../models/Customer.js';
import {
  SupportTicket,
  TICKET_CATEGORIES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
} from '../../models/SupportTicket.js';
import { recordAudit } from '../../services/audit.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendCsv } from '../../utils/csv.js';
import {
  EXPORT_LIMIT,
  getDateFilter,
  getPagination,
  getSort,
  paginationMeta,
  queryBoolean,
  queryList,
  queryString,
  searchRegex,
} from '../../utils/query.js';
import { idParamSchema } from '../../utils/schemas.js';
import { staffReplySchema, updateTicketSchema } from './support.schema.js';
import {
  announceTicketChange,
  applyStatus,
  findAssignableStaff,
  notifyCustomer,
} from './support.service.js';

const router = Router();

/** What the conversation screen shows beside the messages. */
const DETAIL_POPULATE = [
  { path: 'customer', select: 'name email phone stats createdAt' },
  { path: 'order', select: 'orderNumber status payment.status pricing.grandTotal createdAt' },
  { path: 'assignedTo', select: 'name email' },
];

const TICKET_SORTS = { lastMessageAt: 'lastMessageAt', createdAt: 'createdAt' };

const STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  in_progress: 'In progress',
  awaiting_customer: 'Waiting for you',
  resolved: 'Resolved',
  closed: 'Closed',
};

async function buildTicketFilter(req: Request): Promise<Record<string, unknown>> {
  const filter: Record<string, unknown> = {};
  const statuses = queryList(req, 'status', TICKET_STATUSES);
  if (statuses.length) filter.status = { $in: statuses };
  const priorities = queryList(req, 'priority', TICKET_PRIORITIES);
  if (priorities.length) filter.priority = { $in: priorities };
  const categories = queryList(req, 'category', TICKET_CATEGORIES);
  if (categories.length) filter.category = { $in: categories };
  if (queryBoolean(req, 'unread')) filter.staffUnread = true;

  const assigned = queryString(req, 'assigned');
  if (assigned === 'me') filter.assignedTo = req.user!.id;
  else if (assigned === 'none') filter.assignedTo = { $exists: false };

  const customerId = queryString(req, 'customerId');
  if (/^[0-9a-fA-F]{24}$/.test(customerId)) filter.customer = customerId;

  const createdAt = await getDateFilter(req);
  if (createdAt) filter.createdAt = createdAt;

  const q = queryString(req, 'q');
  if (q) {
    const regex = searchRegex(q);
    const customers = await Customer.find({ $or: [{ name: regex }, { email: regex }] })
      .select('_id')
      .limit(500)
      .lean();
    filter.$or = [
      { ticketNumber: regex },
      { subject: regex },
      { orderNumber: regex },
      { customer: { $in: customers.map((c) => c._id) } },
    ];
  }
  return filter;
}

router.use(authenticate, requireStaff);

router.get(
  '/',
  authorize(PERMISSIONS.SUPPORT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, skip } = getPagination(req);
    const filter = await buildTicketFilter(req);
    const { status: _status, ...withoutStatus } = filter;

    const [items, total, statusCounts] = await Promise.all([
      SupportTicket.find(filter)
        // The latest message is enough for a preview.
        .select({ messages: { $slice: -1 } })
        .populate('customer', 'name email')
        .populate('assignedTo', 'name')
        .sort(getSort(req, TICKET_SORTS, { lastMessageAt: -1 }))
        .skip(skip)
        .limit(limit),
      SupportTicket.countDocuments(filter),
      SupportTicket.aggregate<{ _id: string; count: number }>([
        { $match: withoutStatus },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);
    res.json({
      success: true,
      data: {
        items,
        pagination: paginationMeta(page, limit, total),
        statusCounts: Object.fromEntries(statusCounts.map((s) => [s._id, s.count])),
      },
    });
  }),
);

router.get(
  '/export',
  authorize(PERMISSIONS.SUPPORT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const tickets = await SupportTicket.find(await buildTicketFilter(req))
      .select({ messages: { $slice: 1 } })
      .populate<{ customer: { name: string; email: string } | null }>('customer', 'name email')
      .populate<{ assignedTo: { name: string } | null }>('assignedTo', 'name')
      .sort(getSort(req, TICKET_SORTS, { lastMessageAt: -1 }))
      .limit(EXPORT_LIMIT)
      .lean();
    sendCsv(
      res,
      'support-requests',
      [
        { label: 'Request', value: (t) => t.ticketNumber },
        { label: 'Created', value: (t) => t.createdAt },
        { label: 'Last activity', value: (t) => t.lastMessageAt },
        { label: 'Customer', value: (t) => t.customer?.name },
        { label: 'Email', value: (t) => t.customer?.email },
        { label: 'Subject', value: (t) => t.subject },
        { label: 'Topic', value: (t) => t.category },
        { label: 'Order', value: (t) => t.orderNumber },
        { label: 'Status', value: (t) => STATUS_LABEL[t.status] ?? t.status },
        { label: 'Priority', value: (t) => t.priority },
        { label: 'Assigned to', value: (t) => t.assignedTo?.name },
        { label: 'First message', value: (t) => t.messages[0]?.body },
      ],
      tickets,
    );
  }),
);

router.get(
  '/assignees',
  authorize(PERMISSIONS.SUPPORT_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await findAssignableStaff() });
  }),
);

/** Opening the request marks the customer's messages as seen. */
router.get(
  '/:id',
  authorize(PERMISSIONS.SUPPORT_READ),
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const ticket = await SupportTicket.findById(req.params.id);
    if (!ticket) throw ApiError.notFound('Support request not found');
    if (ticket.staffUnread) {
      ticket.staffUnread = false;
      await ticket.save();
      announceTicketChange(ticket);
    }
    await ticket.populate(DETAIL_POPULATE);
    res.json({ success: true, data: ticket });
  }),
);

router.post(
  '/:id/messages',
  authorize(PERMISSIONS.SUPPORT_WRITE),
  validate({ params: idParamSchema, body: staffReplySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { body, internal, status } = req.body as z.infer<typeof staffReplySchema>;
    const ticket = await SupportTicket.findById(req.params.id);
    if (!ticket) throw ApiError.notFound('Support request not found');
    if (!internal && ticket.status === 'closed' && (!status || status === 'closed')) {
      throw ApiError.conflict('This request is closed. Reopen it before replying to the customer.');
    }

    ticket.messages.push({
      author: 'staff',
      authorName: req.user!.name,
      authorUser: req.user!.id,
      body,
      internal,
    });
    if (!internal) {
      // After a reply the next move is the customer's, unless the reply also settles it.
      applyStatus(ticket, status ?? 'awaiting_customer');
      ticket.lastMessageAt = new Date();
      ticket.customerUnread = true;
      // Whoever answers first takes the request.
      if (!ticket.assignedTo) ticket.assignedTo = new Types.ObjectId(req.user!.id);
    } else if (status) {
      applyStatus(ticket, status);
    }
    ticket.staffUnread = false;
    await ticket.save();

    if (!internal) {
      notifyCustomer(ticket, `Reply on your request ${ticket.ticketNumber}`, body);
    }
    recordAudit({
      actorId: req.user!.id,
      action: internal ? 'support.note_added' : 'support.replied',
      resource: 'support',
      resourceId: ticket._id.toString(),
      summary: `${internal ? 'Added an internal note to' : 'Replied on'} ${ticket.ticketNumber}`,
      ip: req.ip,
    });
    announceTicketChange(ticket);

    await ticket.populate(DETAIL_POPULATE);
    res.status(201).json({ success: true, data: ticket });
  }),
);

router.patch(
  '/:id',
  authorize(PERMISSIONS.SUPPORT_WRITE),
  validate({ params: idParamSchema, body: updateTicketSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { status, priority, assignedTo } = req.body as z.infer<typeof updateTicketSchema>;
    const ticket = await SupportTicket.findById(req.params.id);
    if (!ticket) throw ApiError.notFound('Support request not found');

    const changes: string[] = [];
    if (status && status !== ticket.status) {
      changes.push(`status to ${STATUS_LABEL[status]}`);
      applyStatus(ticket, status);
      if (status === 'resolved' || status === 'closed') {
        notifyCustomer(
          ticket,
          `Your request ${ticket.ticketNumber} is ${status}`,
          status === 'resolved'
            ? 'We think this is sorted. Reply in the app if you still need help.'
            : 'This request is now closed. Start a new one any time from the Help center.',
        );
        ticket.customerUnread = true;
      }
    }
    if (priority && priority !== ticket.priority) {
      changes.push(`priority to ${priority}`);
      ticket.priority = priority;
    }
    if (assignedTo !== undefined) {
      if (assignedTo === null) {
        ticket.assignedTo = undefined;
        changes.push('unassigned it');
      } else {
        const staff = await findAssignableStaff();
        const person = staff.find((s) => s._id.toString() === assignedTo);
        if (!person) throw ApiError.badRequest('That person cannot answer support requests');
        ticket.assignedTo = person._id;
        changes.push(`assigned it to ${person.name}`);
      }
    }
    await ticket.save();

    if (changes.length > 0) {
      recordAudit({
        actorId: req.user!.id,
        action: 'support.updated',
        resource: 'support',
        resourceId: ticket._id.toString(),
        summary: `${ticket.ticketNumber}: changed ${changes.join(', ')}`,
        ip: req.ip,
      });
      announceTicketChange(ticket);
    }
    await ticket.populate(DETAIL_POPULATE);
    res.json({ success: true, data: ticket });
  }),
);

export const supportAdminRoutes = router;
