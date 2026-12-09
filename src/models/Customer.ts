import mongoose, { Document, Schema } from 'mongoose';

export interface ICustomerAddress {
  label: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  isDefault: boolean;
}

export interface ICustomer extends Document {
  name: string;
  email: string;
  phone?: string;
  addresses: ICustomerAddress[];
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
    label: { type: String, default: 'Home', trim: true },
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
    addresses: { type: [addressSchema], default: [] },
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
