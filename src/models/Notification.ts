import mongoose, { Document, Schema, Types } from 'mongoose';

export type NotificationType = 'order.created' | 'order.refunded' | 'stock.low' | 'system';

export interface INotification extends Document {
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  readBy: Types.ObjectId[];
  createdAt: Date;
}

const notificationSchema = new Schema<INotification>(
  {
    type: {
      type: String,
      enum: ['order.created', 'order.refunded', 'stock.low', 'system'],
      required: true,
    },
    title: { type: String, required: true },
    body: { type: String, required: true },
    data: { type: Schema.Types.Mixed },
    readBy: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const Notification = mongoose.model<INotification>('Notification', notificationSchema);
