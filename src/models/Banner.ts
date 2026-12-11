import mongoose, { Document, Schema } from 'mongoose';

export const BANNER_LINK_TYPES = ['none', 'product', 'category', 'offers', 'search'] as const;
export const BANNER_COLORS = ['violet', 'teal', 'orange', 'blue'] as const;

export interface IBanner extends Document {
  title: string;
  subtitle?: string;
  ctaLabel: string;
  imageUrl?: string;
  color: (typeof BANNER_COLORS)[number];
  linkType: (typeof BANNER_LINK_TYPES)[number];
  /** A product ID, a category ID or a search phrase, depending on linkType. */
  linkValue?: string;
  sortOrder: number;
  isActive: boolean;
  startsAt?: Date;
  endsAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const bannerSchema = new Schema<IBanner>(
  {
    title: { type: String, required: true, trim: true },
    subtitle: { type: String, trim: true },
    ctaLabel: { type: String, default: 'Shop now', trim: true },
    imageUrl: { type: String, trim: true },
    color: { type: String, enum: BANNER_COLORS, default: 'violet' },
    linkType: { type: String, enum: BANNER_LINK_TYPES, default: 'none' },
    linkValue: { type: String, trim: true },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true, index: true },
    startsAt: { type: Date },
    endsAt: { type: Date },
  },
  { timestamps: true },
);

export const Banner = mongoose.model<IBanner>('Banner', bannerSchema);
