import { useState } from 'react';
import { useAdminSupportTicketsQuery, useAdminReplyTicketMutation, useAdminAiSupportConversationQuery, useAdminAiSupportTakeoverMutation, useAdminAiSupportReleaseMutation } from '@shared/services/api';
import { SectionHeader, Card, PageLoader, Pagination, StatusBadge, Th, Td } from '../../ui/kit';
import AiUsage from './AiUsage';
import { MessageSquare, Send, Loader2, ChevronDown, ChevronUp, Sparkles } from 'lucide-react';

const PRIORITIES = { urgent: 'bg-red-100 text-red-700', high: 'bg-orange-100 text-orange-700', normal: 'bg-slate-100 text-slate-600', low: 'bg-green-100 text-green-700' };

const KIND = { user: ['Customer', 'bg-sky-50 text-sky-700'], worker: ['Pro', 'bg-zappy-50 text-zappy-700'], shop: ['Partner', 'bg-emerald-50 text-emerald-700'], event_partner: ['Event partner', 'bg-amber-50 text-amber-800'] };
const TOPIC = { feature_request: 'Feature request', complaint: 'Complaint', app_bug: 'App problem', payment: 'Payment', account: 'Account', order: 'Booking', kyc: 'Verification', other: 'Other' };
const FROM = { admin: 'ZappyOne', user: 'Customer', worker: 'Pro', shop: 'Partner', event_partner: 'Event partner' };

function PriorityBadge({ p }) {
  return <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full capitalize ${PRIORITIES[p] || PRIORITIES.normal}`}>{p}</span>;
}

const CLOSED_TICKET = ['resolved', 'closed'];

/**
 * The ZappyOne Assistant (AI) conversations behind a ticket. Loaded only when opened, through the
 * ticket (the server never serves a conversation by its own id), and each read is audited.
 * "Take over" stops the AI replying: the person's messages then arrive in this ticket. "Hand back"
 * lets the AI answer again. The state shown after either comes from the server's answer, so the
 * transcript is not re-read (each read is an audit entry).
 */
function AssistantTranscript({ ticketId, ticketStatus }) {
  const [show, setShow] = useState(false);
  const { data, isFetching, isError } = useAdminAiSupportConversationQuery(ticketId, { skip: !show });
  const [takeover, takeoverState] = useAdminAiSupportTakeoverMutation();
  const [release, releaseState] = useAdminAiSupportReleaseMutation();
  const [states, setStates] = useState({});
  const [actionError, setActionError] = useState(null);
  const conversations = data?.conversations || [];
  const stateOf = (c) => states[c._id] || c.handoff?.state || 'none';
  // 'handing_back': the hand-back is still copying the team's last replies into the chat; it stays with the team until done.
  const anyHuman = conversations.some(({ conversation }) => ['human_active', 'handing_back'].includes(stateOf(conversation)));
  const busy = takeoverState.isLoading || releaseState.isLoading;
  async function act(fn) {
    setActionError(null);
    try {
      const out = await fn(ticketId).unwrap();
      setStates((s) => ({ ...s, ...Object.fromEntries((out.conversations || []).map((c) => [c.id, c.state])) }));
    } catch (e) {
      setActionError(e?.data?.error || 'That did not work. Try again.');
    }
  }
  return (
    <div className="bg-violet-50/60 rounded-lg border border-violet-100 p-3">
      <button type="button" onClick={() => setShow((v) => !v)} aria-expanded={show} className="flex items-center gap-1.5 text-xs font-bold text-violet-700">
        <Sparkles size={12} /> {show ? 'Hide' : 'Show'} the AI assistant conversation
      </button>
      {show && (
        <div className="mt-2 space-y-3">
          {isFetching && <p className="text-xs text-slate-400">Loading…</p>}
          {isError && <p className="text-xs text-red-600">Could not load the conversation.</p>}
          {!isFetching && !isError && conversations.length === 0 && <p className="text-xs text-slate-500">No assistant conversation is linked to this ticket.</p>}
          {conversations.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${anyHuman ? 'bg-amber-100 text-amber-800' : 'bg-violet-100 text-violet-700'}`}>
                {anyHuman ? 'A team member is answering · AI paused' : 'AI is answering'}
              </span>
              {anyHuman
                ? <button type="button" disabled={busy} onClick={() => act(release)} className="text-xs font-bold text-violet-700 underline disabled:opacity-50">Hand back to the assistant</button>
                : <button type="button" disabled={busy || CLOSED_TICKET.includes(ticketStatus)} onClick={() => act(takeover)} title={CLOSED_TICKET.includes(ticketStatus) ? 'Reopen the ticket first' : 'The AI stops replying; their messages arrive in this ticket'} className="text-xs font-bold text-violet-700 underline disabled:opacity-50">Take over the chat</button>}
              {actionError && <span className="text-xs text-red-600">{actionError}</span>}
            </div>
          )}
          {conversations.map(({ conversation, messages }) => (
            <div key={conversation._id} className="space-y-1.5">
              {conversations.length > 1 && <p className="text-[10px] font-bold uppercase text-violet-700">{conversation.title || 'Conversation'} · {new Date(conversation.createdAt).toLocaleDateString('en-IN')}</p>}
              {messages.length === 0 && <p className="text-xs text-slate-500">This conversation has no messages.</p>}
              {/* Long conversations scroll inside the row instead of stretching the table. */}
              <div className="max-h-96 overflow-y-auto space-y-1.5 pr-1">
                {messages.map((m) => (
                  <div key={m._id} className={`rounded-md px-2.5 py-1.5 text-xs ${m.role === 'user' ? 'bg-white border border-slate-100 mr-8' : m.role === 'team' ? 'bg-emerald-50 border border-emerald-100 ml-8' : 'bg-violet-100/60 ml-8'}`}>
                    <p className="text-[10px] font-bold uppercase text-slate-500">
                      {m.role === 'user' ? (FROM[conversation.owner?.kind] || 'Customer') : m.role === 'team' ? 'ZappyOne team (reply copied from the ticket)' : 'Assistant (AI)'}
                      {m.toolsUsed?.length ? ` · looked up ${m.toolsUsed.join(', ')}` : ''}
                      {m.kind === 'unavailable' ? ' · could not answer' : ''}
                    </p>
                    <p className="text-slate-700 whitespace-pre-line break-words">{m.text}</p>
                    <p className="text-[10px] text-slate-400">{new Date(m.createdAt).toLocaleString('en-IN')}</p>
                  </div>
                ))}
              </div>
            </div>
          ))}
          <p className="text-[10px] text-slate-400">Sensitive numbers (Aadhaar, cards, bank, phone, OTPs) were removed before saving.</p>
        </div>
      )}
    </div>
  );
}

function TicketRow({ ticket }) {
  const [open, setOpen]   = useState(false);
  const [text, setText]   = useState('');
  const [status, setStatus] = useState('');
  const [reply, { isLoading }] = useAdminReplyTicketMutation();

  async function submit(e) {
    e.preventDefault();
    if (!text.trim()) return;
    await reply({ id: ticket._id, text: text.trim(), status: status || undefined });
    setText('');
    setStatus('');
  }

  return (
    <>
      <tr
        className="hover:bg-slate-50 cursor-pointer transition"
        onClick={() => setOpen(o => !o)}
      >
        <Td>
          <p className="max-w-[160px] truncate text-sm font-semibold text-slate-800">{ticket.raiser?.name || 'Unknown'}</p>
          <span className={`mt-0.5 inline-block rounded-full px-2 py-0.5 text-[10px] font-bold ${(KIND[ticket.raisedBy?.kind] || KIND.user)[1]}`}>{(KIND[ticket.raisedBy?.kind] || KIND.user)[0]}</span>
        </Td>
        <Td>
          <p className="font-semibold text-slate-800 text-sm truncate max-w-[200px]">{ticket.subject}</p>
          <p className={`text-xs ${['feature_request', 'complaint'].includes(ticket.category) ? 'font-bold text-zappy-700' : 'text-slate-400'}`}>{TOPIC[ticket.category] || ticket.category}</p>
          {ticket.source === 'ai_assistant' && <span className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-violet-50 px-2 py-0.5 text-[10px] font-bold text-violet-700"><Sparkles size={10} /> Via AI assistant</span>}
        </Td>
        <Td><StatusBadge status={ticket.status} /></Td>
        <Td><PriorityBadge p={ticket.priority} /></Td>
        <Td muted>{ticket.messages?.length || 0} msgs</Td>
        <Td muted>{new Date(ticket.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</Td>
        <Td right>
          {open ? <ChevronUp size={14} className="text-slate-400" /> : <ChevronDown size={14} className="text-slate-400" />}
        </Td>
      </tr>
      {open && (
        <tr>
          <td colSpan={7} className="bg-slate-50 border-b border-slate-100">
            <div className="px-5 py-4 space-y-3">
              {/* Original message */}
              <div className="bg-white rounded-lg border border-slate-100 p-3">
                <p className="text-xs font-bold text-slate-500 mb-1">What they wrote{ticket.raiser?.phone ? ` · ${ticket.raiser.phone}` : ''}</p>
                <p className="text-sm text-slate-700 whitespace-pre-line">{ticket.description}</p>
              </div>
              {ticket.source === 'ai_assistant' && <AssistantTranscript ticketId={ticket._id} ticketStatus={ticket.status} />}
              {/* Thread */}
              {ticket.messages?.length > 0 && (
                <div className="space-y-2">
                  {ticket.messages.map((m, i) => (
                    <div key={i} className={`rounded-lg p-3 text-sm ${m.from === 'admin' ? 'bg-blue-50 border border-blue-100 ml-8' : 'bg-white border border-slate-100 mr-8'}`}>
                      <p className={`text-[10px] font-bold uppercase mb-1 ${m.from === 'admin' ? 'text-blue-600' : 'text-slate-500'}`}>{FROM[m.from] || m.from}</p>
                      <p className="text-slate-700 whitespace-pre-line">{m.text}</p>
                      <p className="text-[10px] text-slate-400 mt-1">{new Date(m.at).toLocaleString('en-IN')}</p>
                    </div>
                  ))}
                </div>
              )}
              {/* Reply form */}
              {!['resolved', 'closed'].includes(ticket.status) && (
                <form onSubmit={submit} className="flex gap-2 pt-1">
                  <textarea
                    value={text}
                    onChange={e => setText(e.target.value)}
                    rows={2}
                    placeholder="Type a reply..."
                    className="flex-1 border border-slate-200 rounded-lg px-3 py-2 text-sm resize-none outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <div className="flex flex-col gap-1.5">
                    <select
                      value={status}
                      onChange={e => setStatus(e.target.value)}
                      className="text-xs border border-slate-200 rounded-lg px-2 py-1.5 bg-white text-slate-700 outline-none"
                    >
                      <option value="">Keep status</option>
                      <option value="in_progress">In Progress</option>
                      <option value="waiting_user">Waiting User</option>
                      <option value="resolved">Resolved</option>
                      <option value="closed">Closed</option>
                    </select>
                    <button
                      type="submit"
                      disabled={isLoading || !text.trim()}
                      className="flex items-center gap-1.5 bg-blue-600 text-white text-xs font-semibold px-3 py-1.5 rounded-lg hover:bg-blue-700 disabled:opacity-50 transition"
                    >
                      {isLoading ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                      Send
                    </button>
                  </div>
                </form>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

const STATUS_FILTERS = ['', 'open', 'in_progress', 'waiting_user', 'resolved', 'closed'];

export default function Support() {
  const [page, setPage]         = useState(1);
  const [status, setStatus]     = useState('');
  const [priority, setPriority] = useState('');
  const [kind, setKind]         = useState('');
  const [category, setCategory] = useState('');

  // Refreshed often, so a conversation reads like a chat.
  const { data, isLoading } = useAdminSupportTicketsQuery({ status, priority, kind, category, page }, { skipPollingIfUnfocused: true, pollingInterval: 30000 });

  if (isLoading) return <PageLoader />;

  const tickets = data?.tickets || [];

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Support and feedback"
        subtitle={`${data?.total || 0} conversations from customers and partners: complaints, feature requests and help. Open one to reply; they get a push.`}
      />

      <AiUsage />

      {/* Filters */}
      <div className="flex flex-wrap gap-2">
        <select value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}
          className="text-xs border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-700 outline-none focus:ring-2 focus:ring-blue-500">
          <option value="">All statuses</option>
          {STATUS_FILTERS.filter(Boolean).map(s => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
        </select>
        <select value={priority} onChange={e => { setPriority(e.target.value); setPage(1); }}
          className="text-xs border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-700 outline-none focus:ring-2 focus:ring-blue-500">
          <option value="">All priorities</option>
          {['urgent', 'high', 'normal', 'low'].map(p => <option key={p} value={p}>{p}</option>)}
        </select>
        <select value={kind} onChange={e => { setKind(e.target.value); setPage(1); }}
          className="text-xs border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-700 outline-none focus:ring-2 focus:ring-blue-500">
          <option value="">Everyone</option>
          {Object.entries(KIND).map(([k, [l]]) => <option key={k} value={k}>{l}s</option>)}
        </select>
        <select value={category} onChange={e => { setCategory(e.target.value); setPage(1); }}
          className="text-xs border border-slate-200 rounded-lg px-3 py-1.5 bg-white text-slate-700 outline-none focus:ring-2 focus:ring-blue-500">
          <option value="">All topics</option>
          {Object.entries(TOPIC).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
      </div>

      {tickets.length === 0 ? (
        <Card className="p-12 text-center">
          <MessageSquare size={28} className="text-slate-300 mx-auto mb-3" />
          <p className="text-slate-400 text-sm font-medium">No tickets found</p>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <div className="overflow-x-auto">
            <table className="min-w-full">
              <thead>
                <tr>
                  <Th>From</Th>
                  <Th>Subject</Th>
                  <Th>Status</Th>
                  <Th>Priority</Th>
                  <Th>Messages</Th>
                  <Th>Created</Th>
                  <Th right> </Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {tickets.map(t => <TicketRow key={t._id} ticket={t} />)}
              </tbody>
            </table>
          </div>
          {data?.totalPages > 1 && (
            <div className="px-4 py-3 border-t border-slate-100">
              <Pagination page={page} totalPages={data.totalPages} onChange={setPage} />
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
