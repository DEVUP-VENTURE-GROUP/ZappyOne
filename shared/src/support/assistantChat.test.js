// node --test shared/src/support/assistantChat.test.js  (no dependencies)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POLL_MS, pollInterval, mergeMessages, compareMessages, unconfirmed, answeredSince, ticketOpen,
  latestConversation, newClientMessageId, sendRefusal, questionBefore, answeringState,
} from './assistantChat.js';

const m = (id, at, extra = {}) => ({ _id: id, createdAt: new Date(at).toISOString(), role: 'assistant', text: id, ...extra });

test('an open conversation is polled before any takeover, faster once the team has it, never when hidden or closed', () => {
  assert.equal(pollInterval({ conversationId: 'c1' }), POLL_MS.open);
  assert.ok(POLL_MS.open > 0, 'the first team reply must arrive without a takeover being known');
  assert.equal(pollInterval({ conversationId: 'c1', handoffState: 'ticket_open' }), POLL_MS.open);
  assert.equal(pollInterval({ conversationId: 'c1', handoffState: 'human_active' }), POLL_MS.team);
  assert.equal(pollInterval({ conversationId: 'c1', handoffState: 'human_active', awaiting: true }), POLL_MS.awaiting);
  assert.equal(pollInterval({ conversationId: 'c1', visible: false, handoffState: 'human_active' }), 0);
  assert.equal(pollInterval({ conversationId: 'c1', status: 'closed' }), 0);
  assert.equal(pollInterval({ conversationId: null, awaiting: true }), 0);
});

test('merging pages, polls and send replies keeps each message once, in (time, id) order', () => {
  const t = Date.UTC(2026, 11, 12, 10);
  const page = [m('b', t), m('c', t + 1000)];
  const poll = [m('c', t + 1000, { text: 'c (fresh)' }), m('d', t + 2000)];
  const earlier = [m('a', t - 1000), m('b', t)];
  const merged = mergeMessages(page, poll, earlier);
  assert.deepEqual(merged.map((x) => x._id), ['a', 'b', 'c', 'd']);
  assert.equal(merged[2].text, 'c (fresh)');
  // Equal times: the id decides, like the server's cursor.
  const same = mergeMessages([m('z', t), m('y', t), m('x', t)]);
  assert.deepEqual(same.map((x) => x._id), ['x', 'y', 'z']);
  assert.equal(compareMessages(m('a', t), m('a', t)), 0);
  assert.deepEqual(mergeMessages(null, undefined, [null, { text: 'no id' }]), []);
});

test('pending sends disappear once the server has them; a reply after a time is detected', () => {
  const t = Date.UTC(2026, 11, 12, 10);
  const saved = [m('u1', t, { role: 'user', clientMessageId: 'k1' }), m('a1', t + 10)];
  assert.deepEqual(unconfirmed(saved, [{ clientMessageId: 'k1' }, { clientMessageId: 'k2' }]), [{ clientMessageId: 'k2' }]);
  assert.equal(answeredSince(saved, new Date(t).toISOString()), true);
  assert.equal(answeredSince(saved, new Date(t + 20).toISOString()), false);
  assert.equal(answeredSince([m('team', t + 30, { role: 'team' })], new Date(t + 20).toISOString()), true);
});

test('ticket state, which conversation state to trust, ids, and who is answering', () => {
  assert.equal(ticketOpen({ ticket: { status: 'open' } }), true);
  assert.equal(ticketOpen({ ticket: { status: 'resolved' } }), false);
  assert.equal(ticketOpen({}), false);
  const fetched = { handoff: { state: 'human_active' } }; const override = { handoff: { state: 'ticket_open' } };
  assert.equal(latestConversation({ fetched, fetchedAt: 200, override, overrideAt: 100 }), fetched);
  assert.equal(latestConversation({ fetched, fetchedAt: 100, override, overrideAt: 200 }), override);
  assert.equal(latestConversation({ override }), override);
  assert.match(newClientMessageId(1, () => 0.5), /^m1[a-z0-9]+$/);
  assert.match(newClientMessageId(), /^[A-Za-z0-9_-]{2,64}$/); // the server's accepted pattern
  assert.equal(answeringState({ enabled: true, handoffState: 'human_active' }), 'team');
  assert.equal(answeringState({ enabled: false, handoffState: 'none' }), 'unavailable');
  assert.equal(answeringState({ enabled: true, handoffState: 'ticket_open' }), 'assistant');
});

test('every refusal the server sends maps to what the screen does', () => {
  assert.equal(sendRefusal('ASSISTANT_BUSY').action, 'giveBack');
  for (const c of ['AI_LIMITER_UNAVAILABLE', 'AI_BUDGET_UNAVAILABLE', 'AI_BUDGET_EXHAUSTED', 'AI_DAILY_LIMIT']) assert.equal(sendRefusal(c).action, 'block', c);
  // Busy is temporary: never shown as "reached its limit for today".
  assert.equal(sendRefusal('AI_BUDGET_BUSY').action, 'retry');
  assert.doesNotMatch(sendRefusal('AI_BUDGET_BUSY').text, /limit for today/);
  assert.equal(sendRefusal('AI_RATE_LIMITED').action, 'retry');
  assert.equal(sendRefusal('SOMETHING_NEW').action, 'retry');
});

test('try again finds the question the unavailable reply answered', () => {
  const t = Date.UTC(2026, 11, 12);
  const list = [m('u1', t, { role: 'user', text: 'first?' }), m('a1', t + 1), m('u2', t + 2, { role: 'user', text: 'second?' }), m('a2', t + 3, { kind: 'unavailable' })];
  assert.equal(questionBefore(list, list[3]), 'second?');
  assert.equal(questionBefore(list, { _id: 'missing' }), null);
  assert.equal(questionBefore([m('a0', t)], { _id: 'a0' }), null);
});

test('error code and text come from the server body, with a fallback', async () => {
  const { errorCode, errorText } = await import('./assistantChat.js');
  const err = { status: 429, data: { code: 'AI_BUDGET_BUSY', error: 'The assistant is very busy right now.' } };
  assert.equal(errorCode(err), 'AI_BUDGET_BUSY');
  assert.equal(errorText(err, 'x'), 'The assistant is very busy right now.');
  assert.equal(errorCode({ status: 'FETCH_ERROR' }), null);
  assert.equal(errorText({ data: { error: '  ' } }, 'Not sent.'), 'Not sent.');
});

// ── Release blockers 4 and 5, and gap-free paging (the same rules run in the phone apps: mobile/packages/core/shared) ──
import { TEAM_STATES, teamHasChat, canSend, awaitingTurn, turnFailed, foldLatest, foldEarlier } from './assistantChat.js';

test('the team\'s chat can always be written in, AI on or off; otherwise only while the assistant is on', () => {
  assert.deepEqual(TEAM_STATES, ['human_active', 'handing_back']);
  assert.equal(canSend({ enabled: false, handoffState: 'none' }), false, 'AI off, no takeover: closed');
  assert.equal(canSend({ enabled: false, handoffState: 'ticket_open' }), false, 'a ticket alone is not a takeover');
  assert.equal(canSend({ enabled: false, handoffState: 'human_active' }), true, 'AI off, team has it: open');
  assert.equal(canSend({ enabled: false, handoffState: 'handing_back' }), true, 'still with the team while handing back');
  assert.equal(canSend({ enabled: true, handoffState: 'human_active' }), true);
  assert.equal(canSend({ enabled: true, handoffState: 'none' }), true);
  assert.equal(teamHasChat(undefined), false);
  assert.equal(answeringState({ enabled: false, handoffState: 'handing_back' }), 'team');
  assert.equal(pollInterval({ conversationId: 'c1', handoffState: 'handing_back' }), POLL_MS.team);
});

test('a message still being answered keeps the chat waiting until the server reports a final state', () => {
  const u = (turn) => ({ _id: `u-${turn}`, role: 'user', turn, createdAt: new Date(0).toISOString() });
  assert.equal(awaitingTurn([u('completed')]), false);
  assert.equal(awaitingTurn([u('completed'), u('processing')]), true);
  assert.equal(awaitingTurn([u('failed')]), false, 'failed is final: offer a retry, stop waiting');
  assert.equal(awaitingTurn([{ role: 'assistant', turn: 'processing' }]), false, 'only the person\'s messages have turns');
  assert.equal(turnFailed(u('failed')), true);
  assert.equal(turnFailed(u('processing')), false);
  assert.equal(sendRefusal('TURN_FAILED').action, 'giveBack');
});

test('a moving latest page never leaves a hole: overlapping pages merge; a jump restarts the run with its own cursor', () => {
  const at = (i) => m(`m${String(i).padStart(3, '0')}`, Date.UTC(2026, 0, 1) + i * 1000);
  const page = (from, to, hasMore, before) => ({ messages: Array.from({ length: to - from }, (_, k) => at(from + k)), page: { hasMore, before } });
  let s = foldLatest({ window: [], cursor: null }, page(100, 200, true, 'c100'));
  assert.equal(s.window.length, 100);
  assert.equal(s.cursor, 'c100');
  s = foldEarlier(s, page(0, 100, false, null));
  assert.equal(s.window.length, 200);
  assert.equal(s.cursor, null);
  // 30 new messages: the latest page moved (130..230) but still overlaps: nothing between disappears.
  s = foldLatest(s, page(130, 230, true, 'c130'));
  assert.equal(s.window.length, 230);
  assert.deepEqual(s.window.map((x) => x._id), Array.from({ length: 230 }, (_, i) => at(i)._id));
  assert.equal(s.cursor, null, 'the run still starts at the beginning');
  // 150 more arrived between two reads (more than a page): the run restarts at the fresh page, never shows a gap.
  s = foldLatest(s, page(280, 380, true, 'c280'));
  assert.equal(s.window[0]._id, at(280)._id);
  assert.equal(s.window.length, 100);
  assert.equal(s.cursor, 'c280', 'earlier messages walk back from the fresh page');
  s = foldEarlier(s, page(180, 280, true, 'c180'));
  assert.deepEqual(s.window.map((x) => x._id), Array.from({ length: 200 }, (_, i) => at(180 + i)._id));
  assert.equal(s.cursor, 'c180');
  // A short conversation fits one page: nothing before it.
  assert.equal(foldLatest({ window: [at(0)], cursor: null }, page(0, 3, false, null)).cursor, null);
});
