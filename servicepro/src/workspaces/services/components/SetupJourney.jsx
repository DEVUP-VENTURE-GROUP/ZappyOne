import { Link, useNavigate } from 'react-router-dom';
import { useT } from '@shared/i18n/I18nProvider';
import { motion } from 'framer-motion';
import { ArrowRight, Check, Clock3, Wallet } from 'lucide-react';
import { useProviderSetupJourneyQuery } from '@shared/services/api';

// The one road from sign-up to the first job, in order: every step numbered, the next one open with exactly what is left, waits on ZappyOne shown as waits.
export default function SetupJourney({ full = false }) {
  const nav = useNavigate();
  const t = useT();
  const { data } = useProviderSetupJourneyQuery();
  if (!data) return null;
  // Set up and approved but no UPI ID: customers can only pay cash, so that one reminder stays on the home.
  if (data.complete && !full) return data.pay && !data.pay.done ? <PayNudge pay={data.pay} onOpen={() => nav(data.pay.path)} t={t} className="mb-4" /> : null;
  const pct = Math.round((data.done / data.total) * 100);
  const open = data.next?.key;
  return (
    <motion.section initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className={full ? 'card' : 'mb-4 rounded-2xl border border-slate-200 bg-white p-4 sm:p-5'}>
      <p className="text-[12px] font-bold text-zappy-700">{t('sp.step_n_of_total', 'Step {n} of {total}').replace('{n}', Math.min(data.done + 1, data.total)).replace('{total}', data.total)}</p>
      <h2 className={`mt-0.5 font-extrabold text-ink-900 ${full ? 'text-[22px]' : 'text-[18px]'}`}>
        {data.next ? t('sp.get_ready_for_jobs', 'Get ready for jobs') : t('sp.zappyone_is_checking_your_details', 'ZappyOne is checking your details')}
      </h2>
      <p className="mt-0.5 text-[13.5px] text-ink-500">
        {data.next ? t('sp.do_these_in_order_it_takes_about_10_minutes', 'Do these in order. It takes about 10 minutes.') : t('sp.we_will_tell_you_when_you_are_approved_usually_within_a_day', 'We will tell you when you are approved, usually within a day.')}
      </p>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-100">
        <motion.div className="h-full bg-zappy-600" initial={{ width: 0 }} animate={{ width: `${pct}%` }} transition={{ duration: 0.6 }} />
      </div>

      <ol className="mt-4 space-y-2">
        {data.steps.map((s, i) => {
          const isOpen = s.key === open;
          const left = (s.items || []).filter((x) => !x.done);
          return (
            <li key={s.key} className={`rounded-xl border ${isOpen ? 'border-zappy-200 bg-zappy-50/50' : 'border-transparent'}`}>
              <button type="button" onClick={() => nav(s.path)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left">
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[13px] font-bold ${s.done ? 'bg-emerald-600 text-white' : s.waiting ? 'bg-amber-100 text-amber-700' : isOpen ? 'bg-zappy-600 text-white' : 'bg-slate-100 text-slate-500'}`}>
                  {s.done ? <Check size={15} strokeWidth={3} /> : s.waiting ? <Clock3 size={14} /> : i + 1}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block text-[14.5px] font-semibold ${s.done ? 'text-ink-500' : 'text-ink-900'}`}>{t(`sp.journey_${s.key}`, s.label)}</span>
                  <span className="block text-[12.5px] text-ink-500">
                    {s.done ? t('sp.done', 'Done') : s.waiting ? t('sp.zappyone_is_checking_this', 'ZappyOne is checking this') : s.hint ? t(`sp.journey_${s.key}_hint`, s.hint) : ''}
                  </span>
                </span>
                {isOpen && <span className="btn-primary flex shrink-0 items-center gap-1 px-3 py-1.5 text-[12.5px]">{t('sp.start', 'Start')} <ArrowRight size={14} /></span>}
              </button>
              {isOpen && left.length > 0 && (
                <ul className="space-y-1 px-3 pb-3 pl-[52px]">
                  {left.map((x) => (
                    <li key={x.key}>
                      <Link to={`${x.path}?focus=${x.key}`} className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 text-[13px] font-medium text-ink-800 ring-1 ring-slate-200 hover:ring-zappy-300">
                        {x.label} <ArrowRight size={14} className="text-slate-400" />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ol>

      {data.pay && !data.pay.done && <PayNudge pay={data.pay} onOpen={() => nav(data.pay.path)} t={t} className="mt-3" />}
    </motion.section>
  );
}

function PayNudge({ pay, onOpen, t, className = '' }) {
  return (
    <button type="button" onClick={onOpen} className={`flex w-full items-center gap-3 rounded-xl border border-dashed border-slate-300 bg-white px-3 py-2.5 text-left hover:border-zappy-300 ${className}`}>
      <Wallet size={18} className="shrink-0 text-slate-500" />
      <span className="min-w-0 flex-1">
        <span className="block text-[13.5px] font-semibold text-ink-800">{t('sp.add_your_upi_id', pay.label)} <span className="font-normal text-ink-400">· {t('sp.optional', 'optional')}</span></span>
        <span className="block text-[12px] text-ink-500">{t('sp.journey_upi_hint', pay.hint)}</span>
      </span>
      <ArrowRight size={15} className="text-slate-400" />
    </button>
  );
}
