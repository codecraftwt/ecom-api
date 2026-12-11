import { Request } from 'express';
import { Types } from 'mongoose';
import { StoreConfig } from '../models/StoreConfig.js';
import { ApiError } from './ApiError.js';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export const EXPORT_LIMIT = 10000;

export function queryString(req: Request, key: string): string {
  const value = req.query[key];
  return typeof value === 'string' ? value.trim() : '';
}

export function queryNumber(req: Request, key: string): number | undefined {
  const raw = queryString(req, key);
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw ApiError.badRequest(`"${key}" must be a number`);
  return value;
}

export function queryBoolean(req: Request, key: string): boolean | undefined {
  const raw = queryString(req, key);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return undefined;
}

/** Comma-separated values, limited to the ones that are allowed. */
export function queryList<T extends string>(req: Request, key: string, allowed: readonly T[]): T[] {
  return queryString(req, key)
    .split(',')
    .filter((value): value is T => (allowed as readonly string[]).includes(value));
}

export function queryObjectId(req: Request, key: string): Types.ObjectId | undefined {
  const raw = queryString(req, key);
  if (!raw) return undefined;
  if (!/^[0-9a-fA-F]{24}$/.test(raw)) throw ApiError.badRequest(`"${key}" is not a valid ID`);
  return new Types.ObjectId(raw);
}

export function searchRegex(value: string): RegExp {
  return new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

export function getPagination(req: Request, defaultLimit = 20) {
  const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit)) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

export function paginationMeta(page: number, limit: number, total: number) {
  return { page, limit, total, totalPages: Math.ceil(total / limit) || 1 };
}

/** `sort=-total` style sorting. `fields` maps public names to database paths. */
export function getSort(
  req: Request,
  fields: Record<string, string>,
  fallback: Record<string, 1 | -1> = { createdAt: -1 },
): Record<string, 1 | -1> {
  const raw = queryString(req, 'sort');
  const descending = raw.startsWith('-');
  const name = descending ? raw.slice(1) : raw;
  if (!Object.hasOwn(fields, name)) return { ...fallback, _id: -1 };
  return { [fields[name]]: descending ? -1 : 1, _id: -1 };
}

export function numberRange(min?: number, max?: number): Record<string, number> | undefined {
  if (min === undefined && max === undefined) return undefined;
  return {
    ...(min !== undefined ? { $gte: min } : {}),
    ...(max !== undefined ? { $lte: max } : {}),
  };
}

export async function getStoreTimezone(): Promise<string> {
  const store = await StoreConfig.findOne().select('timezone').lean();
  const timezone = store?.timezone || 'UTC';
  return isValidTimezone(timezone) ? timezone : 'UTC';
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function zoneOffsetMs(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (
    Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) -
    at.getTime()
  );
}

/** The moment a calendar day begins where the store is. */
export function startOfDay(date: string, timezone: string): Date {
  const utc = new Date(`${date}T00:00:00.000Z`);
  if (!DATE_ONLY.test(date) || Number.isNaN(utc.getTime())) {
    throw ApiError.badRequest('Dates must look like 2026-01-31');
  }
  return new Date(utc.getTime() - zoneOffsetMs(utc, timezone));
}

export function addDays(date: string, days: number): string {
  return new Date(new Date(`${date}T00:00:00.000Z`).getTime() + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

export function todayIn(timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

/** `from` and `to` are whole days in the store's timezone, both included. */
export async function getDateFilter(req: Request): Promise<Record<string, Date> | undefined> {
  const from = queryString(req, 'from');
  const to = queryString(req, 'to');
  if (!from && !to) return undefined;
  const timezone = await getStoreTimezone();
  const filter: Record<string, Date> = {};
  if (from) filter.$gte = startOfDay(from, timezone);
  if (to) {
    startOfDay(to, timezone);
    filter.$lt = startOfDay(addDays(to, 1), timezone);
  }
  return filter;
}
