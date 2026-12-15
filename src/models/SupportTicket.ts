import mongoose, { Document, Schema, Types } from 'mongoose';

/**
 * open: waiting for the store (new, or the customer wrote back)
 * in_progress: someone at the store is working on it
 * awaiting_customer: the store answered and waits for the customer
 * resolved: sorted; a reply from the customer opens it again
 * closed: finished for good; the customer starts a new request instead
 */
export const TICKET_STATUSES = [
  'open',
  'in_progress',
  'awaiting_customer',
  'resolved',
  'closed',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** The ball is in the store's court. */
export const ACTIVE_FOR_STAFF: TicketStatus[] = ['open', 'in_progress'];

export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

export const TICKET_CATEGORIES = [
  'order',
  'delivery',
  'payment',
  'return',
  'product',
  'account',
  'other',
] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export interface ITicketMessage {
  _id: Types.ObjectId;
  author: 'customer' | 'staff';
  authorName: string;
  authorUser?: Types.ObjectId;
  body: string;
  /** A note between staff. Never sent to the customer. */
  internal: boolean;
  createdAt: Date;
}

export interface ISupportTicket extends Document {
  ticketNumber: string;
  customer: Types.ObjectId;
  user: Types.ObjectId;
  subject: string;
  category: TicketCategory;
  order?: Types.ObjectId;
  orderNumber?: string;
  status: TicketStatus;
  priority: TicketPriority;
  assignedTo?: Types.ObjectId;
  messages: Types.DocumentArray<ITicketMessage & Document>;
  lastMessageAt: Date;
  /** A store reply the customer has not opened yet. */
  customerUnread: boolean;
  /** A customer message no one at the store has opened yet. */
  staffUnread: boolean;
  resolvedAt?: Date;
  closedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const messageSchema = new Schema<ITicketMessage>(
  {
    author: { type: String, enum: ['customer', 'staff'], required: true },
    authorName: { type: String, required: true, trim: true },
    authorUser: { type: Schema.Types.ObjectId, ref: 'User' },
    body: { type: String, required: true, trim: true },
    internal: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

const supportTicketSchema = new Schema<ISupportTicket>(
  {
    ticketNumber: { type: String, required: true, unique: true },
    customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    subject: { type: String, required: true, trim: true },
    category: { type: String, enum: TICKET_CATEGORIES, default: 'other' },
    order: { type: Schema.Types.ObjectId, ref: 'Order' },
    orderNumber: { type: String },
    status: { type: String, enum: TICKET_STATUSES, default: 'open', index: true },
    priority: { type: String, enum: TICKET_PRIORITIES, default: 'normal' },
    assignedTo: { type: Schema.Types.ObjectId, ref: 'User' },
    messages: { type: [messageSchema], default: [] },
    lastMessageAt: { type: Date, default: Date.now },
    customerUnread: { type: Boolean, default: false },
    staffUnread: { type: Boolean, default: true },
    resolvedAt: { type: Date },
    closedAt: { type: Date },
  },
  { timestamps: true },
);

supportTicketSchema.index({ status: 1, lastMessageAt: -1 });

export const SupportTicket = mongoose.model<ISupportTicket>('SupportTicket', supportTicketSchema);
