import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { Coupon } from '../../models/Coupon.js';
import { Customer } from '../../models/Customer.js';
import { Order } from '../../models/Order.js';
import { Product } from '../../models/Product.js';
import { Review } from '../../models/Review.js';
import { ACTIVE_FOR_STAFF, SupportTicket } from '../../models/SupportTicket.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendCsv } from '../../utils/csv.js';
import {
  addDays,
  getStoreTimezone,
  queryString,
  startOfDay,
  todayIn,
} from '../../utils/query.js';
import { NET_SALES, ReportContext, REPORTS } from './reports.js';

const router = Router();

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 731;

/** Whole days in the store's timezone, the last 30 unless the request says otherwise. */
async function getRange(req: Request) {
  const timezone = await getStoreTimezone();
  const to = queryString(req, 'to') || todayIn(timezone);
  const end = startOfDay(to, timezone);
  const from = queryString(req, 'from') || addDays(to, -29);
  const start = startOfDay(from, timezone);
  if (start > end) throw ApiError.badRequest('The start date must be before the end date');
  const days = Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;
  if (days > MAX_RANGE_DAYS) throw ApiError.badRequest('Choose a range of up to two years');
  return {
    timezone,
    from,
    to,
    days,
    range: { $gte: start, $lt: startOfDay(addDays(to, 1), timezone) },
    previous: { $gte: startOfDay(addDays(from, -days), timezone), $lt: start },
  };
}

async function getPeriodTotals(range: { $gte: Date; $lt: Date }) {
  const [[sales], newCustomers] = await Promise.all([
    Order.aggregate([
      { $match: { createdAt: range, status: { $nin: ['cancelled', 'refunded'] } } },
      {
        $group: {
          _id: null,
          revenue: { $sum: NET_SALES },
          orders: { $sum: 1 },
          units: { $sum: { $sum: '$items.quantity' } },
        },
      },
    ]),
    Customer.countDocuments({ createdAt: range }),
  ]);
  const revenue = Number((sales?.revenue ?? 0).toFixed(2));
  const orders = sales?.orders ?? 0;
  return {
    revenue,
    orders,
    units: sales?.units ?? 0,
    averageOrderValue: orders > 0 ? Number((revenue / orders).toFixed(2)) : 0,
    newCustomers,
  };
}

router.use(authenticate);

router.get(
  '/overview',
  authorize(PERMISSIONS.ANALYTICS_READ),
  asyncHandler(async (_req: Request, res: Response) => {
    const fourteenDaysAgo = new Date();
    fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);

    const [
      revenueAgg,
      ordersByStatus,
      revenueByDay,
      topProducts,
      totalCustomers,
      totalProducts,
      lowStockProducts,
    ] = await Promise.all([
      Order.aggregate([
        { $match: { status: { $nin: ['cancelled', 'refunded'] } } },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: NET_SALES },
            totalOrders: { $sum: 1 },
          },
        },
      ]),
      Order.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
        { $project: { _id: 0, status: '$_id', count: 1 } },
      ]),
      Order.aggregate([
        {
          $match: {
            createdAt: { $gte: fourteenDaysAgo },
            status: { $nin: ['cancelled', 'refunded'] },
          },
        },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            revenue: { $sum: NET_SALES },
            orders: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
        { $project: { _id: 0, date: '$_id', revenue: 1, orders: 1 } },
      ]),
      Order.aggregate([
        { $match: { status: { $nin: ['cancelled', 'refunded'] } } },
        { $unwind: '$items' },
        {
          $group: {
            _id: '$items.sku',
            title: { $first: '$items.title' },
            unitsSold: { $sum: '$items.quantity' },
            revenue: { $sum: '$items.subtotal' },
          },
        },
        { $sort: { revenue: -1 } },
        { $limit: 5 },
        { $project: { _id: 0, sku: '$_id', title: 1, unitsSold: 1, revenue: 1 } },
      ]),
      Customer.countDocuments(),
      Product.countDocuments(),
      Product.countDocuments({
        $expr: {
          $gt: [
            {
              $size: {
                $filter: {
                  input: '$variants',
                  as: 'v',
                  cond: { $lte: ['$$v.stockQty', '$$v.lowStockThreshold'] },
                },
              },
            },
            0,
          ],
        },
      }),
    ]);

    const totalRevenue = Number((revenueAgg[0]?.totalRevenue ?? 0).toFixed(2));
    const totalOrders = revenueAgg[0]?.totalOrders ?? 0;
    const averageOrderValue =
      totalOrders > 0 ? Number((totalRevenue / totalOrders).toFixed(2)) : 0;

    res.json({
      success: true,
      data: {
        kpis: {
          totalRevenue,
          totalOrders,
          averageOrderValue,
          totalCustomers,
          totalProducts,
          lowStockProducts,
        },
        ordersByStatus,
        revenueByDay,
        topProducts,
      },
    });
  }),
);

// Everything the admin home page shows, for one period compared with the one before it
router.get(
  '/dashboard',
  authorize(PERMISSIONS.ANALYTICS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const { timezone, from, to, days, range, previous } = await getRange(req);
    const selling = { createdAt: range, status: { $nin: ['cancelled', 'refunded'] } };
    const now = new Date();

    const [
      current,
      before,
      byDay,
      ordersByStatus,
      topProducts,
      recentOrders,
      toConfirm,
      toShip,
      paymentsDue,
      pendingReviews,
      openTickets,
      [stock],
      expiringCoupons,
    ] = await Promise.all([
      getPeriodTotals(range),
      getPeriodTotals(previous),
      Order.aggregate<{ _id: string; revenue: number; orders: number }>([
        { $match: selling },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone } },
            revenue: { $sum: NET_SALES },
            orders: { $sum: 1 },
          },
        },
      ]),
      Order.aggregate([
        { $match: { createdAt: range } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
        { $project: { _id: 0, status: '$_id', count: 1 } },
        { $sort: { count: -1 } },
      ]),
      Order.aggregate([
        { $match: selling },
        { $unwind: '$items' },
        {
          $group: {
            _id: '$items.product',
            title: { $last: '$items.title' },
            imageUrl: { $last: '$items.imageUrl' },
            unitsSold: { $sum: '$items.quantity' },
            revenue: { $sum: '$items.subtotal' },
          },
        },
        { $sort: { revenue: -1 } },
        { $limit: 6 },
      ]),
      Order.find()
        .select('orderNumber status pricing.grandTotal payment shippingAddress.name createdAt')
        .sort({ createdAt: -1 })
        .limit(8),
      Order.countDocuments({ status: 'pending' }),
      Order.countDocuments({ status: { $in: ['confirmed', 'processing'] } }),
      Order.countDocuments({ 'payment.status': 'pending', status: { $ne: 'cancelled' } }),
      Review.countDocuments({ status: 'pending' }),
      SupportTicket.countDocuments({ status: { $in: ACTIVE_FOR_STAFF } }),
      Product.aggregate<{ low: number; out: number }>([
        { $match: { status: { $ne: 'archived' } } },
        { $unwind: '$variants' },
        {
          $group: {
            _id: null,
            out: { $sum: { $cond: [{ $eq: ['$variants.stockQty', 0] }, 1, 0] } },
            low: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gt: ['$variants.stockQty', 0] },
                      { $lte: ['$variants.stockQty', '$variants.lowStockThreshold'] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]),
      Coupon.countDocuments({
        isActive: true,
        endsAt: { $gte: now, $lte: new Date(now.getTime() + 7 * DAY_MS) },
      }),
    ]);

    // Days without orders are part of the picture, so the chart gets every day.
    const totalsByDay = new Map(byDay.map((d) => [d._id, d]));
    const revenueByDay = Array.from({ length: days }, (_, i) => {
      const date = addDays(from, i);
      const day = totalsByDay.get(date);
      return { date, revenue: Number((day?.revenue ?? 0).toFixed(2)), orders: day?.orders ?? 0 };
    });

    res.json({
      success: true,
      data: {
        from,
        to,
        current,
        previous: before,
        revenueByDay,
        ordersByStatus,
        topProducts,
        recentOrders,
        attention: {
          toConfirm,
          toShip,
          paymentsDue,
          pendingReviews,
          openTickets,
          lowStock: stock?.low ?? 0,
          outOfStock: stock?.out ?? 0,
          expiringCoupons,
        },
      },
    });
  }),
);

router.get(
  '/reports/:type',
  authorize(PERMISSIONS.ANALYTICS_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const type = String(req.params.type);
    if (!Object.hasOwn(REPORTS, type)) {
      throw ApiError.notFound('Report not found');
    }
    const report = REPORTS[type];
    const { timezone, from, to, days, range } = await getRange(req);
    const requested = queryString(req, 'groupBy');
    const groupBy: ReportContext['groupBy'] =
      requested === 'week' || requested === 'month' ? requested : 'day';

    const data = await report.run({ range, days, timezone, groupBy });
    const rows = data.map((row) =>
      Object.fromEntries(
        report.columns.map(({ key }) => {
          const value = row[key];
          return [key, typeof value === 'number' ? Number(value.toFixed(2)) : (value ?? null)];
        }),
      ),
    );

    if (req.query.format === 'csv') {
      sendCsv(
        res,
        `${type}-${from}-to-${to}`,
        report.columns.map(({ key, label }) => ({
          label,
          value: (row: Record<string, unknown>) => row[key],
        })),
        rows,
      );
      return;
    }

    const totals = Object.fromEntries(
      report.columns
        .filter((c) => c.total)
        .map(({ key }) => [
          key,
          Number(rows.reduce((sum, row) => sum + (Number(row[key]) || 0), 0).toFixed(2)),
        ]),
    );
    res.json({ success: true, data: { from, to, columns: report.columns, rows, totals } });
  }),
);

export const analyticsRoutes = router;
