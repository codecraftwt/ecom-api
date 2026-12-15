import { Request, Response, Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { Banner } from '../../models/Banner.js';
import { Cart } from '../../models/Cart.js';
import { Category } from '../../models/Category.js';
import { CUSTOMER_GENDERS, Customer, ICustomer } from '../../models/Customer.js';
import { Order, OrderStatus, PaymentMethod } from '../../models/Order.js';
import { Product } from '../../models/Product.js';
import { Review } from '../../models/Review.js';
import { StoreConfig } from '../../models/StoreConfig.js';
import { User } from '../../models/User.js';
import { ensureCustomerProfile } from '../../services/accounts.js';
import { evaluateCoupon } from '../../services/coupons.js';
import { notifyStaff } from '../../services/notify.js';
import { placeOrder } from '../../services/orders.js';
import { finalizePaidOrder, markOrderPaymentFailed } from '../../services/orderSettlement.js';
import {
  createRazorpayOrder,
  verifyRazorpayPaymentSignature,
} from '../../services/razorpay.js';
import { ApiError } from '../../utils/ApiError.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { paginationMeta } from '../../utils/query.js';
import { idParamSchema, objectId } from '../../utils/schemas.js';
import { CATALOG_SORTS, findCatalogPage, findCatalogStats } from './catalogQuery.js';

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
  paymentMethod: z.enum(['cod', 'razorpay']).default('cod'),
  couponCode: z.string().optional(),
});

const profileSchema = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100).optional(),
  phone: z
    .string()
    .trim()
    .max(20)
    .regex(/^\+?[0-9 ()-]{7,20}$/, 'Enter a valid mobile number')
    .or(z.literal(''))
    .optional(),
  dateOfBirth: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
    .refine((v) => {
      const d = new Date(`${v}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d < new Date() && d.getUTCFullYear() > 1900;
    }, 'Enter a valid date of birth')
    .nullable()
    .optional(),
  gender: z.enum(CUSTOMER_GENDERS).nullable().optional(),
});

function serializeProfile(customer: ICustomer) {
  return {
    name: customer.name,
    email: customer.email,
    phone: customer.phone ?? '',
    dateOfBirth: customer.dateOfBirth
      ? customer.dateOfBirth.toISOString().slice(0, 10)
      : null,
    gender: customer.gender ?? null,
    memberSince: customer.createdAt,
    stats: {
      ordersCount: customer.stats?.ordersCount ?? 0,
      totalSpent: customer.stats?.totalSpent ?? 0,
    },
  };
}

const razorpayVerifySchema = z.object({
  orderId: z.string().regex(/^[0-9a-fA-F]{24}$/),
  razorpayOrderId: z.string().min(1),
  razorpayPaymentId: z.string().min(1),
  razorpaySignature: z.string().min(1),
});

const razorpayFailureSchema = z.object({
  orderId: z.string().regex(/^[0-9a-fA-F]{24}$/),
  reason: z.string().max(300).optional(),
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

const reviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  title: z.string().trim().max(120).optional(),
  body: z.string().trim().max(2000).optional(),
});

const PAYMENT_FLAGS = {
  cod: 'codEnabled',
  razorpay: 'razorpayEnabled',
} as const;

/** What the store paid for an item is nobody else's business. */
const PUBLIC_PRODUCT_FIELDS = '-variants.costPrice';

async function assertReviewsEnabled(): Promise<void> {
  const store = await StoreConfig.findOne().select('featureFlags').lean();
  if (store && !store.featureFlags.reviews) {
    throw ApiError.notFound('Reviews are turned off for this store');
  }
}

function hasReceived(customerId: string, productId: string) {
  return Order.exists({
    customer: customerId,
    'items.product': productId,
    'fulfillment.deliveredAt': { $exists: true },
  });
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

const catalogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(60).default(24),
  q: z.string().trim().max(100).optional(),
  categoryId: objectId.optional(),
  /** Comma-separated product IDs, e.g. a wishlist being refreshed. */
  ids: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').filter(Boolean) : undefined))
    .pipe(z.array(objectId).max(100).optional()),
  sort: z.enum(CATALOG_SORTS).default('newest'),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  minDiscount: z.coerce.number().int().min(0).max(100).optional(),
  inStock: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  stats: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

// Paged so a catalogue of any size loads a screenful at a time.
router.get(
  '/products',
  validate({ query: catalogQuerySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const raw = req.query as unknown as z.infer<typeof catalogQuerySchema>;
    const query = {
      ...raw,
      q: raw.q || undefined,
      // A list of IDs is returned whole, so the page size follows it.
      limit: raw.ids ? raw.ids.length || 1 : raw.limit,
      page: raw.ids ? 1 : raw.page,
    };
    const [{ items, total }, stats] = await Promise.all([
      findCatalogPage(query),
      raw.stats && query.page === 1 ? findCatalogStats(query) : Promise.resolve(undefined),
    ]);
    res.json({
      success: true,
      data: {
        items,
        pagination: {
          ...paginationMeta(query.page, query.limit, total),
          hasMore: query.page * query.limit < total,
        },
        ...(stats ? { stats } : {}),
      },
    });
  }),
);

router.get(
  '/products/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const product = await Product.findOne({ _id: req.params.id, status: 'active' })
      .select(PUBLIC_PRODUCT_FIELDS)
      .populate('categories', 'name slug');
    if (!product) {
      throw ApiError.notFound('Product not found');
    }
    res.json({ success: true, data: product });
  }),
);

// Home screen banners that are switched on, in date, and lead somewhere that still exists
router.get(
  '/banners',
  asyncHandler(async (_req: Request, res: Response) => {
    const now = new Date();
    const banners = await Banner.find({
      isActive: true,
      $and: [
        { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
        { $or: [{ endsAt: null }, { endsAt: { $gte: now } }] },
      ],
    })
      .sort({ sortOrder: 1, createdAt: -1 })
      .lean();

    const idsFor = (type: string) =>
      banners.flatMap((b) => (b.linkType === type && b.linkValue ? [b.linkValue] : []));
    const [products, categories] = await Promise.all([
      Product.find({ _id: { $in: idsFor('product') }, status: 'active' })
        .select('title images')
        .lean(),
      Category.find({ _id: { $in: idsFor('category') }, isActive: true })
        .select('name imageUrl')
        .lean(),
    ]);
    const targets = new Map<string, { title: string; imageUrl?: string }>([
      ...products.map((p) => [String(p._id), { title: p.title, imageUrl: p.images[0] }] as const),
      ...categories.map((c) => [String(c._id), { title: c.name, imageUrl: c.imageUrl }] as const),
    ]);

    const data = banners.flatMap((b) => {
      const target = targets.get(b.linkValue ?? '');
      if ((b.linkType === 'product' || b.linkType === 'category') && !target) return [];
      return {
        _id: b._id,
        title: b.title,
        subtitle: b.subtitle ?? '',
        ctaLabel: b.ctaLabel,
        imageUrl: b.imageUrl || target?.imageUrl,
        color: b.color,
        linkType: b.linkType,
        linkValue: b.linkValue,
        linkTitle: target?.title ?? b.title,
      };
    });
    res.json({ success: true, data });
  }),
);

router.get(
  '/products/:id/reviews',
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    await assertReviewsEnabled();
    const product = new Types.ObjectId(String(req.params.id));
    const filter = { product, status: 'approved' as const };
    const [reviews, [summary]] = await Promise.all([
      Review.find(filter)
        .populate<{ customer: { name: string } | null }>('customer', 'name')
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      Review.aggregate<{ average: number; count: number }>([
        { $match: filter },
        { $group: { _id: null, average: { $avg: '$rating' }, count: { $sum: 1 } } },
      ]),
    ]);
    res.json({
      success: true,
      data: {
        average: Number((summary?.average ?? 0).toFixed(1)),
        count: summary?.count ?? 0,
        items: reviews.map((r) => ({
          _id: r._id,
          rating: r.rating,
          title: r.title,
          body: r.body,
          reply: r.reply,
          // First names only: reviews are public.
          author: r.customer?.name.trim().split(/\s+/)[0] ?? 'Customer',
          createdAt: r.createdAt,
        })),
      },
    });
  }),
);

// Authenticated Customer Cart, Checkout & Own Orders
router.get(
  '/products/:id/my-review',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  validate({ params: idParamSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const productId = String(req.params.id);
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const [review, received] = await Promise.all([
      Review.findOne({ product: productId, customer: customer._id }).select(
        'rating title body status',
      ),
      hasReceived(customer._id.toString(), productId),
    ]);
    res.json({ success: true, data: { canReview: Boolean(received), review } });
  }),
);

// One review per customer and product. Editing it sends it back for approval.
router.put(
  '/products/:id/my-review',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  validate({ params: idParamSchema, body: reviewSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    await assertReviewsEnabled();
    const productId = String(req.params.id);
    const product = await Product.findById(productId).select('title');
    if (!product) {
      throw ApiError.notFound('Product not found');
    }
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    if (!(await hasReceived(customer._id.toString(), productId))) {
      throw ApiError.forbidden('You can review a product once it has been delivered to you');
    }

    const { rating, title = '', body = '' } = req.body;
    const review = await Review.findOneAndUpdate(
      { product: productId, customer: customer._id },
      { $set: { rating, title, body, status: 'pending' } },
      { upsert: true, returnDocument: 'after', runValidators: true },
    ).select('rating title body status');
    notifyStaff({
      type: 'review.created',
      title: `${rating}-star review to check`,
      body: `${customer.name} reviewed ${product.title}`,
      data: { productId },
    });
    res.json({ success: true, data: review });
  }),
);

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

    const paymentMethod = req.body.paymentMethod as PaymentMethod;
    const store = await StoreConfig.findOne();
    if (store && !store.featureFlags[PAYMENT_FLAGS[paymentMethod]]) {
      throw ApiError.badRequest('This payment method is not available right now');
    }

    const order = await placeOrder({
      customer,
      lines: cart.items.map((item) => ({
        productId: item.product.toString(),
        sku: item.sku,
        quantity: item.quantity,
      })),
      shippingAddress: req.body.shippingAddress,
      paymentMethod,
      // No gateway confirms a payment here, so staff mark it paid once the money has arrived.
      paymentStatus: 'pending',
      couponCode: req.body.couponCode || undefined,
      channel: 'app',
      actor: { id: req.user!.id, ip: req.ip },
    });
    await Cart.updateOne({ user: req.user!.id }, { $set: { items: [] } });

    res.status(201).json({ success: true, data: order });
  }),
);

router.post(
  '/payments/razorpay/order',
  authenticate,
  authorize(PERMISSIONS.ORDERS_OWN),
  validate({ body: checkoutSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const cart = await Cart.findOne({ user: req.user!.id });
    if (!cart || cart.items.length === 0) {
      throw ApiError.badRequest('Your cart is empty');
    }

    const store = await StoreConfig.findOne();
    if (store && !store.featureFlags.razorpayEnabled) {
      throw ApiError.badRequest('Razorpay is not enabled for this store');
    }

    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );

    const order = await placeOrder({
      customer,
      lines: cart.items.map((item) => ({
        productId: item.product.toString(),
        sku: item.sku,
        quantity: item.quantity,
      })),
      shippingAddress: req.body.shippingAddress,
      paymentMethod: 'razorpay',
      paymentStatus: 'pending',
      couponCode: req.body.couponCode || undefined,
      channel: 'app',
      actor: { id: req.user!.id, ip: req.ip },
    });

    try {
      const rzp = await createRazorpayOrder({
        amountRupees: order.pricing.grandTotal,
        currency: store?.currency || 'INR',
        receipt: order.orderNumber,
        notes: {
          orderId: order._id.toString(),
          orderNumber: order.orderNumber,
        },
      });

      order.payment.razorpayOrderId = rzp.id;
      await order.save();

      res.status(201).json({
        success: true,
        data: {
          order,
          razorpay: {
            keyId: rzp.keyId,
            orderId: rzp.id,
            amount: rzp.amount,
            currency: rzp.currency,
            name: store?.name || 'Store',
            description: `Order ${order.orderNumber}`,
            prefill: {
              name: req.user!.name,
              email: req.user!.email,
              contact: req.body.shippingAddress.phone || customer.phone || '',
            },
          },
        },
      });
    } catch (err) {
      // Release reserved stock if Razorpay order creation fails
      await markOrderPaymentFailed(
        order,
        err instanceof Error ? err.message : 'Razorpay order creation failed',
        req.user!.id,
      );
      throw err;
    }
  }),
);

router.post(
  '/payments/razorpay/verify',
  authenticate,
  authorize(PERMISSIONS.ORDERS_OWN),
  validate({ body: razorpayVerifySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const order = await Order.findOne({
      _id: req.body.orderId,
      customer: customer._id,
    });
    if (!order) {
      throw ApiError.notFound('Order not found');
    }
    if (
      order.payment.razorpayOrderId &&
      order.payment.razorpayOrderId !== req.body.razorpayOrderId
    ) {
      throw ApiError.badRequest('Razorpay order ID mismatch');
    }

    const valid = verifyRazorpayPaymentSignature({
      razorpayOrderId: req.body.razorpayOrderId,
      razorpayPaymentId: req.body.razorpayPaymentId,
      razorpaySignature: req.body.razorpaySignature,
    });
    if (!valid) {
      await markOrderPaymentFailed(order, 'Invalid payment signature', req.user!.id);
      throw ApiError.badRequest('Payment signature verification failed');
    }

    const settled = await finalizePaidOrder(order, {
      razorpayPaymentId: req.body.razorpayPaymentId,
      razorpaySignature: req.body.razorpaySignature,
      actorUserId: req.user!.id,
      source: 'client_verify',
    });

    res.json({ success: true, data: settled });
  }),
);

router.post(
  '/payments/razorpay/failure',
  authenticate,
  authorize(PERMISSIONS.ORDERS_OWN),
  validate({ body: razorpayFailureSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const order = await Order.findOne({
      _id: req.body.orderId,
      customer: customer._id,
    });
    if (!order) {
      throw ApiError.notFound('Order not found');
    }

    const updated = await markOrderPaymentFailed(
      order,
      req.body.reason || 'Payment cancelled by user',
      req.user!.id,
    );
    res.json({ success: true, data: updated });
  }),
);

const CLOSED_STATUSES: OrderStatus[] = ['delivered', 'cancelled', 'refunded'];

const ordersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  status: z.enum(['all', 'open', 'closed']).default('all'),
});

// Paged: a loyal shopper's history can run to hundreds of orders.
router.get(
  '/orders',
  authenticate,
  authorize(PERMISSIONS.ORDERS_OWN),
  validate({ query: ordersQuerySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, limit, status } = req.query as unknown as z.infer<typeof ordersQuerySchema>;
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const mine = { customer: customer._id };
    const filter =
      status === 'open'
        ? { ...mine, status: { $nin: CLOSED_STATUSES } }
        : status === 'closed'
          ? { ...mine, status: { $in: CLOSED_STATUSES } }
          : mine;

    const [items, total, all, closed] = await Promise.all([
      Order.find(filter)
        .select('-internalNotes')
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Order.countDocuments(filter),
      Order.countDocuments(mine),
      Order.countDocuments({ ...mine, status: { $in: CLOSED_STATUSES } }),
    ]);
    res.json({
      success: true,
      data: {
        items,
        pagination: { ...paginationMeta(page, limit, total), hasMore: page * limit < total },
        counts: { all, open: all - closed, closed },
      },
    });
  }),
);

router.post(
  '/coupons/validate',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  validate({ body: validateCouponSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const evaluated = await evaluateCoupon(
      req.body.code,
      req.body.orderSubtotal,
      customer._id.toString(),
    );
    res.json({ success: true, data: evaluated });
  }),
);

router.get(
  '/profile',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    res.json({ success: true, data: serializeProfile(customer) });
  }),
);

// Email stays fixed: it is the sign-in identity shared with the User record.
router.patch(
  '/profile',
  authenticate,
  authorize(PERMISSIONS.STOREFRONT_READ),
  validate({ body: profileSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const customer = await ensureCustomerProfile(
      req.user!.id,
      req.user!.name,
      req.user!.email,
    );
    const { name, phone, dateOfBirth, gender } = req.body as z.infer<typeof profileSchema>;

    if (name !== undefined) customer.name = name;
    if (phone !== undefined) customer.phone = phone || undefined;
    if (dateOfBirth !== undefined) {
      customer.dateOfBirth = dateOfBirth ? new Date(`${dateOfBirth}T00:00:00Z`) : undefined;
    }
    if (gender !== undefined) customer.gender = gender ?? undefined;
    await customer.save();

    if (name !== undefined) {
      await User.updateOne({ _id: req.user!.id }, { $set: { name } });
    }
    res.json({ success: true, data: serializeProfile(customer) });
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
    })
      .select(PUBLIC_PRODUCT_FIELDS)
      .populate('categories', 'name slug');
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
    })
      .select(PUBLIC_PRODUCT_FIELDS)
      .populate('categories', 'name slug');
    res.json({ success: true, data: { saved: !exists, items } });
  }),
);

export const storefrontRoutes = router;
