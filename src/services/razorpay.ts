import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { env } from '../config/env.js';
import { StoreConfig } from '../models/StoreConfig.js';
import { ApiError } from '../utils/ApiError.js';

export async function getRazorpayKeyId(): Promise<string> {
  if (env.RAZORPAY_KEY_ID) return env.RAZORPAY_KEY_ID;
  const config = await StoreConfig.findOne();
  return config?.paymentConfig?.razorpayKeyId || '';
}

async function getRazorpayClient(): Promise<{ client: Razorpay; keyId: string }> {
  const keyId = await getRazorpayKeyId();
  const keySecret = env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    throw ApiError.badRequest(
      'Razorpay is not configured on the server (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET missing)',
    );
  }

  return {
    keyId,
    client: new Razorpay({ key_id: keyId, key_secret: keySecret }),
  };
}

export async function createRazorpayOrder(params: {
  amountRupees: number;
  currency: string;
  receipt: string;
  notes?: Record<string, string>;
}): Promise<{ id: string; amount: number; currency: string; keyId: string }> {
  const { client, keyId } = await getRazorpayClient();
  const amountPaise = Math.round(params.amountRupees * 100);
  if (amountPaise < 100) {
    throw ApiError.badRequest('Minimum Razorpay payment amount is 1.00');
  }

  const rzpOrder = await client.orders.create({
    amount: amountPaise,
    currency: params.currency.toUpperCase(),
    receipt: params.receipt,
    notes: params.notes,
  });

  return {
    id: rzpOrder.id,
    amount: Number(rzpOrder.amount),
    currency: rzpOrder.currency,
    keyId,
  };
}

export function verifyRazorpayPaymentSignature(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}): boolean {
  const secret = env.RAZORPAY_KEY_SECRET;
  if (!secret) return false;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${params.razorpayOrderId}|${params.razorpayPaymentId}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(params.razorpaySignature, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

export function verifyRazorpayWebhookSignature(rawBody: Buffer, signature: string): boolean {
  const secret = env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false;

  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(signature, 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

export async function refundRazorpayPayment(
  paymentId: string,
  amountRupees: number,
): Promise<{ id: string; status: string } | null> {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    return null;
  }
  const { client } = await getRazorpayClient();
  const refund = await client.payments.refund(paymentId, {
    amount: Math.round(amountRupees * 100),
  });
  return { id: refund.id, status: refund.status };
}
