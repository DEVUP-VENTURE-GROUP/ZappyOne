import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  useAiSupportStatusQuery, useAiSupportConversationsQuery, useAiSupportConversationQuery, useLazyAiSupportEarlierMessagesQuery,
  useStartAiSupportConversationMutation, useSendAiSupportMessageMutation, useEscalateAiSupportMutation,
} from '../../../services/api';
import {
  AWAIT_MAX_MS, answeredSince, awaitingTurn, canSend, errorCode, errorText, foldEarlier, foldLatest, latestConversation, mergeMessages,
  newClientMessageId, pollInterval, questionBefore, sendRefusal, teamHasChat, unconfirmed,
} from '../../../support/assistantChat';

/**
 * The website assistant's state, in three parts: which conversation is open, what the server says
 * about it (polled by the shared rules in support/assistantChat.js), and what the person does.
 * Nothing here calls a model or names an account: the server decides from the signed-in token.
 */

/** Whether this browser tab is in front: a hidden tab does not poll. */
export function useTabVisible() {
  const [visible, setVisible] = useState(typeof document === 'undefined' || document.visibilityState !== 'hidden');
  useEffect(() => {
    const on = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  return visible;
}

/**
 * Which conversation is open: the one in the address (?c=, still owner-checked by the server), else the
 * latest once the list has loaded. A new conversation is created only when the person sends.
 */
function useOpenConversation(conversations, listLoading) {
  const [params, setParams] = useSearchParams();
  const [conversationId, setConversationId] = useState(params.get('c'));
  const [picked, setPicked] = useState(Boolean(params.get('c')));
  useEffect(() => {
    if (picked || listLoading) return;
    setConversationId(conversations[0]?._id || null);
    setPicked(true);
  }, [picked, listLoading, conversations]);
  useEffect(() => {
    if (conversationId && params.get('c') !== conversationId) setParams({ c: conversationId }, { replace: true });
  }, [conversationId, params, setParams]);
  const open = (id) => {
    setConversationId(id);
    setPicked(true);
    if (!id) setParams({}, { replace: true });
  };
  return { conversationId, picked, open };
}

/**
 * The server's state of whether the chat waits for an answer (a pending send, or a message the server still
 * reports as 'processing'), and the conversation's handover and status, for polling.
 */
function usePollState(conversationId, visible) {
  const [awaiting, setAwaiting] = useState(null); // { conversationId, after }
  const [processing, setProcessing] = useState(false);
  const [handoffState, setHandoffState] = useState('none');
  const [convStatus, setConvStatus] = useState('open');
  const waiting = processing || (Boolean(awaiting) && awaiting.conversationId === conversationId);
  const interval = pollInterval({ conversationId, visible, awaiting: waiting, handoffState, status: convStatus });
  return { awaiting, setAwaiting, setProcessing, setHandoffState, setConvStatus, interval };
}

/** The messages on screen as one gap-free run (assistantChat foldLatest/foldEarlier), fed by the polled latest page. */
function useMessageWindow(conversationId, data) {
  const [win, setWin] = useState({ window: [], cursor: null });
  useEffect(() => { setWin({ window: [], cursor: null }); }, [conversationId]);
  useEffect(() => {
    // Only this conversation's page: while a switch is loading, the previous result is still `data`.
    if (data && String(data.conversation?._id) === String(conversationId)) setWin((w) => foldLatest(w, data));
  }, [data, conversationId]);
  return { win, prepend: (res) => setWin((w) => foldEarlier(w, res)) };
}

/** The open conversation: the server's latest page, earlier pages loaded on request, and what this screen added since. */
function useConversationFeed(conversationId, visible) {
  const poll = usePollState(conversationId, visible);
  const query = useAiSupportConversationQuery(conversationId, { skip: !conversationId, pollingInterval: poll.interval });
  const { data, fulfilledTimeStamp } = query;
  const shown = useMessageWindow(conversationId, data);
  const [extra, setExtra] = useState([]);
  const [pending, setPending] = useState([]);
  const [override, setOverrideState] = useState(null);
  const overrideAt = useRef(0);
  const createdHere = useRef(null);
  const setOverride = (c) => { overrideAt.current = c ? Date.now() : 0; setOverrideState(c); };
  const { setAwaiting, setProcessing, setHandoffState, setConvStatus, awaiting } = poll;

  // Switching conversations clears what this screen added; the one just created mid-send keeps it (once).
  useEffect(() => {
    if (conversationId && conversationId === createdHere.current) { createdHere.current = null; return; }
    setExtra([]); setPending([]); setOverride(null); setAwaiting(null);
  }, [conversationId, setAwaiting]); // setAwaiting is a stable state setter: this runs when the conversation changes

  const fetched = data?.conversation || null;
  const latest = latestConversation({ fetched, fetchedAt: fulfilledTimeStamp || 0, override, overrideAt: overrideAt.current });
  const handoff = latest?.handoff?.state || 'none';
  const status = latest?.status || 'open';
  useEffect(() => { setHandoffState(handoff); setConvStatus(status); }, [handoff, status, setHandoffState, setConvStatus]);

  const messages = useMemo(() => mergeMessages(shown.win.window, extra), [shown.win.window, extra]);
  const stillAnswering = awaitingTurn(messages);
  useEffect(() => { setProcessing(stillAnswering); }, [stillAnswering, setProcessing]);
  useEffect(() => {
    if (!awaiting) return undefined;
    if (answeredSince(messages, awaiting.after)) { setAwaiting(null); return undefined; }
    const stop = setTimeout(() => setAwaiting(null), AWAIT_MAX_MS);
    return () => clearTimeout(stop);
  }, [awaiting, messages, setAwaiting]);

  const dropPending = (cmid) => setPending((p) => p.filter((x) => x.clientMessageId !== cmid));
  return {
    query,
    // Whichever the server said last (a poll or a send), so a ticket closed or a takeover shows without a reload.
    conversation: latest,
    handoffState: handoff,
    humanActive: teamHasChat(handoff),
    stillAnswering,
    messages,
    rows: [...messages, ...unconfirmed(messages, pending)],
    olderCursor: shown.win.cursor,
    createdHere,
    addPending: (cmid, text) => setPending((p) => [...p.filter((x) => x.clientMessageId !== cmid), { clientMessageId: cmid, text, failed: false, at: new Date().toISOString() }]),
    dropPending,
    failPending: (cmid) => setPending((p) => p.map((x) => (x.clientMessageId === cmid ? { ...x, failed: true } : x))),
    /** A send the server accepted: show both messages, trust its conversation, wait for a pending answer. */
    accept(res, cmid) {
      setExtra((e) => [...e, res.userMessage, ...(res.assistantMessage ? [res.assistantMessage] : [])]);
      if (res.conversation) setOverride(res.conversation);
      if (res.pending) setAwaiting({ conversationId, after: res.userMessage.createdAt });
      dropPending(cmid);
    },
    /** A ticket raised (or a note added): show its card and the updated conversation. */
    escalated(res) { setExtra((x) => [...x, res.message]); setOverride(res.conversation); },
    /** An earlier page: put it before what is shown, and remember where the next one starts. */
    prepend: shown.prepend,
  };
}

/** Sending, retrying, raising a ticket and loading earlier messages. Synchronous guards stop double clicks. */
function useChatActions({ writable, chat, feed }) {
  const [start] = useStartAiSupportConversationMutation();
  const [sendMessage] = useSendAiSupportMessageMutation();
  const [escalate, { isLoading: escalating }] = useEscalateAiSupportMutation();
  const [loadEarlier, { isFetching: loadingEarlier }] = useLazyAiSupportEarlierMessagesQuery();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(null);
  const sending = useRef(false);
  const raising = useRef(false);
  const active = useRef(chat.conversationId);
  active.current = chat.conversationId;
  const prepending = useRef(false);

  async function ensureConversation() {
    if (chat.conversationId) return chat.conversationId;
    try {
      const res = await start().unwrap();
      feed.createdHere.current = res.conversation._id;
      chat.open(res.conversation._id);
      return res.conversation._id;
    } catch (err) { toast.error(errorText(err, 'Could not start a conversation. Try again.')); return null; }
  }

  function refused(err, value, cmid) {
    const refusal = sendRefusal(errorCode(err));
    if (refusal.action === 'giveBack') {
      feed.dropPending(cmid);
      setText((cur) => cur || value);
      toast.error(refusal.text);
      return;
    }
    feed.failPending(cmid);
    if (refusal.action === 'block') setBlocked(refusal.text);
    else toast.error(refusal.key === 'assistant.sendFailed' ? errorText(err, refusal.text) : refusal.text);
  }

  async function deliver(id, value, cmid) {
    feed.addPending(cmid, value);
    try {
      const res = await sendMessage({ id, text: value, clientMessageId: cmid }).unwrap();
      if (active.current !== id) return;
      setBlocked(null);
      feed.accept(res, cmid);
    } catch (err) {
      if (active.current === id) refused(err, value, cmid);
    }
  }

  async function send(body, cmid = newClientMessageId()) {
    const value = String(body || '').trim();
    if (!value || sending.current || !writable) return;
    sending.current = true;
    setBusy(true);
    try {
      const id = await ensureConversation();
      if (id) await deliver(id, value, cmid);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function raiseTicket() {
    if (raising.current) return;
    raising.current = true;
    try {
      const id = await ensureConversation();
      if (!id) return;
      const res = await escalate({ id }).unwrap();
      toast.success(res.ticket.reused ? 'Added to your open ticket' : 'Ticket raised with the ZappyOne team');
      if (active.current === id) feed.escalated(res);
    } catch (err) {
      toast.error(errorText(err, 'Could not raise the ticket. Try again.'));
    } finally { raising.current = false; }
  }

  async function showEarlier() {
    const id = chat.conversationId;
    if (!id || !feed.olderCursor || loadingEarlier) return;
    try {
      const res = await loadEarlier({ id, before: feed.olderCursor }).unwrap();
      if (active.current !== id) return;
      prepending.current = true;
      feed.prepend(res);
    } catch (err) { toast.error(errorText(err, 'Could not load earlier messages. Try again.')); }
  }

  return {
    text, setText, busy, blocked, setBlocked, escalating, loadingEarlier, prepending,
    send, raiseTicket, showEarlier,
    submit(e) {
      e?.preventDefault();
      const body = text.trim();
      if (!body) return;
      setText('');
      void send(body);
    },
    /** "Try again" on an unavailable reply resends the question it answered. */
    tryAgain(reply) {
      const q = questionBefore(feed.messages, reply);
      if (q) void send(q);
    },
  };
}

/** Everything the assistant page shows and does. */
export function useAssistantChat() {
  const visible = useTabVisible();
  const { data: status, isError: statusFailed } = useAiSupportStatusQuery();
  const { data: listData, isLoading: listLoading } = useAiSupportConversationsQuery();
  const conversations = useMemo(() => listData?.conversations || [], [listData]);
  const chat = useOpenConversation(conversations, listLoading);
  const feed = useConversationFeed(chat.conversationId, visible);
  const enabled = Boolean(status?.enabled);
  // A chat the team has can always be written in, AI on or off; the server checks again on every send.
  const writable = canSend({ enabled, handoffState: feed.handoffState });
  const actions = useChatActions({ writable, chat, feed });
  const { data, isFetching, isError } = feed.query;
  const hasId = Boolean(chat.conversationId);
  return {
    status, statusFailed, enabled, writable, conversations, listLoading, chat, feed, actions,
    loadingConversation: !chat.picked || (hasId && !data && isFetching),
    loadFailed: hasId && !data && isError && !isFetching,
  };
}
