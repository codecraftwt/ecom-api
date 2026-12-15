import mongoose, { Document, Schema, Types } from 'mongoose';

export const NOTIFICATION_TYPES = [
  'order.created',
  'order.refunded',
  'stock.low',
  'review.created',
  'support.created',
  'support.message',
  'support.reply',
  'message',
  'system',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface INotification extends Document {
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  /** Records from before this field existed have none, and are all for staff. */
  audience: 'staff' | 'customers';
  /** Customers it was sent to. Empty means every customer. */
  recipients: Types.ObjectId[];
  segment?: string;
  sentBy?: Types.ObjectId;
  readBy: Types.ObjectId[];
  createdAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    type: { type: String, enum: NOTIFICATION_TYPES, required: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    data: { type: Schema.Types.Mixed },
    audience: { type: String, enum: ['staff', 'customers'], default: 'staff' },
    recipients: [{ type: Schema.Types.ObjectId, ref: 'Customer' }],
    segment: { type: String },
    sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
    readBy: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

notificationSchema.index({ audience: 1, createdAt: -1 });

export const Notification = mongoose.model<INotification>('Notification', notificationSchema);
