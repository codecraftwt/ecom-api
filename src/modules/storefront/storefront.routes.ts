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

const validateCouponSchema = z.object({
  code: z.string().min(1),
  orderSubtotal: z.number().min(0),
});

const addressPayloadSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(40).default('Home'),
  name: z.string().min(1).max(120),
  phone: z.string().max(30).optional().default(''),
  line1: z.string().min(2).max(200),
  line2: z.string().max(200).optional().default(''),
  city: z.string().min(1).max(80),
  state: z.string().min(1).max(80),
  postalCode: z.string().min(2).max(20),
  country: z.string().min(2).max(80),
  isDefault: z.boolean().default(false),
});

async function evaluateCoupon(rawCode: string, subtotal: number) {
  const code = rawCode.trim().toUpperCase();
  const coupon = await Coupon.findOne({ code });
  if (!coupon || !coupon.isActive) {
    throw ApiError.badRequest('Coupon is invalid or inactive');
  }

  const now = new Date();
  if (coupon.startsAt && coupon.startsAt > now) {
    throw ApiError.badRequest('Coupon is not active yet');
  }
  if (coupon.endsAt && coupon.endsAt < now) {
    throw ApiError.badRequest('Coupon has expired');
  }
  if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
    throw ApiError.badRequest('Coupon usage limit reached');
  }
  if (subtotal < coupon.minOrderAmount) {
    throw ApiError.badRequest(`Minimum order amount is ${coupon.minOrderAmount}`);
  }

  let discountAmount = 0;
  if (coupon.type === 'percentage') {
    discountAmount = (subtotal * coupon.value) / 100;
    if (coupon.maxDiscountAmount !== undefined) {
      discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
    }
  } else if (coupon.type === 'fixed') {
    discountAmount = Math.min(subtotal, coupon.value);
  }

  return {
    coupon,
    code: coupon.code,
    type: coupon.type,
    discountAmount: Number(discountAmount.toFixed(2)),
    freeShipping: coupon.type === 'free_shipping',
  };
}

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
      const evaluated = await evaluateCoupon(req.body.couponCode, subtotal);
      discountTotal = evaluated.discountAmount;
      evaluated.coupon.usedCount += 1;
      await evaluated.coupon.save();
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

router.post(
  '/coupons/validate',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  validate({ body: validateCouponSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const evaluated = await evaluateCoupon(req.body.code, Number(req.body.orderSubtotal));
    res.json({
      success: true,
      data: {
        code: evaluated.code,
        type: evaluated.type,
        discountAmount: evaluated.discountAmount,
        freeShipping: evaluated.freeShipping,
      },
    });
  }),
);

router.get(
  '/addresses',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    res.json({ success: true, data: customer.addresses });
  }),
);

router.put(
  '/addresses',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  validate({ body: addressPayloadSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const addr = req.body;
    const idx = customer.addresses.findIndex((a) => a.id === addr.id);
    if (idx >= 0) {
      customer.addresses[idx] = addr;
    } else {
      customer.addresses.push(addr);
    }

    const defaultId = addr.isDefault
      ? addr.id
      : customer.addresses.find((a) => a.isDefault)?.id ?? customer.addresses[0]?.id;
    customer.addresses = customer.addresses.map((a) => ({
      ...a,
      isDefault: a.id === defaultId,
    }));

    await customer.save();
    res.json({ success: true, data: customer.addresses });
  }),
);

router.patch(
  '/addresses/:id/default',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const targetId = String(req.params.id);
    customer.addresses = customer.addresses.map((a) => ({
      ...a,
      isDefault: a.id === targetId,
    }));
    await customer.save();
    res.json({ success: true, data: customer.addresses });
  }),
);

router.delete(
  '/addresses/:id',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const targetId = String(req.params.id);
    const remaining = customer.addresses.filter((a) => a.id !== targetId);
    const defaultId = remaining.find((a) => a.isDefault)?.id ?? remaining[0]?.id;
    customer.addresses = remaining.map((a) => ({
      ...a,
      isDefault: a.id === defaultId,
    }));
    await customer.save();
    res.json({ success: true, data: customer.addresses });
  }),
);

router.get(
  '/wishlist',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const items = await Product.find({
      _id: { $in: customer.wishlist },
      status: 'active',
    }).populate('categories', 'name slug');
    res.json({ success: true, data: items });
  }),
);

router.post(
  '/wishlist/:productId',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const productId = String(req.params.productId);
    const product = await Product.findOne({ _id: productId, status: 'active' });
    if (!product) {
      throw ApiError.notFound('Product not found');
    }

    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const exists = customer.wishlist.some((id) => id.toString() === productId);
    if (exists) {
      customer.wishlist = customer.wishlist.filter((id) => id.toString() !== productId);
    } else {
      customer.wishlist.unshift(product._id);
    }
    await customer.save();

    const items = await Product.find({
      _id: { $in: customer.wishlist },
      status: 'active',
    }).populate('categories', 'name slug');
    res.json({ success: true, data: { saved: !exists, items } });
  }),
);

export const storefrontRoutes = router;
