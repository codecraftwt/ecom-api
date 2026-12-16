import { emitAdminEvent } from '../../config/socket.js';
import { Notification } from '../../models/Notification.js';
import { Role } from '../../models/Role.js';
import { ISupportTicket, SupportTicket } from '../../models/SupportTicket.js';
import { User } from '../../models/User.js';
import { PERMISSIONS } from '../../constants/permissions.js';

export async function createWithTicketNumber(
  fields: Record<string, unknown>,
): Promise<ISupportTicket> {
  const count = await SupportTicket.countDocuments();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await SupportTicket.create({ ...fields, ticketNumber: `TKT-${1001 + count + attempt}` });
    } catch (err) {
      // Another request can take the number between counting and saving.
      const isDuplicate = (err as { code?: number }).code === 11000;
      if (!isDuplicate || attempt >= 50) throw err;
    }
  }
}

/** What the customer may see: no internal notes, and staff by first name only. */
export function serializeForCustomer(ticket: ISupportTicket) {
  const messages = ticket.messages
    .filter((m) => !m.internal)
    .map((m) => ({
      _id: m._id,
      author: m.author,
      authorName: m.author === 'staff' ? m.authorName.trim().split(/\s+/)[0] : m.authorName,
      body: m.body,
      createdAt: m.createdAt,
    }));
  return {
    _id: ticket._id,
    ticketNumber: ticket.ticketNumber,
    subject: ticket.subject,
    category: ticket.category,
    orderId: ticket.order,
    orderNumber: ticket.orderNumber,
    status: ticket.status,
    unread: ticket.customerUnread,
    lastMessage: messages[messages.length - 1] ?? null,
    messages,
    lastMessageAt: ticket.lastMessageAt,
    resolvedAt: ticket.resolvedAt,
    closedAt: ticket.closedAt,
    createdAt: ticket.createdAt,
  };
}

/** Sets the status and the dates that go with it. */
export function applyStatus(ticket: ISupportTicket, status: ISupportTicket['status']): void {
  if (ticket.status === status) return;
  ticket.status = status;
  if (status === 'resolved') ticket.resolvedAt = new Date();
  if (status === 'closed') ticket.closedAt = new Date();
  if (status !== 'resolved' && status !== 'closed') {
    ticket.resolvedAt = undefined;
    ticket.closedAt = undefined;
  }
}

/** Shown under Notifications in the app. A failure here must never undo the reply. */
export function notifyCustomer(ticket: ISupportTicket, title: string, body: string): void {
  void Notification.create({
    type: 'support.reply',
    title,
    body: body.length > 160 ? `${body.slice(0, 157)}...` : body,
    data: { ticketId: ticket._id.toString(), ticketNumber: ticket.ticketNumber },
    audience: 'customers',
    recipients: [ticket.customer],
    segment: `Support ${ticket.ticketNumber}`,
  }).catch((err) => console.error('Failed to notify customer about support reply:', err));
}

/** Lets open admin screens refresh the list and the conversation. */
export function announceTicketChange(ticket: ISupportTicket): void {
  emitAdminEvent('support:updated', { ticketId: ticket._id.toString() }, 'support:read');
}

/** Staff who can answer requests, for the "assigned to" picker. */
export async function findAssignableStaff() {
  const roles = await Role.find({
    permissions: { $in: ['*', PERMISSIONS.SUPPORT_WRITE] },
  })
    .select('_id')
    .lean();
  return User.find({ role: { $in: roles.map((r) => r._id) }, isActive: true })
    .select('name email')
    .sort({ name: 1 })
    .lean();
}
