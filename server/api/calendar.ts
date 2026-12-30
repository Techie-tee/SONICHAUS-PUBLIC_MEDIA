import type { Booking } from '../db/types.ts';
import type { DatabaseStore } from '../db/store.ts';

const STARTS = ['09:00', '11:30', '14:00', '16:30', '19:00', '21:30'];
const HOUR = 3600000;
export const HOLD_MS = 20 * 60000;
export function validDate(date: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const day = Date.parse(date);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === date;
}

// Lagos is UTC+1 year round. Compare intervals, including sessions crossing midnight.
function startTime(date: string, slot: string) {
  return Date.parse(date + 'T' + slot.slice(0, 5) + ':00+01:00');
}

export function availability(db: DatabaseStore, date: string, hours: number, exclude?: string) {
  const occupied = db.get('bookings')
    .filter(b => b.bookingStatus !== 'cancelled' && b.reference !== exclude)
    .map(b => {
      const start = startTime(b.date, b.timeSlot);
      return { start, end: start + b.durationHours * HOUR };
    });
  return STARTS.map(clock => {
    const start = startTime(date, clock);
    const end = start + hours * HOUR;
    const localEnd = new Date(end + HOUR).toISOString();
    const suffix = localEnd.slice(0, 10) === date ? '' : ' (+1 day)';
    return {
      timeSlot: clock + ' - ' + localEnd.slice(11, 16) + suffix,
      available: start > Date.now() + HOLD_MS &&
        !occupied.some(b => start < b.end && end > b.start),
    };
  });
}

export function holdExpired(b: Booking) {
  return b.bookingStatus === 'pending_payment' && b.paymentStatus === 'unpaid' &&
    !!b.paymentReference?.startsWith('SH-') && Date.parse(b.createdAt) + HOLD_MS <= Date.now();
}

export function releaseExpired(db: DatabaseStore) {
  const expired = db.get('bookings').filter(holdExpired);
  if (!expired.length) return;
  const payments = db.get('payments');
  for (const b of expired) {
    db.updateBooking(b.reference, { bookingStatus: 'cancelled' });
    const payment = payments.find(p => p.reference === b.paymentReference);
    if (payment?.status === 'pending') payment.status = 'abandoned';
  }
  db.set('payments', payments);
}
