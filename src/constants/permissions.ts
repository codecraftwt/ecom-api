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
  REVIEWS_READ: 'reviews:read',
  REVIEWS_WRITE: 'reviews:write',
  BANNERS_READ: 'banners:read',
  BANNERS_WRITE: 'banners:write',
  NOTIFICATIONS_SEND: 'notifications:send',
  SUPPORT_READ: 'support:read',
  SUPPORT_WRITE: 'support:write',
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

/** What a shopper's account can do. Holding anything else makes an account staff. */
export const CUSTOMER_PERMISSIONS: string[] = [
  PERMISSIONS.STOREFRONT_READ,
  PERMISSIONS.CART_WRITE,
  PERMISSIONS.ORDERS_OWN,
];

export function isStaffRole(permissions: string[]): boolean {
  return permissions.some((p) => !CUSTOMER_PERMISSIONS.includes(p));
}

/** Staff can only hand out access they have themselves. */
export function canGrant(own: string[], granted: string[]): boolean {
  return own.includes('*') || granted.every((p) => own.includes(p));
}
