import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { PERMISSIONS } from '../constants/permissions.js';
import { Role } from '../models/Role.js';
import { StoreConfig } from '../models/StoreConfig.js';
import { StoreTheme } from '../models/StoreTheme.js';
import { User } from '../models/User.js';

const DEFAULT_ROLES = [
  {
    name: 'Super Admin',
    slug: 'super-admin',
    description: 'Full unrestricted access to all platform modules and settings',
    permissions: ['*'],
    isSystem: true,
  },
  {
    name: 'Store Manager',
    slug: 'store-manager',
    description: 'Manage products, categories, orders, customers, coupons, and analytics',
    permissions: [
      PERMISSIONS.PRODUCTS_READ,
      PERMISSIONS.PRODUCTS_WRITE,
      PERMISSIONS.CATEGORIES_READ,
      PERMISSIONS.CATEGORIES_WRITE,
      PERMISSIONS.ORDERS_READ,
      PERMISSIONS.ORDERS_WRITE,
      PERMISSIONS.ORDERS_REFUND,
      PERMISSIONS.CUSTOMERS_READ,
      PERMISSIONS.CUSTOMERS_WRITE,
      PERMISSIONS.COUPONS_READ,
      PERMISSIONS.COUPONS_WRITE,
      PERMISSIONS.REVIEWS_READ,
      PERMISSIONS.REVIEWS_WRITE,
      PERMISSIONS.BANNERS_READ,
      PERMISSIONS.BANNERS_WRITE,
      PERMISSIONS.NOTIFICATIONS_SEND,
      PERMISSIONS.SUPPORT_READ,
      PERMISSIONS.SUPPORT_WRITE,
      PERMISSIONS.THEME_READ,
      PERMISSIONS.ANALYTICS_READ,
    ],
    isSystem: true,
  },
  {
    name: 'Order Fulfillment',
    slug: 'order-fulfillment',
    description: 'View products and process/ship orders',
    permissions: [
      PERMISSIONS.PRODUCTS_READ,
      PERMISSIONS.ORDERS_READ,
      PERMISSIONS.ORDERS_WRITE,
      PERMISSIONS.CUSTOMERS_READ,
    ],
    isSystem: true,
  },
  {
    name: 'Support Agent',
    slug: 'support-agent',
    description: 'View orders and assist customers',
    permissions: [
      PERMISSIONS.PRODUCTS_READ,
      PERMISSIONS.ORDERS_READ,
      PERMISSIONS.CUSTOMERS_READ,
      PERMISSIONS.CUSTOMERS_WRITE,
      PERMISSIONS.REVIEWS_READ,
      PERMISSIONS.REVIEWS_WRITE,
      PERMISSIONS.SUPPORT_READ,
      PERMISSIONS.SUPPORT_WRITE,
    ],
    isSystem: true,
  },
  {
    name: 'Customer',
    slug: 'customer',
    description: 'Storefront customer access for browsing, cart, checkout, and own orders',
    permissions: [
      PERMISSIONS.STOREFRONT_READ,
      PERMISSIONS.CART_WRITE,
      PERMISSIONS.ORDERS_OWN,
    ],
    isSystem: true,
  },
];

async function seed(): Promise<void> {
  await connectDB();

  for (const roleData of DEFAULT_ROLES) {
    await Role.findOneAndUpdate(
      { slug: roleData.slug },
      { $setOnInsert: roleData },
      { upsert: true, returnDocument: 'after' },
    );
  }
  // Roles seeded before the help center existed get its permissions; nothing else is changed.
  await Role.updateMany(
    { slug: { $in: ['store-manager', 'support-agent'] } },
    { $addToSet: { permissions: { $each: [PERMISSIONS.SUPPORT_READ, PERMISSIONS.SUPPORT_WRITE] } } },
  );
  console.log('Seeded default system roles');

  const existingConfig = await StoreConfig.findOne();
  if (!existingConfig) {
    await StoreConfig.create({
      name: 'My E-Commerce Store',
      tagline: 'Modern Commerce Platform',
      supportEmail: 'support@ecom.local',
      currency: 'INR',
      currencySymbol: '₹',
      timezone: 'Asia/Kolkata',
      locale: 'en-IN',
    });
    console.log('Seeded default StoreConfig');
  }

  const existingTheme = await StoreTheme.findOne();
  if (!existingTheme) {
    await StoreTheme.create({});
    console.log('Seeded default StoreTheme');
  }

  const superAdminRole = await Role.findOne({ slug: 'super-admin' });
  if (!superAdminRole) {
    throw new Error('Super Admin role missing after seed');
  }

  const adminEmail = process.env.SEED_ADMIN_EMAIL || 'admin@ecom.local';
  const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'Admin@123456';

  const existingAdmin = await User.findOne({ email: adminEmail });
  if (!existingAdmin) {
    const passwordHash = await bcrypt.hash(adminPassword, 12);
    await User.create({
      name: 'Super Admin',
      email: adminEmail,
      passwordHash,
      role: superAdminRole._id,
      isActive: true,
    });
    console.log(`Seeded Super Admin user: ${adminEmail}`);
  } else {
    console.log(`Super Admin user already exists: ${adminEmail}`);
  }

  await mongoose.disconnect();
  console.log('Seed completed successfully');
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
