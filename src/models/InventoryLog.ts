import mongoose, { Document, Schema, Types } from 'mongoose';

export type InventoryReason = 'restock' | 'sale' | 'damaged' | 'returned' | 'adjustment';

export interface IInventoryLog extends Document {
  product: Types.ObjectId;
  sku: string;
  delta: number;
  previousQty: number;
  newQty: number;
  reason: InventoryReason;
  note?: string;
  actor: Types.ObjectId;
  createdAt: Date;
}

const inventoryLogSchema = new Schema<IInventoryLog>(
  {
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    sku: { type: String, required: true, uppercase: true, trim: true },
    delta: { type: Number, required: true },
    previousQty: { type: Number, required: true },
    newQty: { type: Number, required: true },
    reason: {
      type: String,
      enum: ['restock', 'sale', 'damaged', 'returned', 'adjustment'],
      required: true,
    },
    note: { type: String, trim: true },
    actor: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

inventoryLogSchema.index({ createdAt: -1 });

export const InventoryLog = mongoose.model<IInventoryLog>('InventoryLog', inventoryLogSchema);
