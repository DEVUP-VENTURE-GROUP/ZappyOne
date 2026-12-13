/**
 * ZappyOne Assistant: the AI help chat, for customers and pros alike (server
 * ai-support/). It says plainly that it is an AI, answers from ZappyOne's own
 * help pages and the person's own bookings, and hands over to the team as a
 * normal support ticket, which then opens like any other (`${base}/tickets/:id`).
 *
 * Replies arrive whole (no streaming): one request per message, with a typing
 * line while it runs. Each send carries an id, so a retry after a dropped
 * connection never posts the message twice.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, FlatList, KeyboardAvoidingView, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AlertCircle, BookOpen, CheckCircle2, Headphones, History, Plus, RotateCcw, Send, ShieldCheck, Sparkles, Ticket } from 'lucide-react-native';
import {
  useAiSupportConversationQuery, useAiSupportConversationsQuery, useAiSupportStatusQuery, useLazyAiSupportEarlierMessagesQuery,
  useEscalateAiSupportMutation, useSendAiSupportMessageMutation, useStartAiSupportConversationMutation,
  getApiErrorCode,
} from '@zappy/core/api';
import { BottomSheet, Button, Chip, ErrorState, IconButton, LoadingState, ScreenHeader, Text } from '../components';
import { toast } from '../components/Toast';
import { errText, RIPPLE } from '../lib/feedback';
import { useT } from '../lib/i18n';
import { accent, colors, danger, ink, slate, success, zappy } from '../theme/colors';
import { radius } from '../theme/radius';
import { spacing } from '../theme/spacing';
import { STATUS } from './ticketMeta';
// The same chat rules as the websites (shared/src/support/assistantChat.js, synced by tools/sync-api-hooks.js).
import {
  AWAIT_MAX_MS, answeredSince, awaitingTurn, canSend, foldEarlier, foldLatest, latestConversation, mergeMessages, newClientMessageId,
  pollInterval, questionBefore, sendRefusal, teamHasChat, ticketOpen as isTicketOpen, unconfirmed,
} from '@zappy/core/shared/assistantChat';

type Kind = 'text' | 'answer' | 'clarify' | 'escalation_offer' | 'ticket' | 'unavailable' | 'notice' | 'team_reply';
// team: a person at ZappyOne who has taken over the chat (their ticket replies, copied in by the server).
interface Msg {
  _id: string; role: 'user' | 'assistant' | 'team'; kind: Kind; text: string; redacted?: boolean;
  sources?: { id: string; title: string }[]; ticket?: { id: string; reference: string; reused?: boolean } | null;
  retryable?: boolean; clientMessageId?: string | null; createdAt: string;
  // The person's message: 'processing' while its answer is still coming, 'failed' when it could not be answered.
  turn?: 'processing' | 'completed' | 'failed' | null;
  // A notice the person can act on: their ticket closed before their message reached the team.
  action?: 'ticket_closed' | null;
}
interface Conversation {
  _id: string; title: string; lastMessageAt: string; status?: string; handoff?: { state: string; team?: boolean };
  ticket?: { id: string; reference: string; status: string | null } | null;
}
/** A message the person sent that has no server copy yet. */
interface Pending { clientMessageId: string; text: string; failed: boolean; at: string }

const newId = () => newClientMessageId();
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const day = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

export function AssistantPage({ base = '/support', home = '/profile' }: { base?: string; home?: string }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const t = useT();
  const params = useLocalSearchParams<{ c?: string }>();
  const { data: status } = useAiSupportStatusQuery(undefined);
  const { data: listData, isLoading: listLoading } = useAiSupportConversationsQuery(undefined);
  const conversations: Conversation[] = listData?.conversations || [];

  const [conversationId, setConversationId] = useState<string | null>(params.c || null);
  const [picked, setPicked] = useState(Boolean(params.c));
  // The latest conversation opens by default; a new one is only created when the person sends.
  useEffect(() => {
    if (!picked && !listLoading) { setConversationId(conversations[0]?._id || null); setPicked(true); }
  }, [picked, listLoading, conversations]);

  // The open conversation is re-read while this screen is shown and the app is in the foreground
  // (RTK stops polling on unmount and on change), at a low rate even before a takeover, so the
  // team's first reply and the takeover itself show without a tap; faster once the team has it,
  // and fastest while a retried message is still being answered (assistantChat.pollInterval).
  const [awaiting, setAwaiting] = useState<{ conversationId: string; after: string } | null>(null);
  // A message the server still reports as being answered: keep polling fast until it reaches a final state.
  const [processing, setProcessing] = useState(false);
  const [handoffState, setHandoffState] = useState('none');
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => setAppActive(s === 'active'));
    return () => sub.remove();
  }, []);
  const [convStatus, setConvStatus] = useState('open');
  const { data, isFetching, isError, refetch, fulfilledTimeStamp } = useAiSupportConversationQuery(conversationId, {
    skip: !conversationId,
    pollingInterval: pollInterval({
      conversationId, visible: appActive, awaiting: processing || Boolean(awaiting && awaiting.conversationId === conversationId), handoffState, status: convStatus,
    }),
  });
  // Earlier pages ("Load earlier messages"): the server sends the latest page first, with a cursor to the one before.
  const [loadEarlier, { isFetching: loadingEarlier }] = useLazyAiSupportEarlierMessagesQuery();
  // What is shown is ONE gap-free run of the conversation (assistantChat foldLatest/foldEarlier): a moving
  // latest page never leaves a hole between what was read before and what is read now.
  const [win, setWin] = useState<{ window: Msg[]; cursor: string | null }>({ window: [], cursor: null });
  const olderCursor = win.cursor;
  const prepending = useRef(false);
  const [start] = useStartAiSupportConversationMutation();
  const [sendMessage] = useSendAiSupportMessageMutation();
  const [escalate, { isLoading: escalating }] = useEscalateAiSupportMutation();

  const [extra, setExtra] = useState<Msg[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [convOverride, setConvOverrideState] = useState<Conversation | null>(null);
  // When a send or a raised ticket last told us the conversation's state, to compare with the last fetch.
  const overrideAt = useRef(0);
  const setConvOverride = (c: Conversation | null) => { overrideAt.current = c ? Date.now() : 0; setConvOverrideState(c); };
  // Set when the server says AI answers are paused for this account (limits unavailable or reached).
  const [blocked, setBlocked] = useState<string | null>(null);
  const list = useRef<FlatList<Msg | Pending>>(null);
  // Synchronous guards: state updates land a render later, so two quick taps would both pass a state check.
  const sending = useRef(false);
  const raising = useRef(false);
  // The conversation on screen now, so a reply that arrives after switching is not shown in the wrong one.
  const active = useRef<string | null>(conversationId);
  active.current = conversationId;

  // Switching conversations clears what this screen added; the one just created mid-send keeps it (once).
  const createdHere = useRef<string | null>(null);
  useEffect(() => {
    if (conversationId && conversationId === createdHere.current) { createdHere.current = null; return; }
    setExtra([]); setPending([]); setConvOverride(null); setAwaiting(null);
  }, [conversationId]);
  useEffect(() => { setWin({ window: [], cursor: null }); }, [conversationId]);
  // Only this conversation's page: while a switch is loading, the previous result is still `data`.
  useEffect(() => {
    if (data && String(data.conversation?._id) === String(conversationId)) setWin((w) => foldLatest(w, data));
  }, [data, conversationId]);

  // Whichever the server said last: a fetch (polls included) or a send's reply. Used for everything shown
  // (the ticket strip, the takeover, the ticket button), so a ticket closed by the team shows without a reload.
  const latest: Conversation | null = latestConversation({ fetched: data?.conversation || null, fetchedAt: fulfilledTimeStamp || 0, override: convOverride, overrideAt: overrideAt.current });
  const conversation = latest;
  const humanActive = teamHasChat(latest?.handoff?.state);
  // Talking to the team never needs the AI: a chat the team has can always be written in (the server checks again).
  const writable = canSend({ enabled: Boolean(status?.enabled), handoffState: latest?.handoff?.state });
  useEffect(() => { setHandoffState(latest?.handoff?.state || 'none'); setConvStatus(latest?.status || 'open'); }, [latest?.handoff?.state, latest?.status]);
  // Earlier pages, the latest page (polled) and what sends returned: each message once, in the server's order.
  const messages: Msg[] = useMemo(() => mergeMessages(win.window, extra), [win.window, extra]);
  const stillAnswering = awaitingTurn(messages);
  useEffect(() => { setProcessing(stillAnswering); }, [stillAnswering]);
  // Stop the fast poll once the reply is here, or after AWAIT_MAX_MS (the server's own turn limit is shorter).
  useEffect(() => {
    if (!awaiting) return undefined;
    if (answeredSince(messages, awaiting.after)) { setAwaiting(null); return undefined; }
    const stop = setTimeout(() => setAwaiting(null), AWAIT_MAX_MS);
    return () => clearTimeout(stop);
  }, [awaiting, messages]);
  const rows: (Msg | Pending)[] = [...messages, ...unconfirmed(messages, pending)];
  const ticketOpen = isTicketOpen(conversation);

  async function showEarlier() {
    if (!conversationId || !olderCursor || loadingEarlier) return;
    const id = conversationId;
    try {
      const res = await loadEarlier({ id, before: olderCursor }).unwrap();
      if (active.current !== id) return;
      prepending.current = true;
      setWin((w) => foldEarlier(w, res));
    } catch (err) { toast.error(errText(err, t('assistant.earlierFailed', 'Could not load earlier messages. Try again.'))); }
  }
  const back = () => (router.canGoBack() ? router.back() : router.replace(home as never));
  const openTicket = (id: string) => router.push(`${base}/tickets/${id}` as never);

  async function ensureConversation(): Promise<string | null> {
    if (conversationId) return conversationId;
    try {
      const res = await start(undefined).unwrap();
      createdHere.current = res.conversation._id;
      setConversationId(res.conversation._id);
      return res.conversation._id as string;
    } catch (err) { toast.error(errText(err, t('assistant.startFailed', 'Could not start a conversation. Try again.'))); return null; }
  }

  async function send(body: string, clientMessageId = newId()) {
    const value = body.trim();
    if (!value || sending.current || !writable) return;
    sending.current = true;
    setBusy(true);
    try {
      const id = await ensureConversation();
      if (!id) return;
      setPending((p) => [...p.filter((x) => x.clientMessageId !== clientMessageId), { clientMessageId, text: value, failed: false, at: new Date().toISOString() }]);
      try {
        const res = await sendMessage({ id, text: value, clientMessageId }).unwrap();
        if (active.current !== id) return; // switched away meanwhile: the conversation shows it when reopened
        setBlocked(null);
        setExtra((e) => [...e, res.userMessage, ...(res.assistantMessage ? [res.assistantMessage] : [])]);
        if (res.conversation) setConvOverride(res.conversation);
        if (res.pending) setAwaiting({ conversationId: id, after: res.userMessage.createdAt });
        setPending((p) => p.filter((x) => x.clientMessageId !== clientMessageId));
      } catch (err) {
        if (active.current !== id) return;
        const code = getApiErrorCode(err);
        const refusal = sendRefusal(code);
        if (refusal.action === 'giveBack') {
          // Still answering the last one: nothing was saved; say so, and give the words back to send again.
          setPending((p) => p.filter((x) => x.clientMessageId !== clientMessageId));
          setText((cur) => cur || value);
          toast.error(t(refusal.key, refusal.text));
          return;
        }
        // Nothing was saved: the message stays, marked, for a retry with the same id.
        setPending((p) => p.map((x) => (x.clientMessageId === clientMessageId ? { ...x, failed: true } : x)));
        if (refusal.action === 'block') setBlocked(t(refusal.key, refusal.text));
        else if (refusal.key === 'assistant.sendFailed') toast.error(errText(err, t(refusal.key, refusal.text)));
        else toast.error(t(refusal.key, refusal.text));
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  function submit() {
    const body = text.trim();
    if (!body) return;
    setText('');
    void send(body);
  }

  async function raiseTicket() {
    if (raising.current) return;
    raising.current = true;
    try {
      const id = await ensureConversation();
      if (!id) return;
      const res = await escalate({ id }).unwrap();
      toast.success(res.ticket.reused ? t('assistant.ticketAdded', 'Added to your open ticket') : t('assistant.ticketRaised', 'Ticket raised with the ZappyOne team'));
      if (active.current !== id) return;
      setExtra((e) => [...e, res.message]);
      setConvOverride(res.conversation);
    } catch (err) {
      toast.error(errText(err, t('assistant.ticketFailed', 'Could not raise the ticket. Try again.')));
    } finally { raising.current = false; }
  }

  function retryAfter(m: Msg) {
    const asked = questionBefore(messages, m);
    if (asked) void send(asked);
  }

  function newConversation() { setShowHistory(false); setConversationId(null); setPicked(true); setBlocked(null); }

  // The person can always reach the team, even when the assistant cannot answer.
  const ticketButton = !ticketOpen ? (
    <Button label={t('assistant.raiseTicket', 'Raise a ticket')} size="small" icon={<Ticket size={13} color="#fff" />} loading={escalating} onPress={raiseTicket} />
  ) : null;

  const renderItem = ({ item }: { item: Msg | Pending }) => {
    if (!('_id' in item)) {
      return (
        <Pressable onPress={item.failed ? () => send(item.text, item.clientMessageId) : undefined} accessibilityRole={item.failed ? 'button' : undefined}
          accessibilityLabel={item.failed ? t('assistant.retrySend', 'Not sent. Tap to try again') : undefined} style={[styles.bubble, styles.me, item.failed && styles.meFailed]}>
          <Text variant="bodySmall" color="#fff">{item.text}</Text>
          <Text variant="caption" color="rgba(255,255,255,0.7)">{item.failed ? t('assistant.notSent', 'Not sent · tap to retry') : t('assistant.sending', 'Sending…')}</Text>
        </Pressable>
      );
    }
    const m = item;
    if (m.role === 'user') {
      // Not answered: sent again with the SAME id, so the server finishes it instead of answering twice.
      const notAnswered = m.turn === 'failed';
      return (
        <Pressable onPress={notAnswered ? () => send(m.text, m.clientMessageId || newId()) : undefined} disabled={!notAnswered || busy}
          accessibilityRole={notAnswered ? 'button' : undefined} accessibilityLabel={notAnswered ? t('assistant.notAnsweredA11y', 'Not answered. Tap to try again') : undefined}
          style={[styles.bubble, styles.me, notAnswered && styles.meFailed]}>
          <Text variant="bodySmall" color="#fff">{m.text}</Text>
          {m.redacted ? <Text variant="caption" color="rgba(255,255,255,0.7)">{t('assistant.redacted', 'Sensitive details were removed before saving')}</Text> : null}
          <Text variant="caption" color="rgba(255,255,255,0.55)">
            {time(m.createdAt)}{m.turn === 'processing' ? ` · ${t('assistant.answering', 'Answering…')}` : ''}{notAnswered ? ` · ${t('assistant.notAnswered', 'Not answered · tap to retry')}` : ''}
          </Text>
        </Pressable>
      );
    }
    if (m.kind === 'notice' && m.action === 'ticket_closed') {
      return (
        <View style={styles.closedCard} accessibilityLiveRegion="polite">
          <Text variant="caption" weight="bold" color={accent[700]}>{m.text}</Text>
          <View style={styles.inline}>
            {m.ticket?.id ? <Button label={`${t('assistant.openTicket', 'Open')} ${m.ticket.reference}`} size="small" variant="outline" onPress={() => openTicket(m.ticket!.id)} /> : null}
            {ticketButton}
          </View>
        </View>
      );
    }
    if (m.kind === 'notice') return <Text variant="caption" color={ink[500]} style={styles.notice}>{m.text}</Text>;
    if (m.role === 'team') {
      // A person, never labelled as the AI.
      return (
        <View style={[styles.bubble, styles.them, styles.team]} accessibilityLabel={t('assistant.teamReplyA11y', 'Reply from the ZappyOne team')}>
          <View style={styles.inline}>
            <Headphones size={11} color={success[700]} />
            <Text variant="caption" weight="black" color={success[700]}>{t('assistant.teamLabel', 'ZAPPYONE TEAM')}</Text>
          </View>
          <Text variant="bodySmall" color={ink[900]}>{m.text}</Text>
          {m.redacted ? <Text variant="caption" color={ink[400]}>{t('assistant.redacted', 'Sensitive details were removed before saving')}</Text> : null}
          <Text variant="caption" color={ink[400]}>{time(m.createdAt)}</Text>
        </View>
      );
    }
    if (m.kind === 'ticket' && m.ticket) {
      return (
        <View style={styles.ticketCard}>
          <CheckCircle2 size={16} color={success[600]} />
          <View style={styles.flex}>
            <Text variant="caption" weight="bold" color={success[700]}>{t('assistant.ticket', 'Ticket')} {m.ticket.reference}</Text>
            <Text variant="caption" color={success[700]}>{m.text}</Text>
            <Text variant="caption" color={ink[400]}>{time(m.createdAt)}</Text>
          </View>
          <Button label={t('assistant.openTicket', 'Open')} size="small" variant="outline" onPress={() => openTicket(m.ticket!.id)} />
        </View>
      );
    }
    const failed = m.kind === 'unavailable';
    return (
      <View style={[styles.bubble, styles.them, failed && styles.themFailed]}>
        <View style={styles.inline}>
          <Sparkles size={11} color={failed ? danger[600] : zappy[600]} />
          <Text variant="caption" weight="black" color={failed ? danger[600] : ink[500]}>{t('assistant.label', 'ZAPPYONE ASSISTANT · AI')}</Text>
        </View>
        <Text variant="bodySmall" color={ink[900]}>{m.text}</Text>
        {m.sources?.length ? (
          <View style={styles.inline}>
            <BookOpen size={10} color={ink[400]} />
            <Text variant="caption" color={ink[400]} numberOfLines={2} style={styles.flex}>{t('assistant.from', 'From')}: {m.sources.map((s) => s.title).join(' · ')}</Text>
          </View>
        ) : null}
        <Text variant="caption" color={ink[400]}>{time(m.createdAt)}</Text>
        {failed && m.retryable ? <Button label={t('assistant.retry', 'Try again')} size="small" variant="outline" icon={<RotateCcw size={13} color={ink[900]} />} onPress={() => retryAfter(m)} disabled={busy} /> : null}
        {m.kind === 'escalation_offer' || failed ? ticketButton : null}
      </View>
    );
  };

  const suggestions: string[] = status?.suggestions || [];
  const loadingConversation = !picked || Boolean(conversationId && !data && isFetching);
  const loadFailed = Boolean(conversationId && !data && isError && !isFetching);

  return (
    // Expo apps are edge-to-edge on Android, so the window no longer resizes for the keyboard:
    // `padding` on both platforms keeps the composer above it (Expo keyboard-handling guide).
    // No offset: this view starts at the top of the window and the header is inside it.
    <KeyboardAvoidingView style={[styles.page, { paddingTop: insets.top }]} behavior="padding">
      <ScreenHeader title={t('assistant.title', 'ZappyOne Assistant')} subtitle={t('assistant.subtitle', 'AI help · a person when you need one')} onBack={back}
        right={(
          <View style={styles.inline}>
            <IconButton icon={<History size={18} color={ink[700]} />} variant="plain" accessibilityLabel={t('assistant.history', 'Past conversations')} onPress={() => setShowHistory(true)} />
            <IconButton icon={<Plus size={18} color={ink[700]} />} variant="plain" accessibilityLabel={t('assistant.new', 'New conversation')} onPress={newConversation} />
          </View>
        )} />

      {conversation?.ticket ? (
        <Pressable onPress={() => openTicket(conversation.ticket!.id)} android_ripple={RIPPLE} accessibilityRole="button" style={styles.ticketStrip}>
          <Ticket size={13} color={zappy[700]} />
          <Text variant="caption" weight="bold" color={zappy[700]} style={styles.flex}>
            {t('assistant.withTeam', 'With the ZappyOne team')} · {conversation.ticket.reference} · {STATUS[conversation.ticket.status || '']?.label || conversation.ticket.status}
          </Text>
          <Text variant="caption" weight="bold" color={zappy[600]}>{t('support.view', 'Open')} →</Text>
        </Pressable>
      ) : null}

      {loadingConversation ? <LoadingState /> : loadFailed ? (
        <ErrorState title={t('assistant.loadFailed', 'Could not open this conversation')} message={t('assistant.loadFailedHint', 'Check your connection and try again.')} onRetry={refetch} />
      ) : (
        <FlatList ref={list} data={rows} keyExtractor={(m) => ('_id' in m ? m._id : m.clientMessageId)} contentContainerStyle={styles.msgs}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => { if (prepending.current) { prepending.current = false; return; } list.current?.scrollToEnd({ animated: true }); }}
          ListHeaderComponent={(
            <View style={styles.headerStack}>
            {olderCursor ? (
              <Button label={t('assistant.earlier', 'Load earlier messages')} size="small" variant="outline" loading={loadingEarlier} onPress={showEarlier} />
            ) : null}
            <View style={styles.disclosure}>
              <View style={styles.inline}>
                <ShieldCheck size={14} color={zappy[600]} />
                <Text variant="caption" weight="black" color={zappy[700]}>{t('assistant.aiBadge', 'YOU ARE CHATTING WITH AN AI')}</Text>
              </View>
              <Text variant="caption" color={ink[500]}>{status?.disclosure || t('assistant.disclosure', 'I\'m the ZappyOne Assistant, an AI. I can explain how ZappyOne works, check your own bookings and raise a ticket with the team. I can\'t issue refunds or make account decisions.')}</Text>
              {status && !status.enabled && !blocked && !humanActive ? (
                <View style={styles.offRow} accessibilityLiveRegion="polite">
                  <View style={styles.inline}>
                    <AlertCircle size={12} color={accent[700]} />
                    <Text variant="caption" weight="bold" color={accent[700]} style={styles.flex}>{t('assistant.off', 'The assistant is resting right now. You can still raise a ticket.')}</Text>
                  </View>
                  {ticketButton}
                </View>
              ) : null}
            </View>
            </View>
          )}
          ListFooterComponent={busy || stillAnswering ? (
            <View style={[styles.bubble, styles.them, styles.typing]} accessibilityLiveRegion="polite" accessibilityLabel={t('assistant.typing', 'The assistant is writing…')}>
              <ActivityIndicator size="small" color={zappy[600]} />
              <Text variant="caption" color={ink[500]}>{t('assistant.typing', 'The assistant is writing…')}</Text>
            </View>
          ) : undefined}
          renderItem={renderItem} />
      )}

      {humanActive && !blocked ? (
        <View style={styles.teamBanner} accessibilityLiveRegion="polite">
          <Headphones size={14} color={success[700]} />
          <Text variant="caption" weight="bold" color={success[700]} style={styles.flex}>{t('assistant.teamActive', 'A ZappyOne team member is answering. The assistant will not reply until they hand back.')}</Text>
        </View>
      ) : null}

      {blocked ? (
        <View style={styles.blocked} accessibilityLiveRegion="assertive">
          <AlertCircle size={14} color={accent[700]} />
          <Text variant="caption" weight="bold" color={accent[700]} style={styles.flex}>{blocked}</Text>
          {ticketButton}
        </View>
      ) : null}

      {!rows.length && suggestions.length && !humanActive && status?.enabled ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.suggestions} keyboardShouldPersistTaps="handled">
          {/* "Talk to the support team" goes through the server's triage, which offers the ticket without the model. */}
          {suggestions.map((s) => <Chip key={s} label={s} onPress={() => send(s)} />)}
        </ScrollView>
      ) : null}

      <View style={[styles.composer, { paddingBottom: insets.bottom + spacing.sm }]}>
        <TextInput value={text} onChangeText={setText} editable={writable} placeholderTextColor={ink[400]}
          placeholder={humanActive ? t('assistant.placeholderTeam', 'Write to the ZappyOne team…') : writable ? t('assistant.placeholder', 'Ask about a booking, payment or your account…') : t('assistant.placeholderOff', 'The assistant is not available. Raise a ticket instead.')}
          multiline maxLength={1000} style={styles.input} accessibilityLabel={humanActive ? t('assistant.inputTeam', 'Message the ZappyOne team') : t('assistant.input', 'Message the assistant')} />
        <Pressable onPress={submit} disabled={busy || !text.trim() || !writable} accessibilityRole="button" accessibilityLabel={t('assistant.send', 'Send')}
          accessibilityState={{ disabled: busy || !text.trim() || !writable, busy }} style={[styles.send, (busy || !text.trim() || !writable) && styles.dim]}>
          {busy ? <ActivityIndicator size="small" color="#fff" /> : <Send size={15} color="#fff" />}
        </Pressable>
      </View>

      <BottomSheet visible={showHistory} onClose={() => setShowHistory(false)} title={t('assistant.history', 'Past conversations')} heightFraction={0.7}>
        <ScrollView contentContainerStyle={styles.historyList}>
          <Button label={t('assistant.new', 'New conversation')} icon={<Plus size={15} color="#fff" />} onPress={newConversation} fullWidth />
          {conversations.length ? conversations.map((c) => (
            <Pressable key={c._id} onPress={() => { setConversationId(c._id); setPicked(true); setShowHistory(false); setBlocked(null); }} android_ripple={RIPPLE} accessibilityRole="button"
              accessibilityState={{ selected: c._id === conversationId }}
              style={[styles.historyRow, c._id === conversationId && styles.historyActive]}>
              <View style={styles.flex}>
                <Text variant="bodySmall" weight="bold" numberOfLines={1}>{c.title}</Text>
                <Text variant="caption" color={ink[400]}>{day(c.lastMessageAt)}{c.ticket ? ` · ${t('assistant.ticket', 'Ticket')} ${c.ticket.reference}` : ''}</Text>
              </View>
            </Pressable>
          )) : <Text variant="caption" color={ink[400]}>{t('assistant.noHistory', 'No conversations yet.')}</Text>}
        </ScrollView>
      </BottomSheet>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.surface },
  flex: { flex: 1, minWidth: 0 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  msgs: { gap: spacing.md, padding: spacing.base },
  headerStack: { gap: spacing.md },
  disclosure: { gap: 6, padding: spacing.md, borderRadius: radius.large, backgroundColor: zappy[50] },
  bubble: { maxWidth: '85%', gap: 4, paddingHorizontal: 14, paddingVertical: 10, borderRadius: radius.large },
  them: { alignSelf: 'flex-start', backgroundColor: slate[100] },
  themFailed: { backgroundColor: danger[50] },
  me: { alignSelf: 'flex-end', backgroundColor: ink[900] },
  meFailed: { backgroundColor: danger[600] },
  typing: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  notice: { alignSelf: 'center', textAlign: 'center', paddingHorizontal: spacing.lg },
  team: { borderLeftWidth: 3, borderLeftColor: success[600] },
  closedCard: { gap: spacing.sm, padding: spacing.md, borderRadius: radius.medium, backgroundColor: accent[50] },
  ticketCard: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm, padding: spacing.md, borderRadius: radius.medium, backgroundColor: success[50] },
  ticketStrip: { flexDirection: 'row', alignItems: 'center', gap: 6, marginHorizontal: spacing.base, marginTop: spacing.sm, paddingHorizontal: spacing.md, paddingVertical: 8, borderRadius: radius.medium, backgroundColor: zappy[50] },
  suggestions: { gap: spacing.sm, paddingHorizontal: spacing.base, paddingBottom: spacing.sm },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm, paddingHorizontal: spacing.base, paddingTop: spacing.sm, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.surface },
  input: { flex: 1, minHeight: 44, maxHeight: 120, paddingHorizontal: spacing.md, paddingVertical: 10, borderRadius: radius.medium, borderWidth: 1, borderColor: colors.border, color: ink[900], fontFamily: 'Figtree-Regular', fontSize: 14 },
  send: { width: 44, height: 44, borderRadius: radius.medium, alignItems: 'center', justifyContent: 'center', backgroundColor: ink[900] },
  dim: { opacity: 0.4 },
  historyList: { gap: spacing.sm, paddingBottom: spacing.xl },
  offRow: { gap: spacing.sm, alignItems: 'flex-start' },
  teamBanner: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginHorizontal: spacing.base, marginBottom: spacing.sm, padding: spacing.md, borderRadius: radius.medium, backgroundColor: success[50] },
  blocked: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginHorizontal: spacing.base, marginBottom: spacing.sm, padding: spacing.md, borderRadius: radius.medium, backgroundColor: accent[50] },
  historyRow: { padding: spacing.md, borderRadius: radius.medium, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  historyActive: { borderColor: zappy[300], backgroundColor: zappy[50] },
});
