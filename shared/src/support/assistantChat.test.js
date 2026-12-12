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
