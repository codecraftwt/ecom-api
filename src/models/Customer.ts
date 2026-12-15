import mongoose, { Document, Schema, Types } from 'mongoose';

export interface ICustomerAddress {
  id: string;
  label: string;
  name: string;
  phone?: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  isDefault: boolean;
}

export const CUSTOMER_GENDERS = ['female', 'male', 'other', 'unspecified'] as const;
export type CustomerGender = (typeof CUSTOMER_GENDERS)[number];

export interface ICustomer extends Document {
  name: string;
  email: string;
  phone?: string;
  dateOfBirth?: Date;
  gender?: CustomerGender;
  addresses: ICustomerAddress[];
  wishlist: Types.ObjectId[];
  tags: string[];
  notes?: string;
  isActive: boolean;
  stats: {
    ordersCount: number;
    totalSpent: number;
    lastOrderAt?: Date;
  };
  createdAt: Date;
  updatedAt: Date;
}

const addressSchema = new Schema<ICustomerAddress>(
  {
    id: { type: String, required: true },
    label: { type: String, default: 'Home', trim: true },
    name: { type: String, default: '', trim: true },
    phone: { type: String, trim: true },
    line1: { type: String, required: true, trim: true },
    line2: { type: String, trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    postalCode: { type: String, required: true, trim: true },
    country: { type: String, required: true, trim: true },
    isDefault: { type: Boolean, default: false },
  },
  { _id: false },
);

const customerSchema = new Schema<ICustomer>(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, trim: true },
    dateOfBirth: { type: Date },
    gender: { type: String, enum: CUSTOMER_GENDERS },
    addresses: { type: [addressSchema], default: [] },
    wishlist: [{ type: Schema.Types.ObjectId, ref: 'Product' }],
    tags: { type: [String], default: [] },
    notes: { type: String, trim: true },
    isActive: { type: Boolean, default: true },
    stats: {
      ordersCount: { type: Number, default: 0 },
      totalSpent: { type: Number, default: 0 },
      lastOrderAt: { type: Date },
    },
  },
  { timestamps: true },
);

customerSchema.index({ name: 'text', email: 'text', phone: 'text' });

export const Customer = mongoose.model<ICustomer>('Customer', customerSchema);
