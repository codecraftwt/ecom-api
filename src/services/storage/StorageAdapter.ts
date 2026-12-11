import { Readable } from 'node:stream';

export interface StoredFileMetadata {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  url: string;
}

export interface StoredFile extends StoredFileMetadata {
  uploadedAt: Date;
}

export interface StorageFileStream {
  stream: Readable;
  filename: string;
  contentType: string;
  size: number;
}

export interface StorageAdapter {
  upload(params: {
    buffer: Buffer;
    filename: string;
    contentType: string;
    uploadedBy?: string;
  }): Promise<StoredFileMetadata>;
  getStream(id: string): Promise<StorageFileStream | null>;
  list(params: {
    search?: RegExp;
    skip: number;
    limit: number;
  }): Promise<{ items: StoredFile[]; total: number }>;
  delete(id: string): Promise<boolean>;
}
