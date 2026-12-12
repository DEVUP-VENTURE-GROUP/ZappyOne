import { useAdminAiSupportUsageQuery } from '@shared/services/api';
import { ErrorState, Spinner, Th, Td } from '../../../ui/kit';
import { num, money, providerMoney, limitText, usedText, budgetState, shareText, notices, TONE } from './format';

/**
 * The body of the "AI assistant usage and budget" panel: its own chunk, downloaded only when the panel is opened
 * (AiUsage.jsx). Counts only: no conversation text is ever returned by the server.
 */
export default function AiUsagePanel() {
  const { data, isFetching, isError, refetch } = useAdminAiSupportUsageQuery(31);
  if (isFetching && !data) return <Spinner />;
  if (isError && !data) return <ErrorState message="Could not load AI usage." onRetry={refetch} />;
  if (!data) return null;
  return (
    <div className="space-y-3">
      <BudgetTiles data={data} />
      <Notices data={data} />
      <CostNote data={data} />
      <MonthTable data={data} />
      <DayTable data={data} />
    </div>
  );
}

function Tile({ label, children, tone = 'slate' }) {
  return (
    <div className="rounded-lg bg-slate-50 p-2">
      <p className="text-slate-500">{label}</p>
      <p className={`font-bold ${TONE[tone]}`}>{children}</p>
    </div>
  );
}

function BudgetTiles({ data }) {
  const today = data.budget?.today || null;
  const state = budgetState(today);
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
      <Tile label={`Today (UTC ${today?.day || '—'})`}>{usedText(today)}</Tile>
      <Tile label="Daily limit">{limitText(today, data.currency)}</Tile>
      <Tile label={state.label} tone={state.tone}>{shareText(today)}</Tile>
      <Tile label="Refused today (busy) · lost holds">
        {today ? `${num(today.refused)} (${num(today.refusedBusy)}) · ${num(today.expiredHolds)}` : '—'}
      </Tile>
    </div>
  );
}

function Notices({ data }) {
  const list = notices(data);
  return list.map((text) => <p key={text} className="text-xs text-red-700">{text}</p>);
}

function CostNote({ data }) {
  return (
    <p className="text-[11px] text-slate-500">
      Estimated costs are in {data.currency}, from configured prices ({data.pricing?.priced?.length || 0} of {data.pricing?.models?.length || 0} models priced).
      Requests with no or partial reported usage are counted at an estimate. Provider-reported cost, when sent, is in {data.providerCostCurrency || 'USD'}, shown for comparison and not converted.
    </p>
  );
}

function MonthTable({ data }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead><tr><Th>Month</Th><Th right>Requests</Th><Th right>Failed</Th><Th right>Tokens charged</Th><Th right>Est. cost ({data.currency})</Th><Th right>Provider cost ({data.providerCostCurrency || 'USD'})</Th></tr></thead>
        <tbody>
          {data.months.map((m) => (
            <tr key={m.month}><Td>{m.month}</Td><Td right>{num(m.requests)}</Td><Td right>{num(m.failed)}</Td><Td right>{num(m.chargedTokens)}</Td><Td right>{money(m.cost, data.currency)}</Td><Td right>{providerMoney(m.providerCost, data)}</Td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DayTable({ data }) {
  return (
    <div className="overflow-x-auto max-h-64 overflow-y-auto">
      <table className="w-full text-xs">
        <thead><tr><Th>Day (UTC)</Th><Th right>Requests</Th><Th right>Answered</Th><Th right>Input</Th><Th right>Output</Th><Th right>Charged</Th><Th right>Estimated</Th><Th right>Unpriced</Th><Th right>Est. cost</Th></tr></thead>
        <tbody>
          {data.days.length ? data.days.map((d) => (
            <tr key={d.day}>
              <Td>{d.day}</Td><Td right>{num(d.requests)}</Td><Td right>{num(d.answered)}</Td><Td right>{num(d.promptTokens)}</Td><Td right>{num(d.completionTokens)}</Td>
              <Td right>{num(d.chargedTokens)}</Td><Td right>{num(d.estimated)}</Td><Td right>{num(d.unpriced)}</Td><Td right>{money(d.cost, data.currency)}</Td>
            </tr>
          )) : <tr><Td>No AI requests in the last 31 days.</Td></tr>}
        </tbody>
      </table>
    </div>
  );
}
