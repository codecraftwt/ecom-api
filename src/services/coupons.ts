import { Coupon } from '../models/Coupon.js';
import { Order } from '../models/Order.js';
import { StoreConfig } from '../models/StoreConfig.js';
import { ApiError } from '../utils/ApiError.js';

export async function evaluateCoupon(rawCode: string, subtotal: number, customerId?: string) {
  const store = await StoreConfig.findOne().select('featureFlags').lean();
  if (store && !store.featureFlags.coupons) {
    throw ApiError.badRequest('Coupon codes are not accepted right now');
  }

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
  if (coupon.perCustomerLimit && customerId) {
    const used = await Order.countDocuments({
      customer: customerId,
      couponCode: code,
      status: { $ne: 'cancelled' },
    });
    if (used >= coupon.perCustomerLimit) {
      throw ApiError.badRequest('You have already used this coupon');
    }
  }

  let discountAmount = 0;
  if (coupon.type === 'percentage') {
    discountAmount = (subtotal * Math.min(100, coupon.value)) / 100;
    if (coupon.maxDiscountAmount !== undefined && coupon.maxDiscountAmount !== null) {
      discountAmount = Math.min(discountAmount, coupon.maxDiscountAmount);
    }
  } else if (coupon.type === 'fixed') {
    discountAmount = Math.min(subtotal, coupon.value);
  }

  return {
    code: coupon.code,
    type: coupon.type,
    discountAmount: Number(discountAmount.toFixed(2)),
    freeShipping: coupon.type === 'free_shipping',
  };
}

/** Counts one use, unless other orders took the last one in the meantime. */
export async function claimCouponUse(code: string): Promise<void> {
  const claimed = await Coupon.updateOne(
    {
      code,
      $or: [
        { usageLimit: { $exists: false } },
        { usageLimit: null },
        { $expr: { $lt: ['$usedCount', '$usageLimit'] } },
      ],
    },
    { $inc: { usedCount: 1 } },
  );
  if (claimed.modifiedCount === 0) {
    throw ApiError.badRequest('Coupon usage limit reached');
  }
}

export async function releaseCouponUse(code: string): Promise<void> {
  await Coupon.updateOne({ code, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } });
}
