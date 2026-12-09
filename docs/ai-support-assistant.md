# ZappyOne Assistant (AI support), CP1

The ZappyOne Assistant is an AI help chat for customers, service professionals (pros), partner shops and event partners. It answers from approved help content and from the signed-in account's own records. It hands unresolved issues to the human team as a normal support ticket.

It is a support and information agent, not a decision-maker. It cannot issue refunds, change payouts, decide on verification, cancel or reschedule bookings, suspend accounts or settle disputes. Two layers enforce this: the prompt, and server checks that run before any reply is shown.

## Architecture

```
Customer app / ServicePro app            (mobile/packages/ui/support/AssistantPage.tsx)
        │  POST /api/ai-support/conversations/:id/messages
        ▼
ai-support.routes      authenticate + role (user|worker|shop|event_partner), Joi
        ▼
ai-support.service     conversation ownership, idempotent send, one turn at a time,
        │              redaction before saving, persistence, handover state
        ├── limiter.js       per-minute + daily caps in Redis, FAILS CLOSED (only when the model will be called)
        ▼
orchestrator           triage → knowledge → model → (≤2 tools) → guard
        ├── triage.js        safety emergencies and "talk to a person" handled without the model
        ├── prompt.js        rules + role + fenced untrusted text + canary
        ├── knowledge.js     FAQs + policy pages (Content collection) + knowledge/articles.js
        ├── tools.js         restricted, owner-scoped, read-only lookups
        └── respond.js       reply parsing + output guard
        ▼
ai/provider.js         provider abstraction; OpenRouter today (also used by ai/chat.service)
        ▼
Reply kinds: answer | clarify | escalation_offer | unavailable | notice | ticket
        ▼
escalation.js          → engagement/support-ticket.service.openTicket (existing tickets)
```

### Server files

All of these are new except `ai/chat.service.js`, `config/index.js`, `routes/index.js` and the three `engagement/` files, which were extended.

| File | Role |
|---|---|
| `server/src/modules/ai/provider.js` | Provider abstraction. `completeWithFallback()` tries each model in turn. A model that rejects JSON mode is retried without it. A refused key or no credit stops at once. There is an overall deadline. Errors carry stable codes: `TIMEOUT`, `RATE_LIMITED`, `UPSTREAM`, `EMPTY`, `REJECTED`, `UNAVAILABLE`. It uses the existing circuit breaker (`core/resilience/breaker`). The assistant has its own breaker, `openrouter:ai-support`; admin AI and ZappyLens keep the shared `openrouter` one, so an outage in one never rests the other. |
| `server/src/modules/ai/chat.service.js` | Existing admin AI helper, now built on the provider. Its contract is unchanged: the first answer, or `null`. |
| `server/src/modules/ai-support/conversation.model.js` | `AiSupportConversation`: owner (from the token), audience, title, handover state, linked ticket, turn lock. |
| `server/src/modules/ai-support/message.model.js` | `AiSupportMessage`: redacted text, kind, sources, tool names (never tool results), `clientMessageId` (unique per conversation), `replyTo`. |
| `server/src/modules/ai-support/redact.js` | Removes Aadhaar, PAN, card numbers and CVV, bank accounts and IFSC, UPI IDs, OTPs, PINs and passwords, phone numbers and emails. |
| `server/src/modules/ai-support/knowledge.js`, `knowledge/articles.js` | Keyword retrieval over short passages, filtered by audience. Rebuilt at most every 5 minutes. |
| `server/src/modules/ai-support/tools.js` | `list_my_bookings`, `get_booking`, `list_my_tickets`, `get_my_payouts` (pros), `get_my_verification_status` (pros, shops, event partners). |
| `server/src/modules/ai-support/prompt.js`, `respond.js`, `triage.js`, `orchestrator.js` | One assistant turn: building the prompt, checking replies and the turn loop. |
| `server/src/modules/ai-support/escalation.js` | Handover to a support ticket, with duplicate prevention. |
| `server/src/modules/ai-support/ai-support.service.js`, `.controller.js`, `.routes.js` | API. |
| `server/src/modules/ai-support/team-replies.js` | Copies the team's ticket replies into a taken-over chat (see [Handover](#handover)). |
| `server/src/modules/ai-support/budget.js` | The platform-wide daily budget in Redis (see [Platform budget](#platform-budget-usage-and-cost)). |
| `server/src/modules/ai-support/pricing.js` | Cost estimates from configured per-model prices. Knows no price of its own. |
| `server/src/modules/ai-support/usage.js`, `usage.model.js` | One usage row per model request; what the budget is charged; daily and monthly totals. |
| `server/src/modules/ai-support/alerts.js` | Assistant alerts through the existing admin ops alerts (see [Alerts](#alerts)). |
| `server/src/modules/engagement/support-ticket.service.js` | `openTicket()`, now shared by the support form and the assistant. |

### Client files

- `shared/src/services/endpoints.js` and `api.js`: new endpoints, synced to mobile by `npm run sync:api` (`mobile/packages/core/api/endpoints.generated.js`, `hooks.ts`).
- `mobile/packages/ui/support/AssistantPage.tsx`: the chat screen, shared by both apps.
- `mobile/packages/ui/support/SupportPage.tsx`: an "Ask ZappyOne Assistant" entry card on every support home.
- Routes:
  - `mobile/apps/customer/app/support/assistant.tsx`
  - `mobile/apps/servicepro/app/{worker,shop,partner}/support/assistant.tsx`
- `admin/src/features/support/Tickets.jsx`: a "Via AI assistant" badge on tickets the assistant raised, a read-only transcript (team replies labelled "ZappyOne team"), and take over / hand back.
- `admin/src/features/support/AiUsage.jsx`: "AI assistant usage and budget" on the Support page: today's budget, daily and monthly tokens and estimated cost. Loaded only when opened.
- `AssistantPage.tsx` shows team replies as "ZAPPYONE TEAM" (never as the AI), shows a banner while a team member has the chat, and refreshes every 15 s while they do.

## API

The token decides who is asking. No endpoint accepts an account id.

| Method and path | Who | Notes |
|---|---|---|
| `GET /api/ai-support/status` | user, worker, shop, event_partner | `{ enabled, name, isAI: true, disclosure, suggestions[] }`. Suggestions depend on the role, and offer only what that role's tools can look up (no payout suggestion for shops or event partners). |
| `GET /api/ai-support/conversations` | same | The caller's own conversations, latest 30. |
| `POST /api/ai-support/conversations` | same | Creates an empty conversation. The audience comes from the role. |
| `GET /api/ai-support/conversations/:id` | owner only | `{ conversation, messages[] }`. Anyone else gets 404. |
| `POST /api/ai-support/conversations/:id/messages` | owner only | Body `{ text (1–1000), clientMessageId? }`. Returns `{ userMessage, assistantMessage, conversation, pending, replayed? }`. Errors: 409 `ASSISTANT_BUSY` while another turn runs; 429 `AI_RATE_LIMITED` (with `retryAfterMs`) over the per-minute cap; 429 `AI_DAILY_LIMIT` over the daily cap; 503 `AI_LIMITER_UNAVAILABLE` when the limiter's Redis is down, failing or slow; 429 `AI_BUDGET_EXHAUSTED` when the platform's daily budget is used up; 503 `AI_BUDGET_UNAVAILABLE` when the budget cannot be enforced (Redis down, failing or slow, or not configured). See [Generation limits](#generation-limits) and [Platform budget](#platform-budget-usage-and-cost). |
| `POST /api/ai-support/conversations/:id/escalate` | owner only | Body `{ category?, note? }`. Returns 201 `{ ticket: { id, reference, status, reused }, message, conversation }`, or 409 `ALREADY_ESCALATING` on a concurrent tap. Never depends on the AI limiter: it works with Redis down. Has its own shared limiter (12 per minute, `aisupesc`), which, like every app-wide limiter, lets requests through if Redis is down. |
| `GET /api/<admin-slug>/support/ai/tickets/:ticketId/conversations` | admin with the `support` area | `{ ticketId, conversations: [{ conversation, messages[] }] }`, with tool names, model and latency per message. Scoped to a ticket: only conversations linked to that ticket **and** owned by the person who raised it. A conversation never handed over cannot be read. Unknown or bad ticket id → 404; a form ticket → `conversations: []`. Every read writes an admin audit entry `admin.ai_conversation_read`; if that entry cannot be written, the read is refused with 503 `AUDIT_UNAVAILABLE` and no transcript. It sits behind the existing admin guard (origin check, admin token, `adminAccess()`). Roles with `support`: super_admin, ops, support, city_manager. |
| `POST /api/<admin-slug>/support/ai/tickets/:ticketId/takeover` and `.../release` | admin with `support:write` | Take over the chat behind a ticket (the AI stops replying; the person's messages go to the ticket), or hand it back. Same scope as the transcript route. Returns `{ ticketId, conversations: [{ id, state, changed }], changed }`. 404 for an unknown or bad id; 409 `TICKET_CLOSED` to take over a closed ticket; 409 `NO_CONVERSATION` for a ticket with no linked conversation. Audited. See [Handover](#handover). |

| `GET /api/<admin-slug>/support/ai/usage?days=31` | admin with `support` (read) | `{ currency, pricing, budget: { configured, today, error }, days[], months[] }`. Counts and estimated costs only; never message text. |

Reply `kind` values: `answer`, `clarify`, `escalation_offer` (the app shows "Raise a ticket"), `ticket`, `unavailable` (with `retryable`), `notice`, and `team_reply` (role `team`: a person at ZappyOne, copied from the ticket while they have taken over).

## Environment variables

These use the existing `OPENROUTER_API_KEY`. No new secret is needed, and no value belongs in this file.

| Variable | Default | Meaning |
|---|---|---|
| `OPENROUTER_API_KEY` | empty | Existing variable. If empty, the assistant reports itself unavailable; tickets still work. The test setup (`tests/no-live-keys.js`) blanks it, so no test can use a developer's real key. |
| `AI_SUPPORT_ENABLED` | **off in production** (`NODE_ENV=production`), on elsewhere | Kill switch. Production keeps the assistant off until this is set to `true` on purpose. Only `true` or `1` switch it on; `false` or `0` off; unset or empty is the default. Any other value (`yes`, `on`, a typo) means **off**: it is flagged and, in production, raises an ops alert. It never stops the API from starting. Off returns the "unavailable" reply without calling a model; tickets still work. |
| `AI_SUPPORT_MODELS` | empty (falls back to `AI_TEXT_MODELS`) | Comma-separated OpenRouter model slugs, tried in order. |
| `AI_SUPPORT_TURN_BUDGET_MS` | `18000` | Time limit for one answer across all model calls. It stays under the apps' 20-second request timeout. |
| `AI_SUPPORT_MAX_TOKENS` | `700` | Maximum tokens per model reply. |
| `AI_SUPPORT_DAILY_LIMIT` | `150` | Model turns per account per day (resets at midnight IST), counted in Redis. If Redis is unreachable, the model is **not** called (503). |
| `AI_SUPPORT_PER_MINUTE` | `12` | Model turns per account per minute, counted in Redis, failing closed in the same way. |
| `AI_SUPPORT_GLOBAL_DAILY_TOKENS` | `2000000` | Platform-wide tokens per UTC day, all accounts and servers together. `0` switches this limit off. |
| `AI_SUPPORT_GLOBAL_DAILY_COST` | `0` (off) | Platform-wide estimated spend per UTC day, in `AI_SUPPORT_PRICING_CURRENCY`. Needs a price for every model in `AI_SUPPORT_MODELS`; otherwise the assistant does not answer. In production at least one of the two limits must be set, or the assistant does not answer. |
| `AI_SUPPORT_BUDGET_WARN_PCT` | `80` | An ops alert once a day's use passes this share of a limit. |
| `AI_SUPPORT_BUDGET_CALL_TOKENS` | `3000` | Tokens held per model call (a turn holds 3 calls' worth), and charged for an answer whose usage the provider did not report, or a timed-out call. |
| `AI_SUPPORT_PRICING` | empty | Per-model prices per 1 million tokens, as JSON: `{"<model slug>":{"input":0.15,"output":0.6}}`. **Copy them from the provider's current price list.** There are no defaults; an unpriced model has no cost estimate. |
| `AI_SUPPORT_PRICING_CURRENCY` | `USD` | The currency of the prices and the money limit (OpenRouter prices in USD). |
| `AI_SUPPORT_FAILURE_ALERT` | `5` | Failed assistant answers within 10 minutes that raise an ops alert. |

**Model choice.** The default `AI_TEXT_MODELS` are free models. Their JSON compliance and accuracy have not been evaluated for support use. Choose and test a production model before launch.

## Safety design

- **Ownership.** Every lookup is filtered by the signed-in account. Each role reads only the booking types where it has an ownership field:
  - customers: `userId`;
  - pros: `workerId`;
  - shops: `shopId` on repair and pet bookings;
  - event partners: `partnerId` on event bookings.

  A booking reference is a search term within the caller's own records, so another person's reference finds nothing. Arguments the model adds, such as `userId`, are stripped.
- **Minimal data to the model.**
  - Sent: the role label only, never the person's name, phone number, id or address.
  - Tool results carry status, dates and amounts. They never include payout destinations, document keys or other people's details.
  - Everything is redacted again before the model call.
- **Untrusted input.**
  - The person's text, knowledge passages and tool results are wrapped in tags and declared to be data.
  - A message cannot close or forge those tags.
  - The prompt contains a random marker. A reply that contains it, or that quotes the rules, is blocked.
- **Output guard.**
  - Blocks replies that claim an action the assistant cannot take ("I have processed your refund", "I'll cancel it"), unbacked status claims and guarantees. These are replaced with an offer to raise a ticket.
  - Removes links that are not on zappyone.com and redacts sensitive numbers.
  - Shows only sources that were actually given to the model.
- **Triage.** Safety words lead to the 112 and SOS guidance and an urgent handover offer, without the model. Asking for a person leads to a handover offer.
- **Logs.** Only roles, counts, tool names, error codes, model and latency are logged, never message text. A test enforces this.

## Handover

- The person confirms the handover by tapping "Raise a ticket". The model can only suggest it.
- The ticket is raised through `openTicket()` with:
  - `source: 'ai_assistant'` and `aiConversationId`;
  - the suggested topic and priority (urgent for safety reports);
  - a redacted summary and transcript of at most 2,000 characters.

  It appears in the person's "My tickets" and in admin.
- **Duplicate prevention:**
  - one ticket per conversation; asking again adds a note to it;
  - an open assistant ticket on the same topic from the last 24 hours is reused;
  - a closed ticket is never silently reopened;
  - concurrent taps are serialised by claiming the conversation first.
- **Human takeover.** In admin, a support agent opens the AI ticket's conversation and taps **Take over the chat**:
  - `POST /api/<admin-slug>/support/ai/tickets/:ticketId/takeover` sets `handoff.state = 'human_active'` and records who took over (`handoff.by`) and when;
  - **Hand back to the assistant** (`.../release`) returns it to `ticket_open`.

  Both routes need `support:write` (super_admin, ops, support, city_manager), reach only the conversations linked to that ticket and owned by the person who raised it, and write an admin audit entry (`admin.ai_conversation_takeover`, `admin.ai_conversation_release`). Each posts a notice in the chat, so the person knows who is answering.

  While a conversation is taken over:
  - the person's messages are added to the open ticket;
  - the model is never called and nothing is charged against the limits;
  - a closed ticket cannot be taken over (409 `TICKET_CLOSED`);
  - if the team resolves or closes the ticket, the assistant answers again, and nothing is ever added to a closed ticket.
- **Team replies in the chat** (`team-replies.js`). While a conversation is taken over, every admin reply on its ticket (a reply, or a note with a status change) is copied into the chat as role `team`, kind `team_reply`. The app shows it as "ZappyOne team", never as the AI.
  - **Who:** only conversations linked to the ticket and owned by the person who raised it, and only while taken over. Only replies written since the takeover (`handoff.at`); earlier ticket history stays on the ticket.
  - **Sender:** the admin's id is stored on the copy (`author`) and shown to the team in the transcript; the person sees "ZappyOne team", as in the ticket and the push.
  - **Once only:** each copy carries the ticket message's id, unique per conversation, so retries and concurrent syncs post it once. A copy keeps the reply's own time, so the chat stays in order.
  - **Retries:** a sync runs right after the reply, whenever the person opens the chat, and before the chat leaves `human_active` (hand-back, or a closed ticket). A reply whose first copy failed still arrives.
  - **Redacted** like every chat message, and **never sent to the model**: team replies are not in the model's history, before or after hand-back.
  - **Not copied:** replies written while the assistant has the chat (`ticket_open`), and anything after hand-back. Those stay on the ticket, and the person gets the existing push.

## Generation limits

`ai-support/limiter.js` guards every model call. Unlike the app-wide limiter (`middlewares/rateLimit`, unchanged, which lets requests through when Redis is down), it **fails closed**.

- **When it reserves.** The service reserves a turn only after the conversation lock is held, the idempotency re-check has passed, and it is certain the model will be called. Never reaching the limiter: a replay of a saved message, a request refused as busy (409), a safety or "talk to a person" triage, a switched-off assistant, and a handed-over conversation.
- **One atomic Lua script** (`limiter.SCRIPT`, loaded with `defineCommand`, so `EVALSHA` falls back to `EVAL`) makes each reservation:
  1. **Already reserved?** If this message's marker exists, it returns `reused` and charges nothing.
  2. **At a limit?** If the minute or the day counter is already at its limit, it returns `minute` or `day` and **increments nothing**.
  3. **Otherwise** it increments both counters, sets each one's expiry, writes the marker, and returns `ok`.

  A counter that isn't a number makes the script error, which gives a 503, never a free pass.
- **Keys.** All of an account's keys share one hash tag, so the script is also valid on Redis Cluster. The namespace prefix (`REDIS_NAMESPACE`) still applies.

  | Key | Expires after |
  |---|---|
  | `aisup:{<role>:<id>}:min:<epoch-minute>` | 120 s |
  | `aisup:{<role>:<id>}:day:<IST date>` | 2 days; the day resets at midnight in India |
  | `aisup:{<role>:<id>}:res:<conversationId>:<clientMessageId>` (the marker) | 1 day |
- **Timeouts and retries.** The 1.5 s timeout cannot cancel a script already sent. So after a 503 for a timeout, the script may still run. Redis runs scripts one at a time, so whichever of the late script and the retry runs second finds the marker and charges nothing. That message is charged exactly once. This is proven against a real Redis that is made to stall past the timeout.
- **What is charged, exactly.** One unit per minute and per day for each message that gets a reservation; refusals are never charged.
  - **Pays for at most one model turn.** The user message is saved before the model is called, and a saved message turns every retry into a replay.
  - **Kept after a later failure.** A reservation made before a later failure (for example the save fails with a 500) is kept, and a retry with the same `clientMessageId` reuses it instead of paying again.
  - **Retry window.** A retry after the marker has expired (1 day) is a new reservation.
  - **No id.** A message sent without a `clientMessageId` gets a one-off id and cannot be deduplicated. The apps always send one.
- **Fails closed.** The response is 503 `AI_LIMITER_UNAVAILABLE` if any of these happens:
  - the client is not `ready`;
  - the script throws or errors;
  - the reply is malformed or has an unknown outcome;
  - Redis does not answer within 1.5 s.

  No model is called. When Redis is not ready, nothing is sent to it, so the refusal costs nothing. `GET /status` reports `enabled: false` while the limiter is unavailable.
- **Independent of Redis.** Raising a ticket (`/escalate`) and the safety triage reply.
- **The lock** (`busyUntil`, 30 s) is released in a `finally` on every path. It is released only when it still holds this request's own value, so one request never frees another's lock. A crashed request's lock expires.

The app shows the 503 and the daily-limit 429 as a notice with a "Raise a ticket" button. A 409 removes the pending bubble with a toast and puts the words back in the input. Any other failure leaves a "tap to retry" bubble, which resends with the same `clientMessageId`.

## Platform budget, usage and cost

`ai-support/budget.js` caps the assistant across the platform: every account and every server together, per **UTC day** (it resets at 00:00 UTC, 05:30 in India). The per-account limits above still apply first.

- **Reserve, then settle.** Each is one atomic Lua script, on its own hash tag (`{aisup-global}`, one Redis Cluster slot).
  - Before the model is called, the turn holds an estimate: 3 × `AI_SUPPORT_BUDGET_CALL_TOKENS` tokens, and its cost at the dearest configured price if a money limit is set.
  - The hold is refused, with nothing held, if used + held + this estimate would pass a limit (429 `AI_BUDGET_EXHAUSTED`).
  - After the turn, the hold is released and the turn is charged what it used.
- **Holds that are never settled** (a crash mid-turn, or Redis failing at settle time) expire after 2 minutes and are then **charged in full at their estimate**. The budget can be over-counted, never under-counted.
- **Retries.** A hold is keyed by the message (`conversation:clientMessageId`), so a retry reuses its hold.
- **Fails closed.** Redis not ready, slow (1.5 s) or failing gives 503 `AI_BUDGET_UNAVAILABLE` and no model call; `/status` reports `enabled: false`. Raising a ticket never comes here and keeps working.
- **In-flight turns.** A turn already running when the limit is reached may finish. The limit can be passed by at most what in-flight turns use beyond their estimates.
- **Keys** (expire 3 days after their last write): `aisup:{aisup-global}:day:<UTC date>` (used and held tokens and cost, turns, expired holds, refusals), `:hold:<date>` (hold expiries), `:amt:<date>` (each hold's estimate).

**What a request is charged** (`usage.js`), one row per HTTP attempt in `aisupportusages`:

| Outcome | Charged |
|---|---|
| answered (`ok`) or empty (`EMPTY`), usage reported | the reported prompt + completion tokens |
| answered or empty, no usage reported | the per-call estimate, marked `estimated` |
| `TIMEOUT` | the per-call estimate: the provider may have billed an answer that arrived too late |
| `RATE_LIMITED`, `UNAVAILABLE` (refused key, no credit), `REJECTED`, `UPSTREAM` (network error, 5xx) | nothing |
| `RESTING` (the breaker refused, nothing was sent) | nothing |

The "nothing" rows are an assumption about the provider's billing, not something ZappyOne can see.

**Cost estimates** come only from `AI_SUPPORT_PRICING`. Limitations:
- they are only as right as the configured prices, which must be copied from the provider and updated when it changes them;
- prices are keyed by the model slug ZappyOne asked for; a router may serve, and bill, another model;
- discounts, cached-token prices and per-request fees are not modelled; estimated tokens are priced at the model's dearer rate;
- when the provider reports its own cost (OpenRouter `usage.cost`), it is stored as `providerCost`, so the two can be reconciled. Nothing extra is requested from the provider to get it.

**Usage rows** hold ids, the model, the outcome, HTTP status, token counts, what was charged, estimated cost, the provider's cost and latency. They never hold message text, prompts, keys or headers, and are kept 400 days. `GET /api/<admin-slug>/support/ai/usage` and the admin Support page show daily and monthly totals and today's budget.

## Alerts

Through the existing admin ops alerts (`admin/ops-alerts`, the to-do bell); no new alerting system. Each alert has a stable key, so there is **one open alert per key across all servers** (a repeat updates it), and each server sends a given key at most once per 10 minutes. Alerts carry counts, codes and days, never message text or keys.

| Alert | Key | When | Urgent |
|---|---|---|---|
| Breaker open | `ai-support:breaker-open` | the assistant's own breaker opens (5 failures in a row) | yes |
| Repeated failures | `ai-support:provider-failures` | `AI_SUPPORT_FAILURE_ALERT` failed answers within 10 minutes | no |
| Budget warning | `ai-support:budget-warn:<UTC day>` | the day passes `AI_SUPPORT_BUDGET_WARN_PCT` of a limit | no |
| Budget used up | `ai-support:budget-exhausted:<UTC day>` | a limit is reached | yes |
| Budget unavailable | `ai-support:accounting:redis` | the budget's Redis is down, slow or failing (the assistant is not answering) | yes |
| Limits unavailable | `ai-support:accounting:limiter` | the per-account limiter's Redis is unavailable | yes |
| Settle or record failed | `ai-support:accounting:settle`, `:usage_record` | a hold could not be settled (it will be charged at its estimate), or usage rows were not saved | no |
| Budget not enforceable | `ai-support:budget-config` | on, but no limit in production, or a money limit without a price for every model | yes |
| On in production | `ai-support:enabled-in-production` | at start-up in production with the assistant on (urgent if the budget is not enforceable) | no |
| Bad switch value | `ai-support:switch-invalid` | at start-up in production, `AI_SUPPORT_ENABLED` is not true/false/1/0 (the assistant is off) | no |

## Production enablement

The assistant is **off in production** unless `AI_SUPPORT_ENABLED=true`. To switch it on, with approval:

1. **Run the live smoke test** below with a separate, credit-capped key, and record the result.
2. **Choose the model(s)** and set `AI_SUPPORT_MODELS`; the default free models are not evaluated for support.
3. **Set the budget:** `AI_SUPPORT_GLOBAL_DAILY_TOKENS` and/or `AI_SUPPORT_GLOBAL_DAILY_COST`. For a money limit, set `AI_SUPPORT_PRICING` for **every** model from the provider's current price list.
4. **Check Redis** is reachable from every API server. Without it the assistant does not answer.
5. **Set `AI_SUPPORT_ENABLED=true`** and restart. The start-up alert "AI assistant is switched ON in production" appears in the admin to-do bell; mark it done once confirmed.
6. **Watch** the admin "AI assistant usage and budget" panel and the alerts for the first days.

To switch it off: set `AI_SUPPORT_ENABLED=false` (or remove it) and restart. Tickets keep working throughout.

## Real Redis

`tests/ai-support-redis.integration.test.js` starts its own `redis-server` on `127.0.0.1` with a random port, persistence off and a temporary directory. It never reads `REDIS_URL` and stops the server at the end. It uses the limiter's real readiness check.

- **Covered:** a successful reservation and its TTLs; the minute and day caps, where refusals count nothing; atomicity, with 40 concurrent reservations against a limit of 7 granting exactly 7, and 20 concurrent copies of one message charging once; duplicate ids; conversation scoping; real key expiry.
- **Late script:** `CLIENT PAUSE ... WRITE` makes the server hold the script past the 1.5 s timeout. The 503 arrives first, the script lands afterwards, and the retry is not charged again, even with an early retry while Redis is still stalled.
- **Redis stopped:** the server process is killed mid-request. The result is a 503 with no model call; status turns off; the safety reply and `/escalate` keep working; when Redis comes back the client reconnects and messages work again.

It also runs the budget scripts on real Redis: a turn through the API settles correctly and its keys expire; 40 concurrent holds against room for exactly 7 grant exactly 7; a retried hold is reused, a second settle charges nothing, and an expired hold is charged once.

It needs the `redis-server` binary (`REDIS_SERVER_BIN`, or on `PATH`). Without it the suite is skipped with a warning; `AI_SUPPORT_REDIS_IT=required` makes a missing binary fail instead. In CI, the workflow `.github/workflows/ai-support-redis.yml` (job `server-redis-it`) installs the binary, stops the system service and checks nothing answers on 6379, then runs this suite with `AI_SUPPORT_REDIS_IT=required`. It runs on pushes to `main` and `ashhtech`, on pull requests into `main` and `checkpoint-main*`, and on demand, and is given no secrets. The `server` job in `ci.yml` has no binary, so the suite skips there.

With a real `ready` Redis, the app-wide `rate-limit-redis` limiter also switches on. This is existing behaviour and unchanged.

## Live smoke test (not run yet)

No real OpenRouter call has been made. One single-request check is needed before launch. Requirements:

1. **Key.** A separate OpenRouter key with a small hard credit limit (for example $1), never the production key. Set it as `OPENROUTER_API_KEY` in the local shell only, never in a committed file.
2. **One model.** Set `AI_SUPPORT_MODELS` to exactly one chosen model slug, so a fallback cannot multiply calls.
3. **Isolated data stores.** A local or throwaway MongoDB (`MONGO_URI`) and a local Redis (`REDIS_URL`) that reports `ready`; with no Redis the limiter correctly refuses with 503. Never production or staging databases. `AI_SUPPORT_PER_MINUTE=1` and `AI_SUPPORT_DAILY_LIMIT=1` cap it at one call; set `AI_SUPPORT_GLOBAL_DAILY_TOKENS` to a small figure (for example `20000`) as a second cap.
4. **SMS off.** Use a test account created directly in the local DB with a locally signed token, so no OTP or real SMS is sent.
5. **One request.** `POST /api/ai-support/conversations` and then exactly one `POST /api/ai-support/conversations/:id/messages` with `{ "text": "How do refunds work?" }`.
6. **Expected.** 200 with `assistantMessage.kind` = `answer` (or `clarify`); `model` is the configured slug; `latencyMs` is under `AI_SUPPORT_TURN_BUDGET_MS`. A second message returns 429 `AI_RATE_LIMITED` without a model call. If the reply is `unavailable`, read the server log for the `ProviderError` code (`UNAVAILABLE` = key or credit, `RATE_LIMITED`, `TIMEOUT`, `EMPTY`, `REJECTED`).
7. **Check afterwards.** The saved user message is redacted; there is no breaker trip (`breaker.stateOf('openrouter').openUntil === 0`); the OpenRouter dashboard shows exactly one request; then revoke the test key.

## Schema changes

All changes are additive. No migration is needed, and nothing was run against any database.

- `SupportTicket`: new optional `source` (`'app'`, the default, or `'ai_assistant'`) and `aiConversationId`, which is indexed. Existing tickets read as `source: 'app'`.
- `AiSupportMessage`: role `team` and kind `team_reply`, with optional `author` and `ticketMessageId`; a unique partial index on `{ conversationId, ticketMessageId }` makes team-reply copies idempotent. `AiSupportConversation.handoff.by`.
- New collection `aisupportusages` (indexes on `day`, and a 400-day TTL on `createdAt`).
- New collections `aisupportconversations` and `aisupportmessages`. Mongoose builds their indexes at startup (`autoIndex` is on, the default). The unique partial index on `clientMessageId` is what makes concurrent retries of one message safe, so it must exist in every environment. `bootstrap:indexes` (`scripts/create-indexes.js`) does **not** cover these collections or `SupportTicket`; if `autoIndex` is ever switched off, add them there first.

## Tests

Run from `server/`:

```
AI_SUPPORT_REDIS_IT=required npx jest --forceExit tests/ai-support-*.test.js
```

| Suite | Tests | What is real and what is mocked |
|---|---|---|
| `ai-support-provider.test.js` | 18 | Real provider and breaker code; `fetch` is mocked. No OpenRouter call. Covers fallback, the json → plain retry, timeout, the per-call deadline clamp, an invalid, unfunded or forbidden key (401, 402, 403: one call, no retry, breaker closed), an empty reply, a missing key, and the breaker opening on 5xx but not on 429. Also the per-attempt usage reports: tokens as reported, missing or malformed usage as null, timeouts, empty answers and a resting breaker, and a throwing callback never breaking the call. |
| `ai-support-safety.test.js` | 45 | Real redaction, guard, triage and prompt code. Knowledge retrieval runs against in-memory MongoDB. The real readiness check fails closed. The production switch: off unless true/1; a bad value is off, flagged, and never stops the API. |
| `ai-support-api.test.js` | 35 | Real app, routes, authentication and in-memory MongoDB; the model is mocked. Includes the ticket-scoped admin transcript, the `source` field in the admin list, one audit entry per read and none for a refused read, a read refused when its audit entry cannot be written, admin reply on an AI ticket, and a 120-message transcript. |
| `ai-support-limiter.test.js` | 25 | Real app and MongoDB; the model is mocked. Redis is the in-process mock, which runs the Lua script and stands in for a connected client through `limiter.deps.isReady`. Covers every script failure mode, a hang, the caps with refusals counting nothing, retries, a late script in either order, concurrency and lock release. |
| `ai-support-redis.integration.test.js` | 15 | The limiter and the budget scripts against a real, isolated local `redis-server` (see [Real Redis](#real-redis)). |
| `ai-support-breaker.test.js` | 6 | The assistant, admin AI and ZappyLens through their real entry points with `fetch` mocked: each feature's outage rests only its own breaker (Lens and admin AI still share theirs, as before). The assistant's breaker opening raises its alert; Lens failures do not. |
| `ai-support-budget.test.js` | 18 | The budget, usage accounting and alerts against the in-process Redis (same Lua) and in-memory MongoDB: reserve and settle, retries, token and money limits, 50 concurrent holds, UTC midnight, expired holds, Redis down, failing, slow and recovering, missing usage, production configuration, and alert de-duplication. |
| `ai-support-release.test.js` | 17 | Real app and MongoDB, the model mocked: team replies in a taken-over chat (labelling, order, once only, catch-up, ownership, hand-back, resolved tickets, redaction, access, nothing in the logs), the budget through `send` (exhausted, Redis failing and recovering, production with no limit), the admin usage view and its access. |

The tests have not been run against the real OpenRouter service.

**The complete server suite** (about 270 suites) is too heavy for a laptop under memory pressure. The workflow `.github/workflows/server-full-suite.yml` runs it on a GitHub runner on every push to `ashhtech` that touches `server/`, and on demand (Actions → "Server · full suite" → Run workflow). It writes a pass/fail summary and uploads `jest-results.json`. It is report only: no deploy and no secrets.
