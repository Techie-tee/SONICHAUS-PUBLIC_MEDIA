import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSchema, Booking, AuditLog, AdminUser } from './types.ts';

export function hashPassword(password: string) {
  // Compatibility with the offline demo data only.
  return createHash('sha256').update(password + '_sv_salt_2026').digest('hex');
}

function sessionKey(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export class SlotConflict extends Error {}

// Each transaction owns a separate SQLite connection. Only a successfully
// committed image can be published, never a partly updated booking/payment.
export class DatabaseStore {
  private readonly sql = new DatabaseSync(':memory:');
  changed = false;

  constructor(image?: Uint8Array) {
    if (image !== undefined) {
      if (!image.byteLength) throw new Error('Empty database image');
      this.sql.deserialize(image);
      if (this.sql.prepare('PRAGMA user_version').get()?.user_version !== 1) {
        throw new Error('Unsupported database schema');
      }
      return;
    }

    const seed: DatabaseSchema = JSON.parse(readFileSync(resolve('data/database.json'), 'utf8'));
    this.sql.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE meta (id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
      CREATE TABLE records (
        collection TEXT NOT NULL, position INTEGER NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload)),
        PRIMARY KEY (collection, position)
      );
      CREATE UNIQUE INDEX booking_reference ON records(json_extract(payload, '$.reference'))
        WHERE collection = 'bookings';
      CREATE UNIQUE INDEX reserved_slot ON records(
        json_extract(payload, '$.date'), json_extract(payload, '$.timeSlot')
      ) WHERE collection = 'bookings' AND json_extract(payload, '$.bookingStatus') <> 'cancelled';
      CREATE TABLE sessions (
        digest TEXT PRIMARY KEY, email TEXT NOT NULL, role TEXT NOT NULL, expires INTEGER NOT NULL
      );
    `);
    this.sql.prepare('INSERT INTO meta VALUES (?, ?)').run(randomUUID(), new Date().toISOString());
    if (process.env.VERCEL) {
      for (const admin of seed.adminUsers) admin.passwordHash = '';
    }
    for (const key of Object.keys(seed) as (keyof DatabaseSchema)[]) this.set(key, seed[key]);
    this.changed = false;
  }

  info() {
    return this.sql.prepare('SELECT id, created_at AS createdAt FROM meta').get();
  }

  image() { return this.sql.serialize(); }
  close() { this.sql.close(); }

  get<K extends keyof DatabaseSchema>(key: K): DatabaseSchema[K] {
    const rows = this.sql.prepare(
      'SELECT payload FROM records WHERE collection = ? ORDER BY position'
    ).all(key);
    const items: unknown[] = rows.map(row => JSON.parse(String(row.payload)));
    return (key === 'siteSettings' ? items[0] : items) as DatabaseSchema[K];
  }

  set<K extends keyof DatabaseSchema>(key: K, value: DatabaseSchema[K]) {
    const items = Array.isArray(value) ? value : [value];
    const insert = this.sql.prepare('INSERT INTO records VALUES (?, ?, ?)');
    this.sql.exec('BEGIN');
    try {
      this.sql.prepare('DELETE FROM records WHERE collection = ?').run(key);
      items.forEach((item, i) => insert.run(key, i, JSON.stringify(item)));
      this.sql.exec('COMMIT');
      this.changed = true;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      if (error instanceof Error && error.message.includes('reserved_slot')) throw new SlotConflict();
      throw error;
    }
  }

  startSession(user: AdminUser) {
    const token = randomBytes(32).toString('hex');
    this.sql.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
    this.sql.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(
      sessionKey(token), user.email, user.role, Date.now() + 86_400_000
    );
    this.changed = true;
    return token;
  }

  session(token: string) {
    const row = this.sql.prepare('SELECT email FROM sessions WHERE digest = ? AND expires > ?')
      .get(sessionKey(token), Date.now());
    return row && this.get('adminUsers').find(u => u.email === row.email);
  }

  logout(token: string) {
    if (this.sql.prepare('DELETE FROM sessions WHERE digest = ?').run(sessionKey(token)).changes) {
      this.changed = true;
    }
  }

  addAuditLog(action: string, user: string, details: string) {
    const log: AuditLog = {
      id: 'log_' + randomUUID(), action, user, details, timestamp: new Date().toISOString(),
    };
    this.set('auditLogs', [log, ...this.get('auditLogs')].slice(0, 500));
  }

  checkSlotAvailable(date: string, timeSlot: string): boolean {
    return !this.sql.prepare(`
      SELECT 1 FROM records WHERE collection = 'bookings'
        AND json_extract(payload, '$.bookingStatus') <> 'cancelled'
        AND json_extract(payload, '$.date') = ?
        AND json_extract(payload, '$.timeSlot') = ?
    `).get(date, timeSlot);
  }

  createBooking(input: Omit<Booking, 'reference' | 'createdAt' | 'updatedAt'>): Booking {
    const now = new Date().toISOString();
    const booking = {
      ...input,
      reference: 'SV-' + now.slice(0, 10).replaceAll('-', '') + '-' + randomBytes(16).toString('hex'),
      createdAt: now, updatedAt: now,
    };
    this.set('bookings', [booking, ...this.get('bookings')]);
    this.addAuditLog('BOOKING_CREATED', booking.clientEmail,
      `Booking ${booking.reference} for ${booking.serviceName} on ${booking.date}`);
    return booking;
  }

  updateBooking(reference: string, updates: Partial<Booking>): Booking | null {
    const bookings = this.get('bookings');
    const index = bookings.findIndex(b => b.reference === reference);
    if (index === -1) return null;
    bookings[index] = { ...bookings[index], ...updates, updatedAt: new Date().toISOString() };
    this.set('bookings', bookings);
    this.addAuditLog('BOOKING_UPDATED', 'system',
      `Booking ${reference} updated: ${Object.keys(updates).join(', ')}`);
    return bookings[index];
  }
}
