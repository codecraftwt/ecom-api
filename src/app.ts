import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { Express, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { connectDB, getDbStatus } from './config/db.js';
import { env } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { analyticsRoutes } from './modules/analytics/analytics.routes.js';
import { auditRoutes } from './modules/audit/audit.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { bannerRoutes } from './modules/banners/banners.routes.js';
import { cartRoutes } from './modules/carts/carts.routes.js';
import { categoryRoutes } from './modules/categories/categories.routes.js';
import { configRoutes } from './modules/config/config.routes.js';
import { couponRoutes } from './modules/coupons/coupons.routes.js';
import { customerRoutes } from './modules/customers/customers.routes.js';
import { inventoryRoutes } from './modules/inventory/inventory.routes.js';
import { mediaRoutes } from './modules/media/media.routes.js';
import { notificationRoutes } from './modules/notifications/notifications.routes.js';
import { orderRoutes } from './modules/orders/orders.routes.js';
import { paymentRoutes } from './modules/payments/payments.routes.js';
import { productRoutes } from './modules/products/products.routes.js';
import { reviewRoutes } from './modules/reviews/reviews.routes.js';
import { roleRoutes } from './modules/roles/roles.routes.js';
import { searchRoutes } from './modules/search/search.routes.js';
import { supportRoutes } from './modules/support/support.routes.js';
import { supportAdminRoutes } from './modules/support/supportAdmin.routes.js';
import { storefrontRoutes } from './modules/storefront/storefront.routes.js';
import { userRoutes } from './modules/users/users.routes.js';
import { razorpayWebhookRoutes } from './modules/webhooks/razorpayWebhook.routes.js';

export function createApp(): Express {
  const app = express();
  app.set('trust proxy', 1);

  const applyHelmet = (
    typeof helmet === 'function'
      ? helmet
      : (helmet as unknown as { default: (opts?: Record<string, unknown>) => express.RequestHandler }).default
  ) as (opts?: Record<string, unknown>) => express.RequestHandler;

  app.use(
    applyHelmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.use(
    cors({
      origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN.split(',').map((o) => o.trim()),
      credentials: true,
    }),
  );
  // Webhooks need the raw body Buffer for HMAC signature verification before express.json()
  app.use(
    '/api/v1/webhooks',
    express.raw({ type: 'application/json', limit: '2mb' }),
    razorpayWebhookRoutes,
  );
  // JSON lists shrink to a fraction over the network; images are already compressed and skipped.
  app.use(compression({ threshold: 1024 }));
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  if (process.env.VERCEL) {
    app.use(async (_req, _res, next) => {
      try {
        await connectDB();
        next();
      } catch (err) {
        next(err);
      }
    });
  }

  const applyRateLimit = (
    typeof rateLimit === 'function'
      ? rateLimit
      : (rateLimit as unknown as { default: (opts?: Record<string, unknown>) => express.RequestHandler }).default
  ) as (opts?: Record<string, unknown>) => express.RequestHandler;

  const authLimiter = applyRateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: { code: 'RATE_LIMITED', message: 'Too many requests, please try again later.' },
    },
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'emapi',
      database: getDbStatus(),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1', (_req: Request, res: Response) => {
    res.json({
      success: true,
      message: 'emapi v1 is running',
      clients: ['emweb', 'emapp'],
    });
  });

  app.use('/api/v1/auth', authLimiter, authRoutes);
  app.use('/api/v1/config', configRoutes);
  app.use('/api/v1/media', mediaRoutes);
  app.use('/api/v1/categories', categoryRoutes);
  app.use('/api/v1/products', productRoutes);
  app.use('/api/v1/customers', customerRoutes);
  app.use('/api/v1/orders', orderRoutes);
  app.use('/api/v1/coupons', couponRoutes);
  app.use('/api/v1/analytics', analyticsRoutes);
  app.use('/api/v1/audit-logs', auditRoutes);
  app.use('/api/v1/notifications', notificationRoutes);
  app.use('/api/v1/payments', paymentRoutes);
  app.use('/api/v1/inventory', inventoryRoutes);
  app.use('/api/v1/carts', cartRoutes);
  app.use('/api/v1/banners', bannerRoutes);
  app.use('/api/v1/reviews', reviewRoutes);
  app.use('/api/v1/search', searchRoutes);
  app.use('/api/v1/storefront', storefrontRoutes);
  app.use('/api/v1/support', supportRoutes);
  app.use('/api/v1/support-tickets', supportAdminRoutes);
  app.use('/api/v1/users', userRoutes);
  app.use('/api/v1/roles', roleRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

const app = createApp();
export default app;
