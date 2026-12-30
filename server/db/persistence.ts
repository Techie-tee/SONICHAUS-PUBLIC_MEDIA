import { get, put, BlobPreconditionFailedError } from '@vercel/blob';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseStore } from './store.ts';

type Snapshot = { image: Uint8Array; version: string };
export interface Storage {
  read(): Promise<Snapshot | null>;
  // Return false only for a competing write. Other failures must reach the caller.
  publish(image: Uint8Array, previous?: string): Promise<boolean>;
}

export class PrivateBlob implements Storage {
  private readonly key = process.env.VERCEL_ENV === 'production'
    ? 'studio/production.sqlite' : 'studio/preview.sqlite';

  async read() {
    const current = await get(this.key, { access: 'private', useCache: false });
    if (current === null) return null;
    if (current.statusCode !== 200 || !current.blob.etag) throw new Error('Missing version');
    return {
      image: new Uint8Array(await new Response(current.stream).arrayBuffer()),
      version: current.blob.etag,
    };
  }

  async publish(image: Uint8Array, previous?: string) {
    try {
      await put(this.key, Buffer.from(image), {
        access: 'private', addRandomSuffix: false, contentType: 'application/vnd.sqlite3',
        ...(previous ? { allowOverwrite: true, ifMatch: previous } : { allowOverwrite: false }),
      });
      return true;
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) return false;
      // A simultaneous first request may have initialized the file already.
      if (!previous && await this.read()) return false;
      throw error;
    }
  }
}

// Single-process local development. Production never uses a filesystem fallback.
export class LocalFile implements Storage {
  private path: string;
  constructor(path: string) { this.path = path; }
  private current() {
    if (!existsSync(this.path)) return null;
    const image = readFileSync(this.path);
    return { image, version: createHash('sha256').update(image).digest('hex') };
  }
  async read() { return this.current(); }
  async publish(image: Uint8Array, previous?: string) {
    if (this.current()?.version !== previous) return false;
    const temp = this.path + '.' + randomUUID();
    writeFileSync(temp, image, { mode: 0o600 });
    renameSync(temp, this.path);
    return true;
  }
}

const storage: Storage = process.env.VERCEL
  ? new PrivateBlob()
  : new LocalFile('data/studio.sqlite');

// Re-run the entire operation on a fresh image on conflicts, including slot
// validation. Never send an HTTP success until the conditional write succeeds.
export async function transact<T>(
  operation: (db: DatabaseStore) => T | Promise<T>, backend: Storage = storage,
): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const snapshot = await backend.read();
    const db = new DatabaseStore(snapshot?.image);
    try {
      if (!snapshot) {
        // Establish one database identity before running any application code.
        await backend.publish(db.image());
        continue;
      }
      const result = await operation(db);
      if (!db.changed || await backend.publish(db.image(), snapshot.version)) return result;
    } finally {
      db.close();
    }
  }
  throw new Error('Too many concurrent writes');
}
