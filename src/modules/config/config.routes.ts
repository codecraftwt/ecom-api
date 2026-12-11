import { Request, Response, Router } from 'express';
import { emitAdminEvent } from '../../config/socket.js';
import { PERMISSIONS } from '../../constants/permissions.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { StoreConfig } from '../../models/StoreConfig.js';
import { StoreTheme } from '../../models/StoreTheme.js';
import { recordAudit } from '../../services/audit.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { updateStoreConfigSchema, updateThemeSchema } from './config.schema.js';

const router = Router();

async function ensureStoreConfig() {
  let config = await StoreConfig.findOne();
  if (!config) {
    config = await StoreConfig.create({});
  }
  return config;
}

async function ensureStoreTheme() {
  let theme = await StoreTheme.findOne();
  if (!theme) {
    theme = await StoreTheme.create({});
  }
  return theme;
}

// Public bootstrap endpoint for both emweb & emapp
router.get(
  '/bootstrap',
  asyncHandler(async (_req: Request, res: Response) => {
    const [store, theme] = await Promise.all([ensureStoreConfig(), ensureStoreTheme()]);
    res.json({
      success: true,
      data: {
        store,
        theme,
      },
    });
  }),
);

router.patch(
  '/theme',
  authenticate,
  authorize(PERMISSIONS.THEME_WRITE),
  validate({ body: updateThemeSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const theme = await ensureStoreTheme();
    const { branding, colors, typography, radius, defaultMode } = req.body;

    if (branding) {
      theme.branding = { ...theme.branding, ...branding };
    }
    if (colors?.light) {
      theme.colors.light = { ...theme.colors.light, ...colors.light };
    }
    if (colors?.dark) {
      theme.colors.dark = { ...theme.colors.dark, ...colors.dark };
    }
    if (typography) {
      theme.typography = { ...theme.typography, ...typography };
    }
    if (radius) {
      theme.radius = { ...theme.radius, ...radius };
    }
    if (defaultMode) {
      theme.defaultMode = defaultMode;
    }

    await theme.save();
    recordAudit({
      actorId: req.user!.id,
      action: 'theme.updated',
      resource: 'store_theme',
      resourceId: theme._id.toString(),
      summary: 'Updated white-label store theme',
      ip: req.ip,
    });
    emitAdminEvent('theme:updated', theme);
    res.json({ success: true, data: theme });
  }),
);

router.patch(
  '/store',
  authenticate,
  authorize(PERMISSIONS.SETTINGS_WRITE),
  validate({ body: updateStoreConfigSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    const store = await ensureStoreConfig();
    const { featureFlags, paymentConfig, taxConfig, shippingConfig, ...rest } = req.body;

    Object.assign(store, rest);
    if (featureFlags) {
      store.featureFlags = { ...store.featureFlags, ...featureFlags };
    }
    if (paymentConfig) {
      store.paymentConfig = { ...store.paymentConfig, ...paymentConfig };
    }
    if (taxConfig) {
      store.taxConfig = { ...store.taxConfig, ...taxConfig };
    }

    if (shippingConfig) {
      store.shippingConfig = { ...store.shippingConfig, ...shippingConfig };
    }

    await store.save();
    recordAudit({
      actorId: req.user!.id,
      action: 'store.updated',
      resource: 'store_config',
      resourceId: store._id.toString(),
      summary: `Updated store configuration (${Object.keys(req.body).join(', ')})`,
      ip: req.ip,
    });
    emitAdminEvent('theme:updated', null);
    res.json({ success: true, data: store });
  }),
);

export const configRoutes = router;
