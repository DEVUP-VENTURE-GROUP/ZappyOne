/**
 * Environment configuration.
 * ----------------------------------------------------------------------------
 * Loads `.env` as the BASE, then overlays `.env.<NODE_ENV>` when that file
 * exists, with the overlay winning.
 *
 * This keeps production behaviour byte-identical (no `.env.production` file is
 * deployed, so only `.env` is read) while letting development point at an
 * isolated database and sandbox credentials without ever editing the shared
 * `.env`.
 *
 * WHY THIS EXISTS: `NODE_ENV=development` previously said nothing about which
 * DATABASE was in use — a local dev process was connected to the live Atlas
 * `zappy` database. Environment now selects the data store, not just the
 * process mode.
 * ----------------------------------------------------------------------------
 */
const path = require('path');
const fs = require('fs');

const projectRoot = path.resolve(__dirname, '../../');

// Base config — always loaded.
require('dotenv').config({ path: path.join(projectRoot, '.env') });

// Environment overlay. `override: true` lets it win over the base file.
const overlayPath = path.join(projectRoot, `.env.${process.env.NODE_ENV || 'development'}`);
if (fs.existsSync(overlayPath)) {
  require('dotenv').config({ path: overlayPath, override: true });
}
const Joi = require('joi');

const schema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  PORT: Joi.number().default(4000),
  MONGO_URI: Joi.string().required(),
  REDIS_URL: Joi.string().required(),
  // Keeps one environment's queues, caches and live events apart from another's
  // on a shared Redis. Production runs without one; every other environment
  // defaults to its own name, so a local API can never take production's jobs.
  REDIS_NAMESPACE: Joi.string().allow('').optional(),
  JWT_SECRET: Joi.string().min(32).required(),
  JWT_EXPIRES_IN: Joi.string().default('7d'),
  GOOGLE_MAPS_KEY: Joi.string().default(''),  // optional — haversine fallback used when absent
  AWS_REGION: Joi.string().default('ap-south-1'),
  // Optional: without them the API still runs; uploads say they are unavailable (core/storage/s3).
  AWS_S3_BUCKET: Joi.string().allow('').default(''),
  AWS_ACCESS_KEY_ID: Joi.string().allow('').default(''),
  AWS_SECRET_ACCESS_KEY: Joi.string().allow('').default(''),
  DISPATCH_RADIUS_KM: Joi.number().default(5),
  DISPATCH_MAX_CANDIDATES: Joi.number().default(20),
  DISPATCH_OFFER_TIMEOUT_MS: Joi.number().default(35000),
  DISPATCH_STEP_WINDOW_MS: Joi.number().default(35000),    // ms per radius step (35s)
  DISPATCH_MIN_SEARCH_MS: Joi.number().default(300000),    // 5-min minimum before force-assign (standard tier)
  DISPATCH_MIN_WORKER_RATING: Joi.number().default(3.0),   // skip workers rated below this
  DISPATCH_FORCE_ASSIGN_RADIUS_KM: Joi.number().default(20), // max radius for force-assign
  DISPATCH_QUEUE_CAP: Joi.number().default(2000),            // circuit-breaker: reject new orders above this BullMQ queue depth
  DISPATCH_GEO_READINESS_KM: Joi.number().default(25),       // radius to check for available workers before creating order
  PRICING_TIMEOUT_MS: Joi.number().default(8000),            // abort pricing call after this many ms
  BASE_FEE: Joi.number().default(40),
  PER_KM_FEE: Joi.number().default(12),
  PER_MIN_FEE: Joi.number().default(2),
  PLATFORM_FEE: Joi.number().default(10),
  MIN_FARE: Joi.number().default(60),
  // Frontend origin — used for CORS. Must be set in production.
  CLIENT_URL: Joi.string().uri().optional(),
  // Cashfree Payment Gateway
  CASHFREE_APP_ID:        Joi.string().allow('').default(''),
  CASHFREE_SECRET_KEY:    Joi.string().allow('').default(''),
  CASHFREE_WEBHOOK_URL:   Joi.string().uri().optional(),   // set to your /api/payments/webhook URL
  CASHFREE_ENV:           Joi.string().valid('sandbox', 'production').default('sandbox'),
  // Razorpay takes online payments only while Cashfree has no keys (payment/gateway).
  // Which gateway takes money when both have keys; empty keeps the default order (Cashfree, then Razorpay).
  PAYMENT_GATEWAY:        Joi.string().valid('', 'cashfree', 'razorpay').default(''),
  RAZORPAY_KEY_ID:        Joi.string().allow('').default(''),
  RAZORPAY_KEY_SECRET:    Joi.string().allow('').default(''),
  RAZORPAY_WEBHOOK_SECRET: Joi.string().allow('').default(''),
  // Firebase Admin SDK (service account — replaces legacy server key)
  FIREBASE_PROJECT_ID:    Joi.string().default(''),
  FIREBASE_CLIENT_EMAIL:  Joi.string().default(''),
  FIREBASE_PRIVATE_KEY:   Joi.string().default(''),
  // Legacy server key (kept for backwards compat, prefer Admin SDK above)
  FIREBASE_SERVER_KEY: Joi.string().default(''),
  // SMS — optional (set to enable; if empty, SMS is logged only)
  SMS_PROVIDER_KEY: Joi.string().default(''),
  SMS_FROM: Joi.string().default('ZAPPY'),
  // ZappyLens — visual service search via OpenRouter (OpenAI-compatible gateway)
  OPENROUTER_API_KEY:        Joi.string().allow('').default(''),   // empty → AI off: Lens 503, assistant unavailable, admin AI null (tests blank it)
  // Text models for admin analysis, tried in order; free ones by default (comma-separated).
  AI_TEXT_MODELS:            Joi.string().default('nvidia/nemotron-3-super-120b-a12b:free,openrouter/free'),
  // ZappyOne Assistant (ai-support): the AI help chat for customers and pros. Uses OPENROUTER_API_KEY.
  // Kill switch; false → the chat says it is unavailable and offers a ticket. Unset or empty: OFF in production
  // (NODE_ENV=production) until someone sets it to true on purpose; on elsewhere (development, test).
  // Only true/1 switch it on. Any other value (yes, on, a typo) means OFF and is flagged (aiSupportSwitch below):
  // a mistake can neither switch the AI on nor stop the API from starting.
  AI_SUPPORT_ENABLED:        Joi.string().trim().lowercase().allow('').optional(),
  AI_SUPPORT_MODELS:         Joi.string().allow('').default(''),                     // comma-separated OpenRouter slugs, tried in order; empty → AI_TEXT_MODELS
  AI_SUPPORT_TURN_BUDGET_MS: Joi.number().min(3000).max(28000).default(18000),       // whole answer, all model calls (app requests time out at 20 s)
  AI_SUPPORT_MAX_TOKENS:     Joi.number().min(100).max(4000).default(700),
  AI_SUPPORT_DAILY_LIMIT:    Joi.number().min(1).default(150),                       // model turns per account per day (India date)
  AI_SUPPORT_PER_MINUTE:     Joi.number().min(1).default(12),                        // model turns per account per minute
  // Outbound provider requests in ONE turn (tool round trips, fallback models, the retry without JSON mode). 0 = no cap
  // beyond the turn's own (3 model calls x models x 2). The live smoke test sets 1: exactly one provider request.
  AI_SUPPORT_MAX_ATTEMPTS_PER_TURN: Joi.number().integer().min(0).max(50).default(0),
  // Platform-wide daily budget for the assistant, all accounts together, per UTC day (ai-support/budget.js).
  // 0 switches a limit off; with BOTH off the assistant refuses to answer in production (no budget, no AI).
  AI_SUPPORT_GLOBAL_DAILY_TOKENS: Joi.number().integer().min(0).default(2_000_000),
  AI_SUPPORT_GLOBAL_DAILY_COST:   Joi.number().min(0).default(0),                    // in AI_SUPPORT_PRICING_CURRENCY; needs a price for every model
  AI_SUPPORT_BUDGET_WARN_PCT:     Joi.number().min(1).max(100).default(80),          // ops alert once a day's use passes this share of a limit
  // The turn's admission hold, taken before anything is saved: the first provider request draws on it and then holds the
  // rest of ITS OWN computed maximum (ai-support/request-bound.js). Not a per-request estimate any more.
  AI_SUPPORT_BUDGET_CALL_TOKENS:  Joi.number().integer().min(100).max(200_000).default(3000),
  // The smallest answer worth asking for: a request whose max_tokens the budget cannot fund up to this is not sent.
  AI_SUPPORT_MIN_OUTPUT_TOKENS:   Joi.number().integer().min(16).max(4000).default(256),
  // Per-model token limits, as JSON: {"<model slug>":{"contextTokens":128000,"maxOutputTokens":4000}}. Optional; copy them
  // from the provider's model page. A request that cannot fit a configured context window is trimmed, then refused.
  AI_SUPPORT_MODEL_LIMITS:        Joi.string().allow('').default(''),
  // Per-model prices, per 1 million tokens, as JSON: {"<model slug>":{"input":0.1,"output":0.4}}. Copy them from the
  // provider's price list; nothing here is a default. A model without a price has no cost estimate (tokens are still counted).
  AI_SUPPORT_PRICING:             Joi.string().allow('').default(''),
  AI_SUPPORT_PRICING_CURRENCY:    Joi.string().trim().uppercase().length(3).default('USD'),
  AI_SUPPORT_FAILURE_ALERT:       Joi.number().integer().min(1).default(5),          // failed assistant turns within 10 minutes that raise an ops alert
  LENS_MODEL_FAST:           Joi.string().default('google/gemini-2.5-flash'),       // cheap first-pass vision (OpenRouter slug)
  LENS_MODEL_SMART:          Joi.string().default('anthropic/claude-sonnet-4.6'),   // escalation for ambiguous scans
  LENS_CONFIDENCE_THRESHOLD: Joi.number().min(0).max(1).default(0.7),               // below → escalate to smart model
  LENS_TIMEOUT_MS:           Joi.number().default(20000),
  LENS_PUBLIC_URL:           Joi.string().default('https://www.zappyone.com'),       // sent as OpenRouter HTTP-Referer
  // Worker KYC verification — 3rd-party API provider (Surepass-style). Empty → manual only.
  KYC_PROVIDER:  Joi.string().default(''),          // e.g. 'surepass' — empty disables auto-verification
  KYC_API_URL:   Joi.string().allow('').default(''),// provider base URL
  KYC_API_KEY:   Joi.string().allow('').default(''),// provider bearer token
  KYC_TIMEOUT_MS: Joi.number().default(15000),
  // Email (SMTP). Empty SMTP_HOST → mail is logged, not sent (links still work in dev).
  SMTP_HOST:   Joi.string().allow('').default(''),
  SMTP_PORT:   Joi.number().default(587),
  SMTP_SECURE: Joi.boolean().default(false),        // true for port 465
  SMTP_USER:   Joi.string().allow('').default(''),
  SMTP_PASS:   Joi.string().allow('').default(''),
  MAIL_FROM:   Joi.string().default('ZappyOne <no-reply@zappyone.com>'),
}).unknown();

const { value: env, error } = schema.validate(process.env, { abortEarly: false });
if (error) {
  // eslint-disable-next-line no-console
  console.error('Invalid env config:', error.message);
  process.exit(1);
}

/** AI_SUPPORT_ENABLED: { enabled, invalid }. Unset/empty → the default; true/1 on; false/0 off; anything else off. */
function aiSupportSwitch(raw, nodeEnv) {
  if (raw === undefined || raw === '') return { enabled: nodeEnv !== 'production', invalid: false };
  if (raw === 'true' || raw === '1') return { enabled: true, invalid: false };
  if (raw === 'false' || raw === '0') return { enabled: false, invalid: false };
  return { enabled: false, invalid: true };
}
const aiSwitch = aiSupportSwitch(env.AI_SUPPORT_ENABLED, env.NODE_ENV);

module.exports = {
  env: env.NODE_ENV,
  port: env.PORT,
  mongo: { uri: env.MONGO_URI },
  redis: {
    url: env.REDIS_URL,
    namespace: env.REDIS_NAMESPACE ?? (env.NODE_ENV === 'production' ? '' : env.NODE_ENV),
  },
  jwt: { secret: env.JWT_SECRET, expiresIn: env.JWT_EXPIRES_IN },
  googleMaps: { key: env.GOOGLE_MAPS_KEY },
  mail: {
    host: env.SMTP_HOST, port: env.SMTP_PORT, secure: env.SMTP_SECURE,
    user: env.SMTP_USER, pass: env.SMTP_PASS, from: env.MAIL_FROM,
  },
  aws: {
    region: env.AWS_REGION,
    bucket: env.AWS_S3_BUCKET,
    accessKeyId: env.AWS_ACCESS_KEY_ID,
    secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
  },
  dispatch: {
    radiusKm:            env.DISPATCH_RADIUS_KM,
    maxCandidates:       env.DISPATCH_MAX_CANDIDATES,
    offerTimeoutMs:      env.DISPATCH_OFFER_TIMEOUT_MS,
    stepWindowMs:        env.DISPATCH_STEP_WINDOW_MS,
    minSearchMs:         env.DISPATCH_MIN_SEARCH_MS,
    minWorkerRating:     env.DISPATCH_MIN_WORKER_RATING,
    forceAssignRadiusKm: env.DISPATCH_FORCE_ASSIGN_RADIUS_KM,
    queueCap:           env.DISPATCH_QUEUE_CAP,
    geoReadinessKm:     env.DISPATCH_GEO_READINESS_KM,
    pricingTimeoutMs:   env.PRICING_TIMEOUT_MS,
    // Standard: 10 steps × 35s ≈ 5.8 min before force-assign.
    // Express overrides to 15s/step, 60s total. Priority: 25s/step, 2 min total.
    radiusSteps: [0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 3.5, 5.0, 8.0, 12.0],
  },
  pricing: {
    baseFee: env.BASE_FEE,
    perKmFee: env.PER_KM_FEE,
    perMinFee: env.PER_MIN_FEE,
    platformFee: env.PLATFORM_FEE,
    minFare: env.MIN_FARE,
  },
  cashfree: {
    appId:     env.CASHFREE_APP_ID,
    secretKey: env.CASHFREE_SECRET_KEY,
    webhookUrl: env.CASHFREE_WEBHOOK_URL || '',
    env:        env.CASHFREE_ENV,
  },
  paymentGateway: env.PAYMENT_GATEWAY,
  razorpay: {
    keyId:         env.RAZORPAY_KEY_ID,
    keySecret:     env.RAZORPAY_KEY_SECRET,
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
  },
  firebase: {
    projectId:   env.FIREBASE_PROJECT_ID,
    clientEmail: env.FIREBASE_CLIENT_EMAIL,
    privateKey:  env.FIREBASE_PRIVATE_KEY,
    serverKey:   env.FIREBASE_SERVER_KEY, // legacy fallback
  },
  sms: {
    providerKey: env.SMS_PROVIDER_KEY,
    from: env.SMS_FROM,
  },
  kyc: {
    provider:  env.KYC_PROVIDER,
    apiUrl:    env.KYC_API_URL,
    apiKey:    env.KYC_API_KEY,
    timeoutMs: env.KYC_TIMEOUT_MS,
  },
  ai: {
    apiKey: env.OPENROUTER_API_KEY,
    textModels: env.AI_TEXT_MODELS.split(',').map((m) => m.trim()).filter(Boolean),
  },
  aiSupport: {
    enabled:      aiSwitch.enabled,
    switchInvalid: aiSwitch.invalid, // AI_SUPPORT_ENABLED had a value that is not true/false/1/0: the assistant is off
    models:       (env.AI_SUPPORT_MODELS || env.AI_TEXT_MODELS).split(',').map((m) => m.trim()).filter(Boolean),
    turnBudgetMs: env.AI_SUPPORT_TURN_BUDGET_MS,
    maxTokens:    env.AI_SUPPORT_MAX_TOKENS,
    dailyLimit:   env.AI_SUPPORT_DAILY_LIMIT,
    perMinute:    env.AI_SUPPORT_PER_MINUTE,
    maxAttemptsPerTurn: env.AI_SUPPORT_MAX_ATTEMPTS_PER_TURN,
    budget: {
      dailyTokens: env.AI_SUPPORT_GLOBAL_DAILY_TOKENS,
      dailyCost:   env.AI_SUPPORT_GLOBAL_DAILY_COST,
      warnPct:     env.AI_SUPPORT_BUDGET_WARN_PCT,
      callTokens:  env.AI_SUPPORT_BUDGET_CALL_TOKENS,
      minOutputTokens: env.AI_SUPPORT_MIN_OUTPUT_TOKENS,
    },
    modelLimits:     env.AI_SUPPORT_MODEL_LIMITS,
    pricing:         env.AI_SUPPORT_PRICING,
    pricingCurrency: env.AI_SUPPORT_PRICING_CURRENCY,
    failureAlert:    env.AI_SUPPORT_FAILURE_ALERT,
  },
  lens: {
    apiKey:              env.OPENROUTER_API_KEY,
    modelFast:           env.LENS_MODEL_FAST,
    modelSmart:          env.LENS_MODEL_SMART,
    confidenceThreshold: env.LENS_CONFIDENCE_THRESHOLD,
    timeoutMs:           env.LENS_TIMEOUT_MS,
    publicUrl:           env.LENS_PUBLIC_URL,
  },
};
