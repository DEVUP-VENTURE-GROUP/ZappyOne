const seoRoutes = require('../modules/seo/seo.routes');
const authRoutes = require('../modules/auth/auth.routes');
const verticalConfigRoutes = require('../modules/service/vertical-config.routes');
const userRoutes = require('../modules/user/user.routes');
const uploadRoutes = require('../modules/user/upload.routes');
const workerRoutes = require('../modules/worker/worker.routes');
const shopRoutes = require('../modules/shop/shop.routes');
const repairRoutes = require('../modules/repair/repair.routes');
const helpingRoutes = require('../modules/helping/helping.routes');
const petRoutes = require('../modules/pet/pet.routes');
const onboardingRoutes = require('../modules/onboarding/onboarding.routes');
const kycRoutes = require('../modules/worker/kyc.routes');
const orderRoutes = require('../modules/order/order.routes');
const featuresRoutes = require('../modules/order/features.routes');
const workerFeaturesRoutes = require('../modules/worker/worker-features.routes');
const { router: serviceFeaturesRouter, orderRouter: serviceOrderRouter } = require('../modules/service/service-features.routes');
const adminRoutes = require('../modules/admin/admin.routes');
const pricingRoutes = require('../modules/pricing/pricing.routes');
const subscriptionRoutes = require('../modules/subscription/subscription.routes');
const walletRoutes = require('../modules/wallet/wallet.routes');
const paymentRoutes = require('../modules/payment/payment.routes');
const disputeRoutes = require('../modules/dispute/dispute.routes');
const referralRoutes = require('../modules/referral/referral.routes');
const notificationRoutes = require('../modules/notification/notification.routes');
const serviceRoutes = require('../modules/service/service.routes');
const payoutRoutes = require('../modules/payout/payout.routes');
const engagementRoutes = require('../modules/engagement/engagement.routes');
const adRoutes = require('../modules/ads/ad.routes');
const promoRoutes = require('../modules/promo/promo.routes');
const { router: eventRoutes, adminRouter: eventAdminRoutes, partnerRouter: eventPartnerRoutes } = require('../modules/events/event.routes');
const appealRoutes = require('../modules/worker/appeal.routes');
const trainingRoutes = require('../modules/worker/training.routes');
const mapsRoutes = require('../modules/maps/maps.routes');
const telemetryRoutes = require('../modules/telemetry/telemetry.routes');
const searchRoutes = require('../modules/search/search.routes');
const lensRoutes = require('../modules/lens/lens.routes');
const contentRoutes = require('../modules/content/content.routes');
const rewardsRoutes = require('../modules/rewards/rewards.routes');

const { requireAdminOrigin } = require('../middlewares/adminOrigin');
const { authenticate, requireRole } = require('../middlewares/auth');
const { adminAccess } = require('../modules/admin/access/guard');

function mountRoutes(app) {
  const slug = process.env.ADMIN_LOGIN_SLUG;
  if (!slug) throw new Error('ADMIN_LOGIN_SLUG env var is required');

  // SEO routes served at root — sitemap, robots, city/category landing pages
  app.use('/', seoRoutes);

  // Admin surfaces answer only the admin portal's origin (see adminOrigin.js).
  // Every admin route: right origin, signed-in admin, and a role allowed into that area.
  app.use(`/api/${slug}`, requireAdminOrigin, authenticate, requireRole('admin'), adminAccess());
  app.use('/api/auth/admin', requireAdminOrigin);

  app.use('/api/auth', authRoutes);
  // Password, verified email and first-time setup for every account type.
  app.use('/api/account', require('../modules/account/account.routes'));
  // A provider's own reviews, and reporting one for moderation.
  app.use('/api/reviews', require('../modules/review/review.routes'));
  app.use('/api/serviceability', require('../modules/zone/serviceability.routes'));
  app.use('/api/features', require('../modules/feature-flags/feature-flag.routes'));
  app.use('/api/app-release', require('../modules/app-release/app-release.routes'));
  app.use('/api/users', userRoutes);
  app.use('/api/uploads', uploadRoutes);
  app.use('/api/workers', workerRoutes);
  // ZappyOne's own staff in the Rakshak app: shifts, check-in, salary, leave (workforce/).
  app.use('/api/workforce', require('../modules/workforce/workforce.routes'));
  app.use('/api/shops', shopRoutes);
  // Repair verticals — catalog, diagnostics, providers, bookings, quotes.
  app.use('/api/repair', repairRoutes);
  // Partners' own monthly plans and packs (service-plan/), and their admin review.
  app.use('/api/service-plans', require('../modules/service-plan/plan.routes'));
  app.use(`/api/${slug}/service-plans`, require('../modules/service-plan/plan.routes').adminRouter);
  // Actions that work the same on every job kind (jobs/kinds.js): customer SOS.
  app.use('/api/jobs', require('../modules/jobs/jobs.routes'));
  app.use('/api/helping', helpingRoutes);
  app.use(`/api/${slug}/helping`, helpingRoutes.adminRouter);
  app.use('/api/pet', petRoutes);
  app.use(`/api/${slug}/pet`, petRoutes.adminRouter);
  // Provider onboarding — domain, service line, per-service verification.
  app.use('/api/provider/onboarding', onboardingRoutes);
  app.use('/api/workers/kyc', kycRoutes);
  // Engagement FIRST — /orders/suggestions, /orders/:id/chat etc. must match
  // before the generic /api/orders/:id route below intercepts them.
  app.use('/api', engagementRoutes);
  // ZappyOne Assistant (AI help chat) and, for the support team, a handed-over conversation (ai-support/).
  app.use('/api/ai-support', require('../modules/ai-support/ai-support.routes'));
  app.use(`/api/${slug}/support/ai`, require('../modules/ai-support/ai-support.routes').adminRouter);
  app.use(`/api/${slug}/support`, engagementRoutes.adminRouter);
  app.use('/api/orders', orderRoutes);
  app.use('/api/orders', featuresRoutes);              // Feature routes: /api/orders/:id/service-photos, /tip, etc.
  app.use('/api/orders', serviceOrderRouter);          // Service features: materials, checklist, spare-parts, inspection
  app.use('/api/workers', workerFeaturesRoutes);       // Worker features: /sos, /earned-wage, /emergency-fund, /area-notes
  app.use('/api/worker/appeals', appealRoutes);
  app.use('/api/worker/training', trainingRoutes);
  app.use('/api/service-features', serviceFeaturesRouter); // Diagnosis, warranty, maintenance plans, portfolio, time-estimate
  app.use(`/api/${slug}`, adminRoutes);
  app.use(`/api/${slug}/pricing`, pricingRoutes.adminRouter);
  app.use(`/api/${slug}/disputes`, disputeRoutes.adminRouter);
  app.use('/api/pricing', pricingRoutes);
  app.use('/api/subscriptions', subscriptionRoutes);
  app.use('/api/wallet', walletRoutes);
  app.use('/api/payments', paymentRoutes);
  app.use('/api/disputes', disputeRoutes);
  app.use('/api/referrals', referralRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/catalog', serviceRoutes);
  app.use('/api/payouts', payoutRoutes);

  // Vertical service configs (admin-only)
  app.use(`/api/${slug}/verticals`, verticalConfigRoutes);

  // Ads + Promo
  app.use('/api/ads', adRoutes);
  app.use(`/api/${slug}/ads`, adRoutes.adminRouter);
  app.use('/api/promos', promoRoutes);
  app.use(`/api/${slug}/promos`, promoRoutes.adminRouter);

  // Event Commerce
  app.use('/api/events/partner', eventPartnerRoutes);  // MUST be before /api/events to avoid :id conflict
  app.use('/api/events', eventRoutes);
  app.use(`/api/${slug}/events`, eventAdminRoutes);

  // Google Maps proxy — keeps API key server-side, adds auth gate + caching
  app.use('/api/maps', mapsRoutes);

  // Public analytics ingest (visitor/page/search telemetry) — unauth, rate-limited
  app.use('/api/telemetry', telemetryRoutes);
  app.use('/api/search', searchRoutes);

  // ZappyLens — visual service search (auth, rate-limited)
  app.use('/api/lens', lensRoutes);

  // Admin-managed content — public FAQs + policy pages (read-only)
  app.use('/api/content', contentRoutes);

  // Rewards — points balance, redeem, scratch cards (auth)
  app.use('/api/rewards', rewardsRoutes);

  // Block anyone probing the old /api/admin path
  app.use('/api/admin', (req, res) => res.status(404).json({ error: 'Not found' }));
}

module.exports = mountRoutes;
