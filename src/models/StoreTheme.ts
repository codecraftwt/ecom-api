import mongoose, { Document, Schema } from 'mongoose';

export interface ThemeColorTokens {
  primary: string;
  primaryForeground: string;
  secondary: string;
  accent: string;
  background: string;
  surface: string;
  text: string;
  textMuted: string;
  border: string;
  success: string;
  warning: string;
  error: string;
}

export interface IStoreTheme extends Document {
  branding: {
    logoLightUrl?: string;
    logoDarkUrl?: string;
    iconUrl?: string;
    faviconUrl?: string;
  };
  colors: {
    light: ThemeColorTokens;
    dark: ThemeColorTokens;
  };
  typography: {
    fontFamily: string;
    headingFontFamily: string;
  };
  radius: {
    sm: string;
    md: string;
    lg: string;
  };
  defaultMode: 'light' | 'dark' | 'system';
  createdAt: Date;
  updatedAt: Date;
}

const colorTokensSchema = new Schema<ThemeColorTokens>(
  {
    primary: { type: String, required: true },
    primaryForeground: { type: String, required: true },
    secondary: { type: String, required: true },
    accent: { type: String, required: true },
    background: { type: String, required: true },
    surface: { type: String, required: true },
    text: { type: String, required: true },
    textMuted: { type: String, required: true },
    border: { type: String, required: true },
    success: { type: String, required: true },
    warning: { type: String, required: true },
    error: { type: String, required: true },
  },
  { _id: false },
);

export const DEFAULT_LIGHT_COLORS: ThemeColorTokens = {
  primary: '#2563EB',
  primaryForeground: '#FFFFFF',
  secondary: '#0F172A',
  accent: '#7C3AED',
  background: '#F8FAFC',
  surface: '#FFFFFF',
  text: '#0F172A',
  textMuted: '#64748B',
  border: '#E2E8F0',
  success: '#16A34A',
  warning: '#D97706',
  error: '#DC2626',
};

export const DEFAULT_DARK_COLORS: ThemeColorTokens = {
  primary: '#3B82F6',
  primaryForeground: '#FFFFFF',
  secondary: '#E2E8F0',
  accent: '#8B5CF6',
  background: '#0B1120',
  surface: '#111827',
  text: '#F8FAFC',
  textMuted: '#94A3B8',
  border: '#1F2937',
  success: '#22C55E',
  warning: '#F59E0B',
  error: '#EF4444',
};

const storeThemeSchema = new Schema<IStoreTheme>(
  {
    branding: {
      logoLightUrl: { type: String, default: '' },
      logoDarkUrl: { type: String, default: '' },
      iconUrl: { type: String, default: '' },
      faviconUrl: { type: String, default: '' },
    },
    colors: {
      light: { type: colorTokensSchema, default: () => ({ ...DEFAULT_LIGHT_COLORS }) },
      dark: { type: colorTokensSchema, default: () => ({ ...DEFAULT_DARK_COLORS }) },
    },
    typography: {
      fontFamily: { type: String, default: 'Inter, system-ui, sans-serif' },
      headingFontFamily: { type: String, default: 'Inter, system-ui, sans-serif' },
    },
    radius: {
      sm: { type: String, default: '6px' },
      md: { type: String, default: '10px' },
      lg: { type: String, default: '16px' },
    },
    defaultMode: { type: String, enum: ['light', 'dark', 'system'], default: 'light' },
  },
  { timestamps: true },
);

export const StoreTheme = mongoose.model<IStoreTheme>('StoreTheme', storeThemeSchema);
