import { useState } from 'react';
import { useAdminAiSupportUsageQuery } from '@shared/services/api';
import { Card, ErrorState, Spinner, Th, Td } from '../../ui/kit';
import { ChevronDown, ChevronUp, Gauge } from 'lucide-react';

const num = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-IN'));
// Costs are estimates from the configured per-model prices (AI_SUPPORT_PRICING); unpriced requests have none.
const money = (v, cur) => (v === null || v === undefined ? '—' : `${cur} ${Number(v).toFixed(v < 1 ? 4 : 2)}`);
const pct = (s) => (s === null || s === undefined ? '—' : `${Math.round(s * 100)}%`);

/**
 * The assistant's token use and estimated cost, per UTC day and month, and today's platform-wide
 * budget. Loaded only when opened. Counts only: no conversation text is ever returned.
 */
export default function AiUsage() {
  const [open, setOpen] = useState(false);
  const { data, isFetching, isError, refetch } = useAdminAiSupportUsageQuery(31, { skip: !open });
  const cur = data?.currency || 'USD';
  const today = data?.budget?.today;
  const cfg = data?.budget?.configured;

  return (
    <Card className="p-4">
      <button type="button" onClick={() => setOpen((o) => !o)} className="w-full flex items-center gap-2 text-left">
        <Gauge size={16} className="text-violet-600" />
        <span className="text-sm font-semibold text-slate-800 flex-1">AI assistant usage and budget</span>
        {open ? <ChevronUp size={16} className="text-slate-400" /> : <ChevronDown size={16} className="text-slate-400" />}
      </button>
      {open ? (
        <div className="mt-3 space-y-3">
          {isFetching && !data ? <Spinner /> : null}
          {isError ? <ErrorState message="Could not load AI usage." onRetry={refetch} /> : null}
          {data ? (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
                <div className="rounded-lg bg-slate-50 p-2">
                  <p className="text-slate-500">Today (UTC {today?.day || '—'})</p>
                  <p className="font-bold text-slate-800">{num(today?.usedTokens)} tokens used · {num(today?.heldTokens)} held</p>
                </div>
                <div className="rounded-lg bg-slate-50 p-2">
                  <p className="text-slate-500">Daily limit</p>
                  <p className="font-bold text-slate-800">
                    {today?.limits?.tokens ? `${num(today.limits.tokens)} tokens` : 'no token limit'}
                    {today?.limits?.cost ? ` · ${money(today.limits.cost, cur)}` : ''}
                  </p>
                </div>
                <div className="rounded-lg bg-slate-50 p-2">
                  <p className="text-slate-500">Used of the limit</p>
                  <p className={`font-bold ${today?.share >= 1 ? 'text-red-700' : today?.share >= (today?.limits?.warnPct || 80) / 100 ? 'text-amber-700' : 'text-slate-800'}`}>{pct(today?.share)}</p>
                </div>
                <div className="rounded-lg bg-slate-50 p-2">
                  <p className="text-slate-500">Refused today · lost holds</p>
                  <p className="font-bold text-slate-800">{num(today?.refused)} · {num(today?.expiredHolds)}</p>
                </div>
              </div>
              {data.budget?.error ? <p className="text-xs text-red-700">Today's budget cannot be read ({data.budget.error}). The assistant is not answering while it cannot.</p> : null}
              {cfg && !cfg.ok ? <p className="text-xs text-red-700">The budget cannot be enforced as configured ({cfg.reason}). The assistant is not answering.</p> : null}
              {data.pricing?.error ? <p className="text-xs text-red-700">Prices could not be read: {data.pricing.error}.</p> : null}
              <p className="text-[11px] text-slate-500">
                Costs are estimates from configured prices ({data.pricing?.priced?.length || 0} of {data.pricing?.models?.length || 0} models priced).
                Requests with no reported usage are counted at the per-call estimate. Provider-reported cost, when sent, is shown for comparison.
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead><tr><Th>Month</Th><Th right>Requests</Th><Th right>Failed</Th><Th right>Tokens charged</Th><Th right>Est. cost</Th><Th right>Provider cost</Th></tr></thead>
                  <tbody>
                    {data.months.map((m) => (
                      <tr key={m.month}><Td>{m.month}</Td><Td right>{num(m.requests)}</Td><Td right>{num(m.failed)}</Td><Td right>{num(m.chargedTokens)}</Td><Td right>{money(m.cost, cur)}</Td><Td right>{m.providerCost ? money(m.providerCost, cur) : '—'}</Td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="overflow-x-auto max-h-64 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead><tr><Th>Day (UTC)</Th><Th right>Requests</Th><Th right>Answered</Th><Th right>Input</Th><Th right>Output</Th><Th right>Charged</Th><Th right>Estimated</Th><Th right>Unpriced</Th><Th right>Est. cost</Th></tr></thead>
                  <tbody>
                    {data.days.length ? data.days.map((d) => (
                      <tr key={d.day}>
                        <Td>{d.day}</Td><Td right>{num(d.requests)}</Td><Td right>{num(d.answered)}</Td><Td right>{num(d.promptTokens)}</Td><Td right>{num(d.completionTokens)}</Td>
                        <Td right>{num(d.chargedTokens)}</Td><Td right>{num(d.estimated)}</Td><Td right>{num(d.unpriced)}</Td><Td right>{money(d.cost, cur)}</Td>
                      </tr>
                    )) : <tr><Td>No AI requests in the last 31 days.</Td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
