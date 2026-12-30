import { useState, useEffect } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { Calendar, Clock, CreditCard, CheckCircle2, AlertCircle, ArrowRight, ArrowLeft, ShieldCheck, Sparkles, MessageCircle, FileText, Check } from 'lucide-react';
import { ServiceItem, ServicePackage, Booking } from '../types';

type Receipt = {
  booking: Pick<Booking, 'reference' | 'date' | 'timeSlot' | 'serviceName' | 'packageName' | 'paymentStatus' | 'priceNgn'>;
  reference: string;
  amountNgn: number;
  testMode: boolean;
};

export default function BookingPage() {
  const [searchParams] = useSearchParams();
  const prefilledService = searchParams.get('service');
  const prefilledPackage = searchParams.get('package');

  // Step state: 1 = Service, 2 = Package & Time, 3 = Details, 4 = Review & Pay, 5 = Confirmation
  const [currentStep, setCurrentStep] = useState(1);

  // Data states
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [loadingServices, setLoadingServices] = useState(true);
  const [selectedService, setSelectedService] = useState<ServiceItem | null>(null);
  const [selectedPackage, setSelectedPackage] = useState<ServicePackage | null>(null);

  // Date & Availability states
  const todayStr = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
  const [selectedDate, setSelectedDate] = useState<string>(todayStr);
  const [availableSlots, setAvailableSlots] = useState<{ timeSlot: string; available: boolean }[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [selectedSlot, setSelectedSlot] = useState<string>('');

  // Client Details
  const [clientName, setClientName] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [clientPhone, setClientPhone] = useState('');
  const [projectDetails, setProjectDetails] = useState('');
  const [termsAccepted, setTermsAccepted] = useState(false);

  // Payment & Confirmation states
  const [payFullAmount, setPayFullAmount] = useState(false);
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [bookingError, setBookingError] = useState<string | null>(null);
  const reference = searchParams.get('reference') || searchParams.get('trxref');
  const cancelled = searchParams.has('cancelled');
  const [mode, setMode] = useState<'disabled' | 'live' | 'test'>('disabled');
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [attempt, setAttempt] = useState(0);
  const confirmedBooking = receipt?.booking;
  const canPay = mode !== 'disabled' && selectedService?.isPriceApproved && selectedPackage?.isApproved;

  useEffect(() => {
    window.scrollTo(0, 0);
    setBookingError(null);
  }, [currentStep, attempt]);

  useEffect(() => {
    if (!reference) return;
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: number | undefined;
    async function check(count: number) {
      try {
        const response = await fetch('/api/paystack/verify/' + encodeURIComponent(reference!), { signal });
        const result = await response.json();
        if (signal.aborted) return;
        if (!response.ok) throw new Error(result.error || 'Unable to check the payment yet.');
        if (result.state === 'confirmed') {
          setReceipt(result);
          setCurrentStep(5);
          return;
        }
        if (result.state === 'review') throw new Error('Payment received after your reservation was released. Contact the studio to arrange a session or refund. Do not pay again.');
        if (result.state === 'refunded') throw new Error('This payment was refunded.');
        if (result.state === 'expired') throw new Error('Your checkout hold expired. If you were debited, please contact the studio before rebooking.');
        if (!cancelled && count < 3) {
          timer = window.setTimeout(() => check(count + 1), 3500);
          return;
        }
        throw new Error((cancelled ? 'Checkout cancelled. ' : '') + 'Payment has not been confirmed. Unpaid slots are released after 20 minutes. If debited, recheck here before paying again.');
      } catch (err) {
        if (!signal.aborted) setBookingError(err instanceof Error ? err.message : 'Unable to check the payment yet.');
      }
    }
    setCurrentStep(5);
    setReceipt(null);
    setBookingError(null);
    check(0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [reference, attempt, cancelled]);

  useEffect(() => {
    if (reference) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setCurrentStep(1);
    setLoadingServices(true);
    Promise.all(['/api/services', '/api/settings'].map(async path => {
      const res = await fetch(path, { signal });
      if (!res.ok) throw new Error('Studio unavailable');
      return res.json();
    })).then(([data, settings]) => {
      if (signal.aborted) return;
      const published: ServiceItem[] = data.filter((s: ServiceItem) => s.isPublished);
      setMode(['test', 'live'].includes(settings.paymentMode) ? settings.paymentMode : 'disabled');
      setServices(published);
      setLoadingServices(false);
      const match = published.find(s => s.id === prefilledService || s.slug === prefilledService);
      if (match) {
        setSelectedService(match);
        setSelectedPackage(match.packages.find(p => p.id === prefilledPackage) ?? match.packages[0]);
        setCurrentStep(2);
      }
    }).catch(() => {
      if (!signal.aborted) {
        setLoadingServices(false);
        setBookingError('Could not load the studio calendar. Please refresh to try again.');
      }
    });
    return () => controller.abort();
  }, [reference, prefilledService, prefilledPackage]);

  useEffect(() => {
    if (currentStep !== 2 || !selectedDate || !selectedPackage) return;
    const controller = new AbortController();
    setSelectedSlot('');
    setLoadingSlots(true);
    const params = new URLSearchParams({ date: selectedDate, packageId: selectedPackage.id });
    fetch('/api/availability?' + params, { signal: controller.signal })
      .then(res => {
        if (!res.ok) throw new Error();
        return res.json();
      })
      .then(data => {
        if (controller.signal.aborted) return;
        setAvailableSlots(data.slots);
        setLoadingSlots(false);
        setBookingError(null);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setLoadingSlots(false);
        setAvailableSlots([]);
        setBookingError('Could not check availability. Please try again.');
      });
    return () => controller.abort();
  }, [currentStep, selectedDate, selectedPackage]);

  // Handle service selection
  const handleSelectService = (srv: ServiceItem) => {
    setSelectedService(srv);
    if (srv.packages && srv.packages.length > 0) {
      setSelectedPackage(srv.packages[0]);
    } else {
      setSelectedPackage(null);
    }
    setCurrentStep(2);
  };

  const calculatedPrice = selectedPackage?.priceNgn ?? 0;
  const calculatedDeposit = selectedPackage?.depositNgn ?? 0;
  const amountToPayNow = payFullAmount ? calculatedPrice : calculatedDeposit;

  const handleInitiateBookingAndPayment = async () => {
    if (!canPay || !selectedService || !selectedPackage || isProcessingPayment) return;
    setBookingError(null);
    setIsProcessingPayment(true);
    try {
      const res = await fetch('/api/bookings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceId: selectedService.id, packageId: selectedPackage.id, date: selectedDate,
          timeSlot: selectedSlot, clientName: clientName.trim(), clientEmail: clientEmail.trim(),
          clientPhone: clientPhone.trim(), projectDetails, termsAccepted, payFullAmount,
          expectedAmountNgn: amountToPayNow,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not start checkout.');
      const url = new URL(data.checkoutUrl);
      if (url.origin !== 'https://checkout.paystack.com') throw new Error('Invalid checkout address.');
      // Returning with the Back button should recheck this payment, never resubmit the order.
      window.history.replaceState(null, '', '/book-session?reference=' + encodeURIComponent(data.reference));
      window.location.assign(url.href);
    } catch (err) {
      setBookingError(err instanceof Error ? err.message : 'Unable to connect to Paystack.');
      setIsProcessingPayment(false);
      window.scrollTo(0, 0);
    }
  };

  return (
    <div className="min-h-screen bg-[#040609] text-slate-100 pt-28 pb-24 px-4 sm:px-6 lg:px-12 font-sans selection:bg-[#4E85BF] selection:text-white">
      <div className="max-w-5xl mx-auto space-y-10">
        {/* Step Indicator Header */}
        <div className="space-y-4">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white/5 border border-white/10 text-xs font-mono text-[#89AACC]">
            <Sparkles className="w-3.5 h-3.5 text-[#4E85BF]" />
            <span>SESSION BOOKING & CONCIERGE · LEKKI PHASE 1</span>
          </div>

          <h1 className="font-display text-3xl sm:text-5xl font-extrabold tracking-tight text-white uppercase">
            {reference ? 'PAYMENT STATUS' : 'RESERVE THE VAULT.'}
          </h1>

          {/* Stepper Wizard Bar */}
          {currentStep < 5 && (
            <div className="grid grid-cols-4 gap-2 pt-2">
              {[
                { num: 1, label: 'SERVICE' },
                { num: 2, label: 'DATE & TIME' },
                { num: 3, label: 'ARTIST DETAILS' },
                { num: 4, label: 'CHECKOUT' },
              ].map((s) => (
                <div key={s.num} className="space-y-1">
                  <div
                    className={`h-1.5 rounded-full transition-all ${
                      currentStep >= s.num ? 'accent-gradient' : 'bg-white/10'
                    }`}
                  />
                  <span
                    className={`text-[10px] font-mono block ${
                      currentStep === s.num ? 'text-white font-bold' : 'text-slate-500'
                    }`}
                  >
                    {s.num}. {s.label}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {bookingError && (
          <div role="alert" className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-sm flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span>{bookingError}</span>
          </div>
        )}

        {reference && !confirmedBooking && (
          <div className="rounded-2xl border border-white/10 bg-white/5 p-6 space-y-4 text-sm" aria-live="polite">
            {!bookingError && <p>Checking payment with Paystack…</p>}
            <p className="break-all text-slate-300">Payment reference {reference}</p>
            {bookingError && <button onClick={() => setAttempt(n => n + 1)} className="accent-gradient rounded-xl py-3 px-5">Check payment again</button>}
            <div className="flex gap-5 underline"><Link to="/contact">Contact the studio</Link><a href="/book-session">View calendar</a></div>
          </div>
        )}
        {!reference && !loadingServices && (mode === 'disabled' || (currentStep === 2 && !canPay)) && (
          <p className="rounded-xl border border-white/15 p-4 text-sm bg-white/5">
            {mode === 'disabled' ? 'Online payments are currently unavailable.' : 'This package is awaiting price approval.'}{' '}
            <Link className="text-[#89AACC] underline" to="/contact">Contact the studio to book</Link>
          </p>
        )}
        {!reference && mode === 'test' && <p className="text-amber-300">Test checkout only. No real payment or studio reservation.</p>}

        {/* ==================================================== */}
        {/* STEP 1: SELECT A SERVICE                             */}
        {/* ==================================================== */}
        {currentStep === 1 && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-xl sm:text-2xl font-bold text-white uppercase">
                1. SELECT YOUR SESSION DISCIPLINE
              </h2>
              <span className="text-xs font-mono text-slate-400">Step 1 of 4</span>
            </div>

            {loadingServices ? (
              <div className="p-12 text-center text-slate-400 text-xs font-mono">
                Loading studio services...
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {services.map((srv) => {
                  const isSelected = selectedService?.id === srv.id;
                  return (
                    <div
                      key={srv.id}
                      onClick={() => handleSelectService(srv)}
                      className={`p-5 rounded-2xl border transition-all duration-300 flex flex-col justify-between space-y-4 cursor-pointer ${
                        isSelected
                          ? 'bg-[#0e1422] border-[#4E85BF] shadow-[0_8px_30px_rgba(78,133,191,0.25)]'
                          : 'bg-[#080b12] border-white/10 hover:border-white/20 hover:bg-[#0c1018]'
                      }`}
                    >
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-white/5 text-[#89AACC]">
                            {srv.verifiedRoom}
                          </span>
                        </div>
                        <h3 className="font-display text-lg font-bold text-white">{srv.title}</h3>
                        <p className="text-xs text-slate-400 line-clamp-2 leading-relaxed">
                          {srv.tagline}
                        </p>
                      </div>

                      <div className="pt-3 border-t border-white/5 flex items-center justify-between">
                        <div>
                          <span className="text-[10px] font-mono text-slate-500 block">STARTING AT</span>
                          <span className="font-mono text-base font-bold text-[#89AACC]">
                            {srv.isPriceApproved ? '₦' + srv.approvedPriceNgn.toLocaleString() : 'Request quote'}
                          </span>
                        </div>
                        <span className="text-xs font-mono text-white flex items-center gap-1 group-hover:text-[#89AACC]">
                          SELECT <ArrowRight className="w-3.5 h-3.5" />
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ==================================================== */}
        {/* STEP 2: CHOOSE PACKAGE, DATE & AVAILABLE TIME SLOT   */}
        {/* ==================================================== */}
        {currentStep === 2 && selectedService && (
          <div className="space-y-8">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="font-display text-xl sm:text-2xl font-bold text-white uppercase">
                  2. SELECT PACKAGE & AVAILABLE TIME
                </h2>
                <span className="text-xs text-[#89AACC] font-mono">
                  {selectedService.title} · {selectedService.verifiedRoom}
                </span>
              </div>
              <button
                onClick={() => setCurrentStep(1)}
                className="text-xs font-mono text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> CHANGE SERVICE
              </button>
            </div>

            {/* Packages Selection (if available) */}
            {selectedService.packages && selectedService.packages.length > 0 && (
              <div className="space-y-3">
                <label className="text-xs font-mono text-slate-400 uppercase tracking-wider block">
                  Select Package / Duration
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                  {selectedService.packages.map((pkg) => {
                    const isSelected = selectedPackage?.id === pkg.id;
                    return (
                      <div
                        key={pkg.id}
                        onClick={() => setSelectedPackage(pkg)}
                        className={`p-4 rounded-xl border transition-all cursor-pointer flex flex-col justify-between space-y-2 ${
                          isSelected
                            ? 'bg-[#0e1422] border-[#4E85BF] shadow-md'
                            : 'bg-white/5 border-white/10 hover:border-white/20'
                        }`}
                      >
                        <div>
                          <h4 className="font-display text-xs font-bold text-white">{pkg.name}</h4>
                          <span className="text-[10px] font-mono text-slate-400 block mt-0.5">
                            Duration: {pkg.durationHours} hours
                          </span>
                        </div>
                        <div>
                          <span className="font-mono text-base font-bold text-[#89AACC]">
                            {selectedService.isPriceApproved && pkg.isApproved ? '₦' + pkg.priceNgn.toLocaleString() : 'Request quote'}
                          </span>
                          <span className="text-[10px] font-mono text-slate-500 block">
                            {selectedService.isPriceApproved && pkg.isApproved && 'Deposit ₦' + pkg.depositNgn.toLocaleString()}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Date Picker & Time Slots */}
            <div className="grid grid-cols-1 md:grid-cols-12 gap-8 p-6 rounded-2xl bg-[#080b12] border border-white/10">
              {/* Date Input */}
              <div className="md:col-span-5 space-y-3">
                <label className="text-xs font-mono text-slate-400 uppercase tracking-wider block flex items-center gap-1.5">
                  <Calendar className="w-4 h-4 text-[#89AACC]" />
                  <span>Choose Session Date</span>
                </label>
                <input
                  type="date"
                  min={todayStr}
                  value={selectedDate}
                  onChange={(e) => setSelectedDate(e.target.value)}
                  className="w-full bg-black/60 border border-white/15 rounded-xl px-4 py-3 text-xs font-mono text-white focus:outline-none focus:border-[#4E85BF] transition-colors"
                />
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Times are in Lagos (WAT). Choose a start at least 20 minutes ahead. Each slot covers your full package.
                </p>
              </div>

              {/* Slot Buttons with Concurrency Protection */}
              <div className="md:col-span-7 space-y-3">
                <label className="text-xs font-mono text-slate-400 uppercase tracking-wider block flex items-center gap-1.5">
                  <Clock className="w-4 h-4 text-[#89AACC]" />
                  <span>Available Time Slots ({selectedDate})</span>
                </label>

                {loadingSlots ? (
                  <div className="p-8 text-center text-slate-500 text-xs font-mono">
                    Querying slot calendar...
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {availableSlots.map((slot) => {
                      const isSelected = selectedSlot === slot.timeSlot;
                      return (
                        <button
                          key={slot.timeSlot}
                          disabled={!slot.available}
                          onClick={() => setSelectedSlot(slot.timeSlot)}
                          className={`py-3 px-2 rounded-xl text-xs font-mono text-center transition-all ${
                            !slot.available
                              ? 'bg-white/5 text-slate-600 border border-white/5 line-through cursor-not-allowed opacity-40'
                              : isSelected
                              ? 'accent-gradient text-white font-bold shadow-md'
                              : 'bg-black/40 border border-white/15 text-slate-300 hover:text-white hover:border-[#89AACC] cursor-pointer'
                          }`}
                        >
                          <div>{slot.timeSlot}</div>
                          <span className="text-[9px] block opacity-75">
                            {slot.available ? 'AVAILABLE' : 'UNAVAILABLE'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Navigation buttons */}
            <div className="flex items-center justify-between pt-4">
              <button
                onClick={() => setCurrentStep(1)}
                className="px-6 py-3 rounded-xl bg-white/5 border border-white/10 text-xs font-mono text-slate-300 hover:text-white transition-colors cursor-pointer"
              >
                BACK
              </button>
              <button
                disabled={!canPay || !selectedSlot || loadingSlots || !selectedDate}
                onClick={() => setCurrentStep(3)}
                className="px-8 py-3 rounded-xl accent-gradient text-white text-xs font-bold tracking-wider uppercase disabled:opacity-40 hover:opacity-90 transition-opacity flex items-center gap-2 cursor-pointer shadow-lg"
              >
                <span>CONTINUE TO DETAILS</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* ==================================================== */}
        {/* STEP 3: ARTIST DETAILS & PROJECT BRIEF               */}
        {/* ==================================================== */}
        {currentStep === 3 && (
          <div className="space-y-8">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-xl sm:text-2xl font-bold text-white uppercase">
                3. ARTIST CONTACT & PROJECT BRIEF
              </h2>
              <button
                onClick={() => setCurrentStep(2)}
                className="text-xs font-mono text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> BACK TO TIME
              </button>
            </div>

            <div className="p-6 sm:p-8 rounded-2xl bg-[#080b12] border border-white/10 space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5">
                  <label className="text-[11px] font-mono text-slate-400 block">
                    ARTIST / PRODUCER FULL NAME *
                  </label>
                  <input
                    type="text"
                    required
                    value={clientName}
                    onChange={(e) => setClientName(e.target.value)}
                    placeholder="e.g. Michael Adeleke"
                    className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-xs text-white focus:outline-none focus:border-[#4E85BF] transition-colors"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-[11px] font-mono text-slate-400 block">
                    EMAIL ADDRESS *
                  </label>
                  <input
                    type="email"
                    required
                    value={clientEmail}
                    onChange={(e) => setClientEmail(e.target.value)}
                    placeholder="e.g. artist@example.com"
                    className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-xs text-white focus:outline-none focus:border-[#4E85BF] transition-colors"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-[11px] font-mono text-slate-400 block">
                  PHONE / WHATSAPP NUMBER (FOR SESSION COORDINATION) *
                </label>
                <input
                  type="tel"
                  required
                  value={clientPhone}
                  onChange={(e) => setClientPhone(e.target.value)}
                  placeholder="e.g. 09015104502"
                  className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-2.5 text-xs text-white focus:outline-none focus:border-[#4E85BF] transition-colors"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-[11px] font-mono text-slate-400 block">
                  PROJECT NOTES & HARDWARE PREFERENCES (OPTIONAL)
                </label>
                <textarea
                  rows={3}
                  value={projectDetails}
                  onChange={(e) => setProjectDetails(e.target.value)}
                  placeholder="Tell us about the record, requested microphone (Sony C-800G, Neumann U87), stem count, references..."
                  className="w-full bg-black/40 border border-white/10 rounded-xl p-4 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-[#4E85BF] transition-colors resize-none"
                />
              </div>

              {/* Policy Checkbox */}
              <div className="pt-2 flex items-start gap-3">
                <input
                  type="checkbox"
                  id="terms"
                  checked={termsAccepted}
                  onChange={(e) => setTermsAccepted(e.target.checked)}
                  className="mt-1 w-4 h-4 rounded border-white/20 bg-black/40 text-[#4E85BF] focus:ring-0 cursor-pointer"
                />
                <label htmlFor="terms" className="text-xs text-slate-300 leading-relaxed cursor-pointer">
                  I accept the{' '}
                  <Link to="/booking-policy" target="_blank" className="text-[#89AACC] underline">
                    Booking and Cancellation Policy
                  </Link>{' '}
                  and the <Link to="/payment-policy" target="_blank" className="text-[#89AACC] underline">payment terms</Link>.
                </label>
              </div>
            </div>

            <div className="flex items-center justify-between pt-4">
              <button
                onClick={() => setCurrentStep(2)}
                className="px-6 py-3 rounded-xl bg-white/5 border border-white/10 text-xs font-mono text-slate-300 hover:text-white transition-colors cursor-pointer"
              >
                BACK
              </button>
              <button
                disabled={!clientName.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail.trim()) || clientPhone.replace(/\D/g, '').length < 7 || !termsAccepted}
                onClick={() => setCurrentStep(4)}
                className="px-8 py-3 rounded-xl accent-gradient text-white text-xs font-bold tracking-wider uppercase disabled:opacity-40 hover:opacity-90 transition-opacity flex items-center gap-2 cursor-pointer shadow-lg"
              >
                <span>REVIEW & PAY</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* ==================================================== */}
        {/* STEP 4: REVIEW SUMMARY & PAYSTACK CHECKOUT           */}
        {/* ==================================================== */}
        {currentStep === 4 && selectedService && (
          <div className="space-y-8">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-xl sm:text-2xl font-bold text-white uppercase">
                4. SESSION SUMMARY & CHECKOUT
              </h2>
              <button
                disabled={isProcessingPayment} onClick={() => setCurrentStep(3)}
                className="text-xs font-mono text-slate-400 hover:text-white flex items-center gap-1 cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> EDIT DETAILS
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-8 items-start">
              {/* Left: Summary Card */}
              <div className="md:col-span-7 p-6 rounded-2xl bg-[#080b12] border border-white/10 space-y-5">
                <span className="text-xs font-mono text-[#89AACC] uppercase tracking-wider block font-semibold">
                  RESERVATION BREAKDOWN
                </span>

                <div className="space-y-2 text-xs">
                  <div className="flex justify-between py-1.5 border-b border-white/5">
                    <span className="text-slate-400 font-mono">Service:</span>
                    <span className="font-bold text-white">{selectedService.title}</span>
                  </div>
                  <div className="flex justify-between py-1.5 border-b border-white/5">
                    <span className="text-slate-400 font-mono">Package:</span>
                    <span className="text-white">
                      {selectedPackage ? selectedPackage.name : selectedService.title}
                    </span>
                  </div>
                  <div className="flex justify-between py-1.5 border-b border-white/5">
                    <span className="text-slate-400 font-mono">Room:</span>
                    <span className="text-[#89AACC] font-mono">{selectedService.verifiedRoom}</span>
                  </div>
                  <div className="flex justify-between py-1.5 border-b border-white/5">
                    <span className="text-slate-400 font-mono">Date & Slot:</span>
                    <span className="text-white font-mono">{selectedDate} ({selectedSlot})</span>
                  </div>
                  <div className="flex justify-between py-1.5 border-b border-white/5">
                    <span className="text-slate-400 font-mono">Artist:</span>
                    <span className="text-white">{clientName} ({clientPhone})</span>
                  </div>
                  <div className="flex justify-between gap-2 py-1.5 break-all"><span>Email</span><span>{clientEmail}</span></div>
                </div>

                {/* Deposit vs Full Payment Switcher */}
                <div className="p-4 rounded-xl bg-white/5 border border-white/10 space-y-3">
                  <span className="text-[11px] font-mono text-slate-400 uppercase tracking-wider block">
                    PAYMENT OPTION
                  </span>
                  <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                    <button
                      type="button"
                      disabled={isProcessingPayment} onClick={() => setPayFullAmount(false)}
                      className={`p-3 rounded-lg border text-left cursor-pointer transition-all ${
                        !payFullAmount
                          ? 'bg-[#4E85BF]/20 border-[#4E85BF] text-white font-bold'
                          : 'bg-black/40 border-white/10 text-slate-400 hover:text-white'
                      }`}
                    >
                      <div>Pay Deposit</div>
                      <span className="text-sm font-bold text-[#89AACC] block mt-1">
                        ₦{calculatedDeposit.toLocaleString()}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={isProcessingPayment} onClick={() => setPayFullAmount(true)}
                      className={`p-3 rounded-lg border text-left cursor-pointer transition-all ${
                        payFullAmount
                          ? 'bg-[#4E85BF]/20 border-[#4E85BF] text-white font-bold'
                          : 'bg-black/40 border-white/10 text-slate-400 hover:text-white'
                      }`}
                    >
                      <div>Pay Full Amount</div>
                      <span className="text-sm font-bold text-[#89AACC] block mt-1">
                        ₦{calculatedPrice.toLocaleString()}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Right: Paystack Trigger & Trust Badges */}
              <div className="md:col-span-5 p-6 rounded-2xl bg-[#0e1422] border border-[#4E85BF]/40 space-y-6 shadow-xl">
                <div className="space-y-1">
                  <span className="text-[10px] font-mono text-[#89AACC] uppercase tracking-wider block">
                    TOTAL DUE NOW (SECURED VIA PAYSTACK)
                  </span>
                  <div className="font-display text-3xl font-extrabold text-white">
                    ₦{amountToPayNow.toLocaleString()}
                  </div>
                  <span className="text-[11px] font-mono text-slate-400 block">
                    Currency: NGN (Nigerian Naira)
                  </span>
                </div>

                <div className="space-y-2 text-xs text-slate-300">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    <span>Secure checkout hosted by Paystack</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-[#89AACC]" />
                    <span>Slot held for 20 minutes during checkout</span>
                  </div>
                </div>

                <button
                  type="button"
                  disabled={!canPay || isProcessingPayment}
                  onClick={handleInitiateBookingAndPayment}
                  className="w-full py-4 rounded-xl accent-gradient text-white font-bold text-xs tracking-wider uppercase flex items-center justify-center gap-2 shadow-xl hover:opacity-90 transition-opacity disabled:opacity-50 cursor-pointer"
                >
                  <CreditCard className="w-4 h-4" />
                  <span>
                    {isProcessingPayment ? 'CONNECTING TO PAYSTACK...' : `PAY ₦${amountToPayNow.toLocaleString()} VIA PAYSTACK`}
                  </span>
                </button>

                <p className="text-[10px] text-center font-mono text-slate-400">
                  Balance after payment ₦{(calculatedPrice - amountToPayNow).toLocaleString()}. Your session is confirmed after verification.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* ==================================================== */}
        {/* STEP 5: BOOKING CONFIRMATION & REFERENCE             */}
        {/* ==================================================== */}
        {currentStep === 5 && receipt && confirmedBooking && (
          <div className="p-8 sm:p-12 rounded-3xl bg-[#080b12] border border-emerald-500/40 text-center space-y-6 animate-in zoom-in-95 duration-300 shadow-2xl">
            <div className="w-16 h-16 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 mx-auto flex items-center justify-center shadow-lg">
              <Check className="w-8 h-8" />
            </div>

            <div className="space-y-2 max-w-lg mx-auto">
              <span className="text-xs font-mono text-emerald-400 tracking-widest uppercase block font-semibold">
                {receipt.testMode ? 'TEST PAYMENT VERIFIED' : 'SESSION RESERVATION CONFIRMED'}
              </span>
              <h2 className="font-display text-3xl sm:text-4xl font-extrabold text-white">
                {receipt.testMode ? 'TEST CHECKOUT COMPLETE' : "WE'LL SEE YOU IN THE VAULT."}
              </h2>
              <p className="text-xs sm:text-sm text-slate-300">
                {confirmedBooking.packageName} · Lagos time (WAT). Save both references for your records.
              </p>
            </div>

            {/* Reference Badge */}
            <div className="p-4 rounded-xl bg-black/60 border border-white/10 max-w-md mx-auto space-y-2 font-mono text-xs">
              <div className="flex justify-between text-slate-400">
                <span>Booking Reference:</span>
                <span className="text-white font-bold text-sm tracking-wider">{confirmedBooking.reference}</span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Session Date & Time:</span>
                <span className="text-white">{confirmedBooking.date} ({confirmedBooking.timeSlot})</span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Service / Room:</span>
                <span className="text-[#89AACC]">{confirmedBooking.serviceName}</span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Payment Status:</span>
                <span className="text-emerald-400 uppercase font-bold">{confirmedBooking.paymentStatus.replace('_', ' ')}</span>
              </div>
              <div className="flex justify-between gap-4"><span>Paid via Paystack</span><span>₦{receipt.amountNgn.toLocaleString()}</span></div>
              <div className="flex justify-between gap-4"><span>Balance due</span><span>₦{(confirmedBooking.priceNgn - receipt.amountNgn).toLocaleString()}</span></div>
              <p className="break-all text-slate-400">Payment reference {receipt.reference}</p>
            </div>

            {/* Direct Actions */}
            <div className="pt-4 flex flex-col sm:flex-row items-center justify-center gap-4">
              <a
                href={`https://wa.me/2349015104502?text=${encodeURIComponent(`Hello SonicVault Studios, I have booked session ${confirmedBooking.reference} for ${confirmedBooking.serviceName} on ${confirmedBooking.date}.`)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full sm:w-auto py-3.5 px-6 rounded-xl bg-emerald-600/20 border border-emerald-500/40 text-emerald-400 font-semibold text-xs tracking-wider uppercase flex items-center justify-center gap-2 hover:bg-emerald-600/30 transition-colors cursor-pointer"
              >
                <MessageCircle className="w-4 h-4" />
                <span>NOTIFY STUDIO MANAGER ON WHATSAPP</span>
              </a>
              <Link
                to="/"
                className="w-full sm:w-auto py-3.5 px-6 rounded-xl bg-white/5 border border-white/15 text-slate-300 hover:text-white text-xs font-semibold tracking-wider uppercase transition-colors"
              >
                RETURN HOME
              </Link>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
