import mongoose from 'mongoose';

const DEFAULT_MONGODB_URI = 'mongodb://127.0.0.1:27017/ecom';
let connectPromise: Promise<typeof mongoose> | null = null;

export async function connectDB(): Promise<void> {
  if (mongoose.connection.readyState === 1) {
    return;
  }

  const mongoUri = process.env.MONGODB_URI || DEFAULT_MONGODB_URI;

  try {
    if (!connectPromise) {
      connectPromise = mongoose.connect(mongoUri);
    }
    const conn = await connectPromise;
    console.log(`MongoDB connected: ${conn.connection.host}/${conn.connection.name}`);
  } catch (error) {
    connectPromise = null;
    console.error('MongoDB connection error:', error);
    if (process.env.VERCEL) {
      throw error;
    }
    process.exit(1);
  }
}

export function getDbStatus(): string {
  const states: Record<number, string> = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };
  return states[mongoose.connection.readyState] ?? 'unknown';
}
