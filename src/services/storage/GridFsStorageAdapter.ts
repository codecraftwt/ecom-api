import { Readable } from 'node:stream';
import mongoose from 'mongoose';
import {
  StorageAdapter,
  StorageFileStream,
  StoredFile,
  StoredFileMetadata,
} from './StorageAdapter.js';

export class GridFsStorageAdapter implements StorageAdapter {
  private getBucket(): mongoose.mongo.GridFSBucket {
    const db = mongoose.connection.db;
    if (!db) {
      throw new Error('MongoDB connection is not ready');
    }
    return new mongoose.mongo.GridFSBucket(db, { bucketName: 'media' });
  }

  async upload(params: {
    buffer: Buffer;
    filename: string;
    contentType: string;
    uploadedBy?: string;
  }): Promise<StoredFileMetadata> {
    const bucket = this.getBucket();
    const safeName = params.filename.replace(/[^a-zA-Z0-9._-]/g, '_');

    return new Promise((resolve, reject) => {
      const uploadStream = bucket.openUploadStream(safeName, {
        metadata: {
          contentType: params.contentType,
          uploadedBy: params.uploadedBy,
        },
      });

      uploadStream.on('error', reject);
      uploadStream.on('finish', () => {
        const id = uploadStream.id.toString();
        resolve({
          id,
          filename: safeName,
          contentType: params.contentType,
          size: params.buffer.length,
          url: `/api/v1/media/${id}`,
        });
      });

      Readable.from(params.buffer).pipe(uploadStream);
    });
  }

  async getStream(id: string): Promise<StorageFileStream | null> {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return null;
    }

    const bucket = this.getBucket();
    const objectId = new mongoose.Types.ObjectId(id);
    const files = await bucket.find({ _id: objectId }).limit(1).toArray();
    const file = files[0];
    if (!file) {
      return null;
    }

    const contentType =
      (file.metadata as { contentType?: string } | undefined)?.contentType ||
      'application/octet-stream';

    return {
      stream: bucket.openDownloadStream(objectId),
      filename: file.filename,
      contentType,
      size: file.length,
    };
  }

  async list(params: {
    search?: RegExp;
    skip: number;
    limit: number;
  }): Promise<{ items: StoredFile[]; total: number }> {
    const filter = params.search ? { filename: params.search } : {};
    const bucket = this.getBucket();
    const [files, total] = await Promise.all([
      bucket
        .find(filter)
        .sort({ uploadDate: -1 })
        .skip(params.skip)
        .limit(params.limit)
        .toArray(),
      mongoose.connection.db!.collection('media.files').countDocuments(filter),
    ]);
    return {
      total,
      items: files.map((file) => ({
        id: file._id.toString(),
        filename: file.filename,
        contentType:
          (file.metadata as { contentType?: string } | undefined)?.contentType ||
          'application/octet-stream',
        size: file.length,
        url: `/api/v1/media/${file._id.toString()}`,
        uploadedAt: file.uploadDate,
      })),
    };
  }

  async delete(id: string): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return false;
    }

    const bucket = this.getBucket();
    const objectId = new mongoose.Types.ObjectId(id);
    const files = await bucket.find({ _id: objectId }).limit(1).toArray();
    if (!files[0]) {
      return false;
    }

    await bucket.delete(objectId);
    return true;
  }
}

export const storageService: StorageAdapter = new GridFsStorageAdapter();
