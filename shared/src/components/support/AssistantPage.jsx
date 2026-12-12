import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ticketOpen as isTicketOpen } from '../../support/assistantChat';
import { useAssistantChat } from './assistant/useAssistantChat';
import MessageRow from './assistant/MessageRow';
import {
  AssistantHeader, ChatNotices, ChatState, Composer, ConversationList, Disclosure, EarlierButton, TicketButton, TicketStrip, Writing,
} from './assistant/AssistantParts';

/**
 * The ZappyOne Assistant on the websites: the customer site (/support/assistant) and ServicePro
 * (/partner|/shop|/worker/support/assistant). The same server API and the same chat rules as the
 * phone apps (support/assistantChat.js); who is asking comes only from the signed-in token, so a
 * customer's conversations can never appear in a ServicePro account or the other way round.
 *
 * Nothing here calls a model: the server decides. While the assistant is switched off (/status
 * enabled: false) the composer is closed and "Raise a ticket" stays available, EXCEPT in a chat the
 * ZappyOne team has taken over: messages to the team never need the AI, so it stays open there
 * (the server routes them to the ticket and checks the takeover itself on every send).
 */
export default function AssistantPage({ backTo = '/support', ticketsPath = '/support' }) {
  const nav = useNavigate();
  const { status, statusFailed, enabled, writable, conversations, listLoading, chat, feed, actions, loadingConversation, loadFailed } = useAssistantChat();
  const [showHistory, setShowHistory] = useState(false);
  const endRef = useRef(null);
  const { rows } = feed;
  const lastRow = rows[rows.length - 1];
  const lastKey = lastRow ? (lastRow._id || lastRow.clientMessageId) : '';
  useEffect(() => {
    if (actions.prepending.current) { actions.prepending.current = false; return; } // loading earlier pages keeps the place
    endRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
  }, [lastKey, actions.busy, actions.prepending]);

  const openTicket = (id) => nav(`${ticketsPath}?ticket=${id}`);
  const open = (id) => { chat.open(id); setShowHistory(false); actions.setBlocked(null); };
  const ticketButton = isTicketOpen(feed.conversation) ? null : <TicketButton busy={actions.escalating} onClick={actions.raiseTicket} />;
  const unavailable = (statusFailed || (status && !enabled)) && !actions.blocked && !feed.humanActive;
  const suggestions = !rows.length && enabled && !feed.humanActive ? status?.suggestions || [] : [];

  return (
    <div className="min-h-screen bg-[#F9FAFB] flex flex-col">
      <AssistantHeader onBack={() => nav(backTo)} showHistory={showHistory} onToggleHistory={() => setShowHistory((s) => !s)} onNew={() => open(null)} />
      <div className="w-full max-w-5xl mx-auto flex-1 md:grid md:grid-cols-[240px_1fr] md:gap-4 md:px-4 md:pt-4">
        <ConversationList show={showHistory} onClose={() => setShowHistory(false)} conversations={conversations} loading={listLoading} currentId={chat.conversationId} onPick={open} />
        <main className="flex flex-col min-h-[calc(100vh-56px)] md:min-h-[calc(100vh-72px)] bg-white md:rounded-2xl ring-1 ring-slate-100">
          <TicketStrip ticket={feed.conversation?.ticket} onOpen={openTicket} />
          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3" aria-live="polite">
            <Disclosure text={status?.disclosure} unavailable={Boolean(unavailable)} ticketButton={ticketButton} />
            <EarlierButton show={Boolean(feed.olderCursor)} loading={actions.loadingEarlier} onClick={actions.showEarlier} />
            <ChatState loading={loadingConversation} failed={loadFailed} onRetry={feed.query.refetch} empty={!rows.length}>
              {rows.map((m) => (
                <MessageRow key={m._id || m.clientMessageId} m={m} busy={actions.busy} onRetrySend={actions.send} onTryAgain={actions.tryAgain}
                  onOpenTicket={openTicket} ticketButton={ticketButton} />
              ))}
            </ChatState>
            <Writing show={actions.busy || feed.stillAnswering} />
            <div ref={endRef} />
          </div>
          <ChatNotices teamAnswering={feed.humanActive} blocked={actions.blocked} ticketButton={ticketButton} suggestions={suggestions} onSuggest={actions.send} />
          <Composer text={actions.text} onText={actions.setText} onSubmit={actions.submit} busy={actions.busy} enabled={writable} team={feed.humanActive} />
        </main>
      </div>
    </div>
  );
}
