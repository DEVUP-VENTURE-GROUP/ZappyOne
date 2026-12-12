/**
 * ZappyOne Assistant chat rules, one copy for every screen: the customer and ServicePro
 * websites (components/support/AssistantPage.jsx) and the phone apps (synced by
 * mobile/tools/sync-api-hooks.js to mobile/packages/core/shared/assistantChat.js).
 * Platform-free and import-free: no DOM, no React, no React Native.
 *
 * Server contract (server/src/modules/ai-support):
 *   GET  /ai-support/conversations/:id            the LATEST page of messages, oldest first,
 *                                                 and page { hasMore, before } for the page before it
 *   GET  /ai-support/conversations/:id?before=…    the page before that cursor
 *   messages are ordered by (createdAt, _id); ids are unique, so merging by id never duplicates
 */

/**
 * How often an open conversation is re-read while its screen is shown (ms; 0 = not at all).
 *   awaiting  a retried message is still being answered on the server
 *   team      a ZappyOne team member has taken over: their replies should show within seconds
 *   open      any other open conversation, including BEFORE a takeover, so the first team
 *             reply (and the takeover itself) shows without the person doing anything
 */
export const POLL_MS = { awaiting: 4000, team: 10000, open: 20000 };
/** A message still being answered is awaited for at most this long (the server's own turn limit is shorter). */
export const AWAIT_MAX_MS = 30000;
export const CLOSED_TICKET = ['resolved', 'closed'];

/**
 * The polling interval for the conversation on screen. Nothing polls when no conversation is open,
 * the screen is hidden (a background tab, the app in the background), or the conversation is closed.
 * @param {{ conversationId?: string | null, visible?: boolean, awaiting?: boolean, handoffState?: string, status?: string }} [o]
 * @returns {number}
 */
export function pollInterval({ conversationId, visible = true, awaiting = false, handoffState = 'none', status = 'open' } = {}) {
  if (!conversationId || !visible || status === 'closed') return 0;
  if (awaiting) return POLL_MS.awaiting;
  if (handoffState === 'human_active') return POLL_MS.team;
  return POLL_MS.open;
}

/** The order the chat is shown in: time, then id, exactly like the server's pages. */
export function compareMessages(a, b) {
  const d = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (d) return d;
  return String(a._id) < String(b._id) ? -1 : String(a._id) > String(b._id) ? 1 : 0;
}

/**
 * Every message once (by id, the later copy wins), in display order: pages, polls and send replies merged.
 * @template T
 * @param {...(T[] | null | undefined)} lists
 * @returns {T[]}
 */
export function mergeMessages(...lists) {
  const byId = new Map();
  for (const list of lists) for (const m of list || []) if (m && m._id) byId.set(String(m._id), m);
  return [...byId.values()].sort(compareMessages);
}

/**
 * Messages the person sent that the server has not confirmed yet (no saved copy with their id).
 * @template P
 * @param {Array<{ clientMessageId?: string | null }> | null | undefined} messages
 * @param {P[] | null | undefined} pending
 * @returns {P[]}
 */
export function unconfirmed(messages, pending) {
  const sent = new Set((messages || []).map((m) => m.clientMessageId).filter(Boolean));
  return (pending || []).filter((p) => !sent.has(p.clientMessageId));
}

/** True once an assistant (or team) reply newer than `after` is in the chat. */
export function answeredSince(messages, after) {
  const t = Date.parse(after);
  return (messages || []).some((m) => m.role !== 'user' && Date.parse(m.createdAt) >= t);
}

/** Whether the conversation has a ticket the team is still working on. */
export function ticketOpen(conversation) {
  return Boolean(conversation?.ticket && !CLOSED_TICKET.includes(conversation.ticket.status || ''));
}

/**
 * Which state of the conversation to trust: whichever the server told us last, a fetch (polls
 * included) or a send / ticket reply. Each comes with the time it arrived (ms).
 * @template C
 * @param {{ fetched?: C | null, fetchedAt?: number, override?: C | null, overrideAt?: number }} [o]
 * @returns {C | null}
 */
export function latestConversation({ fetched = null, fetchedAt = 0, override = null, overrideAt = 0 } = {}) {
  if (override && overrideAt > (fetchedAt || 0)) return override;
  return fetched || override || null;
}

/** A per-send id, so a retried send is answered from the server's copy instead of twice. */
export function newClientMessageId(now = Date.now(), rand = Math.random) {
  return `m${now.toString(36)}${rand().toString(36).slice(2, 10)}`;
}

/**
 * What a refused send means for the screen. block: show a lasting notice with "Raise a ticket"
 * (the assistant will not answer for a while); retry: keep the message for a tap-to-retry;
 * giveBack: nothing was saved and another answer is running, so return the words to the input.
 */
const NOTICES = {
  ASSISTANT_BUSY: { action: 'giveBack', key: 'assistant.busy', text: 'Still answering your last message. One moment.' },
  AI_LIMITER_UNAVAILABLE: { action: 'block', key: 'assistant.limiterDown', text: 'The assistant is unavailable right now. You can raise a ticket and the ZappyOne team will help.' },
  AI_BUDGET_UNAVAILABLE: { action: 'block', key: 'assistant.limiterDown', text: 'The assistant is unavailable right now. You can raise a ticket and the ZappyOne team will help.' },
  AI_BUDGET_EXHAUSTED: { action: 'block', key: 'assistant.budgetReached', text: 'The assistant has reached its limit for today. You can raise a ticket and the ZappyOne team will help.' },
  AI_DAILY_LIMIT: { action: 'block', key: 'assistant.dailyLimit', text: 'You have sent a lot of messages today. Raise a ticket, or try again tomorrow.' },
  // Temporary: the rest of today's budget is held by questions being answered right now.
  AI_BUDGET_BUSY: { action: 'retry', key: 'assistant.budgetBusy', text: 'The assistant is very busy right now. Tap your message to try again in a minute, or raise a ticket.' },
  AI_RATE_LIMITED: { action: 'retry', key: 'assistant.rateLimited', text: 'You are sending messages very quickly. Wait a moment, then tap your message to try again.' },
  CONVERSATION_CLOSED: { action: 'block', key: 'assistant.closed', text: 'This conversation is closed. Start a new one.' },
};
export function sendRefusal(code) {
  return NOTICES[code] || { action: 'retry', key: 'assistant.sendFailed', text: 'Not sent. Tap the message to try again.' };
}

/**
 * The person's last question before a reply, for "try again" on an unavailable answer.
 * @param {Array<{ _id: string, role: string, text: string }>} messages
 * @param {{ _id: string }} reply
 * @returns {string | null}
 */
export function questionBefore(messages, reply) {
  const i = (messages || []).findIndex((m) => m._id === reply._id);
  if (i < 0) return null;
  for (let k = i - 1; k >= 0; k -= 1) if (messages[k].role === 'user') return messages[k].text;
  return null;
}

/** What the screen should show about who is answering. */
export function answeringState({ enabled, handoffState }) {
  if (handoffState === 'human_active') return 'team';
  if (!enabled) return 'unavailable';
  return 'assistant';
}

/**
 * The server's error code from an RTK Query error ({ status, data: { code, error } }), or null.
 * @param {any} err
 * @returns {string | null}
 */
export function errorCode(err) {
  const code = err?.data?.code;
  return typeof code === 'string' ? code : null;
}

/**
 * The server's own sentence for an error, or the fallback.
 * @param {any} err
 * @param {string} fallback
 * @returns {string}
 */
export function errorText(err, fallback) {
  const text = err?.data?.error;
  return typeof text === 'string' && text.trim() ? text : fallback;
}
