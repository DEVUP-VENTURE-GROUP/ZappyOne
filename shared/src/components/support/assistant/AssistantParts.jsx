import { AlertCircle, ChevronLeft, Headphones, History, Loader2, Plus, Send, ShieldCheck, Sparkles, Ticket, X } from 'lucide-react';

/** The pieces of the website assistant page; state lives in useAssistantChat.js. */

const day = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
const TICKET_STATUS = { open: 'Open', in_progress: 'In progress', waiting_user: 'Awaiting you', resolved: 'Resolved', closed: 'Closed' };
const DISCLOSURE = 'I\'m the ZappyOne Assistant, an AI. I can explain how ZappyOne works, check your own bookings and raise a ticket with the team.';

export function TicketButton({ busy, onClick }) {
  return (
    <button type="button" onClick={onClick} disabled={busy}
      className="inline-flex items-center gap-1.5 text-xs font-bold text-white bg-zappy-600 hover:bg-zappy-500 disabled:opacity-60 px-3 py-1.5 rounded-xl transition">
      {busy ? <Loader2 size={12} className="animate-spin" /> : <Ticket size={12} />} Raise a ticket
    </button>
  );
}

export function AssistantHeader({ onBack, showHistory, onToggleHistory, onNew }) {
  return (
    <header className="sticky top-0 z-20" style={{ background: 'rgba(15,23,42,0.97)' }}>
      <div className="w-full max-w-5xl mx-auto px-4 h-14 flex items-center gap-3">
        <button type="button" onClick={onBack} aria-label="Back" className="w-8 h-8 rounded-xl bg-white/10 flex items-center justify-center">
          <ChevronLeft size={16} className="text-white" />
        </button>
        <div className="flex-1 min-w-0">
          <h1 className="font-black text-white flex items-center gap-2 text-sm sm:text-base"><Sparkles size={15} className="text-zappy-400" /> ZappyOne Assistant</h1>
          <p className="text-[11px] text-slate-400 truncate">AI help · a person when you need one</p>
        </div>
        <button type="button" onClick={onToggleHistory} aria-label="Past conversations" aria-expanded={showHistory}
          className="md:hidden w-8 h-8 rounded-xl bg-white/10 flex items-center justify-center"><History size={15} className="text-white" /></button>
        <button type="button" onClick={onNew} className="flex items-center gap-1.5 text-xs font-bold text-white bg-white/15 px-3 py-1.5 rounded-full hover:bg-white/25 transition">
          <Plus size={13} /> <span className="hidden sm:inline">New conversation</span><span className="sm:hidden">New</span>
        </button>
      </div>
    </header>
  );
}

function ConversationItem({ c, current, onPick }) {
  const team = c.handoff?.team || c.handoff?.state === 'human_active' ? ' · Team answering' : '';
  const ticket = c.ticket ? ` · Ticket ${c.ticket.reference}` : '';
  return (
    <li>
      <button type="button" onClick={() => onPick(c._id)} aria-current={current ? 'true' : undefined}
        className={`w-full text-left rounded-xl px-3 py-2 transition ${current ? 'bg-zappy-50 ring-1 ring-zappy-200' : 'hover:bg-slate-50'}`}>
        <p className="text-sm font-bold text-slate-900 truncate">{c.title}</p>
        <p className="text-[11px] text-slate-400">{day(c.lastMessageAt)}{ticket}{team}</p>
      </button>
    </li>
  );
}

function ConversationItems({ conversations, loading, currentId, onPick }) {
  if (loading) return <Loader2 size={16} className="animate-spin text-slate-400" />;
  if (!conversations.length) return <p className="text-xs text-slate-400">No conversations yet.</p>;
  return (
    <ul className="space-y-1.5">
      {conversations.map((c) => <ConversationItem key={c._id} c={c} current={c._id === currentId} onPick={onPick} />)}
    </ul>
  );
}

/** Past conversations: always beside the chat on wider screens, a toggled panel on phones. */
export function ConversationList({ show, onClose, ...items }) {
  return (
    <aside className={`${show ? 'block' : 'hidden'} md:block bg-white md:rounded-2xl ring-1 ring-slate-100 p-3 md:self-start md:sticky md:top-[72px]`} aria-label="Past conversations">
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Conversations</p>
        <button type="button" onClick={onClose} aria-label="Close" className="md:hidden text-slate-400"><X size={14} /></button>
      </div>
      <ConversationItems {...items} />
    </aside>
  );
}

export function TicketStrip({ ticket, onOpen }) {
  if (!ticket) return null;
  return (
    <button type="button" onClick={() => onOpen(ticket.id)} className="mx-4 mt-3 flex items-center gap-2 text-left text-xs font-bold text-zappy-700 bg-zappy-50 rounded-xl px-3 py-2">
      <Ticket size={13} /> <span className="flex-1">With the ZappyOne team · {ticket.reference} · {TICKET_STATUS[ticket.status] || ticket.status}</span> Open →
    </button>
  );
}

/** Always shown: the person is told they are talking to an AI, and when it is unavailable, that a ticket still works. */
export function Disclosure({ text, unavailable, ticketButton }) {
  return (
    <div className="rounded-2xl bg-zappy-50 p-3 space-y-1.5">
      <p className="text-[11px] font-black text-zappy-700 flex items-center gap-1.5"><ShieldCheck size={13} /> YOU ARE CHATTING WITH AN AI</p>
      <p className="text-xs text-slate-600">{text || DISCLOSURE}</p>
      {unavailable ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <p className="text-xs font-bold text-amber-700 flex items-center gap-1.5 flex-1"><AlertCircle size={12} /> The assistant is not available right now. You can still raise a ticket.</p>
          {ticketButton}
        </div>
      ) : null}
    </div>
  );
}

export function EarlierButton({ show, loading, onClick }) {
  if (!show) return null;
  return (
    <div className="flex justify-center">
      <button type="button" onClick={onClick} disabled={loading} className="text-xs font-bold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-full px-3 py-1.5">
        {loading ? 'Loading…' : 'Load earlier messages'}
      </button>
    </div>
  );
}

/** The loading, failed and empty states; otherwise the rows. */
export function ChatState({ loading, failed, onRetry, empty, children }) {
  if (loading) return <div className="flex justify-center py-12"><Loader2 size={22} className="animate-spin text-slate-400" /></div>;
  if (failed) {
    return (
      <div className="text-center py-12 space-y-2">
        <p className="font-bold text-slate-900">Could not open this conversation</p>
        <p className="text-sm text-slate-500">Check your connection and try again.</p>
        <button type="button" onClick={onRetry} className="btn-primary text-sm">Try again</button>
      </div>
    );
  }
  if (empty) {
    return (
      <div className="text-center py-10">
        <p className="font-bold text-slate-900">How can I help?</p>
        <p className="text-sm text-slate-500 mt-1">Ask about a booking, a payment or your account.</p>
      </div>
    );
  }
  return children;
}

export function Writing({ show }) {
  if (!show) return null;
  return (
    <div className="inline-flex items-center gap-2 bg-slate-100 rounded-2xl px-3 py-2 text-xs text-slate-500" aria-label="The assistant is writing">
      <Loader2 size={12} className="animate-spin" /> The assistant is writing…
    </div>
  );
}

/** Below the chat: who is answering, a refusal that needs a ticket, or suggestions for a first question. */
export function ChatNotices({ teamAnswering, blocked, ticketButton, suggestions, onSuggest }) {
  if (blocked) {
    return (
      <div className="mx-4 mb-2 flex flex-wrap items-center gap-2 rounded-xl bg-amber-50 px-3 py-2" role="alert">
        <AlertCircle size={14} className="text-amber-700" />
        <p className="flex-1 text-xs font-bold text-amber-700">{blocked}</p>
        {ticketButton}
      </div>
    );
  }
  return (
    <>
      {teamAnswering ? (
        <div className="mx-4 mb-2 flex items-center gap-2 rounded-xl bg-green-50 px-3 py-2 text-xs font-bold text-green-700" role="status">
          <Headphones size={14} /> A ZappyOne team member is answering. The assistant will not reply until they hand back.
        </div>
      ) : null}
      {suggestions.length ? (
        <div className="px-4 pb-2 flex gap-2 overflow-x-auto">
          {suggestions.map((s) => (
            <button type="button" key={s} onClick={() => onSuggest(s)} className="shrink-0 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-full px-3 py-1.5">{s}</button>
          ))}
        </div>
      ) : null}
    </>
  );
}

const PLACEHOLDER = {
  team: 'Write to the ZappyOne team…',
  assistant: 'Ask about a booking, payment or your account…',
  closed: 'The assistant is not available. Raise a ticket instead.',
};

/**
 * The message box. Open while the assistant is on, and always while the ZappyOne team has the chat (that
 * never needs the AI); closed otherwise. Enter sends, Shift+Enter is a new line.
 */
export function Composer({ text, onText, onSubmit, busy, enabled, team = false }) {
  const mode = team ? 'team' : enabled ? 'assistant' : 'closed';
  return (
    <form onSubmit={onSubmit} className="sticky bottom-0 flex items-end gap-2 border-t border-slate-100 bg-white px-4 py-3 md:rounded-b-2xl">
      <textarea value={text} onChange={(e) => onText(e.target.value)} rows={1} maxLength={1000} disabled={!enabled}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) onSubmit(e); }}
        placeholder={PLACEHOLDER[mode]}
        aria-label={team ? 'Message the ZappyOne team' : 'Message the assistant'}
        className="flex-1 resize-none max-h-32 min-h-[44px] rounded-xl border border-slate-200 px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-zappy-500 disabled:bg-slate-50" />
      <button type="submit" disabled={busy || !text.trim() || !enabled} aria-label="Send"
        className="w-11 h-11 rounded-xl bg-slate-900 text-white flex items-center justify-center disabled:opacity-40">
        {busy ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
      </button>
    </form>
  );
}
