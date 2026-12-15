import mongoose, { Document, Schema, Types } from 'mongoose';

export interface IProductVariant {
  sku: string;
  title: string;
  options: Record<string, string>;
  price: number;
  compareAtPrice?: number;
  costPrice?: number;
  stockQty: number;
  lowStockThreshold: number;
  barcode?: string;
  imageUrl?: string;
  isActive: boolean;
}

export interface IProduct extends Document {
  title: string;
  slug: string;
  description?: string;
  categories: Types.ObjectId[];
  tags: string[];
  images: string[];
  hasVariants: boolean;
  variants: IProductVariant[];
  status: 'draft' | 'active' | 'archived';
  seo: {
    metaTitle?: string;
    metaDescription?: string;
  };
  createdAt: Date;
  updatedAt: Date;
}

const variantSchema = new Schema<IProductVariant>(
  {
    sku: { type: String, required: true, trim: true, uppercase: true },
    title: { type: String, required: true, trim: true, default: 'Default' },
    options: { type: Map, of: String, default: {} },
    price: { type: Number, required: true, min: 0 },
    compareAtPrice: { type: Number, min: 0 },
    costPrice: { type: Number, min: 0 },
    stockQty: { type: Number, required: true, min: 0, default: 0 },
    lowStockThreshold: { type: Number, required: true, min: 0, default: 5 },
    barcode: { type: String, trim: true },
    imageUrl: { type: String, trim: true },
    isActive: { type: Boolean, default: true },
  },
  { _id: false },
);

const productSchema = new Schema<IProduct>(
  {
    title: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    description: { type: String, trim: true },
    categories: [{ type: Schema.Types.ObjectId, ref: 'Category' }],
    tags: { type: [String], default: [] },
    images: { type: [String], default: [] },
    hasVariants: { type: Boolean, default: false },
    variants: {
      type: [variantSchema],
      validate: {
        validator: (v: IProductVariant[]) => Array.isArray(v) && v.length > 0,
        message: 'Product must have at least one variant',
      },
    },
    status: { type: String, enum: ['draft', 'active', 'archived'], default: 'draft', index: true },
    seo: {
      metaTitle: { type: String, trim: true },
      metaDescription: { type: String, trim: true },
    },
  },
  { timestamps: true },
);

productSchema.index({ title: 'text', tags: 'text' });
// The storefront lists active products newest first, overall and per category.
productSchema.index({ status: 1, createdAt: -1 });
productSchema.index({ status: 1, categories: 1, createdAt: -1 });
productSchema.index({ 'variants.sku': 1 });
productSchema.index({ 'variants.barcode': 1 });

export const Product = mongoose.model<IProduct>('Product', productSchema);
