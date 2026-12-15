import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Order } from '../../models/Order.js';
import { SupportTicket } from '../../models/SupportTicket.js';
import { ensureCustomerProfile } from '../../services/accounts.js';
import { notifyStaff } from '../../services/notify.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { idParamSchema } from '../../utils/schemas.js';
import { createTicketSchema, customerReplySchema } from './support.schema.js';
import {
  announceTicketChange,
  applyStatus,
  createWithTicketNumber,
  serializeForCustomer,
} from './support.service.js';

/** Keeps one account from flooding the support queue. */
const MAX_OPEN_REQUESTS = 10;
const MAX_NEW_PER_HOUR = 5;

const router = Router();

router.use(authenticate, authorize(PERMISSIONS.STOREFRONT_READ));

function currentCustomer(req: Request) {
  return ensureCustomerProfile(req.user!.id, req.user!.name, req.user!.email);
}

async function findOwnTicket(req: Request) {
  const customer = await currentCustomer(req);
  const ticket = await SupportTicket.findOne({ _id: req.params.id, customer: customer._id });
  if (!ticket) throw ApiError.notFound('Support request not found');
  return { customer, ticket };
}

/** The shopper's own requests, newest activity first. */
router.get(
  '/tickets',
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await currentCustomer(req);
    const tickets = await SupportTicket.find({ customer: customer._id })
      .sort({ lastMessageAt: -1 })
      .limit(100);
    const items = tickets.map((t) => {
      const { messages: _messages, ...summary } = serializeForCustomer(t);
      return summary;
    });
    res.json({
      success: true,
      data: { items, unreadCount: items.filter((t) => t.unread).length },
    });
  }),
);

router.post(
  '/tickets',
  validate({ body: createTicketSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { subject, category, orderId, message } = req.body as z.infer<typeof createTicketSchema>;
    const customer = await currentCustomer(req);

    const [openCount, recentCount] = await Promise.all([
      SupportTicket.countDocuments({
        customer: customer._id,
        status: { $nin: ['resolved', 'closed'] },
      }),
      SupportTicket.countDocuments({
        customer: customer._id,
        createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
      }),
    ]);
    if (openCount >= MAX_OPEN_REQUESTS) {
      throw ApiError.badRequest(
        'You have several requests open already. Reply on one of them and we will pick it up.',
      );
    }
    if (recentCount >= MAX_NEW_PER_HOUR) {
      throw ApiError.badRequest('You have sent a lot of requests recently. Try again in a while.');
    }

    let order;
    if (orderId) {
      order = await Order.findOne({ _id: orderId, customer: customer._id }).select('orderNumber');
      if (!order) throw ApiError.badRequest('That order is not on your account');
    }

    const ticket = await createWithTicketNumber({
      customer: customer._id,
      user: req.user!.id,
      subject,
      category,
      order: order?._id,
      orderNumber: order?.orderNumber,
      status: 'open',
      staffUnread: true,
      customerUnread: false,
      lastMessageAt: new Date(),
      messages: [
        { author: 'customer', authorName: customer.name, authorUser: req.user!.id, body: message },
      ],
    });

    notifyStaff({
      type: 'support.created',
      title: `New support request ${ticket.ticketNumber}`,
      body: `${customer.name}: ${subject}`,
      data: { ticketId: ticket._id.toString(), ticketNumber: ticket.ticketNumber },
    });
    announceTicketChange(ticket);
    res.status(201).json({ success: true, data: serializeForCustomer(ticket) });
  }),
);

/** Opening the conversation counts as reading the store's replies. */
router.get(
  '/tickets/:id',
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { ticket } = await findOwnTicket(req);
    if (ticket.customerUnread) {
      ticket.customerUnread = false;
      await ticket.save();
    }
    res.json({ success: true, data: serializeForCustomer(ticket) });
  }),
);

router.post(
  '/tickets/:id/messages',
  validate({ params: idParamSchema, body: customerReplySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { customer, ticket } = await findOwnTicket(req);
    if (ticket.status === 'closed') {
      throw ApiError.conflict('This request is closed. Start a new one and we will help.');
    }
    ticket.messages.push({
      author: 'customer',
      authorName: customer.name,
      authorUser: req.user!.id,
      body: req.body.body,
    });
    // Any reply from the customer puts it back in the store's queue.
    applyStatus(ticket, 'open');
    ticket.lastMessageAt = new Date();
    ticket.staffUnread = true;
    ticket.customerUnread = false;
    await ticket.save();

    notifyStaff({
      type: 'support.message',
      title: `${customer.name} replied on ${ticket.ticketNumber}`,
      body: req.body.body.length > 140 ? `${req.body.body.slice(0, 137)}...` : req.body.body,
      data: { ticketId: ticket._id.toString(), ticketNumber: ticket.ticketNumber },
    });
    announceTicketChange(ticket);
    res.status(201).json({ success: true, data: serializeForCustomer(ticket) });
  }),
);

/** The customer says it is sorted. */
router.post(
  '/tickets/:id/resolve',
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { ticket } = await findOwnTicket(req);
    if (ticket.status === 'closed' || ticket.status === 'resolved') {
      res.json({ success: true, data: serializeForCustomer(ticket) });
      return;
    }
    applyStatus(ticket, 'resolved');
    await ticket.save();
    announceTicketChange(ticket);
    res.json({ success: true, data: serializeForCustomer(ticket) });
  }),
);

export const supportRoutes = router;
