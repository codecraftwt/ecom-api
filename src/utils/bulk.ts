import { ApiError } from './ApiError.js';

export interface BulkResult {
  updated: number;
  failed: Array<{ id: string; message: string }>;
}

/** Runs one action per record, so a record that can't change doesn't stop the others. */
export async function runBulk(
  ids: string[],
  action: (id: string) => Promise<unknown>,
): Promise<BulkResult> {
  const result: BulkResult = { updated: 0, failed: [] };
  for (const id of new Set(ids)) {
    try {
      await action(id);
      result.updated += 1;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      result.failed.push({ id, message: err.message });
    }
  }
  return result;
}
