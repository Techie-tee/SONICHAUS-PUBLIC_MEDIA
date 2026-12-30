import { Router, type Request, type RequestHandler } from 'express';
import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { type DatabaseStore, SlotConflict, hashPassword } from '../db/store.ts';
import { transact } from '../db/persistence.ts';
import type { AdminUser } from '../db/types.ts';

export const apiRouter = Router();

type Reply = { status: number; body: unknown };
function reply(status: number, body: unknown): Reply { return { status, body }; }

function bearer(req: Request) {
  return req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? '';
}

function endpoint(handler: (req: Request, db: DatabaseStore) => Reply | Promise<Reply>): RequestHandler {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const result = await transact(db => handler(req, db));
      res.status(result.status).json(result.body);
    } catch (error) {
      if (error instanceof SlotConflict) {
        res.status(409).json({ error: 'This time slot is already reserved.' });
        return;
      }
      console.error('Studio transaction failed', error instanceof Error ? error.name : 'unknown');
      res.status(503).json({ error: 'Studio database unavailable. Please retry.' });
    }
  };
}

function adminEndpoint(handler: (req: Request, db: DatabaseStore, admin: AdminUser) => Reply) {
  return endpoint((req, db) => {
    const admin = db.session(bearer(req));
    return admin ? handler(req, db, admin) : reply(401, { error: 'Admin session required' });
  });
}

function validPassword(user: AdminUser, password: string) {
  const encoded = process.env.STUDIO_ADMIN_SCRYPT;
  if (!encoded) return !process.env.VERCEL && user.passwordHash === hashPassword(password);
  const [salt, digest] = encoded.split('.');
  if (!salt || !/^[a-f0-9]{128}$/.test(digest)) return false;
  return crypto.timingSafeEqual(crypto.scryptSync(password, salt, 64), Buffer.from(digest, 'hex'));
}

// ==========================================
// 1. HEALTH & SETTINGS
// ==========================================
apiRouter.get('/health', endpoint((_req, db) => {
  return reply(200, {
    status: 'ok',
    database: { engine: 'sqlite', ...db.info() },
    studio: 'SONICVAULT STUDIOS',
    environment: process.env.NODE_ENV || 'development',
    timestamp: new Date().toISOString(),
  });
}));

apiRouter.get('/settings', endpoint((_req, db) => {
  const settings = db.get('siteSettings');
  return reply(200, {
    studioName: settings.studioName,
    address: settings.address,
    phone: settings.phone,
    internationalWhatsApp: settings.internationalWhatsApp,
    email: settings.email,
    socialHandle: settings.socialHandle,
    openingHours: settings.openingHours,
    paystackPublicKey: settings.paystackPublicKey,
    paystackTestMode: settings.paystackTestMode,
  });
}));

// ==========================================
// 2. ADMIN AUTH
// ==========================================
apiRouter.post('/auth/login', endpoint((req, db) => {
  const { email, password } = req.body;
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return reply(400, { error: 'Email and password are required' });
  }

  const adminUsers = db.get('adminUsers');
  const user = adminUsers.find((u) => u.email.toLowerCase() === email.toLowerCase());


  if (!user || !validPassword(user, password)) {
    db.addAuditLog('AUTH_FAILED', email, 'Failed admin login attempt');
    return reply(401, { error: 'Invalid admin credentials' });
  }

  const token = db.startSession(user);
  db.addAuditLog('AUTH_SUCCESS', user.email, 'Admin logged in');

  return reply(200, {
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
  });
}));

apiRouter.get('/auth/me', adminEndpoint((req, db, admin) => {
  const session = admin;
  const adminUsers = db.get('adminUsers');
  const user = adminUsers.find((u) => u.email.toLowerCase() === session.email.toLowerCase());
  if (!user) return reply(404, { error: 'User not found' });

  return reply(200, {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
  });
}));

apiRouter.post('/auth/logout', endpoint((req, db) => {
  db.logout(bearer(req));
  return reply(200, { message: 'Logged out successfully' });
}));

// ==========================================
// 3. SERVICES & PRICING
// ==========================================
apiRouter.get('/services', endpoint((_req, db) => {
  const services = db.get('services');
  return reply(200, services);
}));

apiRouter.get('/services/:id', endpoint((req, db) => {
  const services = db.get('services');
  const service = services.find((s) => s.id === req.params.id || s.slug === req.params.id);
  if (!service) return reply(404, { error: 'Service not found' });
  return reply(200, service);
}));

// Admin price approval
apiRouter.post('/services/:id/approve-pricing', adminEndpoint((req, db, admin) => {
  const services = db.get('services');
  const index = services.findIndex((s) => s.id === req.params.id);
  if (index === -1) return reply(404, { error: 'Service not found' });

  const service = services[index];
  service.isPriceApproved = true;
  service.approvedPriceNgn = req.body.approvedPriceNgn || service.draftPriceNgn;
  service.packages = service.packages.map((pkg) => ({
    ...pkg,
    isApproved: true,
  }));

  services[index] = service;
  db.set('services', services);
  db.addAuditLog('PRICE_APPROVED', admin.email, `Pricing approved for service ${service.title}`);

  return reply(200, { message: 'Pricing approved successfully', service });
}));

apiRouter.put('/services/:id', adminEndpoint((req, db, admin) => {
  const services = db.get('services');
  const index = services.findIndex((s) => s.id === req.params.id);
  if (index === -1) return reply(404, { error: 'Service not found' });

  services[index] = { ...services[index], ...req.body };
  db.set('services', services);
  db.addAuditLog('SERVICE_UPDATED', admin.email, `Updated service ${services[index].title}`);

  return reply(200, services[index]);
}));

// ==========================================
// 4. AVAILABILITY & CALENDAR
// ==========================================
const STANDARD_SLOTS = [
  '09:00 - 11:00',
  '11:30 - 13:30',
  '14:00 - 16:00',
  '16:30 - 18:30',
  '19:00 - 21:00',
  '21:30 - 01:30',
];

apiRouter.get('/availability', endpoint((req, db) => {
  const date = req.query.date as string;
  if (!date) return reply(400, { error: 'Date query param required (YYYY-MM-DD)' });

  const bookings = db.get('bookings').filter((b) => b.date === date && b.bookingStatus !== 'cancelled');
  const bookedSlots = bookings.map((b) => b.timeSlot);

  const slotStatus = STANDARD_SLOTS.map((slot) => ({
    timeSlot: slot,
    available: !bookedSlots.includes(slot),
  }));

  return reply(200, { date, slots: slotStatus });
}));

// ==========================================
// 5. BOOKINGS
// ==========================================
apiRouter.post('/bookings', endpoint((req, db) => {
  const {
    serviceId,
    packageId,
    date,
    timeSlot,
    clientName,
    clientEmail,
    clientPhone,
    projectDetails,
    termsAccepted,
  } = req.body;

  if (![serviceId, date, timeSlot, clientName, clientEmail, clientPhone].every(
    value => typeof value === 'string' && value.trim()
  )) {
    return reply(400, { error: 'Missing required booking fields' });
  }

  if (!termsAccepted) {
    return reply(400, { error: 'You must accept the booking policy and terms' });
  }

  // Check slot availability (Concurrency protection)
  if (!db.checkSlotAvailable(date, timeSlot)) {
    return reply(409, { error: 'This time slot is already reserved. Please select another slot.' });
  }

  const services = db.get('services');
  const service = services.find((s) => s.id === serviceId);
  if (!service) return reply(404, { error: 'Selected service not found' });

  // Calculate price and deposit strictly on server
  let selectedPkg = service.packages.find((p) => p.id === packageId);
  if (!selectedPkg && service.packages.length > 0) {
    selectedPkg = service.packages[0];
  }

  const durationHours = selectedPkg ? selectedPkg.durationHours : service.defaultDurationHours;
  const priceNgn = selectedPkg ? selectedPkg.priceNgn : service.approvedPriceNgn;
  const depositNgn = selectedPkg ? selectedPkg.depositNgn : Math.round(priceNgn * 0.5);

  const newBooking = db.createBooking({
    serviceId: service.id,
    serviceName: service.title,
    packageName: selectedPkg ? selectedPkg.name : service.title,
    date,
    timeSlot,
    clientName,
    clientEmail,
    clientPhone,
    projectDetails: projectDetails || '',
    durationHours,
    priceNgn,
    depositNgn,
    bookingStatus: 'pending_payment',
    paymentStatus: 'unpaid',
    termsAccepted: true,
  });

  return reply(201, {
    message: 'Booking created. Proceed to payment.',
    booking: newBooking,
  });
}));

apiRouter.get('/bookings', adminEndpoint((req, db, admin) => {
  const status = req.query.status as string;
  let bookings = db.get('bookings');
  if (status) {
    bookings = bookings.filter((b) => b.bookingStatus === status);
  }
  return reply(200, bookings);
}));

apiRouter.get('/bookings/:reference', endpoint((req, db) => {
  const booking = db.get('bookings').find((b) => b.reference === req.params.reference);
  if (!booking) return reply(404, { error: 'Booking not found' });
  return reply(200, booking);
}));

apiRouter.patch('/bookings/:reference', adminEndpoint((req, db) => {
  const { bookingStatus, notes, date, timeSlot } = req.body;
  const booking = db.get('bookings').find((b) => b.reference === req.params.reference);
  if (!booking) return reply(404, { error: 'Booking not found' });

  if (date && timeSlot && (date !== booking.date || timeSlot !== booking.timeSlot)) {
    if (!db.checkSlotAvailable(date, timeSlot)) {
      return reply(409, { error: 'Reschedule slot is already booked' });
    }
  }

  const updated = db.updateBooking(req.params.reference, {
    ...(bookingStatus && { bookingStatus }),
    ...(notes !== undefined && { notes }),
    ...(date && { date }),
    ...(timeSlot && { timeSlot }),
  });

  return reply(200, updated);
}));

// ==========================================
// 6. PAYSTACK INTEGRATION
// ==========================================
apiRouter.post('/paystack/initialize', endpoint((req, db) => {
  const { bookingReference, customerEmail, customerName, payFullAmount } = req.body;
  if (!bookingReference || !customerEmail) {
    return reply(400, { error: 'Booking reference and email required' });
  }

  const booking = db.get('bookings').find((b) => b.reference === bookingReference);
  if (!booking) return reply(404, { error: 'Booking not found' });

  const amountNgn = payFullAmount ? booking.priceNgn : booking.depositNgn;
  const paystackRef = `SV_PSTK_${Date.now()}_${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

  const payments = db.get('payments');
  const transaction = {
    reference: paystackRef,
    bookingReference: booking.reference,
    amountNgn,
    customerEmail,
    customerName: customerName || booking.clientName,
    status: 'pending' as const,
    paystackReference: paystackRef,
    isTestMode: true,
    createdAt: new Date().toISOString(),
  };

  payments.unshift(transaction);
  db.set('payments', payments);
  db.addAuditLog('PAYMENT_INITIATED', customerEmail, `Paystack checkout initialized for booking ${booking.reference}: ₦${amountNgn.toLocaleString()}`);

  return reply(200, {
    status: true,
    message: 'Authorization URL created',
    data: {
      reference: paystackRef,
      amount: amountNgn,
      currency: 'NGN',
      email: customerEmail,
      bookingReference: booking.reference,
      checkoutUrl: `/paystack-checkout?reference=${paystackRef}`,
    },
  });
}));

apiRouter.get('/paystack/verify/:reference', endpoint((req, db) => {
  const { reference } = req.params;
  const payments = db.get('payments');
  const index = payments.findIndex((p) => p.reference === reference);
  if (index === -1) return reply(404, { error: 'Payment transaction not found' });

  const transaction = payments[index];
  if (transaction.status === 'success') {
    return reply(200, { status: true, message: 'Payment already verified', transaction });
  }

  // Mark payment success
  transaction.status = 'success';
  transaction.channel = 'card';
  transaction.paidAt = new Date().toISOString();
  payments[index] = transaction;
  db.set('payments', payments);

  // Update booking status
  const booking = db.get('bookings').find((b) => b.reference === transaction.bookingReference);
  if (booking) {
    const isFull = transaction.amountNgn >= booking.priceNgn;
    db.updateBooking(booking.reference, {
      paymentStatus: isFull ? 'fully_paid' : 'deposit_paid',
      bookingStatus: 'confirmed',
      paymentReference: transaction.reference,
    });
  }

  db.addAuditLog('PAYMENT_VERIFIED', transaction.customerEmail, `Payment ${reference} verified for booking ${transaction.bookingReference}`);

  return reply(200, {
    status: true,
    message: 'Payment verified successfully',
    transaction,
  });
}));

apiRouter.post('/paystack/webhook', endpoint((req, db) => {
  const event = req.body;
  if (!event || !event.data || !event.data.reference) {
    return reply(400, { error: 'Invalid webhook payload' });
  }

  const { reference } = event.data;
  const payments = db.get('payments');
  const transaction = payments.find((p) => p.reference === reference);

  if (transaction) {
    transaction.status = 'success';
    transaction.paidAt = new Date().toISOString();
    db.set('payments', payments);

    if (transaction.bookingReference) {
      db.updateBooking(transaction.bookingReference, {
        bookingStatus: 'confirmed',
        paymentStatus: 'deposit_paid',
        paymentReference: reference,
      });
    }
  }

  return reply(200, { received: true });
}));

// ==========================================
// 7. EQUIPMENT CATALOGUE
// ==========================================
apiRouter.get('/equipment', endpoint((req, db) => {
  const category = req.query.category as string;
  let equipment = db.get('equipment');
  if (category && category !== 'all') {
    equipment = equipment.filter((e) => e.category === category);
  }
  return reply(200, equipment);
}));

apiRouter.post('/equipment', adminEndpoint((req, db, admin) => {
  const equipment = db.get('equipment');
  const newItem = {
    ...req.body,
    id: `eq_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`,
    isPublished: true,
  };
  equipment.unshift(newItem);
  db.set('equipment', equipment);
  db.addAuditLog('EQUIPMENT_ADDED', admin.email, `Added equipment ${newItem.name}`);
  return reply(201, newItem);
}));

apiRouter.put('/equipment/:id', adminEndpoint((req, db, admin) => {
  const equipment = db.get('equipment');
  const index = equipment.findIndex((e) => e.id === req.params.id);
  if (index === -1) return reply(404, { error: 'Equipment not found' });
  equipment[index] = { ...equipment[index], ...req.body };
  db.set('equipment', equipment);
  return reply(200, equipment[index]);
}));

apiRouter.delete('/equipment/:id', adminEndpoint((req, db, admin) => {
  let equipment = db.get('equipment');
  equipment = equipment.filter((e) => e.id !== req.params.id);
  db.set('equipment', equipment);
  return reply(200, { message: 'Equipment deleted' });
}));

// ==========================================
// 8. TEAM PROFILES
// ==========================================
apiRouter.get('/team', endpoint((_req, db) => {
  const team = db.get('team').filter((t) => t.isPublished);
  return reply(200, team);
}));

apiRouter.post('/team', adminEndpoint((req, db, admin) => {
  const team = db.get('team');
  const newMember = {
    ...req.body,
    id: `tm_${Date.now()}_${Math.random().toString(36).substring(2, 5)}`,
    isPublished: true,
  };
  team.push(newMember);
  db.set('team', team);
  return reply(201, newMember);
}));

apiRouter.put('/team/:id', adminEndpoint((req, db, admin) => {
  const team = db.get('team');
  const index = team.findIndex((t) => t.id === req.params.id);
  if (index === -1) return reply(404, { error: 'Team member not found' });
  team[index] = { ...team[index], ...req.body };
  db.set('team', team);
  return reply(200, team[index]);
}));

// ==========================================
// 9. PORTFOLIO & PROJECTS
// ==========================================
apiRouter.get('/portfolio', endpoint((_req, db) => {
  const projects = db.get('projects').filter((p) => p.isPublished);
  return reply(200, projects);
}));

apiRouter.get('/portfolio/:id', endpoint((req, db) => {
  const project = db.get('projects').find((p) => p.id === req.params.id);
  if (!project) return reply(404, { error: 'Project not found' });
  return reply(200, project);
}));

// ==========================================
// 10. ENQUIRIES (CONTACT)
// ==========================================
apiRouter.post('/enquiries', endpoint((req, db) => {
  const { name, email, phone, serviceInterest, message } = req.body;
  if (!name || !email || !message) {
    return reply(400, { error: 'Name, email, and message are required' });
  }

  const enquiries = db.get('enquiries');
  const newEnquiry = {
    id: 'enq_' + crypto.randomUUID(),
    name,
    email,
    phone: phone || '',
    serviceInterest: serviceInterest || 'General Enquiry',
    message,
    status: 'unread' as const,
    createdAt: new Date().toISOString(),
  };

  enquiries.unshift(newEnquiry);
  db.set('enquiries', enquiries);
  db.addAuditLog('ENQUIRY_RECEIVED', email, `New enquiry from ${name} (${serviceInterest})`);

  return reply(201, {
    message: 'Thank you. Your message has been received by SonicVault Studios.',
    enquiryId: newEnquiry.id,
  });
}));

apiRouter.get('/enquiries', adminEndpoint((_req, db, admin) => {
  return reply(200, db.get('enquiries'));
}));

apiRouter.patch('/enquiries/:id', adminEndpoint((req, db, admin) => {
  const enquiries = db.get('enquiries');
  const enquiry = enquiries.find((e) => e.id === req.params.id);
  if (!enquiry) return reply(404, { error: 'Enquiry not found' });
  if (req.body.status) enquiry.status = req.body.status;
  db.set('enquiries', enquiries);
  return reply(200, enquiry);
}));

// ==========================================
// 11. CHATBOT KNOWLEDGE BASE & AI QUERY
// ==========================================
apiRouter.post('/chatbot/query', endpoint(async (req, db) => {
  const { query } = req.body;
  if (!query || typeof query !== 'string') {
    return reply(400, { error: 'Query text required' });
  }

  const normalized = query.toLowerCase().trim();
  const knowledge = db.get('chatbotKnowledge').filter((k) => k.isPublished);

  // Exact or keyword match
  let matched = knowledge.find((item) =>
    item.keywords.some((kw) => normalized.includes(kw.toLowerCase()))
  );

  if (matched) {
    return reply(200, {
      answer: matched.answer,
      category: matched.category,
      suggestions: ['Book a Session', 'View Equipment', 'Studio Tour', 'WhatsApp Support'],
    });
  }

  // Quick greetings
  if (normalized.includes('hello') || normalized.includes('hi') || normalized.includes('hey')) {
    return reply(200, {
      answer: 'Welcome to SONICVAULT STUDIOS — where sound becomes art. 🎙️ Are you here to book a session, explore our services, discover our equipment, or listen to our work?',
      suggestions: ['Book a Session', 'View Services', 'Studio Location', 'Speak on WhatsApp'],
    });
  }

  // Server-side Gemini 2.5 Flash integration when GEMINI_API_KEY is configured
  if (process.env.GEMINI_API_KEY) {
    try {
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      const settings = db.get('siteSettings');
      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: query,
        config: {
          systemInstruction: `You are the concierge AI assistant for SONICVAULT STUDIOS, a luxury, state-of-the-art music recording and production studio located at ${settings.address || '38 Olanrewaju Ninalowo Crescent, Lekki Phase 1, Lagos, Nigeria'}.
Studio Contact: Phone ${settings.phone || '09015104502'}, WhatsApp +${settings.internationalWhatsApp || '2349015104502'}, Email ${settings.email || 'Sonicvaultstudios@gmail.com'}.
Key Facilities: Vocal Booth, Live Recording Room, Analog Control Room, Production Lab, Mastering Suite.
Tone: Warm, sophisticated, professional, concise (1-3 sentences max).
Encourage booking a session or reaching out on WhatsApp. Do not make up unverified pricing.`,
        },
      });

      if (response.text) {
        return reply(200, {
          answer: response.text.trim(),
          suggestions: ['Book a Session', 'Speak on WhatsApp', 'View Equipment', 'Studio Tour'],
          whatsappUrl: `https://wa.me/${settings.internationalWhatsApp || '2349015104502'}`,
        });
      }
    } catch (aiErr) {
      console.warn('[AI Concierge] Gemini generation error, using fallback:', aiErr);
    }
  }

  return reply(200, {
    answer: "I don't have verified information on that specific detail in our published vault guide. For bespoke requests or direct questions, please message our studio team immediately on WhatsApp at +2349015104502 or call 09015104502.",
    suggestions: ['Speak on WhatsApp', 'Book a Session', 'View Equipment'],
    whatsappUrl: 'https://wa.me/2349015104502',
  });
}));

// Public FAQ endpoint for Landing Page Accordion
apiRouter.get('/faqs', endpoint((_req, db) => {
  const allKnowledge = db.get('chatbotKnowledge') || [];
  const published = allKnowledge.filter((k) => k.isPublished);
  const categories = Array.from(new Set(published.map((k) => k.category)));
  return reply(200, {
    faqs: published,
    categories,
    total: published.length,
  });
}));

apiRouter.get('/chatbot/knowledge', adminEndpoint((_req, db, admin) => {
  return reply(200, db.get('chatbotKnowledge'));
}));

// ==========================================
// 12. ADMIN METRICS & AUDIT LOGS
// ==========================================
apiRouter.get('/admin/metrics', adminEndpoint((_req, db, admin) => {
  const bookings = db.get('bookings');
  const payments = db.get('payments');
  const enquiries = db.get('enquiries');
  const equipment = db.get('equipment');

  const totalRevenue = payments
    .filter((p) => p.status === 'success')
    .reduce((sum, p) => sum + p.amountNgn, 0);

  const confirmedBookings = bookings.filter((b) => b.bookingStatus === 'confirmed').length;
  const pendingBookings = bookings.filter((b) => b.bookingStatus === 'pending_payment' || b.bookingStatus === 'pending_review').length;
  const unreadEnquiries = enquiries.filter((e) => e.status === 'unread').length;

  return reply(200, {
    totalRevenueNgn: totalRevenue,
    confirmedBookings,
    pendingBookings,
    unreadEnquiries,
    totalEquipment: equipment.length,
    recentBookings: bookings.slice(0, 5),
    recentPayments: payments.slice(0, 5),
  });
}));

apiRouter.get('/admin/audit-logs', adminEndpoint((_req, db, admin) => {
  return reply(200, db.get('auditLogs'));
}));
