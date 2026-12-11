import { useNavigate } from 'react-router-dom';
import { Bone } from '@shared/components/common/Skeleton';
import {
  Wrench, PawPrint, ChevronRight, Clock, Banknote, UserX,
} from 'lucide-react';
import { useProviderJobs } from '@shared/provider/useProviderJobs';
import { jobDays } from '@shared/provider/jobDays';
import AssignTechnician from '@shared/provider/components/AssignTechnician';
import { formatPaise } from '@shared/utils/money';
import { useT, useServiceProTl } from '@shared/i18n/I18nProvider';

/**
 * The shop's open work — every kind it takes — and who is doing each job.
 *
 * The shop holds the booking, but somebody has to go: every job carries the
 * technician it is on and a way to change it. A job nobody is on yet is
 * flagged, because it cannot set off until someone is named.
 */

const KIND_ICON = { repair: Wrench, pet: PawPrint };

export default function ShopJobs({ kinds = ['repair', 'pet'] }) {
  const nav = useNavigate();
  const t = useT();
  const tl = useServiceProTl();
  const { mine: jobs, isLoading, refetch } = useProviderJobs({ kinds });

  if (isLoading) {
    return <div className="space-y-2" role="status" aria-label={t('sp.jobs.loading', 'Loading jobs')}>{[0, 1, 2].map((i) => <div key={i} className="flex items-center gap-3 py-1.5"><Bone className="h-9 w-9 rounded-xl" /><div className="flex-1 space-y-1.5"><Bone className="h-3.5 w-2/5" /><Bone className="h-3 w-3/5" /></div></div>)}</div>;
  }

  if (!jobs.length) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-200 p-5 text-center">
        <Wrench size={20} className="mx-auto text-slate-300" />
        <p className="mt-2 text-sm font-bold text-slate-700">{t('sp.jobs.none', 'No open jobs')}</p>
        <p className="mt-0.5 text-xs text-slate-500">{t('sp.jobs.noneBody', 'Jobs appear here, and ring, the moment a customer books your shop.')}</p>
      </div>
    );
  }

  // How many open jobs each technician already holds, so work goes to whoever is free.
  const busy = {};
  for (const j of jobs) if (j.workerId) busy[j.workerId] = (busy[j.workerId] || 0) + 1;

  return (
    <div className="space-y-4">
      {jobDays(jobs).map((g) => (
      <section key={g.key} className="space-y-2">
      <h3 className="text-[12px] font-bold uppercase tracking-wide text-slate-500">{tl(g.title)}, {g.jobs.length}</h3>
      {g.jobs.map((j) => {
        const Icon = KIND_ICON[j.kind] || Wrench;
        return (
          <div key={`${j.kind}:${j.id}`} className="rounded-2xl border border-slate-200 bg-white p-3.5">
            <button type="button" onClick={() => nav(j.to)} className="flex w-full items-start gap-3 text-left">
              <Icon size={16} className="mt-0.5 shrink-0 text-slate-400" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="truncate text-sm font-bold capitalize text-[#0F172A]">{j.title}</span>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                    j.attention ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-600'}`}
                  >
                    {tl(j.status)}
                  </span>
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5">
                  {j.time && <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-700"><Clock size={10} /> {j.time}</span>}
                  {j.valuePaise > 0 && <span className="text-[11px] font-semibold text-[#0F172A]">{formatPaise(j.valuePaise)}</span>}
                  {j.cashDue && (
                    <span className="flex items-center gap-1 text-[11px] font-semibold text-emerald-700"><Banknote size={10} /> {t('sp.jobs.cash', 'collect cash')}</span>
                  )}
                  {j.late && <span className="flex items-center gap-1 text-[11px] font-semibold text-red-600"><Clock size={10} /> {t('sp.jobs.late', 'running late')}</span>}
                  {!j.workerId && (
                    <span className="flex items-center gap-1 text-[11px] font-semibold text-amber-700"><UserX size={10} /> {t('sp.jobs.nobody', 'nobody on it')}</span>
                  )}
                </span>
              </span>
              <ChevronRight size={16} className="mt-0.5 shrink-0 text-slate-300" />
            </button>

            <AssignTechnician jobId={j.id} workerId={j.workerId} busy={busy} onDone={refetch} />
          </div>
        );
      })}
      </section>
      ))}
    </div>
  );
}
