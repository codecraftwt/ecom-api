import mongoose, { Document, Schema, Types } from 'mongoose';

export const REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export interface IReview extends Document {
  product: Types.ObjectId;
  customer: Types.ObjectId;
  rating: number;
  title?: string;
  body?: string;
  status: ReviewStatus;
  reply?: string;
  repliedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const reviewSchema = new Schema<IReview>(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    title: { type: String, trim: true },
    body: { type: String, trim: true },
    status: { type: String, enum: REVIEW_STATUSES, default: 'pending', index: true },
    reply: { type: String, trim: true },
    repliedAt: { type: Date },
  },
  { timestamps: true },
);

reviewSchema.index({ product: 1, customer: 1 }, { unique: true });

export const Review = mongoose.model<IReview>('Review', reviewSchema);
