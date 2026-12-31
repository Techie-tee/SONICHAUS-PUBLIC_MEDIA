import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

// Use an isolated database and replace only outbound requests. The real HTTP
// router, signature parser, conditional writes and admin endpoints run unchanged.
const cwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'sonichaus-checkout-'));
const originalFetch = globalThis.fetch;
const fakeKey = mode => 'sk_' + mode + '_' + randomBytes(20).toString('hex');
const secret = fakeKey('test');
const initialized = new Map();
let app, server, base, transact, token, upstreamFailure = false;
let overrides = {};
const api = (path, body, headers = {}) => originalFetch(base + '/api/' + path, {
  method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const get = async path => (await api(path)).json();
const admin = async path => (await api(path, undefined, { Authorization: 'Bearer ' + token })).json();
const order = {
  serviceId: 'srv_vocal_recording', packageId: 'pkg_vr_1h', date: '2099-05-01',
  timeSlot: '09:00 - 10:00', clientName: 'Studio QA', clientEmail: 'qa@example.test',
  clientPhone: '+2340000000000', termsAccepted: true, payFullAmount: false, expectedAmountNgn: 15000,
};
const booking = changes => api('bookings', { ...order, ...changes });
const verify = reference => api('paystack/verify/' + reference);
const webhook = (reference, seconds = Math.floor(Date.now() / 1000), change = '') => {
  const body = JSON.stringify({ event: 'charge.success', data: { reference } }, null, 2);
  const key = process.env.PAYSTACK_WEBHOOK_SECRET;
  const mac = createHmac('sha512', key || process.env.PAYSTACK_SECRET_KEY).update((key ? seconds + '.' : '') + body).digest('hex');
  return api('paystack/webhook', body + change, key
    ? { 'Paystack-Signature': 't=' + seconds + ',v1=whk_old:bad,v1=whk_test:' + mac }
    : { 'x-paystack-signature': mac });
};

before(async () => {
  mkdirSync(join(dir, 'data'));
  copyFileSync('data/database.json', join(dir, 'data/database.json'));
  for (const name of ['VERCEL', 'VERCEL_ENV', 'VERCEL_URL', 'PAYSTACK_WEBHOOK_SECRET', 'PAYSTACK_SECRET_KEY']) delete process.env[name];
  ({ default: app } = await import('../api/index.ts'));
  ({ transact } = await import('../server/db/persistence.ts'));
  process.chdir(dir);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  token = await transact(db => db.startSession(db.get('adminUsers')[0]));
  globalThis.fetch = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + process.env.PAYSTACK_SECRET_KEY);
    assert.ok(url.startsWith('https://api.paystack.co/transaction/'));
    if (upstreamFailure) return new Response('provider error', { status: 500 });
    if (url.endsWith('/initialize')) {
      const input = JSON.parse(options.body);
      initialized.set(input.reference, input);
      return Response.json({ status: true, data: {
        reference: input.reference, authorization_url: 'https://checkout.paystack.com/fixture',
      } });
    }
    const input = initialized.get(url.split('/').at(-1));
    assert.ok(input);
    return Response.json({ status: true, data: {
      reference: input.reference, status: 'success', currency: 'NGN', amount: input.amount,
      domain: process.env.VERCEL_ENV === 'production' ? 'live' : 'test',
      customer: { email: input.email }, metadata: JSON.parse(input.metadata),
      channel: 'card', paid_at: new Date().toISOString(), ...overrides,
    } });
  };
});

after(async () => {
  globalThis.fetch = originalFetch;
  server?.close();
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('no keys, wrong environment, draft pricing and invalid input fail before a hold', async () => {
  assert.equal((await get('settings')).paymentMode, 'disabled');
  assert.equal((await api('admin/metrics')).status, 401);
  assert.equal((await admin('admin/metrics')).paymentConfiguration.issue, 'missing_api_secret');
  assert.equal((await booking()).status, 503);
  process.env.PAYSTACK_SECRET_KEY = fakeKey('live');
  assert.equal((await booking()).status, 503);
  process.env.PAYSTACK_SECRET_KEY = secret;
  process.env.VERCEL_ENV = 'production';
  assert.equal((await booking()).status, 503);
  const status = (await admin('admin/metrics')).paymentConfiguration;
  assert.deepEqual(status, { mode: 'disabled', issue: 'test_key_in_production', webhookSecretConfigured: false });
  assert.equal((await get('settings')).paymentConfiguration, undefined);
  delete process.env.VERCEL_ENV;
  assert.equal((await booking()).status, 409);
  const approve = await api('services/srv_vocal_recording/approve-pricing', {}, { Authorization: 'Bearer ' + token });
  assert.equal(approve.status, 200);
  for (const changes of [{ termsAccepted: false }, { clientEmail: 'invalid' }, { packageId: 'missing' },
    { date: '2099-02-30' }, { date: '2020-01-01' }, { timeSlot: '02:00 - 03:00' },
    { expectedAmountNgn: 1 }, { payFullAmount: true }]) {
    assert.ok([400, 409].includes((await booking(changes)).status));
  }
  assert.equal(initialized.size, 0);
  assert.equal((await verify('SV_PSTK_fake')).status, 404);
  assert.equal((await api('paystack/initialize', {})).status, 404);
});

test('two clients race for the same session, one gets hosted checkout for the exact deposit', async () => {
  const results = await Promise.all([booking(), booking()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const { reference, checkoutUrl } = await results.find(r => r.ok).json();
  assert.match(reference, /^SH-[a-f0-9]{32}$/);
  assert.equal(checkoutUrl, 'https://checkout.paystack.com/fixture');
  assert.equal(initialized.size, 1);
  const p = initialized.get(reference);
  assert.equal(p.amount, 1500000);
  assert.equal(p.currency, 'NGN');
  assert.equal(p.email, order.clientEmail);
  assert.match(p.callback_url, /\/book-session$/);
  assert.equal((await api('bookings/' + JSON.parse(p.metadata).bookingReference)).status, 401);
  assert.equal((await api('paystack/webhook', { event: 'charge.success', data: { reference } })).status, 401);
  assert.equal((await webhook(reference, undefined, ' ')).status, 401);
  overrides = { status: 'pending' };
  assert.equal((await (await verify(reference)).json()).state, 'pending');
  assert.equal((await webhook(reference)).status, 503);
  for (overrides of [{ amount: 200 }, { currency: 'USD' }, { domain: 'live' },
    { customer: { email: 'other@example.test' } }, { reference: 'other' }, { metadata: {} }]) {
    assert.equal((await verify(reference)).status, 409);
  }
  assert.equal((await admin('bookings'))[0].paymentStatus, 'unpaid');
  overrides = {};
  const [callback, event] = await Promise.all([verify(reference), webhook(reference)]);
  assert.equal(event.status, 200);
  const result = await callback.json();
  assert.equal(result.state, 'confirmed');
  assert.equal(result.booking.paymentStatus, 'deposit_paid');
  assert.ok(!JSON.stringify(result).includes(order.clientEmail));
  assert.deepEqual(await (await verify(reference)).json(), result);
  assert.equal((await webhook(reference)).status, 200);
  assert.equal((await admin('admin/audit-logs')).filter(a => a.action === 'PAYMENT_VERIFIED' && a.details.includes(reference)).length, 1);
  assert.equal((await admin('admin/metrics')).totalRevenueNgn, 0);
});

test('initialization outage releases the slot, full payment is verified by signed webhook alone', async () => {
  const full = { date: '2099-05-02', expectedAmountNgn: 35000, payFullAmount: true };
  upstreamFailure = true;
  assert.equal((await booking(full)).status, 502);
  upstreamFailure = false;
  process.env.PAYSTACK_WEBHOOK_SECRET = 'whsec_' + randomBytes(24).toString('hex');
  const { reference } = await (await booking(full)).json();
  assert.equal(initialized.get(reference).amount, 3500000);
  assert.equal((await webhook(reference, 1)).status, 401);
  assert.equal((await webhook(reference, undefined, ' ')).status, 401);
  assert.equal((await webhook(reference)).status, 200);
  assert.equal((await admin('bookings'))[0].paymentStatus, 'fully_paid');
  assert.equal((await (await verify(reference)).json()).state, 'confirmed');
  delete process.env.PAYSTACK_WEBHOOK_SECRET;
});

test('expired lockout releases overlapping slots and late settlement never takes another booking', async () => {
  const date = '2099-05-03';
  const { reference } = await (await booking({ date, packageId: 'pkg_vr_8h', timeSlot: '09:00 - 17:00', expectedAmountNgn: 100000 })).json();
  assert.equal((await booking({ date, timeSlot: '14:00 - 15:00' })).status, 409);
  await transact(db => {
    const b = db.get('bookings').find(b => b.paymentReference === reference);
    db.updateBooking(b.reference, { createdAt: '2020-01-01T00:00:00Z' });
  });
  const calendar = await get('availability?date=' + date + '&packageId=pkg_vr_1h');
  assert.equal(calendar.slots[0].available, true);
  assert.equal((await booking({ date })).status, 200);
  assert.equal((await (await verify(reference)).json()).state, 'review');
  const records = (await admin('bookings')).filter(b => b.date === date);
  assert.deepEqual(records.map(b => b.bookingStatus), ['pending_payment', 'cancelled']);
});

test('production configuration uses the canonical callback and only verified live revenue counts', async () => {
  process.env.VERCEL_ENV = 'production';
  process.env.PAYSTACK_SECRET_KEY = fakeKey('live');
  assert.equal((await get('settings')).paymentMode, 'live');
  assert.deepEqual((await admin('admin/metrics')).paymentConfiguration,
    { mode: 'live', issue: null, webhookSecretConfigured: false });
  const { reference } = await (await booking({ date: '2099-05-04' })).json();
  assert.equal(initialized.get(reference).callback_url, 'https://sonichaus-studios.vercel.app/book-session');
  overrides = { domain: 'test' };
  assert.equal((await verify(reference)).status, 409);
  overrides = {};
  assert.equal((await webhook(reference)).status, 200);
  assert.equal((await admin('admin/metrics')).totalRevenueNgn, 15000);
});
