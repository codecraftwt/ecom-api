import mongoose, { Document, Schema } from 'mongoose';

export interface IStoreConfig extends Document {
  name: string;
  tagline?: string;
  supportEmail?: string;
  supportPhone?: string;
  currency: string;
  currencySymbol: string;
  timezone: string;
  locale: string;
  featureFlags: {
    reviews: boolean;
    coupons: boolean;
    inventoryAlerts: boolean;
    codEnabled: boolean;
    razorpayEnabled: boolean;
  };
  paymentConfig: {
    razorpayKeyId?: string;
  };
  taxConfig: {
    enabled: boolean;
    ratePercent: number;
    pricesIncludeTax: boolean;
  };
  shippingConfig: {
    flatFee: number;
    /** Orders from this amount ship free. 0 means the fee always applies. */
    freeAbove: number;
  };
  createdAt: Date;
  updatedAt: Date;
}

const storeConfigSchema = new Schema<IStoreConfig>(
  {
    name: { type: String, required: true, trim: true, default: 'My E-Commerce Store' },
    tagline: { type: String, trim: true },
    supportEmail: { type: String, trim: true },
    supportPhone: { type: String, trim: true },
    currency: { type: String, required: true, default: 'INR', uppercase: true },
    currencySymbol: { type: String, required: true, default: '₹' },
    timezone: { type: String, required: true, default: 'Asia/Kolkata' },
    locale: { type: String, required: true, default: 'en-IN' },
    featureFlags: {
      reviews: { type: Boolean, default: true },
      coupons: { type: Boolean, default: true },
      inventoryAlerts: { type: Boolean, default: true },
      codEnabled: { type: Boolean, default: true },
      razorpayEnabled: { type: Boolean, default: true },
    },
    paymentConfig: {
      razorpayKeyId: { type: String, trim: true, default: '' },
    },
    taxConfig: {
      enabled: { type: Boolean, default: false },
      ratePercent: { type: Number, default: 0, min: 0, max: 100 },
      pricesIncludeTax: { type: Boolean, default: false },
    },
    shippingConfig: {
      flatFee: { type: Number, default: 0, min: 0 },
      freeAbove: { type: Number, default: 0, min: 0 },
    },
  },
  { timestamps: true },
);

export const StoreConfig = mongoose.model<IStoreConfig>('StoreConfig', storeConfigSchema);
