import { Request, Response, Router } from 'express';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, requireStaff, userCan } from '../../middleware/auth.js';
import { Customer } from '../../models/Customer.js';
import { Order } from '../../models/Order.js';
import { Product } from '../../models/Product.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { queryString, searchRegex } from '../../utils/query.js';

const router = Router();

const RESULTS_PER_GROUP = 5;

router.use(authenticate, requireStaff);

// One search box for the whole admin panel. Each group needs its own read permission.
router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const q = queryString(req, 'q');
    if (q.length < 2) {
      res.json({ success: true, data: { orders: [], products: [], customers: [] } });
      return;
    }
    const regex = searchRegex(q);
    const user = req.user!;

    const [orders, products, customers] = await Promise.all([
      userCan(user, PERMISSIONS.ORDERS_READ)
        ? Order.find({
            $or: [
              { orderNumber: regex },
              { 'shippingAddress.name': regex },
              { 'shippingAddress.phone': regex },
              { 'fulfillment.trackingNumber': regex },
            ],
          })
            .select('orderNumber status pricing.grandTotal shippingAddress.name createdAt')
            .sort({ createdAt: -1 })
            .limit(RESULTS_PER_GROUP)
        : [],
      userCan(user, PERMISSIONS.PRODUCTS_READ)
        ? Product.find({
            $or: [{ title: regex }, { 'variants.sku': regex }, { 'variants.barcode': regex }],
          })
            .select('title images status variants.sku')
            .sort({ updatedAt: -1 })
            .limit(RESULTS_PER_GROUP)
        : [],
      userCan(user, PERMISSIONS.CUSTOMERS_READ)
        ? Customer.find({ $or: [{ name: regex }, { email: regex }, { phone: regex }] })
            .select('name email phone')
            .sort({ 'stats.lastOrderAt': -1 })
            .limit(RESULTS_PER_GROUP)
        : [],
    ]);
    res.json({ success: true, data: { orders, products, customers } });
  }),
);

export const searchRoutes = router;
