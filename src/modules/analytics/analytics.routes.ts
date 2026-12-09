import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { Customer } from '../../models/Customer.js';
import { Order } from '../../models/Order.js';
import { Product } from '../../models/Product.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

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
            totalRevenue: { $sum: '$pricing.grandTotal' },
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
            revenue: { $sum: '$pricing.grandTotal' },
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

export const analyticsRoutes = router;
