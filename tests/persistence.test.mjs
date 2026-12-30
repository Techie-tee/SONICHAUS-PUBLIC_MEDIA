import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalFile, transact } from '../server/db/persistence.ts';
import { SlotConflict } from '../server/db/store.ts';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'test.sqlite');
}

test('An independent process can reopen a committed database and a session', async t => {
  const file = fixture(t);
  const a = new LocalFile(file);
  const b = new LocalFile(file);
  const identity = await transact(db => db.info().id, a);
  const token = await transact(db => {
    db.addAuditLog('TEST_WRITE', 'runner', 'remember me');
    return db.startSession(db.get('adminUsers')[0]);
  }, a);
  await transact(db => {
    assert.equal(db.info().id, identity);
    assert.equal(db.get('auditLogs')[0].action, 'TEST_WRITE');
    assert.ok(db.session(token));
    db.logout(token);
  }, b);
  assert.equal(await transact(db => db.session(token), a), undefined);
});

test('Concurrent bookings have one winner, cancellation frees the slot', async t => {
  const file = fixture(t);
  const store = new LocalFile(file);
  const date = '2099-09-18';
  const timeSlot = '09:00 - 11:00';
  const book = db => {
    if (!db.checkSlotAvailable(date, timeSlot)) return 'taken';
    return db.createBooking({ ...db.get('bookings')[0], date, timeSlot,
      bookingStatus: 'pending_payment' }).reference;
  };
  await transact(db => db.info(), store);
  const attempts = await Promise.all([transact(book, store), transact(book, new LocalFile(file))]);
  assert.equal(attempts.filter(x => x === 'taken').length, 1);
  const id = attempts.find(x => x !== 'taken');
  await transact(db => {
    const booking = db.get('bookings').find(b => b.reference === id);
    assert.ok(booking);
    assert.throws(() => db.createBooking(booking), SlotConflict);
    db.updateBooking(id, { bookingStatus: 'cancelled' });
  }, store);
  assert.notEqual(await transact(book, store), 'taken');
});

test('Concurrent updates merge by replaying the transaction on the latest version', async t => {
  const store = new LocalFile(fixture(t));
  await transact(db => db.info(), store);
  await Promise.all(['A', 'B', 'C'].map(id =>
    transact(db => db.addAuditLog('CONCURRENT_' + id, 'test', 'concurrent'), store)));
  const logs = await transact(db => db.get('auditLogs'), store);
  assert.equal(logs.filter(row => row.action.startsWith('CONCURRENT_')).length, 3);
});

test('A failed save propagates and corrupt data never falls back to seed data', async t => {
  const store = new LocalFile(fixture(t));
  const count = await transact(db => db.get('payments').length, store);
  await assert.rejects(transact(db => db.set('payments', []), {
    read: () => store.read(),
    publish: async () => { throw new Error('Storage unavailable'); },
  }), /Storage unavailable/);
  assert.equal(await transact(db => db.get('payments').length, store), count);
  await assert.rejects(transact(db => db.info(), {
    read: async () => ({ image: new Uint8Array([1, 2, 3]), version: 'bad' }),
    publish: async () => assert.fail('must not overwrite a damaged database'),
  }), /database|file/i);
});
