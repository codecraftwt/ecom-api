import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../dist/app.js';
import { connectDB } from '../dist/config/db.js';

const app = createApp();

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  await connectDB();
  return app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}
