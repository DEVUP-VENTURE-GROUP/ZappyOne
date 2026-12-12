import { BookOpen, CheckCircle2, Headphones, RotateCcw, Sparkles } from 'lucide-react';

/**
 * One row of the website chat: the person's message, a pending send, a notice, a team reply, a ticket
 * card or an AI answer. A team reply is a person at ZappyOne and is never labelled as the AI.
 */

const time = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
const REDACTED = 'Sensitive details were removed before saving';

function PendingRow({ m, onRetrySend }) {
  return (
    <div className="flex justify-end">
      <button type="button" disabled={!m.failed} onClick={() => onRetrySend(m.text, m.clientMessageId)}
        className={`max-w-[85%] text-left rounded-2xl px-3.5 py-2.5 text-sm text-white ${m.failed ? 'bg-red-600' : 'bg-slate-900'}`}
        aria-label={m.failed ? 'Not sent. Click to try again' : undefined}>
        <p className="whitespace-pre-wrap">{m.text}</p>
        <p className="text-[11px] text-white/70">{m.failed ? 'Not sent · click to retry' : 'Sending…'}</p>
      </button>
    </div>
  );
}

function UserRow({ m }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[85%] rounded-2xl bg-slate-900 px-3.5 py-2.5 text-sm text-white">
        <p className="whitespace-pre-wrap">{m.text}</p>
        {m.redacted ? <p className="text-[11px] text-white/70">{REDACTED}</p> : null}
        <p className="text-[11px] text-white/55">{time(m.createdAt)}</p>
      </div>
    </div>
  );
}

function TeamRow({ m }) {
  return (
    <div className="max-w-[85%] rounded-2xl bg-slate-100 border-l-4 border-green-600 px-3.5 py-2.5 text-sm" aria-label="Reply from the ZappyOne team">
      <p className="text-[11px] font-black text-green-700 flex items-center gap-1"><Headphones size={11} /> ZAPPYONE TEAM</p>
      <p className="whitespace-pre-wrap text-slate-900">{m.text}</p>
      {m.redacted ? <p className="text-[11px] text-slate-400">{REDACTED}</p> : null}
      <p className="text-[11px] text-slate-400">{time(m.createdAt)}</p>
    </div>
  );
}

function TicketRow({ m, onOpenTicket }) {
  return (
    <div className="flex items-start gap-2 rounded-xl bg-green-50 p-3">
      <CheckCircle2 size={16} className="text-green-600 mt-0.5" />
      <div className="flex-1 min-w-0">
        <p className="text-xs font-bold text-green-700">Ticket {m.ticket.reference}</p>
        <p className="text-xs text-green-700">{m.text}</p>
        <p className="text-[11px] text-slate-400">{time(m.createdAt)}</p>
      </div>
      <button type="button" onClick={() => onOpenTicket(m.ticket.id)} className="text-xs font-bold text-green-700 ring-1 ring-green-200 rounded-lg px-2.5 py-1">Open</button>
    </div>
  );
}

function AssistantRow({ m, busy, onTryAgain, ticketButton }) {
  const failed = m.kind === 'unavailable';
  const offersTicket = failed || m.kind === 'escalation_offer';
  return (
    <div className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-sm space-y-1 ${failed ? 'bg-red-50' : 'bg-slate-100'}`}>
      <p className={`text-[11px] font-black flex items-center gap-1 ${failed ? 'text-red-600' : 'text-slate-500'}`}><Sparkles size={11} /> ZAPPYONE ASSISTANT · AI</p>
      <p className="whitespace-pre-wrap text-slate-900">{m.text}</p>
      {m.sources?.length ? <p className="text-[11px] text-slate-400 flex items-center gap-1"><BookOpen size={10} /> From: {m.sources.map((s) => s.title).join(' · ')}</p> : null}
      <p className="text-[11px] text-slate-400">{time(m.createdAt)}</p>
      <div className="flex flex-wrap gap-2">
        {failed && m.retryable ? (
          <button type="button" onClick={() => onTryAgain(m)} disabled={busy} className="inline-flex items-center gap-1 text-xs font-bold text-slate-700 ring-1 ring-slate-200 rounded-xl px-3 py-1.5">
            <RotateCcw size={12} /> Try again
          </button>
        ) : null}
        {offersTicket ? ticketButton : null}
      </div>
    </div>
  );
}

/** Which row a message is. */
function rowOf(m) {
  if (!m._id) return 'pending';
  if (m.role === 'user') return 'user';
  if (m.kind === 'notice') return 'notice';
  if (m.role === 'team') return 'team';
  if (m.kind === 'ticket' && m.ticket) return 'ticket';
  return 'assistant';
}

export default function MessageRow(props) {
  const { m } = props;
  switch (rowOf(m)) {
    case 'pending': return <PendingRow m={m} onRetrySend={props.onRetrySend} />;
    case 'user': return <UserRow m={m} />;
    case 'notice': return <p className="text-center text-xs text-slate-500 px-6">{m.text}</p>;
    case 'team': return <TeamRow m={m} />;
    case 'ticket': return <TicketRow m={m} onOpenTicket={props.onOpenTicket} />;
    default: return <AssistantRow m={m} busy={props.busy} onTryAgain={props.onTryAgain} ticketButton={props.ticketButton} />;
  }
}
