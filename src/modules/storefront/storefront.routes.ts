import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { emitAdminEvent } from '../../config/socket.js';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Cart } from '../../models/Cart.js';
import { Category } from '../../models/Category.js';
import { Coupon } from '../../models/Coupon.js';
import { Customer } from '../../models/Customer.js';
import { InventoryLog } from '../../models/InventoryLog.js';
import { Notification } from '../../models/Notification.js';
import { IOrderItem, Order } from '../../models/Order.js';
import { Product } from '../../models/Product.js';
import { StoreConfig } from '../../models/StoreConfig.js';
import { User } from '../../models/User.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';

const router = Router();

const upsertCartItemSchema = z.object({
  productId: z.string().regex(/^[0-9a-fA-F]{24}$/),
  sku: z.string().min(1),
  quantity: z.number().int().min(0),
});

const checkoutSchema = z.object({
  shippingAddress: z.object({
    name: z.string().min(1),
    phone: z.string().optional(),
    line1: z.string().min(2),
    line2: z.string().optional(),
    city: z.string().min(1),
    state: z.string().min(1),
    postalCode: z.string().min(2),
    country: z.string().min(2),
  }),
  paymentMethod: z.enum(['cod', 'stripe', 'razorpay']).default('cod'),
  couponCode: z.string().optional(),
});

async function ensureCustomerProfile(userId: string, name: string, email: string) {
  const user = await User.findById(userId);
  if (user?.customerProfile) {
    const existing = await Customer.findById(user.customerProfile);
    if (existing) return existing;
  }

  let customer = await Customer.findOne({ email: email.toLowerCase() });
  if (!customer) {
    customer = await Customer.create({ name, email: email.toLowerCase(), isActive: true });
  }
  if (user) {
    user.customerProfile = customer._id;
    await user.save();
  }
  return customer;
}

async function hydrateCart(userId: string) {
  const cart = await Cart.findOne({ user: userId });
  if (!cart || cart.items.length === 0) {
    return { items: [], subtotal: 0 };
  }

  const productIds = cart.items.map((i) => i.product);
  const products = await Product.find({ _id: { $in: productIds }, status: 'active' });
  const productMap = new Map(products.map((p) => [p._id.toString(), p]));

  const hydrated = [];
  let subtotal = 0;

  for (const item of cart.items) {
    const product = productMap.get(item.product.toString());
    const variant = product?.variants.find((v) => v.sku === item.sku && v.isActive);
    if (!product || !variant) continue;

    const lineTotal = Number((variant.price * item.quantity).toFixed(2));
    subtotal += lineTotal;
    hydrated.push({
      productId: product._id.toString(),
      title: product.title,
      sku: variant.sku,
      variantTitle: variant.title,
      price: variant.price,
      quantity: item.quantity,
      stockQty: variant.stockQty,
      subtotal: lineTotal,
      imageUrl: variant.imageUrl || product.images[0],
    });
  }

  return { items: hydrated, subtotal: Number(subtotal.toFixed(2)) };
}

// Public Storefront Catalog
router.get(
  '/categories',
  asyncHandler(async (_req: Request, res: Response) => {
    const categories = await Category.find({ isActive: true }).sort({ sortOrder: 1, name: 1 });
    res.json({ success: true, data: categories });
  }),
);

router.get(
  '/products',
  asyncHandler(async (req: Request, res: Response) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId : '';

    const filter: Record<string, unknown> = { status: 'active' };
    if (categoryId) filter.categories = categoryId;
    if (q) {
      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ title: regex }, { tags: regex }];
    }

    const items = await Product.find(filter)
      .populate('categories', 'name slug')
      .sort({ createdAt: -1 })
      .limit(50);

    res.json({ success: true, data: { items } });
  }),
);

router.get(
  '/products/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const product = await Product.findOne({ _id: req.params.id, status: 'active' }).populate(
      'categories',
      'name slug',
    );
    if (!product) {
      throw ApiError.notFound('Product not found');
    }
    res.json({ success: true, data: product });
  }),
);

// Authenticated Customer Cart, Checkout & Own Orders
router.get(
  '/cart',
  authenticate,
  authorize(PERMISSIONS.CART_WRITE),
  asyncHandler(async (req: Request, res: Response) => {
    const cart = await hydrateCart(req.user!.id);
    res.json({ success: true, data: cart });
  }),
);

router.put(
  '/cart',
  authenticate,
  authorize(PERMISSIONS.CART_WRITE),
  validate({ body: upsertCartItemSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { productId, quantity } = req.body;
    const sku = req.body.sku.trim().toUpperCase();

    const product = await Product.findOne({ _id: productId, status: 'active' });
    const variant = product?.variants.find((v) => v.sku === sku && v.isActive);
    if (!product || !variant) {
      throw ApiError.badRequest('Product or variant is unavailable');
    }
    if (quantity > variant.stockQty) {
      throw ApiError.badRequest(`Only ${variant.stockQty} left in stock for ${sku}`);
    }

    let cart = await Cart.findOne({ user: req.user!.id });
    if (!cart) {
      cart = await Cart.create({ user: req.user!.id, items: [] });
    }

    const idx = cart.items.findIndex(
      (i) => i.product.toString() === productId && i.sku === sku,
    );

    if (quantity === 0) {
      if (idx !== -1) cart.items.splice(idx, 1);
    } else if (idx !== -1) {
      cart.items[idx].quantity = quantity;
    } else {
      cart.items.push({ product: product._id, sku, quantity });
    }

    await cart.save();
    const hydrated = await hydrateCart(req.user!.id);
    res.json({ success: true, data: hydrated });
  }),
);

router.delete(
  '/cart',
  authenticate,
  authorize(PERMISSIONS.CART_WRITE),
  asyncHandler(async (req: Request, res: Response) => {
    await Cart.updateOne({ user: req.user!.id }, { $set: { items: [] } });
    res.json({ success: true, data: { items: [], subtotal: 0 } });
  }),
);

router.post(
  '/checkout',
  authenticate,
  authorize(PERMISSIONS.ORDERS_OWN),
  validate({ body: checkoutSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const cart = await Cart.findOne({ user: req.user!.id });
    if (!cart || cart.items.length === 0) {
      throw ApiError.badRequest('Your cart is empty');
    }

    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );

    const orderItems: IOrderItem[] = [];
    const stockAdjustments: Array<{
      productId: string;
      sku: string;
      qty: number;
      previousQty: number;
      newQty: number;
    }> = [];

    for (const cartItem of cart.items) {
      const product = await Product.findOne({ _id: cartItem.product, status: 'active' });
      const variant = product?.variants.find((v) => v.sku === cartItem.sku && v.isActive);
      if (!product || !variant) {
        throw ApiError.badRequest(`Item ${cartItem.sku} is no longer available`);
      }
      if (variant.stockQty < cartItem.quantity) {
        throw ApiError.badRequest(
          `Insufficient stock for ${variant.sku}: available ${variant.stockQty}`,
        );
      }

      const previousQty = variant.stockQty;
      variant.stockQty -= cartItem.quantity;
      await product.save();

      stockAdjustments.push({
        productId: product._id.toString(),
        sku: variant.sku,
        qty: cartItem.quantity,
        previousQty,
        newQty: variant.stockQty,
      });

      orderItems.push({
        product: product._id,
        sku: variant.sku,
        title: product.title,
        variantTitle: variant.title,
        price: variant.price,
        quantity: cartItem.quantity,
        subtotal: Number((variant.price * cartItem.quantity).toFixed(2)),
        imageUrl: variant.imageUrl || product.images[0],
      });
    }

    const subtotal = Number(orderItems.reduce((sum, i) => sum + i.subtotal, 0).toFixed(2));
    let discountTotal = 0;

    if (req.body.couponCode) {
      const code = req.body.couponCode.trim().toUpperCase();
      const coupon = await Coupon.findOne({ code, isActive: true });
      if (!coupon) {
        throw ApiError.badRequest('Invalid coupon code');
      }
      if (subtotal < coupon.minOrderAmount) {
        throw ApiError.badRequest(`Minimum order for ${code} is ${coupon.minOrderAmount}`);
      }
      if (coupon.type === 'percentage') {
        discountTotal = (subtotal * coupon.value) / 100;
        if (coupon.maxDiscountAmount !== undefined) {
          discountTotal = Math.min(discountTotal, coupon.maxDiscountAmount);
        }
      } else if (coupon.type === 'fixed') {
        discountTotal = Math.min(subtotal, coupon.value);
      }
      discountTotal = Number(discountTotal.toFixed(2));
      coupon.usedCount += 1;
      await coupon.save();
    }

    const storeConfig = await StoreConfig.findOne();
    const taxRate = storeConfig?.taxConfig.enabled ? storeConfig.taxConfig.ratePercent : 0;
    const taxable = Math.max(0, subtotal - discountTotal);
    const taxTotal = storeConfig?.taxConfig.pricesIncludeTax
      ? 0
      : Number(((taxable * taxRate) / 100).toFixed(2));
    const grandTotal = Number(Math.max(0, taxable + taxTotal).toFixed(2));

    const orderCount = await Order.countDocuments();
    const orderNumber = `ORD-${10001 + orderCount}`;

    const order = await Order.create({
      orderNumber,
      customer: customer._id,
      items: orderItems,
      pricing: {
        subtotal,
        discountTotal,
        taxTotal,
        shippingTotal: 0,
        grandTotal,
      },
      shippingAddress: req.body.shippingAddress,
      payment: {
        method: req.body.paymentMethod,
        status: req.body.paymentMethod === 'cod' ? 'pending' : 'paid',
        refundedAmount: 0,
      },
      status: 'pending',
      timeline: [{ status: 'pending', note: 'Order placed by customer' }],
    });

    await Promise.all([
      Cart.updateOne({ user: req.user!.id }, { $set: { items: [] } }),
      InventoryLog.insertMany(
        stockAdjustments.map((adj) => ({
          product: adj.productId,
          sku: adj.sku,
          delta: -adj.qty,
          previousQty: adj.previousQty,
          newQty: adj.newQty,
          reason: 'sale',
          note: `Customer order ${orderNumber}`,
          actor: req.user!.id,
        })),
      ),
      Customer.updateOne(
        { _id: customer._id },
        {
          $inc: { 'stats.ordersCount': 1, 'stats.totalSpent': grandTotal },
          $set: { 'stats.lastOrderAt': new Date() },
        },
      ),
      Notification.create({
        type: 'order.created',
        title: `New Order ${orderNumber}`,
        body: `${customer.name} placed an order for ${grandTotal}`,
        data: { orderId: order._id.toString(), orderNumber },
      }),
    ]);

    emitAdminEvent('order:created', { orderNumber, orderId: order._id.toString() });

    res.status(201).json({ success: true, data: order });
  }),
);

router.get(
  '/orders',
  authenticate,
  authorize(PERMISSIONS.ORDERS_OWN),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const orders = await Order.find({ customer: customer._id }).sort({ createdAt: -1 });
    res.json({ success: true, data: orders });
  }),
);

export const storefrontRoutes = router;
