import mongoose, { Document, Schema, Types } from 'mongoose';

export type OrderStatus =
  | 'pending'
  | 'confirmed'
  | 'processing'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'refunded';

export type PaymentMethod = 'cod' | 'razorpay';
export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'refunded' | 'partially_refunded';

export interface IOrderItem {
  product: Types.ObjectId;
  sku: string;
  title: string;
  variantTitle: string;
  price: number;
  quantity: number;
  subtotal: number;
  imageUrl?: string;
}

export interface IOrderTimelineEntry {
  status: OrderStatus;
  note?: string;
  actor?: Types.ObjectId;
  createdAt: Date;
}

export interface IOrder extends Document {
  orderNumber: string;
  customer: Types.ObjectId;
  items: IOrderItem[];
  pricing: {
    subtotal: number;
    discountTotal: number;
    taxTotal: number;
    shippingTotal: number;
    grandTotal: number;
  };
  couponCode?: string;
  channel?: 'app' | 'admin';
  shippingAddress: {
    name: string;
    phone?: string;
    line1: string;
    line2?: string;
    city: string;
    state: string;
    postalCode: string;
    country: string;
  };
  payment: {
    method: PaymentMethod;
    status: PaymentStatus;
    transactionId?: string;
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    razorpaySignature?: string;
    failureReason?: string;
    refundedAmount: number;
    paidAt?: Date;
  };
  fulfillment: {
    carrier?: string;
    trackingNumber?: string;
    shippedAt?: Date;
    deliveredAt?: Date;
  };
  status: OrderStatus;
  timeline: IOrderTimelineEntry[];
  internalNotes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const orderItemSchema = new Schema<IOrderItem>(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    sku: { type: String, required: true, uppercase: true },
    title: { type: String, required: true },
    variantTitle: { type: String, required: true },
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1 },
    subtotal: { type: Number, required: true, min: 0 },
    imageUrl: { type: String },
  },
  { _id: false },
);

const timelineSchema = new Schema<IOrderTimelineEntry>(
  {
    status: {
      type: String,
      enum: ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded'],
      required: true,
    },
    note: { type: String },
    actor: { type: Schema.Types.ObjectId, ref: 'User' },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const orderSchema = new Schema<IOrder>(
  {
    orderNumber: { type: String, required: true, unique: true, index: true },
    customer: { type: Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    items: { type: [orderItemSchema], required: true },
    pricing: {
      subtotal: { type: Number, required: true, min: 0 },
      discountTotal: { type: Number, default: 0, min: 0 },
      taxTotal: { type: Number, default: 0, min: 0 },
      shippingTotal: { type: Number, default: 0, min: 0 },
      grandTotal: { type: Number, required: true, min: 0 },
    },
    couponCode: { type: String, index: true },
    channel: { type: String, enum: ['app', 'admin'] },
    shippingAddress: {
      name: { type: String, required: true },
      phone: { type: String },
      line1: { type: String, required: true },
      line2: { type: String },
      city: { type: String, required: true },
      state: { type: String, required: true },
      postalCode: { type: String, required: true },
      country: { type: String, required: true },
    },
    payment: {
      method: { type: String, enum: ['cod', 'razorpay'], default: 'cod' },
      status: {
        type: String,
        enum: ['pending', 'paid', 'failed', 'refunded', 'partially_refunded'],
        default: 'pending',
      },
      transactionId: { type: String },
      razorpayOrderId: { type: String, index: true },
      razorpayPaymentId: { type: String, index: true },
      razorpaySignature: { type: String },
      failureReason: { type: String },
      refundedAmount: { type: Number, default: 0, min: 0 },
      paidAt: { type: Date },
    },
    fulfillment: {
      carrier: { type: String },
      trackingNumber: { type: String },
      shippedAt: { type: Date },
      deliveredAt: { type: Date },
    },
    status: {
      type: String,
      enum: ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded'],
      default: 'pending',
      index: true,
    },
    timeline: { type: [timelineSchema], default: [] },
    internalNotes: { type: String },
  },
  { timestamps: true },
);

orderSchema.index({ createdAt: -1 });
// A shopper's own order history, newest first.
orderSchema.index({ customer: 1, createdAt: -1 });

export const Order = mongoose.model<IOrder>('Order', orderSchema);
