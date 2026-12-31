import { Router, type Request, type RequestHandler } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { transact } from '../db/persistence.ts';
import type { DatabaseStore } from '../db/store.ts';
import type { Booking, PaymentTransaction } from '../db/types.ts';
import { availability, releaseExpired, validDate } from './calendar.ts';

const referenceFormat = /^SH-[a-f0-9]{32}$/;
const productionOrigin = 'https://sonichaus-studios.vercel.app';

type Config = { key: string; signing?: string; live: boolean; origin: string };

// Return a fixed reason to administrators. Never include the input in a message.
function inspectConfig(): Config | string {
  const key = process.env.PAYSTACK_SECRET_KEY?.trim();
  const signing = process.env.PAYSTACK_WEBHOOK_SECRET?.trim();
  if (!key) return 'missing_api_secret';
  if (key.startsWith('pk_')) return 'public_key_in_secret_field';
  if (key.startsWith('whsec_')) return 'webhook_key_in_secret_field';
  if (!/^sk_(live|test)_/.test(key)) return 'invalid_secret_prefix';
  const live = key.startsWith('sk_live_');
  if (!live && process.env.VERCEL_ENV === 'production') return 'test_key_in_production';
  if (live && process.env.VERCEL_ENV !== 'production') return 'live_key_outside_production';
  if (!/^sk_(live|test)_[a-zA-Z0-9]{20,}$/.test(key)) return 'invalid_secret_format';
  if (signing && !/^whsec_\S+$/.test(signing)) return 'invalid_webhook_secret';
  const origin = live ? productionOrigin : process.env.VERCEL_URL
    ? 'https://' + process.env.VERCEL_URL : 'http://localhost:' + (process.env.PORT || 3000);
  return { key, signing, live, origin };
}

function config() {
  const result = inspectConfig();
  return typeof result === 'string' ? undefined : result;
}

export function paymentConfigurationStatus() {
  const result = inspectConfig();
  return {
    mode: typeof result === 'string' ? 'disabled' : result.live ? 'live' : 'test',
    issue: typeof result === 'string' ? result : null,
    webhookSecretConfigured: !!process.env.PAYSTACK_WEBHOOK_SECRET?.trim(),
  };
}

export function paymentMode() {
  return paymentConfigurationStatus().mode;
}

class CheckoutError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
function route(action: (req: Request, conf: Config) => Promise<unknown>): RequestHandler {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const conf = config();
      if (!conf) throw new CheckoutError(503, 'Online payment is unavailable. Please contact the studio.');
      res.json(await action(req, conf));
    } catch (error) {
      if (error instanceof CheckoutError) {
        res.status(error.code).json({ error: error.message });
      } else {
        // Never log credentials, contact details, authorization data or upstream bodies.
        console.error('Checkout unavailable', error instanceof Error ? error.name : 'unknown');
        res.status(503).json({ error: 'Could not check payment status. Please retry verification before paying again.' });
      }
    }
  };
}

async function paystack(conf: Config, path: string, input?: object) {
  const response = await fetch('https://api.paystack.co/transaction/' + path, {
    method: input ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + conf.key, 'Content-Type': 'application/json' },
    body: input ? JSON.stringify(input) : undefined,
  });
  if (!response.ok) throw new Error('Paystack request failed');
  const result = await response.json();
  if (result.status !== true || !result.data) throw new Error('Invalid Paystack response');
  return result.data;
}

function reserve(db: DatabaseStore, input: Request['body'], conf: Config) {
  const { serviceId, packageId, date, timeSlot, clientName, clientEmail, clientPhone,
    projectDetails = '', payFullAmount, expectedAmountNgn, termsAccepted } = input ?? {};
  if (!validDate(date) || termsAccepted !== true || typeof payFullAmount !== 'boolean' ||
      typeof clientName !== 'string' || !clientName.trim() || clientName.length > 120 ||
      typeof clientEmail !== 'string' || clientEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail) ||
      typeof clientPhone !== 'string' || !/^\+?[\d ()-]{7,25}$/.test(clientPhone) || clientPhone.replace(/\D/g, '').length < 7 ||
      typeof projectDetails !== 'string' || projectDetails.length > 4000) {
    throw new CheckoutError(400, 'Check your contact details, date and acceptance of the booking terms.');
  }
  const service = db.get('services').find(s => s.id === serviceId && s.isPublished);
  const pkg = service?.packages.find(p => p.id === packageId);
  if (!service || !pkg) throw new CheckoutError(400, 'Choose a valid service and package.');
  const { priceNgn, depositNgn, durationHours } = pkg;
  if (service.isPriceApproved !== true || pkg.isApproved !== true ||
      ![priceNgn, depositNgn].every(v => Number.isSafeInteger(v * 100) && typeof v === 'number' && v > 0) ||
      depositNgn > priceNgn || !Number.isFinite(durationHours) || durationHours <= 0) {
    throw new CheckoutError(409, 'Pricing is awaiting studio approval. Contact us for a quote.');
  }
  const amountNgn = payFullAmount ? priceNgn : depositNgn;
  if (expectedAmountNgn !== amountNgn) throw new CheckoutError(409, 'Please refresh and review the latest price.');
  releaseExpired(db);
  if (!availability(db, date, durationHours).some(s => s.timeSlot === timeSlot && s.available)) {
    throw new CheckoutError(409, 'This session is unavailable. Choose a different date or time.');
  }
  const reference = 'SH-' + randomBytes(16).toString('hex');
  const booking = db.createBooking({
    serviceId, serviceName: service.title, packageName: pkg.name, date, timeSlot,
    clientName: clientName.trim(), clientEmail: clientEmail.toLowerCase(), clientPhone,
    projectDetails, durationHours, priceNgn, depositNgn, termsAccepted,
    bookingStatus: 'pending_payment', paymentStatus: 'unpaid', paymentReference: reference,
  });
  const payment: PaymentTransaction = {
    reference, bookingReference: booking.reference, amountNgn, customerEmail: booking.clientEmail,
    customerName: booking.clientName, status: 'pending', paystackReference: reference,
    isTestMode: !conf.live, createdAt: booking.createdAt,
  };
  db.set('payments', [payment, ...db.get('payments')]);
  return payment;
}

export const checkout = Router();
// Persist both records first. Network calls must stay outside replayable database transactions.
checkout.post('/bookings', route(async (req, conf) => {
  if (!req.is('application/json')) throw new CheckoutError(415, 'JSON required.');
  const p = await transact(db => reserve(db, req.body, conf));
  try {
    const data = await paystack(conf, 'initialize', {
      email: p.customerEmail, amount: p.amountNgn * 100, currency: 'NGN', reference: p.reference,
      callback_url: conf.origin + '/book-session',
      metadata: JSON.stringify({
        bookingReference: p.bookingReference,
        cancel_action: conf.origin + '/book-session?cancelled=1&reference=' + p.reference,
      }),
    });
    const url = new URL(data.authorization_url);
    if (data.reference !== p.reference || url.origin !== 'https://checkout.paystack.com' ||
        url.username || url.password || url.pathname === '/') throw new Error('Invalid checkout');
    return { checkoutUrl: url.href, reference: p.reference };
  } catch {
    await transact(db => {
      const payments = db.get('payments');
      const payment = payments.find(item => item.reference === p.reference);
      if (payment?.status !== 'pending') return;
      payment.status = 'failed';
      db.set('payments', payments);
      db.updateBooking(p.bookingReference, { bookingStatus: 'cancelled' });
    });
    throw new CheckoutError(502, 'Could not open Paystack. Your time slot has been released. Please retry.');
  }
}));

function receipt(p: PaymentTransaction, b: Booking) {
  const confirmed = ['confirmed', 'rescheduled', 'completed'].includes(b.bookingStatus);
  return {
    state: confirmed ? 'confirmed' : 'review',
    reference: p.reference, amountNgn: p.amountNgn, testMode: p.isTestMode,
    booking: {
      reference: b.reference, date: b.date, timeSlot: b.timeSlot, serviceName: b.serviceName,
      packageName: b.packageName, paymentStatus: b.paymentStatus, priceNgn: b.priceNgn,
    },
  };
}

async function verify(reference: string, conf: Config, webhook = false) {
  if (!referenceFormat.test(reference)) throw new CheckoutError(404, 'Unknown payment reference.');
  const current = await transact(db => {
    releaseExpired(db);
    const p = db.get('payments').find(item => item.reference === reference && item.isTestMode === !conf.live);
    if (!p) return null;
    const booking = db.get('bookings').find(b => b.reference === p.bookingReference);
    if (!booking || booking.paymentReference !== reference) throw new Error('Payment linkage missing');
    if (p.status === 'success') return { receipt: receipt(p, booking) };
    if (p.status === 'refunded') return { receipt: { state: 'refunded' } };
    return { payment: p };
  });
  if (!current) {
    if (webhook) return { ignored: true };
    throw new CheckoutError(404, 'Unknown payment reference.');
  }
  if (current.receipt) return current.receipt;
  const p = current.payment;
  const data = await paystack(conf, 'verify/' + reference);
  if (data.status !== 'success') {
    // An unsuccessful attempt can be retried on the same checkout. Do not mark it paid.
    if (webhook) throw new CheckoutError(503, 'Awaiting payment confirmation.');
    return { state: p.status === 'abandoned' ? 'expired' : 'pending' };
  }
  const metadata = typeof data.metadata === 'string' ? JSON.parse(data.metadata) : data.metadata;
  if (data.reference !== reference || data.domain !== (conf.live ? 'live' : 'test') ||
      data.amount !== p.amountNgn * 100 || data.currency !== 'NGN' ||
      data.customer?.email?.toLowerCase() !== p.customerEmail ||
      metadata?.bookingReference !== p.bookingReference) {
    throw new CheckoutError(409, 'Payment details do not match. Contact the studio before paying again.');
  }

  return transact(db => {
    releaseExpired(db);
    const payments = db.get('payments');
    const item = payments.find(row => row.reference === reference);
    const b = db.get('bookings').find(row => row.reference === p.bookingReference);
    if (!item || !b || item.amountNgn !== p.amountNgn || item.bookingReference !== b.reference ||
        b.paymentReference !== reference || item.isTestMode !== p.isTestMode) throw new Error('Payment changed');
    if (item.status === 'success') return receipt(item, b);
    if (item.status === 'refunded') return { state: 'refunded' };
    item.status = 'success';
    item.channel = data.channel;
    item.paidAt = data.paid_at || new Date().toISOString();
    db.set('payments', payments);

    // Never reclaim a cancelled or expired slot, even if a late transfer settles.
    const confirm = b.bookingStatus === 'pending_payment' && b.paymentStatus === 'unpaid';
    const updated = db.updateBooking(b.reference, {
      paymentStatus: item.amountNgn === b.priceNgn ? 'fully_paid' : 'deposit_paid',
      ...(confirm ? { bookingStatus: 'confirmed' as const } : {
        notes: 'Payment received after release. Review ' + reference + ' before rebooking or refunding. ' + (b.notes || ''),
      }),
    });
    if (!updated) throw new Error('Booking missing');
    db.addAuditLog(confirm ? 'PAYMENT_VERIFIED' : 'PAYMENT_REVIEW', 'Paystack', reference + ' for ' + b.reference);
    return receipt(item, updated);
  });
}

checkout.get('/paystack/verify/:reference', route((req, conf) => verify(String(req.params.reference), conf)));

function validSignature(req: Request, conf: Config) {
  if (!Buffer.isBuffer(req.body)) return false;
  const matches = (value: string, digest: Buffer) =>
    /^[a-f0-9]{128}$/.test(value) && timingSafeEqual(Buffer.from(value, 'hex'), digest);
  if (!conf.signing) {
    const digest = createHmac('sha512', conf.key).update(req.body).digest();
    return matches(req.get('x-paystack-signature') || '', digest);
  }
  const parts = (req.get('Paystack-Signature') || '').split(',').map(part => part.trim());
  const t = parts.find(part => part.startsWith('t='))?.slice(2);
  if (!t || !/^\d+$/.test(t) || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const digest = createHmac('sha512', conf.signing).update(t + '.').update(req.body).digest();
  return parts.some(part => {
    const signature = /^v1=whk_[^:]+:([a-f0-9]{128})$/.exec(part);
    return !!signature && matches(signature[1], digest);
  });
}

checkout.post('/paystack/webhook', route(async (req, conf) => {
  if (!validSignature(req, conf)) throw new CheckoutError(401, 'Invalid webhook signature.');
  let event;
  try { event = JSON.parse(req.body.toString('utf8')); }
  catch { throw new CheckoutError(400, 'Malformed event.'); }
  const reference = event?.data?.reference;
  if (event?.event === 'charge.success' && typeof reference === 'string' && referenceFormat.test(reference)) {
    await verify(reference, conf, true);
  }
  return { received: true };
}));
