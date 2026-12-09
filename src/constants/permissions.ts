export const PERMISSIONS = {
  PRODUCTS_READ: 'products:read',
  PRODUCTS_WRITE: 'products:write',
  CATEGORIES_READ: 'categories:read',
  CATEGORIES_WRITE: 'categories:write',
  ORDERS_READ: 'orders:read',
  ORDERS_WRITE: 'orders:write',
  ORDERS_REFUND: 'orders:refund',
  CUSTOMERS_READ: 'customers:read',
  CUSTOMERS_WRITE: 'customers:write',
  COUPONS_READ: 'coupons:read',
  COUPONS_WRITE: 'coupons:write',
  THEME_READ: 'theme:read',
  THEME_WRITE: 'theme:write',
  SETTINGS_READ: 'settings:read',
  SETTINGS_WRITE: 'settings:write',
  USERS_READ: 'users:read',
  USERS_WRITE: 'users:write',
  ROLES_READ: 'roles:read',
  ROLES_WRITE: 'roles:write',
  ANALYTICS_READ: 'analytics:read',
  AUDIT_READ: 'audit:read',
  STOREFRONT_READ: 'storefront:read',
  CART_WRITE: 'cart:write',
  ORDERS_OWN: 'orders:own',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS] | '*';

export const ALL_PERMISSIONS = Object.values(PERMISSIONS);
