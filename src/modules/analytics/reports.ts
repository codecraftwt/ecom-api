import { PipelineStage } from 'mongoose';
import { Order } from '../../models/Order.js';
import { Product } from '../../models/Product.js';

export interface ReportColumn {
  key: string;
  label: string;
  type: 'text' | 'number' | 'money' | 'percent' | 'date';
  /** Adding the column up gives a meaningful total. */
  total?: boolean;
}

export interface ReportContext {
  range: { $gte: Date; $lt: Date };
  days: number;
  timezone: string;
  groupBy: 'day' | 'week' | 'month';
}

interface Report {
  columns: ReportColumn[];
  run: (ctx: ReportContext) => Promise<Record<string, unknown>[]>;
}

export const NET_SALES = { $subtract: ['$pricing.grandTotal', '$payment.refundedAmount'] };

const ROW_LIMIT = 1000;
const PERIOD_FORMAT = { day: '%Y-%m-%d', week: '%G-W%V', month: '%Y-%m' };

function sold(ctx: ReportContext): PipelineStage.Match {
  return { $match: { createdAt: ctx.range, status: { $ne: 'cancelled' } } };
}

/** Item prices are before order-level discounts, so the discount is shared out by value. */
const ITEM_REVENUE = {
  $cond: [
    { $or: [{ $eq: ['$pricing.subtotal', 0] }, { $eq: ['$status', 'refunded'] }] },
    0,
    {
      $subtract: [
        '$items.subtotal',
        {
          $multiply: [
            '$pricing.discountTotal',
            { $divide: ['$items.subtotal', { $max: ['$pricing.subtotal', 0.01] }] },
          ],
        },
      ],
    },
  ],
};

export const REPORTS: Record<string, Report> = {
  sales: {
    columns: [
      { key: 'period', label: 'Period', type: 'text' },
      { key: 'orders', label: 'Orders', type: 'number', total: true },
      { key: 'units', label: 'Units', type: 'number', total: true },
      { key: 'gross', label: 'Gross sales', type: 'money', total: true },
      { key: 'discounts', label: 'Discounts', type: 'money', total: true },
      { key: 'tax', label: 'Tax', type: 'money', total: true },
      { key: 'shipping', label: 'Delivery', type: 'money', total: true },
      { key: 'refunds', label: 'Refunds', type: 'money', total: true },
      { key: 'net', label: 'Net sales', type: 'money', total: true },
    ],
    run: (ctx) =>
      Order.aggregate([
        sold(ctx),
        {
          $group: {
            _id: {
              $dateToString: {
                format: PERIOD_FORMAT[ctx.groupBy],
                date: '$createdAt',
                timezone: ctx.timezone,
              },
            },
            orders: { $sum: 1 },
            units: { $sum: { $sum: '$items.quantity' } },
            gross: { $sum: '$pricing.subtotal' },
            discounts: { $sum: '$pricing.discountTotal' },
            tax: { $sum: '$pricing.taxTotal' },
            shipping: { $sum: '$pricing.shippingTotal' },
            refunds: { $sum: '$payment.refundedAmount' },
            net: { $sum: NET_SALES },
          },
        },
        { $sort: { _id: 1 } },
        { $addFields: { period: '$_id' } },
      ]),
  },

  products: {
    columns: [
      { key: 'title', label: 'Product', type: 'text' },
      { key: 'sku', label: 'SKU', type: 'text' },
      { key: 'orders', label: 'Orders', type: 'number' },
      { key: 'units', label: 'Units sold', type: 'number', total: true },
      { key: 'revenue', label: 'Revenue', type: 'money', total: true },
      { key: 'profit', label: 'Profit', type: 'money' },
      { key: 'margin', label: 'Margin', type: 'percent' },
    ],
    run: async (ctx) => {
      const rows = await Order.aggregate([
        sold(ctx),
        { $unwind: '$items' },
        {
          $group: {
            _id: '$items.sku',
            title: { $last: '$items.title' },
            variant: { $last: '$items.variantTitle' },
            orders: { $sum: 1 },
            units: { $sum: '$items.quantity' },
            revenue: { $sum: ITEM_REVENUE },
          },
        },
        { $sort: { revenue: -1 } },
        { $limit: ROW_LIMIT },
      ]);
      // Orders don't keep the cost, so profit uses today's cost price and is blank without one.
      const products = await Product.find({ 'variants.sku': { $in: rows.map((r) => r._id) } })
        .select('variants.sku variants.costPrice')
        .lean();
      const cost = new Map(
        products.flatMap((p) => p.variants.map((v) => [v.sku, v.costPrice] as const)),
      );
      return rows.map((r) => {
        const unitCost = cost.get(r._id);
        const profit = unitCost === undefined ? null : r.revenue - unitCost * r.units;
        return {
          title: r.variant && r.variant !== 'Default' ? `${r.title} (${r.variant})` : r.title,
          sku: r._id,
          orders: r.orders,
          units: r.units,
          revenue: r.revenue,
          profit,
          margin: profit === null || r.revenue <= 0 ? null : (profit / r.revenue) * 100,
        };
      });
    },
  },

  categories: {
    columns: [
      { key: 'category', label: 'Category', type: 'text' },
      { key: 'units', label: 'Units sold', type: 'number' },
      { key: 'revenue', label: 'Revenue', type: 'money' },
    ],
    // A product in two categories counts in both, which is why the columns have no total.
    run: (ctx) =>
      Order.aggregate([
        sold(ctx),
        { $unwind: '$items' },
        {
          $lookup: {
            from: 'products',
            localField: 'items.product',
            foreignField: '_id',
            as: 'product',
          },
        },
        {
          $addFields: { categoryId: { $ifNull: [{ $first: '$product.categories' }, []] } },
        },
        { $unwind: { path: '$categoryId', preserveNullAndEmptyArrays: true } },
        {
          $group: {
            _id: '$categoryId',
            units: { $sum: '$items.quantity' },
            revenue: { $sum: ITEM_REVENUE },
          },
        },
        {
          $lookup: { from: 'categories', localField: '_id', foreignField: '_id', as: 'category' },
        },
        {
          $project: {
            _id: 0,
            category: { $ifNull: [{ $first: '$category.name' }, 'Uncategorized'] },
            units: 1,
            revenue: 1,
          },
        },
        { $sort: { revenue: -1 } },
      ]),
  },

  customers: {
    columns: [
      { key: 'name', label: 'Customer', type: 'text' },
      { key: 'email', label: 'Email', type: 'text' },
      { key: 'orders', label: 'Orders', type: 'number', total: true },
      { key: 'spent', label: 'Spent', type: 'money', total: true },
      { key: 'average', label: 'Average order', type: 'money' },
      { key: 'lastOrder', label: 'Last order', type: 'date' },
    ],
    run: (ctx) =>
      Order.aggregate([
        sold(ctx),
        {
          $group: {
            _id: '$customer',
            orders: { $sum: 1 },
            spent: { $sum: NET_SALES },
            lastOrder: { $max: '$createdAt' },
          },
        },
        { $sort: { spent: -1 } },
        { $limit: ROW_LIMIT },
        { $lookup: { from: 'customers', localField: '_id', foreignField: '_id', as: 'customer' } },
        {
          $project: {
            _id: 0,
            name: { $ifNull: [{ $first: '$customer.name' }, 'Deleted customer'] },
            email: { $ifNull: [{ $first: '$customer.email' }, ''] },
            orders: 1,
            spent: 1,
            average: { $divide: ['$spent', '$orders'] },
            lastOrder: 1,
          },
        },
      ]),
  },

  coupons: {
    columns: [
      { key: 'code', label: 'Coupon', type: 'text' },
      { key: 'orders', label: 'Orders', type: 'number', total: true },
      { key: 'discount', label: 'Discount given', type: 'money', total: true },
      { key: 'revenue', label: 'Net sales', type: 'money', total: true },
    ],
    run: (ctx) =>
      Order.aggregate([
        {
          $match: {
            createdAt: ctx.range,
            status: { $ne: 'cancelled' },
            couponCode: { $type: 'string' },
          },
        },
        {
          $group: {
            _id: '$couponCode',
            orders: { $sum: 1 },
            discount: { $sum: '$pricing.discountTotal' },
            revenue: { $sum: NET_SALES },
          },
        },
        { $sort: { orders: -1 } },
        { $addFields: { code: '$_id' } },
      ]),
  },

  payments: {
    columns: [
      { key: 'method', label: 'Method', type: 'text' },
      { key: 'status', label: 'Payment status', type: 'text' },
      { key: 'orders', label: 'Orders', type: 'number', total: true },
      { key: 'amount', label: 'Amount', type: 'money', total: true },
      { key: 'refunded', label: 'Refunded', type: 'money', total: true },
    ],
    run: (ctx) =>
      Order.aggregate([
        sold(ctx),
        {
          $group: {
            _id: { method: '$payment.method', status: '$payment.status' },
            orders: { $sum: 1 },
            amount: { $sum: '$pricing.grandTotal' },
            refunded: { $sum: '$payment.refundedAmount' },
          },
        },
        { $sort: { amount: -1 } },
        { $addFields: { method: '$_id.method', status: '$_id.status' } },
      ]),
  },

  locations: {
    columns: [
      { key: 'city', label: 'City', type: 'text' },
      { key: 'state', label: 'State', type: 'text' },
      { key: 'orders', label: 'Orders', type: 'number', total: true },
      { key: 'revenue', label: 'Net sales', type: 'money', total: true },
    ],
    run: (ctx) =>
      Order.aggregate([
        sold(ctx),
        {
          $group: {
            // People type the same city in different ways.
            _id: {
              city: { $toLower: { $trim: { input: '$shippingAddress.city' } } },
              state: { $toLower: { $trim: { input: '$shippingAddress.state' } } },
            },
            city: { $first: '$shippingAddress.city' },
            state: { $first: '$shippingAddress.state' },
            orders: { $sum: 1 },
            revenue: { $sum: NET_SALES },
          },
        },
        { $sort: { revenue: -1 } },
        { $limit: ROW_LIMIT },
      ]),
  },

  inventory: {
    columns: [
      { key: 'title', label: 'Product', type: 'text' },
      { key: 'sku', label: 'SKU', type: 'text' },
      { key: 'stock', label: 'In stock', type: 'number', total: true },
      { key: 'sold', label: 'Sold in period', type: 'number', total: true },
      { key: 'daysLeft', label: 'Days of stock left', type: 'number' },
      { key: 'costValue', label: 'Value at cost', type: 'money', total: true },
      { key: 'retailValue', label: 'Value at price', type: 'money', total: true },
    ],
    run: async (ctx) => {
      const [products, sales] = await Promise.all([
        Product.find({ status: { $ne: 'archived' } })
          .select('title variants')
          .lean(),
        Order.aggregate<{ _id: string; units: number }>([
          sold(ctx),
          { $unwind: '$items' },
          { $group: { _id: '$items.sku', units: { $sum: '$items.quantity' } } },
        ]),
      ]);
      const unitsBySku = new Map(sales.map((s) => [s._id, s.units]));
      return products
        .flatMap((p) =>
          p.variants.map((v) => {
            const units = unitsBySku.get(v.sku) ?? 0;
            return {
              title: v.title === 'Default' ? p.title : `${p.title} (${v.title})`,
              sku: v.sku,
              stock: v.stockQty,
              sold: units,
              daysLeft: units > 0 ? Math.floor(v.stockQty / (units / ctx.days)) : null,
              costValue: v.costPrice === undefined ? null : v.costPrice * v.stockQty,
              retailValue: v.price * v.stockQty,
            };
          }),
        )
        .sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) || b.sold - a.sold);
    },
  },
};
