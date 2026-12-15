import { Readable } from 'node:stream';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { storageService } from './GridFsStorageAdapter.js';

/**
 * Widths a picture can be asked for. A small fixed set keeps the cache small and makes every
 * phone that asks for "about 300px" share the same copy.
 */
export const VARIANT_WIDTHS = [160, 320, 480, 720, 1080] as const;

/** Formats sharp can shrink. GIFs, SVGs and icons are sent as they are. */
const RESIZABLE = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** Originals above this many pixels are not decoded, so one huge upload can't stall the API. */
const MAX_INPUT_PIXELS = 40_000_000;

/** The smallest stored width that is at least as wide as the request. */
export function pickVariantWidth(requested: number): number | null {
  if (!Number.isFinite(requested) || requested <= 0) return null;
  return VARIANT_WIDTHS.find((w) => w >= requested) ?? VARIANT_WIDTHS[VARIANT_WIDTHS.length - 1];
}

function bucket(): mongoose.mongo.GridFSBucket {
  const db = mongoose.connection.db;
  if (!db) throw new Error('MongoDB connection is not ready');
  return new mongoose.mongo.GridFSBucket(db, { bucketName: 'media_variants' });
}

const variantName = (id: string, width: number) => `${id}_w${width}.webp`;

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

/** Two phones asking for the same new size at once make it only once. */
const inFlight = new Map<string, Promise<Buffer | null>>();

async function createVariant(id: string, width: number): Promise<Buffer | null> {
  const original = await storageService.getStream(id);
  if (!original) return null;
  if (!RESIZABLE.has(original.contentType)) {
    original.stream.resume();
    return null;
  }
  const input = await readAll(original.stream);
  const output = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
    // Phone photos carry their orientation in metadata; bake it in before it is stripped.
    .rotate()
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: 78, effort: 4 })
    .toBuffer();

  // Saving can fail without losing the answer: the next request simply makes it again.
  await new Promise<void>((resolve) => {
    const upload = bucket().openUploadStream(variantName(id, width), {
      metadata: { contentType: 'image/webp', source: id, width },
    });
    upload.on('error', () => resolve());
    upload.on('finish', () => resolve());
    Readable.from(output).pipe(upload);
  });
  return output;
}

export interface ImageVariant {
  contentType: string;
  size: number;
  stream: NodeJS.ReadableStream;
}

/** A smaller copy of an uploaded picture, made the first time it is asked for. */
export async function getImageVariant(id: string, width: number): Promise<ImageVariant | null> {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const name = variantName(id, width);
  const [cached] = await bucket().find({ filename: name }).limit(1).toArray();
  if (cached) {
    return {
      contentType: 'image/webp',
      size: cached.length,
      stream: bucket().openDownloadStream(cached._id),
    };
  }

  let pending = inFlight.get(name);
  if (!pending) {
    pending = createVariant(id, width).finally(() => inFlight.delete(name));
    inFlight.set(name, pending);
  }
  const buffer = await pending;
  if (!buffer) return null;
  return { contentType: 'image/webp', size: buffer.length, stream: Readable.from(buffer) };
}

/** Removes every resized copy of a picture that is being deleted. */
export async function deleteImageVariants(id: string): Promise<void> {
  const files = await bucket()
    .find({ 'metadata.source': id })
    .project({ _id: 1 })
    .toArray();
  await Promise.all(files.map((f) => bucket().delete(f._id).catch(() => undefined)));
}
