import { PipelineStage, Types } from 'mongoose';
import { Product } from '../../models/Product.js';
import { ApiError } from '../../utils/ApiError.js';

export const CATALOG_SORTS = ['newest', 'priceAsc', 'priceDesc', 'discount'] as const;
export type CatalogSort = (typeof CATALOG_SORTS)[number];

export interface CatalogQuery {
  page: number;
  limit: number;
  q?: string;
  categoryId?: string;
  ids?: string[];
  sort: CatalogSort;
  minPrice?: number;
  maxPrice?: number;
  minDiscount?: number;
  inStock?: boolean;
  /** Price bands and the deals summary, for the first page of a listing. */
  withStats?: boolean;
}

/** Lists don't need the long text or what the store paid; the product page loads those. */
const LIST_EXCLUDE = {
  description: 0,
  seo: 0,
  'variants.costPrice': 0,
  'variants.lowStockThreshold': 0,
  'variants.barcode': 0,
} as const;

function baseFilter(query: CatalogQuery): Record<string, unknown> {
  const filter: Record<string, unknown> = { status: 'active' };
  if (query.categoryId) {
    if (!Types.ObjectId.isValid(query.categoryId)) throw ApiError.badRequest('Invalid category');
    filter.categories = new Types.ObjectId(query.categoryId);
  }
  if (query.ids) {
    filter._id = { $in: query.ids.map((id) => new Types.ObjectId(id)) };
  }
  if (query.q) {
    const regex = new RegExp(query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ title: regex }, { tags: regex }];
  }
  return filter;
}

/**
 * Card pricing worked out in the database, the same way the app does it: the cheapest active
 * variant, the discount on that variant, and stock across all active variants.
 */
const PRICING_STAGES: PipelineStage[] = [
  {
    $addFields: {
      _active: {
        $filter: { input: '$variants', as: 'v', cond: { $ne: ['$$v.isActive', false] } },
      },
    },
  },
  {
    $addFields: {
      _cheapest: {
        $reduce: {
          input: '$_active',
          initialValue: null,
          in: {
            $cond: [
              {
                $or: [{ $eq: ['$$value', null] }, { $lt: ['$$this.price', '$$value.price'] }],
              },
              '$$this',
              '$$value',
            ],
          },
        },
      },
      _stock: { $sum: '$_active.stockQty' },
    },
  },
  {
    $addFields: {
      _price: { $ifNull: ['$_cheapest.price', 0] },
      _discount: {
        $cond: [
          {
            $and: [
              { $gt: ['$_cheapest.compareAtPrice', 0] },
              { $gt: ['$_cheapest.compareAtPrice', '$_cheapest.price'] },
            ],
          },
          {
            // Math.round, not banker's rounding, so the number matches the app's badge.
            $floor: {
              $add: [
                {
                  $multiply: [
                    {
                      $divide: [
                        { $subtract: ['$_cheapest.compareAtPrice', '$_cheapest.price'] },
                        '$_cheapest.compareAtPrice',
                      ],
                    },
                    100,
                  ],
                },
                0.5,
              ],
            },
          },
          0,
        ],
      },
    },
  },
];

const SORT_STAGES: Record<CatalogSort, Record<string, 1 | -1>> = {
  newest: { createdAt: -1, _id: -1 },
  priceAsc: { _price: 1, _id: -1 },
  priceDesc: { _price: -1, _id: -1 },
  discount: { _discount: -1, createdAt: -1, _id: -1 },
};

function needsPricing(query: CatalogQuery): boolean {
  return (
    query.sort !== 'newest' ||
    query.minPrice !== undefined ||
    query.maxPrice !== undefined ||
    Boolean(query.minDiscount) ||
    Boolean(query.inStock)
  );
}

export interface CatalogPage {
  items: unknown[];
  total: number;
}

export async function findCatalogPage(query: CatalogQuery): Promise<CatalogPage> {
  const filter = baseFilter(query);
  const skip = (query.page - 1) * query.limit;

  // The common case, newest first with no price filters, runs straight off an index.
  if (!needsPricing(query)) {
    const [items, total] = await Promise.all([
      Product.find(filter)
        .select(LIST_EXCLUDE)
        .populate('categories', 'name slug')
        .sort(SORT_STAGES.newest)
        .skip(skip)
        .limit(query.limit)
        .lean(),
      Product.countDocuments(filter),
    ]);
    return { items, total };
  }

  const computed: Record<string, unknown> = {};
  if (query.minPrice !== undefined || query.maxPrice !== undefined) {
    computed._price = {
      ...(query.minPrice !== undefined ? { $gte: query.minPrice } : {}),
      // Bands run up to, not including, their upper edge.
      ...(query.maxPrice !== undefined ? { $lt: query.maxPrice } : {}),
    };
  }
  if (query.minDiscount) computed._discount = { $gte: query.minDiscount };
  if (query.inStock) computed._stock = { $gt: 0 };

  const [result] = await Product.aggregate<{ items: unknown[]; total: Array<{ n: number }> }>([
    { $match: filter },
    ...PRICING_STAGES,
    { $match: computed },
    {
      $facet: {
        items: [
          { $sort: SORT_STAGES[query.sort] },
          { $skip: skip },
          { $limit: query.limit },
          { $project: { ...LIST_EXCLUDE, _active: 0, _cheapest: 0, _price: 0, _discount: 0, _stock: 0 } },
        ],
        total: [{ $count: 'n' }],
      },
    },
  ]);
  const items = await Product.populate(result?.items ?? [], {
    path: 'categories',
    select: 'name slug',
  });
  return { items, total: result?.total[0]?.n ?? 0 };
}

export interface CatalogStats {
  /** Lower edges of four price bands holding about the same number of products each. */
  priceEdges: number[];
  dealsCount: number;
  bestDiscount: number;
}

/** Facts about the whole listing (category or search), not just the page on screen. */
export async function findCatalogStats(query: CatalogQuery): Promise<CatalogStats> {
  const [result] = await Product.aggregate<{
    bands: Array<{ _id: { min: number; max: number } }>;
    deals: Array<{ count: number; best: number }>;
  }>([
    { $match: baseFilter(query) },
    ...PRICING_STAGES,
    {
      $facet: {
        bands: [{ $bucketAuto: { groupBy: '$_price', buckets: 4 } }],
        deals: [
          { $match: { _discount: { $gt: 0 } } },
          { $group: { _id: null, count: { $sum: 1 }, best: { $max: '$_discount' } } },
        ],
      },
    },
  ]);
  return {
    priceEdges: (result?.bands ?? []).map((b) => b._id.min),
    dealsCount: result?.deals[0]?.count ?? 0,
    bestDiscount: result?.deals[0]?.best ?? 0,
  };
}
