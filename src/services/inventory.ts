import { InventoryLog, InventoryReason } from '../models/InventoryLog.js';
import { Product } from '../models/Product.js';
import { StoreConfig } from '../models/StoreConfig.js';
import { ApiError } from '../utils/ApiError.js';
import { notifyStaff } from './notify.js';

export interface StockChange {
  productId: string;
  sku: string;
  delta: number;
  previousQty: number;
  newQty: number;
}

/**
 * Moves stock in a single database operation that refuses to go below zero, so two orders
 * arriving together can't both take the last item.
 */
async function applyDelta(productId: string, sku: string, delta: number): Promise<StockChange> {
  const product = await Product.findOneAndUpdate(
    {
      _id: productId,
      variants: { $elemMatch: { sku, ...(delta < 0 ? { stockQty: { $gte: -delta } } : {}) } },
    },
    { $inc: { 'variants.$.stockQty': delta } },
    { returnDocument: 'after' },
  );
  const variant = product?.variants.find((v) => v.sku === sku);
  if (!product || !variant) {
    const current = await Product.findOne({ _id: productId, 'variants.sku': sku });
    const available = current?.variants.find((v) => v.sku === sku)?.stockQty;
    if (available === undefined) throw ApiError.notFound(`SKU "${sku}" no longer exists`);
    throw ApiError.badRequest(
      `Insufficient stock for ${sku}: available ${available}, requested ${-delta}`,
    );
  }
  if (
    delta < 0 &&
    variant.stockQty <= variant.lowStockThreshold &&
    variant.stockQty - delta > variant.lowStockThreshold
  ) {
    void alertLowStock(productId, product.title, sku, variant.stockQty).catch((err) => {
      console.error('Failed to send low stock alert:', err);
    });
  }
  return {
    productId,
    sku,
    delta,
    previousQty: variant.stockQty - delta,
    newQty: variant.stockQty,
  };
}

async function alertLowStock(productId: string, title: string, sku: string, left: number) {
  const store = await StoreConfig.findOne().select('featureFlags').lean();
  if (store && !store.featureFlags.inventoryAlerts) return;
  notifyStaff({
    type: 'stock.low',
    title: left === 0 ? `${title} is out of stock` : `${title} is running low`,
    body: `${sku}: ${left} left`,
    data: { productId, sku },
  });
}

export async function logStockChanges(
  changes: StockChange[],
  details: { reason: InventoryReason; note?: string; actorId: string },
): Promise<void> {
  if (changes.length === 0) return;
  await InventoryLog.insertMany(
    changes.map((change) => ({
      product: change.productId,
      sku: change.sku,
      delta: change.delta,
      previousQty: change.previousQty,
      newQty: change.newQty,
      reason: details.reason,
      note: details.note,
      actor: details.actorId,
    })),
  );
}

/** Takes stock for every line, or for none of them. */
export async function takeStock(
  lines: Array<{ productId: string; sku: string; quantity: number }>,
): Promise<StockChange[]> {
  const taken: StockChange[] = [];
  try {
    for (const line of lines) {
      taken.push(await applyDelta(line.productId, line.sku, -line.quantity));
    }
  } catch (err) {
    await undoStock(taken);
    throw err;
  }
  return taken;
}

export async function undoStock(changes: StockChange[]): Promise<void> {
  for (const change of changes) {
    await applyDelta(change.productId, change.sku, -change.delta).catch((err) => {
      console.error(`Failed to restore stock for ${change.sku}:`, err);
    });
  }
}

export async function adjustStock(params: {
  productId: string;
  sku: string;
  delta: number;
  reason: InventoryReason;
  note?: string;
  actorId: string;
}): Promise<StockChange> {
  const change = await applyDelta(params.productId, params.sku, params.delta);
  await logStockChanges([change], params);
  return change;
}

/** Puts an order's items back. Products deleted since then have no stock to return to. */
export async function restockItems(
  items: Array<{ product: { toString(): string }; sku: string; quantity: number }>,
  note: string,
  actorId: string,
): Promise<void> {
  const changes: StockChange[] = [];
  for (const item of items) {
    try {
      changes.push(await applyDelta(item.product.toString(), item.sku, item.quantity));
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
  }
  await logStockChanges(changes, { reason: 'returned', note, actorId });
}
