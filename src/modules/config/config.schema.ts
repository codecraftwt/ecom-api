import { z } from 'zod';
import { isValidTimezone } from '../../utils/query.js';

const hexColor = z.string().regex(/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/, 'Invalid hex color');

const colorTokensSchema = z
  .object({
    primary: hexColor,
    primaryForeground: hexColor,
    secondary: hexColor,
    accent: hexColor,
    background: hexColor,
    surface: hexColor,
    text: hexColor,
    textMuted: hexColor,
    border: hexColor,
    success: hexColor,
    warning: hexColor,
    error: hexColor,
  })
  .partial();

export const updateThemeSchema = z.object({
  branding: z
    .object({
      logoLightUrl: z.string().optional(),
      logoDarkUrl: z.string().optional(),
      iconUrl: z.string().optional(),
      faviconUrl: z.string().optional(),
    })
    .optional(),
  colors: z
    .object({
      light: colorTokensSchema.optional(),
      dark: colorTokensSchema.optional(),
    })
    .optional(),
  typography: z
    .object({
      fontFamily: z.string().min(1),
      headingFontFamily: z.string().min(1),
    })
    .partial()
    .optional(),
  radius: z
    .object({
      sm: z.string().min(1),
      md: z.string().min(1),
      lg: z.string().min(1),
    })
    .partial()
    .optional(),
  defaultMode: z.enum(['light', 'dark', 'system']).optional(),
});

export const updateStoreConfigSchema = z.object({
  name: z.string().min(2).max(100).optional(),
  tagline: z.string().max(160).optional(),
  supportEmail: z.string().email().optional().or(z.literal('')),
  supportPhone: z.string().max(30).optional(),
  currency: z.string().length(3).optional(),
  currencySymbol: z.string().min(1).max(5).optional(),
  timezone: z
    .string()
    .refine(isValidTimezone, 'Use a timezone name such as Asia/Kolkata')
    .optional(),
  locale: z.string().min(2).optional(),
  shippingConfig: z
    .object({ flatFee: z.number().min(0), freeAbove: z.number().min(0) })
    .partial()
    .optional(),
  featureFlags: z
    .object({
      reviews: z.boolean(),
      coupons: z.boolean(),
      inventoryAlerts: z.boolean(),
      codEnabled: z.boolean(),
      razorpayEnabled: z.boolean(),
    })
    .partial()
    .optional(),
  paymentConfig: z
    .object({
      razorpayKeyId: z.string().trim(),
    })
    .partial()
    .optional(),
  taxConfig: z
    .object({
      enabled: z.boolean(),
      ratePercent: z.number().min(0).max(100),
      pricesIncludeTax: z.boolean(),
    })
    .partial()
    .optional(),
});
