// The phone apps' assistant rules: the GENERATED copy (packages/core/shared/assistantChat.js, synced from
// shared/src/support/assistantChat.js) behaves as the websites' does for the release-blocker cases.
// Run from mobile/: node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test tools/tests/assistantChat.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canSend, teamHasChat, awaitingTurn, foldLatest, foldEarlier, ticketOpen, latestConversation, sendRefusal, pollInterval, POLL_MS,
} from '../../packages/core/shared/assistantChat.js';

test('AI off: only a chat the team has can be written in (a ticket alone is not a takeover)', () => {
  assert.equal(canSend({ enabled: false, handoffState: 'none' }), false);
  assert.equal(canSend({ enabled: false, handoffState: 'ticket_open' }), false);
  assert.equal(canSend({ enabled: false, handoffState: 'human_active' }), true);
  assert.equal(canSend({ enabled: false, handoffState: 'handing_back' }), true);
  assert.equal(canSend({ enabled: true, handoffState: 'human_active' }), true);
  assert.equal(teamHasChat('handing_back'), true);
  assert.equal(pollInterval({ conversationId: 'c', handoffState: 'handing_back' }), POLL_MS.team);
});

test('a ticket closed by the team shows from the next poll, even after a send told us otherwise', () => {
  const sent = { ticket: { id: 't', status: 'in_progress' }, handoff: { state: 'human_active' } };
  const polled = { ticket: { id: 't', status: 'resolved' }, handoff: { state: 'none' } };
  const latest = latestConversation({ fetched: polled, fetchedAt: 2000, override: sent, overrideAt: 1000 });
  assert.equal(ticketOpen(latest), false);
  assert.equal(teamHasChat(latest.handoff.state), false);
});

test('waiting continues while a message is processing; a turn that exhausted its retries gives the words back', () => {
  assert.equal(awaitingTurn([{ role: 'user', turn: 'processing' }]), true);
  assert.equal(awaitingTurn([{ role: 'user', turn: 'failed' }]), false);
  assert.equal(sendRefusal('TURN_FAILED').action, 'giveBack');
});

test('paging stays gap-free when the latest page moves', () => {
  const at = (i) => ({ _id: `m${String(i).padStart(3, '0')}`, createdAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() });
  const page = (from, to, hasMore, before) => ({ messages: Array.from({ length: to - from }, (_, k) => at(from + k)), page: { hasMore, before } });
  let s = foldLatest({ window: [], cursor: null }, page(100, 200, true, 'c100'));
  s = foldLatest(s, page(140, 240, true, 'c140'));
  assert.deepEqual(s.window.map((x) => x._id), Array.from({ length: 140 }, (_, i) => at(100 + i)._id));
  s = foldLatest(s, page(400, 500, true, 'c400'));
  assert.equal(s.window[0]._id, at(400)._id);
  assert.equal(s.cursor, 'c400');
  s = foldEarlier(s, page(300, 400, false, null));
  assert.equal(s.window.length, 200);
  assert.equal(s.cursor, null);
});
