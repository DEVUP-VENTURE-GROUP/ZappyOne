const mongoose = require('mongoose');

/**
 * One request ZappyOne made (or tried to make) to an AI model for the assistant:
 * which model, the outcome, the tokens the provider reported, what the daily
 * budget was charged, and the estimated cost. One row per HTTP attempt, so a
 * fallback to a second model, or a retry without JSON mode, shows as its own row.
 *
 * Holds no message text, no prompt, no key and no headers: only ids, counts,
 * codes and timings. Kept 400 days for monthly reporting.
 *
 * chargedTokens / costNano are what the budget counted: the reported tokens, or an
 * estimate (estimated: true) when the provider reported none or only part of them
 * (usage.js tokensOf). A missing count is stored as null, never as 0.
 * costNano is null when the model has no configured price (pricing.js).
 */
const usageSchema = new mongoose.Schema(
  {
    feature: { type: String, default: 'ai-support' },
    day: { type: String, required: true },                 // UTC date, YYYY-MM-DD: the budget's day
    conversationId: { type: mongoose.Schema.Types.ObjectId, default: null },
    messageId: { type: mongoose.Schema.Types.ObjectId, default: null }, // the person's message this turn answered
    owner: { kind: { type: String, default: null }, id: { type: mongoose.Schema.Types.ObjectId, default: null } },
    provider: { type: String, default: null },
    model: { type: String, default: null },                // the model asked for (prices are keyed by it)
    responseModel: { type: String, default: null },        // the model the provider says answered
    outcome: { type: String, required: true },             // ok, EMPTY, TIMEOUT, UPSTREAM, RATE_LIMITED, REJECTED, UNAVAILABLE, RESTING
    status: { type: Number, default: null },
    sent: { type: Boolean, default: true },                // false: refused before sending (breaker resting)
    promptTokens: { type: Number, default: null },
    completionTokens: { type: Number, default: null },
    totalTokens: { type: Number, default: null },         // the provider's own total, when it sends one
    usageReported: { type: Boolean, default: false },
    chargedTokens: { type: Number, default: 0 },
    // What this request held before it was sent (its computed maximum), and anything reported beyond it (an
    // overrun: charged no further than the hold, counted against the limit separately; budget.js settle).
    reservedTokens: { type: Number, default: null },
    overrunTokens: { type: Number, default: 0 },
    costNano: { type: Number, default: null },
    estimated: { type: Boolean, default: false },
    currency: { type: String, default: null },
    providerCost: { type: Number, default: null },         // the provider's own figure, when it reports one: always USD (OpenRouter credits), whatever `currency` is
    latencyMs: { type: Number, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

usageSchema.index({ day: 1 });
usageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 400 * 86400 });

module.exports = mongoose.model('AiSupportUsage', usageSchema);
