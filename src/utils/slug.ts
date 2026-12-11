import { Model } from 'mongoose';

export function toSlug(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export async function generateUniqueSlug<T>(
  model: Model<T>,
  value: string,
  fallback: string,
  excludeId?: string,
): Promise<string> {
  const base = toSlug(value) || fallback;
  let candidate = base;
  let counter = 1;
  while (
    await model.exists({ slug: candidate, ...(excludeId ? { _id: { $ne: excludeId } } : {}) })
  ) {
    counter += 1;
    candidate = `${base}-${counter}`;
  }
  return candidate;
}
