# ZappyOne Assistant (AI support), CP1

The ZappyOne Assistant is an AI help chat for customers, service professionals (pros), partner shops and event partners. It answers from approved help content and from the signed-in account's own records. It hands unresolved issues to the human team as a normal support ticket.

It is a support and information agent, not a decision-maker. It cannot issue refunds, change payouts, decide on verification, cancel or reschedule bookings, suspend accounts or settle disputes. Two layers enforce this: the prompt, and server checks that run before any reply is shown.

## Architecture

```
Customer app / ServicePro app            (mobile/packages/ui/support/AssistantPage.tsx)
Customer website / ServicePro website    (shared/src/components/support/AssistantPage.jsx)
        │  POST /api/ai-support/conversations/:id/messages   (the same API: no second backend)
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
| `server/src/modules/ai-support/team-replies.js` | Copies the team's ticket replies into a taken-over chat, and runs the durable hand-back (see [Handover](#handover)). |
| `server/src/modules/ai-support/turns.js` | Durable turns: the state of answering each message, with a lease, so an interrupted send is finished exactly once (see [Durable turns](#durable-turns)). |
| `server/src/modules/ai-support/budget.js` | The platform-wide daily budget in Redis (see [Platform budget](#platform-budget-usage-and-cost)). |
| `server/src/modules/ai-support/request-bound.js` | The conservative upper bound on one provider request's input tokens, and the per-model limits (`AI_SUPPORT_MODEL_LIMITS`). |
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
- `admin/src/features/support/AiUsage.jsx`: "AI assistant usage and budget" on the Support page, a collapsed shell. The panel itself (`aiUsage/AiUsagePanel.jsx`, formatting in `aiUsage/format.js`) is a separate chunk loaded only when opened. It shows today's budget (settled spend, held for requests in flight, and what is left, kept apart), daily and monthly tokens and estimated cost. The provider's own cost is labelled in its currency (USD for OpenRouter). Budget figures the server could not read show as "unavailable", never as 0.
- `shared/src/support/assistantChat.js`: the chat rules shared by the apps and the websites (polling, message order and merging, who is answering, what each refusal does). Synced to `mobile/packages/core/shared/assistantChat.js` by `npm run sync:api`. Tests: `node --test shared/src/support/assistantChat.test.js`.
- **Websites.** `shared/src/components/support/AssistantPage.jsx` (layout), with its state in `assistant/useAssistantChat.js`, rows in `assistant/MessageRow.jsx` and the other pieces in `assistant/AssistantParts.jsx`, all in one lazy chunk. Reached from an "Ask ZappyOne Assistant" card on the support page (`shared/src/components/support/SupportPage.jsx`). Lazy-loaded routes:
  - customer website (`client/src/app/App.jsx`): `/support/assistant`, signed-in customers only;
  - ServicePro website: `/worker/support/assistant` (`shared/src/provider/providerRoutes.jsx`), `/partner/support/assistant` and `/shop/support/assistant` (`servicepro/src/App.jsx`), each behind its own role's guard.

  The website uses the signed-in token like the apps; it sends no account id, owner or audience (see `tests/ai-support-web-contexts.test.js`).
- **Polling** (apps and websites), only while the screen is visible and the conversation is open: every 4 s while a sent message awaits its answer (up to 30 s), every 10 s while a team member has the chat, otherwise every 20 s. The chat shows team replies as "ZAPPYONE TEAM" (never as the AI) and a banner while a team member has it. It loads the latest page of messages and older pages on "Load earlier messages".

## API

The token decides who is asking. No endpoint accepts an account id.

| Method and path | Who | Notes |
|---|---|---|
| `GET /api/ai-support/status` | user, worker, shop, event_partner | `{ enabled, name, isAI: true, disclosure, suggestions[] }`. Suggestions depend on the role, and offer only what that role's tools can look up (no payout suggestion for shops or event partners). `enabled` is a **readiness signal at the moment of the call**: the switch is on, the limiter's Redis is ready and the budget is enforceable. It is not a guarantee that the next message gets a model answer: that message can still be refused by the per-account limits, the platform budget (exhausted or busy), the attempt cap, or a provider failure. Clients must handle those replies whatever `/status` said. |
| `GET /api/ai-support/conversations` | same | The caller's own conversations, latest 30. |
| `POST /api/ai-support/conversations` | same | Creates an empty conversation. The audience comes from the role. |
| `GET /api/ai-support/conversations/:id` | owner only | `{ conversation, messages[], page: { hasMore, before, limit } }`. Anyone else gets 404. `messages` is the **latest** page, oldest first, ordered by `(createdAt, _id)` so equal times never reorder or skip. `?limit=` (default 100, max 200). For older messages pass `?before=<page.before>`: an opaque cursor naming the oldest message already shown; `hasMore` says whether there are more. A malformed cursor is 400 `BAD_CURSOR`. Team replies are caught up only on a request without `before`. A request without `before` also finishes an interrupted hand-back and recovers interrupted turns (see [Durable turns](#durable-turns)). Each user message carries `turn`: `processing` (still being answered: keep polling), `completed` or `failed` (not answered: offer to send again). `handoff.team` is true while the team has the chat (`human_active` or `handing_back`). |
| `POST /api/ai-support/conversations/:id/messages` | owner only | Body `{ text (1–1000), clientMessageId? }`. Returns `{ userMessage, assistantMessage, conversation, pending, replayed? }`. Errors: 409 `ASSISTANT_BUSY` while another turn runs; 429 `AI_RATE_LIMITED` (with `retryAfterMs`) over the per-minute cap; 429 `AI_DAILY_LIMIT` over the daily cap; 503 `AI_LIMITER_UNAVAILABLE` when the limiter's Redis is down, failing or slow; 429 `AI_BUDGET_EXHAUSTED` when settled spend alone leaves no room for the day; 429 `AI_BUDGET_BUSY` (with `retryAfterMs`) when the room left is held by requests in flight and should free up shortly; 503 `AI_BUDGET_UNAVAILABLE` when the budget cannot be enforced (Redis down, failing or slow, or not configured). A refusal made before any request reached the provider gives the account's turn back. A refusal in the middle of a turn (budget or attempt cap before a later request) ends the turn with an `unavailable` reply (`retryable` for busy). See [Generation limits](#generation-limits) and [Platform budget](#platform-budget-usage-and-cost). **While the team has the chat** the message goes to the open ticket whether or not the AI is switched on: no limiter, no budget, no model. If the ticket was closed meanwhile, the reply is a `notice` with `action: 'ticket_closed'` saying the message did **not** reach the team, with the ticket to open and a "Raise a ticket" action. **Retries** with the same `clientMessageId` never answer twice: a message still being answered returns `pending: true` (keep polling the conversation); an interrupted one is finished (see [Durable turns](#durable-turns)); 409 `TURN_FAILED` after 3 failed runs (send it as a new message). 503 `AI_REQUEST_TOO_LARGE` when the request cannot fit the model's configured context window even without history. |
| `POST /api/ai-support/conversations/:id/escalate` | owner only | Body `{ category?, note? }`. Returns 201 `{ ticket: { id, reference, status, reused }, message, conversation }`, or 409 `ALREADY_ESCALATING` on a concurrent tap. Never depends on the AI limiter: it works with Redis down. Has its own shared limiter (12 per minute, `aisupesc`), which, like every app-wide limiter, lets requests through if Redis is down. |
| `GET /api/<admin-slug>/support/ai/tickets/:ticketId/conversations` | admin with the `support` area | `{ ticketId, conversations: [{ conversation, messages[] }] }`, with tool names, model and latency per message. Scoped to a ticket: only conversations linked to that ticket **and** owned by the person who raised it. A conversation never handed over cannot be read. Unknown or bad ticket id → 404; a form ticket → `conversations: []`. Every read writes an admin audit entry `admin.ai_conversation_read`; if that entry cannot be written, the read is refused with 503 `AUDIT_UNAVAILABLE` and no transcript. It sits behind the existing admin guard (origin check, admin token, `adminAccess()`). Roles with `support`: super_admin, ops, support, city_manager. |
| `POST /api/<admin-slug>/support/ai/tickets/:ticketId/takeover` and `.../release` | admin with `support:write` | Take over the chat behind a ticket (the AI stops replying; the person's messages go to the ticket), or hand it back. Same scope as the transcript route. Returns `{ ticketId, conversations: [{ id, state, changed }], changed }`. 404 for an unknown or bad id; 409 `TICKET_CLOSED` to take over a closed ticket; 409 `NO_CONVERSATION` for a ticket with no linked conversation; 409 `HANDBACK_IN_PROGRESS` (`retryable: true`) while another server is finishing the same hand-back; 503 `HANDBACK_INCOMPLETE` (`retryable: true`) when a team reply could not be copied into the chat, so the chat stays `handing_back` (still with the team): retrying is safe and copies each reply once. Audited. See [Handover](#handover). |

| `GET /api/<admin-slug>/support/ai/usage?days=31` | admin with `support` (read) | `{ currency, pricing, budget: { configured, today, error }, days[], months[] }`. Counts and estimated costs only; never message text. |

Reply `kind` values: `answer`, `clarify`, `escalation_offer` (the app shows "Raise a ticket"), `ticket`, `unavailable` (with `retryable`), `notice` (with `action: 'ticket_closed'` when a message could not reach a closed ticket), and `team_reply` (role `team`: a person at ZappyOne, copied from the ticket while they have taken over).

## Environment variables

These use the existing `OPENROUTER_API_KEY`. No new secret is needed, and no value belongs in this file.

| Variable | Default | Meaning |
|---|---|---|
| `OPENROUTER_API_KEY` | empty | Existing variable. If empty, the assistant reports itself unavailable; tickets still work. The test setup (`tests/no-live-keys.js`) blanks it, so no test can use a developer's real key. |
| `AI_SUPPORT_ENABLED` | **off in production** (`NODE_ENV=production`), on elsewhere | Kill switch. Production keeps the assistant off until this is set to `true` on purpose. Only `true` or `1` switch it on; `false` or `0` off; unset or empty is the default. Any other value (`yes`, `on`, a typo) means **off**: it is flagged and, in production, raises an ops alert. It never stops the API from starting. Off returns the "unavailable" reply without calling a model; tickets still work. |
| `AI_SUPPORT_MODELS` | empty (falls back to `AI_TEXT_MODELS`) | Comma-separated OpenRouter model slugs, tried in order. |
| `AI_SUPPORT_TURN_BUDGET_MS` | `18000` | Time limit for one answer across all model calls. It stays under the apps' 20-second request timeout. |
| `AI_SUPPORT_MAX_TOKENS` | `700` | Most tokens a model reply may have. Each request is sent with this as `max_tokens` **or less**: the budget clamps it to what the room left can pay for, and to the model's `maxOutputTokens`. |
| `AI_SUPPORT_MIN_OUTPUT_TOKENS` | `256` | The smallest `max_tokens` a request is sent with. If not even this fits the budget, the history is dropped and it is tried once more, then the request is refused and not sent. |
| `AI_SUPPORT_MODEL_LIMITS` | empty | Optional per-model token limits, as JSON: `{"<model slug>":{"contextTokens":128000,"maxOutputTokens":4000}}`. **Copy them from the provider's model page**; there are no defaults. A request that does not fit a configured context window drops history, oldest first, then is refused (`AI_REQUEST_TOO_LARGE`). Invalid JSON makes the budget not enforceable (the assistant does not answer). |
| `AI_SUPPORT_DAILY_LIMIT` | `150` | Model **turns** per account per day (resets at midnight IST), counted in Redis. A turn is one message answered by the model, which can take several provider requests (a fallback model, a JSON retry, a tool round). If Redis is unreachable, the model is **not** called (503). |
| `AI_SUPPORT_PER_MINUTE` | `12` | Model turns per account per minute, counted in Redis, failing closed in the same way. |
| `AI_SUPPORT_MAX_ATTEMPTS_PER_TURN` | `0` (off) | Most provider requests one turn may send, counting fallbacks, JSON retries and tool rounds (0–50). When reached, the turn ends with an `unavailable` reply (`AI_ATTEMPT_LIMIT`) instead of sending another request. Set it to `1` to allow exactly one provider request per turn, as in the live smoke test. |
| `AI_SUPPORT_GLOBAL_DAILY_TOKENS` | `2000000` | Platform-wide tokens per UTC day, all accounts and servers together. `0` switches this limit off. |
| `AI_SUPPORT_GLOBAL_DAILY_COST` | `0` (off) | Platform-wide estimated spend per UTC day, in `AI_SUPPORT_PRICING_CURRENCY`. Needs a price for every model in `AI_SUPPORT_MODELS`; otherwise the assistant does not answer. In production at least one of the two limits must be set, or the assistant does not answer. |
| `AI_SUPPORT_BUDGET_WARN_PCT` | `80` | An ops alert once a day's use passes this share of a limit. |
| `AI_SUPPORT_BUDGET_CALL_TOKENS` | `3000` | The **admission hold**: held when a turn starts, before anything is saved, so a turn that could not even start is refused at once. It is credit towards the turn's first request; it is **not** a request's maximum (each request holds its own computed maximum, see [Platform budget](#platform-budget-usage-and-cost)). A daily token limit below it refuses every turn with `AI_BUDGET_EXHAUSTED`. |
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

  While a conversation is taken over (`human_active`, or `handing_back` until the hand-back completes):
  - the person's messages are added to the open ticket, **also when the AI is switched off**: the server checks the takeover itself on every send, never the app's word for it;
  - the model is never called and nothing is charged against the limits;
  - each message is added in **one conditional write** that requires the ticket to be the person's own and still open, keyed by the message id (`aimsg:<id>`), so a retry adds it once and a ticket closed at the same moment is never written to;
  - a closed ticket cannot be taken over (409 `TICKET_CLOSED`);
  - if the ticket was resolved or closed, the message is kept in the chat and the reply says plainly that it did **not** reach the team (`action: 'ticket_closed'`, with "Open ticket" and "Raise a ticket"). The chat is handed back to the assistant, which answers again if it is switched on.
- **Team replies in the chat** (`team-replies.js`). While a conversation is taken over, every admin reply on its ticket (a reply, or a note with a status change) is copied into the chat as role `team`, kind `team_reply`. The app shows it as "ZappyOne team", never as the AI.
  - **Who:** only conversations linked to the ticket and owned by the person who raised it, and only while taken over. Only replies written inside the takeover window (`teamSync.from` to `teamSync.until`); earlier ticket history stays on the ticket.
  - **Sender:** the admin's id is stored on the copy (`author`) and shown to the team in the transcript; the person sees "ZappyOne team", as in the ticket and the push.
  - **Once only:** each copy carries the ticket message's id, unique per conversation, so retries and concurrent syncs post it once. A copy keeps the reply's own time, so the chat stays in order.
  - **Retries:** a sync runs right after the reply, whenever the person opens the chat, and before the chat leaves the team (hand-back, or a closed ticket). A reply whose first copy failed still arrives.
  - **Durable progress, no ceiling:** the ticket's message list is append-only, so a position in it is a stable cursor. `teamSync.index` counts the ticket messages already examined and delivered. A catch-up resumes from it, reads 50 at a time inside the database (the list is never loaded whole), and advances it only past messages that are in the chat. One call does at most 40 pages so a request stays short; the next call carries on, so there is no limit on how many replies a takeover can have.
  - **Hand-back never drops a reply** (`handBack`, state kept in `teamSync`):
    1. **begin:** `human_active` → `handing_back`, recording where it goes (`teamSync.backTo`). The chat still behaves as taken over;
    2. **lease:** one server at a time finishes it (`teamSync.lease`, 30 s, so a server that stops part-way does not block it). A second admin tap while another server holds it gets 409 `HANDBACK_IN_PROGRESS`;
    3. **copy** every reply up to now. If any copy fails, stop: it stays `handing_back` (admin gets 503 `HANDBACK_INCOMPLETE`), and the next attempt carries on: an admin retry, the person opening or writing in the chat, or the next admin reply;
    4. **switch** to the target state, closing the window at the switch time (`teamSync.until`). Only the lease holder can switch;
    5. **confirm:** copy any reply saved between step 3 and the switch. If that copy fails, the switch is **reverted** to `handing_back`. The hand-back is never reported done, and the "assistant is answering again" notice is never posted, until every reply is in the chat;
    6. **notice:** posted once (`systemKey`), whoever finishes.

    A reply **stamped** before the switch but **saved** after it (an admin reply in flight) is inside the closed window. Its own sync copies it, and so does any later catch-up, until the window is sealed (`teamSync.done`) 10 minutes after the switch. Copies are idempotent (unique `ticketMessageId`), so retried or concurrent hand-backs never duplicate.
  - **Redacted** like every chat message, and **never sent to the model**: team replies are not in the model's history, before or after hand-back.
  - **Not copied:** replies written while the assistant has the chat (`ticket_open`), and anything after hand-back. Those stay on the ticket, and the person gets the existing push.

## Durable turns

`ai-support/turns.js`. Answering a message is a small state machine, kept on the person's own message (`turn`), so a send interrupted half way is finished exactly once and never leaves a message that a retry cannot move.

| State | Meaning | A retry (same `clientMessageId`) or the next open of the chat |
|---|---|---|
| `processing` | a server holds the lease (`turn.owner`, `turn.until`, 45 s) and is answering | lease live: `pending: true`, no second run. Lease expired: run again |
| `answer_ready` | the reply is decided and stored on the message (`turn.result`) but not saved yet | saves the stored reply **without asking the model again** (unless the team took the chat over meanwhile: then the message goes to the team) |
| `completed` | the reply is saved | returns it |
| `failed` | not answered, retryable | runs again, at most 3 runs in all, then 409 `TURN_FAILED` |

- **One reply per message:** a unique index on `(conversationId, replyTo)`, so two servers finishing the same turn save one reply; ticket appends are keyed by the message id.
- **Stale servers are blocked:** every write that moves a turn forward is conditional on the lease owner, so a server that stalled past its lease and was overtaken cannot complete it afterwards.
- **After a restart:** opening the chat saves stored replies and marks expired `processing` turns `failed` (`LEASE_EXPIRED`), which the app shows as "Not answered · Try again". The app keeps a message pending while it is `processing`.
- **Budget:** each run holds its own budget (the hold id includes the run's owner). A run that stopped is charged in full when its hold expires; a run that replayed an existing account reservation never gives it back.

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
- **What is charged, exactly.** One unit per minute and per day for each message whose turn **reached the provider**; refusals are never charged.
  - **A turn, not a request.** One unit pays for one model turn, however many provider requests it takes. An account limit of 1 therefore allows one turn, which may still send several requests (fallbacks, tool rounds). To cap requests, use `AI_SUPPORT_MAX_ATTEMPTS_PER_TURN` and the platform budget's per-request holds.
  - **Pays for at most one model turn.** The user message is saved before the model is called, and a saved message turns every retry into a replay.
  - **Given back when nothing was sent.** If the turn ends before any request reached the provider (the platform budget refused, the save failed with a 500, the model step failed before sending), the reservation is released: the minute and day counters go down by one and the marker is removed. The release is one atomic script (`limiter.RELEASE`) that undoes only this marker's own counters and runs at most once, so two releases never give back twice. A retry then reserves again. A release that cannot reach Redis is alerted (`limiter_release`) and the unit stays counted (over-counted, never under-counted). A turn that replayed an existing reservation (`reused`) never releases it.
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

- **Reserve, extend, settle: every provider request holds its own maximum before it is sent.** Each step is one atomic Lua script, on its own hash tag (`{aisup-global}`, one Redis Cluster slot).
  - `reserve` (admission): when the turn starts, before anything is saved, it holds `AI_SUPPORT_BUDGET_CALL_TOKENS` tokens, and their cost at the dearest configured price if a money limit is set. A turn that could not even start is refused here. The admission hold is credit the turn's first request draws on.
  - `extend`: before **every** HTTP request (the first, each tool round, each fallback model, the retry without JSON mode), the hook `beforeAttempt` in `provider.completeWithFallback` holds that request's **computed maximum**:
    - **input bound** (`request-bound.js`): the UTF-8 **bytes** of every message actually being sent (system instructions with knowledge passages and the tool list, history, the person's message, earlier replies and tool results of this turn), plus 16 per message and 64 per request (and 64 for JSON mode) for the chat template. The tokenizers the configured models use (byte-level BPE, SentencePiece with byte fallback) never produce more tokens than bytes, so this is an upper bound without knowing the tokenizer; the real count is usually 3–4 times lower. Tool results are truncated to 6,000 characters before they go in;
    - **output:** `max_tokens`, **clamped** to what the room left can pay for at this model's configured prices, and to the model's `maxOutputTokens`. The request is sent with the clamped `max_tokens`;
    - if not even `AI_SUPPORT_MIN_OUTPUT_TOKENS` fits, the history is dropped and it is tried once more; then the request is refused and **not sent**, and the turn ends with an `unavailable` reply.
  - Either step is refused, with nothing added, if settled + overrun + held + this maximum would pass a limit:
    - 429 `AI_BUDGET_EXHAUSTED` when **settled** spend alone leaves no room (used up for the day);
    - 429 `AI_BUDGET_BUSY` (`retryAfterMs` 30 s) when the room is taken by holds of requests in flight, which free up as they settle.
  - `settle`: after the turn, the whole hold is released once and each request is charged what it used, **never more than that request held**. A second settle charges nothing.
  - Per-request counts (`attempts`) and busy refusals (`refusedBusy`) are kept per day.
- **Hard cap.** No provider request leaves without its computed maximum held within the limit. Held maxima of everything in flight plus everything settled stay within the day's limit.
- **What it cannot see, so set a provider-side spending limit too.** The bound covers everything in the request ZappyOne sends. It cannot see tokens a provider adds itself (a hidden system prompt), reasoning tokens a routed model spends beyond `max_tokens`, or a provider that ignores `max_tokens`. If a provider ever bills beyond a request's hold, the excess is booked to an **overrun** ledger (`overTok`, `overNano`), counted against the limit from then on, shown in the usage view, and alerted (`reservation_overrun`). **Always set a hard credit or spending limit on the provider key itself**; the platform budget is the first line, not the only one.
- **Holds that are never settled** (a crash mid-turn, or Redis failing at settle time) expire after 2 minutes and are then **charged in full at their maximum**, including every extension. The budget can be over-counted, never under-counted. The admin usage view purges expired holds before it reads today's figures, so it never shows them as still held.
- **Retries.** A hold is keyed by the message (`conversation:clientMessageId`), so a retry reuses its hold.
- **Fails closed.** Redis not ready, slow (1.5 s) or failing gives 503 `AI_BUDGET_UNAVAILABLE` and no model call; `/status` reports `enabled: false`. The same is true before a further request: if `extend` cannot reach Redis, that request is not sent. Raising a ticket never comes here and keeps working.
- **Partial usage reports.** When the provider reports only some token counts:
  - prompt and completion → exact;
  - a total and one side → exact, the other side derived;
  - prompt only → the completion is charged at the request's held output (its clamped `max_tokens`), marked `estimated`;
  - completion only → the prompt is charged at the request's held input bound, marked `estimated`;
  - nothing → the request's held maximum, marked `estimated`.

  A missing count is never treated as an exact zero.
- **Keys** (expire 3 days after their last write): `aisup:{aisup-global}:day:<UTC date>` (settled and held tokens and cost, overrun tokens and cost, turns, requests, expired holds, refusals, busy refusals), `:hold:<date>` (hold expiries), `:amt:<date>` (each hold's estimate).
- **Today's figures** (admin usage view and `budget.status()`): settled spend (overrun included, and also shown on its own), held for requests in flight, remaining room, and a state: `open`, `busy` (no room now, but only because of holds) or `spent` (settled spend has used it up). Each is shown separately; a figure that could not be read shows as unavailable.

**What a request is charged** (`usage.js`), one row per HTTP attempt in `aisupportusages`:

| Outcome | Charged |
|---|---|
| answered (`ok`) or empty (`EMPTY`), usage reported | the reported prompt + completion tokens |
| answered or empty, no usage reported | the request's held maximum, marked `estimated` |
| `TIMEOUT` | the request's held maximum: the provider may have billed an answer that arrived too late |
| `RATE_LIMITED`, `UNAVAILABLE` (refused key, no credit), `REJECTED`, `UPSTREAM` (network error, 5xx) | nothing |
| `RESTING` (the breaker refused, nothing was sent) | nothing |

The "nothing" rows are an assumption about the provider's billing, not something ZappyOne can see.

**Cost estimates** come only from `AI_SUPPORT_PRICING`. Limitations:
- they are only as right as the configured prices, which must be copied from the provider and updated when it changes them;
- prices are keyed by the model slug ZappyOne asked for; a router may serve, and bill, another model;
- discounts, cached-token prices and per-request fees are not modelled; estimated tokens are priced at the model's dearer rate;
- when the provider reports its own cost (OpenRouter `usage.cost`), it is stored as `providerCost`, so the two can be reconciled. OpenRouter reports it in **USD** whatever `AI_SUPPORT_PRICING_CURRENCY` is; the usage view returns `providerCostCurrency: 'USD'` and admin labels it so. Nothing extra is requested from the provider to get it.

**Usage rows** hold ids, the model, the outcome, HTTP status, token counts (prompt, completion, and the total when reported), what the request held (`reservedTokens`), what was charged, any overrun (`overrunTokens`), estimated cost, the provider's cost and latency. They never hold message text, prompts, keys or headers, and are kept 400 days. `GET /api/<admin-slug>/support/ai/usage` and the admin Support page show daily and monthly totals and today's budget.

## Alerts

Through the existing admin ops alerts (`admin/ops-alerts`, the to-do bell); no new alerting system. Each alert has a stable key, so there is **one open alert per key across all servers** (a repeat updates it), and each server sends a given key at most once per 10 minutes. Alerts carry counts, codes and days, never message text or keys.

| Alert | Key | When | Urgent |
|---|---|---|---|
| Breaker open | `ai-support:breaker-open` | the assistant's own breaker opens (5 failures in a row) | yes |
| Repeated failures | `ai-support:provider-failures` | `AI_SUPPORT_FAILURE_ALERT` failed answers within 10 minutes | no |
| Budget warning | `ai-support:budget-warn:<UTC day>` | **settled** spend passes `AI_SUPPORT_BUDGET_WARN_PCT` of a limit; the text also gives the share held for requests in flight, separately | no |
| Budget used up | `ai-support:budget-exhausted:<UTC day>` | settled spend has reached a limit (`AI_BUDGET_EXHAUSTED`) | yes |
| Budget busy | `ai-support:budget-busy:<UTC day>` | a request was refused only because holds of requests in flight fill the room (`AI_BUDGET_BUSY`); temporary, it clears as they settle | no |
| Budget unavailable | `ai-support:accounting:redis` | the budget's Redis is down, slow or failing (the assistant is not answering) | yes |
| Limits unavailable | `ai-support:accounting:limiter` | the per-account limiter's Redis is unavailable | yes |
| Settle or record failed | `ai-support:accounting:settle`, `:usage_record` | a hold could not be settled (it will be charged at its estimate), or usage rows were not saved | no |
| Reservation overrun | `ai-support:accounting:reservation_overrun` | the provider billed a request beyond its held maximum; the excess is counted against the limit. Check the provider-side spending limit and `AI_SUPPORT_MODEL_LIMITS` | no |
| Turn not given back | `ai-support:accounting:limiter_release` | an account's turn that sent nothing could not be released; it stays counted against that person (over-counted) | no |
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

It also covers, on real Redis: per-request extensions of one hold, racing releases of an account's turn giving it back exactly once, and a budget refusal through the API giving the account's turn back.

It needs the `redis-server` binary (`REDIS_SERVER_BIN`, or on `PATH`). Without it the suite is skipped with a warning; `AI_SUPPORT_REDIS_IT=required` makes a missing binary fail instead. In CI, the workflow `.github/workflows/ai-support-redis.yml` (job `server-redis-it`) installs the binary, stops the system service and checks nothing answers on 6379, then runs this suite with `AI_SUPPORT_REDIS_IT=required`. It runs on pushes to `main` and `ashhtech`, on pull requests into `main` and `checkpoint-main*`, and on demand, and is given no secrets. The `server` job in `ci.yml` has no binary, so the suite skips there.

**Running a workflow on demand** (`workflow_dispatch`, Actions → the workflow → Run workflow) needs the workflow file **on the default branch** (`main`). GitHub lists a workflow, and offers the Run button, only once its file exists there; a workflow added or changed only on `ashhtech` cannot be dispatched by hand until it is merged. Until then it runs only on its push and pull-request triggers. Once it is on `main`, the Run button can pick any branch, and the run uses that branch's copy of the file.

With a real `ready` Redis, the app-wide `rate-limit-redis` limiter also switches on. This is existing behaviour and unchanged.

## Live smoke test (not run yet)

No real OpenRouter call has been made. One single-request check is needed before launch. Requirements:

1. **Key.** A separate OpenRouter key with a small hard credit limit (for example $1), never the production key. Set it as `OPENROUTER_API_KEY` in the local shell only, never in a committed file.
2. **One model.** Set `AI_SUPPORT_MODELS` to exactly one chosen model slug, so a fallback cannot multiply calls.
3. **Isolated data stores.** A local or throwaway MongoDB (`MONGO_URI`) and a local Redis (`REDIS_URL`) that reports `ready`; with no Redis the limiter correctly refuses with 503. Never production or staging databases.
   - `AI_SUPPORT_PER_MINUTE=1` and `AI_SUPPORT_DAILY_LIMIT=1` cap the account at **one turn**. A turn can still send several provider requests (a JSON retry, a tool round, a fallback), so these alone do not mean one request.
   - `AI_SUPPORT_MAX_ATTEMPTS_PER_TURN=1` caps that turn at **one provider request**. With one model in `AI_SUPPORT_MODELS` there is then exactly one outbound request.
   - `AI_SUPPORT_GLOBAL_DAILY_TOKENS` set to a small figure as a third cap. It must cover the admission hold (`AI_SUPPORT_BUDGET_CALL_TOKENS`, 3000) **and** the first request's computed maximum: the prompt's size in bytes (system instructions and knowledge passages, several thousand) plus at least `AI_SUPPORT_MIN_OUTPUT_TOKENS`. For example `20000`. A figure below the admission hold refuses the turn with `AI_BUDGET_EXHAUSTED`; a figure that admits the turn but cannot fit the first request ends it with an `unavailable` reply, and nothing is sent. The usage row's `reservedTokens` shows what the request held.
4. **SMS off.** Use a test account created directly in the local DB with a locally signed token, so no OTP or real SMS is sent.
5. **One request.** `POST /api/ai-support/conversations` and then exactly one `POST /api/ai-support/conversations/:id/messages` with `{ "text": "How do refunds work?" }`.
6. **Expected.** 200 with `assistantMessage.kind` = `answer` (or `clarify`); `model` is the configured slug; `latencyMs` is under `AI_SUPPORT_TURN_BUDGET_MS`. A second message returns 429 `AI_RATE_LIMITED` without a model call. If the reply is `unavailable`, read the server log for the `ProviderError` code (`UNAVAILABLE` = key or credit, `RATE_LIMITED`, `TIMEOUT`, `EMPTY`, `REJECTED`).
7. **Check afterwards.** The saved user message is redacted; there is no breaker trip (`breaker.stateOf('openrouter:ai-support').openUntil === 0`); `aisupportusages` holds exactly **one** row for the turn (one row per outbound request), and the budget's day hash shows `attempts` = 1 and no held tokens left; the OpenRouter dashboard shows exactly one request; then revoke the test key.

## Schema changes

All changes are additive. No migration is needed, and nothing was run against any database.

- `SupportTicket`: new optional `source` (`'app'`, the default, or `'ai_assistant'`) and `aiConversationId`, which is indexed. Existing tickets read as `source: 'app'`.
- `AiSupportMessage`: role `team` and kind `team_reply`, with optional `author` and `ticketMessageId`; a unique partial index on `{ conversationId, ticketMessageId }` makes team-reply copies idempotent. `AiSupportConversation.handoff.by`.
- New collection `aisupportusages` (indexes on `day`, and a 400-day TTL on `createdAt`). Optional `totalTokens` (the provider's reported total, null when not reported), `reservedTokens` and `overrunTokens`; older rows simply lack them.
- Durability fields, all optional:
  - `AiSupportMessage.turn` (`state`, `owner`, `until`, `tries`, `route`, `result`, `error`), `systemKey` and `action`. Messages written before this read as completed;
  - a unique partial index on `{ conversationId, replyTo }` (one reply per message) and on `{ conversationId, systemKey }` (one hand-back notice);
  - the message index `{ conversationId, createdAt }` is replaced by `{ conversationId, createdAt, _id }`, matching the page order. With `autoIndex` on, Mongoose builds the new one; the old index stays until dropped by hand;
  - `AiSupportConversation.handoff.state` adds `handing_back`, plus the `teamSync` subdocument. A chat taken over before this has no `teamSync` and is read from `handoff.at`;
  - `SupportTicket.messages[].key` (the idempotency key of an assistant append).
- **Before deploying**, check that no existing `aisupportmessages` documents have two replies to one message, or the unique `replyTo` index cannot build: `db.aisupportmessages.aggregate([{ $match: { replyTo: { $type: 'objectId' } } }, { $group: { _id: { c: '$conversationId', r: '$replyTo' }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }])` must return nothing.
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
| `ai-support-redis.integration.test.js` | 19 | The limiter and the budget scripts against a real, isolated local `redis-server` (see [Real Redis](#real-redis)), including concurrent per-request maxima and output clamping with an overrun. |
| `ai-support-breaker.test.js` | 6 | The assistant, admin AI and ZappyLens through their real entry points with `fetch` mocked: each feature's outage rests only its own breaker (Lens and admin AI still share theirs, as before). The assistant's breaker opening raises its alert; Lens failures do not. |
| `ai-support-budget.test.js` | 37 | The budget, usage accounting and alerts against the in-process Redis (same Lua) and in-memory MongoDB, with the clock frozen (`jest.useFakeTimers().setSystemTime`), so settlement never depends on the real date: the computed per-request maximum (long history, a large system prompt, large tool results, several tool rounds, output clamping, the context window and trimming, `AI_REQUEST_TOO_LARGE`), settlement never above the hold with the excess booked as overrun, expired holds purged before the admin snapshot, reserve, extend and settle, busy versus exhausted, retries, token and money limits, 50 concurrent holds and concurrent extensions, the per-turn attempt cap, UTC midnight, expired holds, Redis down, failing, slow and recovering (including between requests), missing and partial usage, production configuration, settled versus held alerts, and alert de-duplication. |
| `ai-support-release.test.js` | 17 | Real app and MongoDB, the model mocked: team replies in a taken-over chat (labelling, order, once only, catch-up, ownership, hand-back, resolved tickets, redaction, access, nothing in the logs), the budget through `send` (exhausted, Redis failing and recovering, production with no limit), the admin usage view and its access. |
| `ai-support-attempts.test.js` | 9 | The **real provider** with `fetch` mocked, through the real app: every outbound request (fallbacks, a tool round) holds its computed maximum, measured from the request body actually sent, before it is sent; room for exactly one request sends exactly one; the hold cap and `AI_SUPPORT_MAX_ATTEMPTS_PER_TURN=1`; Redis failing between requests stops the next one; an up-front refusal sends nothing and gives the account's turn back; busy is a retryable 429 with no "used up" alert; a resting breaker. |
| `ai-support-handover.test.js` | 14 | Real app and MongoDB, the model mocked: `get_booking` matched by reference and owner in the database (orders by id tail, pros by their own field), bounded ticket reads, message pages (latest page, walking every page with equal timestamps, limits, a bad cursor, a stranger's 404), a 120-reply catch-up, a partly failed hand-back kept `handing_back` then retried without duplicates, and a reply racing the hand-back still copied. |
| `ai-support-durability.test.js` | 29 | Real app and MongoDB, the model mocked. **Hand-back:** the confirming catch-up failing after the first succeeded (reverted, no notice, finished on retry), a reply stamped before the switch but saved after it, a staff reply during the transition, retries without duplicates, finishing when the person reopens the chat, concurrent hand-backs, no ceiling on replies. **Ticket append:** the ticket closed during a send (never written to, explicit `ticket_closed` reply), idempotent retries, another owner's ticket. **AI switched off:** off with and without a takeover, a team reply after switching off, on with a takeover, the ticket closing while the chat is open, other owners. **Durable turns:** a live lease returns pending, an expired lease is recovered, a stored reply saved without a model call, a failed turn retried and capped (`TURN_FAILED`), a stale server blocked, recovery on open after a restart, no duplicate replies or ticket appends. |
| `ai-support-request-budget.test.js` | 12 | The real orchestrator, provider and budget with `fetch` mocked (knowledge and tools mocked): the held maximum covers every request actually sent through long histories, large tool results and several tool rounds; the clamped `max_tokens` is the one sent and a model's output cap is never passed; a budget too small for the request refuses before anything is sent; history is dropped, never the question; a fallback is held on its own; usage near the hold is charged exactly and beyond it booked as overrun; concurrent turns never hold past the limit; the store failing between two requests stops the second. |
| `ai-support-web-contexts.test.js` | 7 | Real app, routes and authentication, the model mocked: the four roles (customer; worker, shop and event partner for ServicePro) each see only their own conversations in their own audience; read, send and escalate on another's conversation are 404 and write nothing; one id signed under two roles is two people; an owner or audience in the body is ignored; admin tokens and unknown roles are refused; switched off, a message gets `unavailable` with no model call, no usage row and no Redis key. |

With `support-chat.test.js` and `support-complete.test.js`, the AI support set is 15 suites and 278 tests.

Outside the server: `node --test shared/src/support/assistantChat.test.js admin/src/features/support/aiUsage/format.test.js` (the shared chat rules, including who can send while the team has the chat and the gap-free latest page, and the admin usage formatting), and `cd mobile && npm run test:assistant` (the same rules in the synced mobile copy).

The tests have not been run against the real OpenRouter service.

**The complete server suite** (about 270 suites) is too heavy for a laptop under memory pressure. The workflow `.github/workflows/server-full-suite.yml` runs it on a GitHub runner on every push to `ashhtech` that touches `server/`, and on demand (Actions → "Server · full suite" → Run workflow). It writes a pass/fail summary and uploads `jest-results.json`. It is report only: no deploy and no secrets.
