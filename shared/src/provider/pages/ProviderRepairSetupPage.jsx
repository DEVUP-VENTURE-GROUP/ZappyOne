import { kmBetween } from '../../utils/distance';
import { useScrollTopOnChange } from '../../components/common/ScrollToTop';
import MenuEditor from '../components/menu/MenuEditor';
import InspectionFeeCard from '../components/InspectionFeeCard';
import PetRateCard from '../components/PetRateCard';
import { partsQuotedSeparately, PARTS_NOTE } from '../../utils/partsRule';
import { useState, useMemo, useEffect, useRef } from 'react';
import { useServiceProT } from '../../i18n/I18nProvider';
import { labelKey } from '../../i18n/translations';
import { useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronRight,
  Loader2,
  MapPin,
  IndianRupee,
  Wrench,
  Search,
  Plus,
  X,
  AlertTriangle,
  ShieldCheck,
  Store,
  Clock, CheckCircle2 } from 'lucide-react';
import {
  useProviderOnboardingStatusQuery,
  useRepairBrandsQuery,
  useRepairWorkCatalogQuery,
  useRepairVerticalsQuery,
  useSaveRepairCapabilitiesMutation,
  useRequestRepairCatalogAdditionMutation,
  useRepairServiceAreasQuery, useUpsertRepairServiceAreaMutation,
  useRepairProviderPricingQuery, useBulkRepairProviderPricingMutation, useAdjustRepairProviderPricingMutation,
  useSetShopWarrantyMutation,
  useRepairModelsQuery,
} from '../../services/api';
import { useUpdateShopMeMutation } from '../../services/api';
import { CATEGORY_ICONS } from '../../components/home/LiveServices';
import LocationPicker from '../../modules/booking/LocationPicker';
import toast from 'react-hot-toast';
import WeeklyHours, { incompleteDay } from '../../components/provider/WeeklyHours';
import { formatPaise } from '../../utils/money';
import BrandLogo from '../../components/common/BrandLogo';
import { useDebounced } from '../../hooks/useDebounced';
import PriceNotice from '../components/PriceNotice';
import { RUNNER_NOTICE } from '../jobFlows';

/**
 * Provider setup — the mirror image of the customer's booking flow.
 *
 * A customer walks brand → model → heading → symptom. A provider walks the same
 * catalog from the other side: the brands they handle, then the same headings a
 * customer sees, ticking the work they do under each. One screen, one decision,
 * in the order the trade actually thinks in:
 *
 *   Brands → What you fix → Where you work → Your prices
 *
 * It replaced a four-tab panel whose first control was a dropdown of every
 * repair in the catalog. That asked a shop owner to think like a database.
 *
 * Nothing here is hardcoded: the brands, the headings and the repairs under
 * them are the same admin-managed rows the customer screens read.
 */

const rupees = formatPaise;

const BASE_STEPS = [
  { key: 'brands', label: 'Brands', Icon: Store },
  { key: 'work', label: 'What you fix', Icon: Wrench },
  { key: 'area', label: 'Where', Icon: MapPin },
  { key: 'pricing', label: 'Prices', Icon: IndianRupee },
];

// A fixed-price service is the provider's own menu, then where they work (and a shop's hours).
const MENU_STEPS = [
  { key: 'menu', label: 'Your menu', Icon: IndianRupee },
  { key: 'area', label: 'Where', Icon: MapPin },
];

// The Timings step shows only for a shop that has not given its hours yet.
function stepsFor(askHours, menu = false) {
  if (menu) return askHours ? [...MENU_STEPS, { key: 'hours', label: 'Timings', Icon: Clock }] : MENU_STEPS;
  if (!askHours) return BASE_STEPS;
  const at = BASE_STEPS.findIndex((s) => s.key === 'pricing');
  return [
    ...BASE_STEPS.slice(0, at),
    { key: 'hours', label: 'Timings', Icon: Clock },
    ...BASE_STEPS.slice(at),
  ];
}

const SERVICE_MODES = [
  { key: 'doorstep', label: 'At the customer', hint: 'You travel to them' },
  { key: 'workshop', label: 'At my workshop', hint: 'They come to you' },
  { key: 'pickup_repair', label: 'Pickup & return', hint: 'You collect and drop back' },
  { key: 'roadside', label: 'Roadside help', hint: 'You go to wherever the vehicle has stopped', vehiclesOnly: true },
];
/** Vehicles are also fixed where they broke down; nothing else is. */
const ROAD = new Set(['two_wheeler', 'four_wheeler']);
const modesFor = (vertical) => SERVICE_MODES.filter((m) => !m.vehiclesOnly || ROAD.has(vertical));
/** Every way of working a skill may carry; the server keeps only what each repair allows. */
const workModesFor = (vertical) => modesFor(vertical).map((m) => m.key);

/* Chrome */

function Spinner({ pad = 'py-16' }) {
  return <div className={`flex justify-center ${pad}`}><Loader2 size={22} className="animate-spin text-zappy-400" /></div>;
}

/** Progress rail. Compact on a phone, labelled on a laptop. */
function StepRail({ steps, current, onJump, done }) {
  const t = useServiceProT();
  return (
    <div className="flex items-center gap-1 overflow-x-auto pb-1">
      {steps.map((s, i) => {
        const isDone = done.has(s.key);
        const isCurrent = s.key === current;
        return (
          <button
            key={s.key}
            onClick={() => onJump(s.key)}
            className={`flex shrink-0 items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-bold transition ${
              isCurrent ? 'bg-zappy-600 text-white'
                : isDone ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-white text-slate-500 ring-1 ring-slate-200'
            }`}
          >
            <span className={`flex h-4 w-4 items-center justify-center rounded-full text-[10px] ${
              isCurrent ? 'bg-white/20' : isDone ? 'bg-emerald-500 text-white' : 'bg-slate-100'
            }`}>
              {isDone ? <Check size={10} strokeWidth={3.5} /> : i + 1}
            </span>
            <span className="hidden sm:inline">{t(labelKey(s.label), s.label)}</span>
          </button>
        );
      })}
    </div>
  );
}

function StepShell({ title, hint, children, onBack, onNext, nextLabel, busy, canNext = true }) {
  const t = useServiceProT();
  return (
    <div className="space-y-3">
      <div className="px-1">
        <h2 className="text-lg font-black tracking-tight text-[#0F172A]">{title}</h2>
        {hint && <p className="mt-0.5 text-xs leading-relaxed text-slate-500">{hint}</p>}
      </div>

      {children}

      {/* Sticky on a phone, where the list is long and the thumb is at the bottom. */}
      <div className="sticky bottom-[var(--frame-bottom,0px)] z-20 -mx-4 border-t border-slate-100 bg-white px-4 py-3 sm:mx-0 sm:rounded-2xl sm:border sm:border-slate-200">
        <div className="flex items-center gap-2">
          {onBack && (
            <button onClick={onBack} className="rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-semibold text-slate-500">
              {t('sp.back', 'Back')}
            </button>
          )}
          <button
            onClick={onNext}
            disabled={busy || !canNext}
            className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-zappy-600 py-2.5 text-sm font-bold text-white transition hover:bg-zappy-700 disabled:opacity-40"
          >
            {busy ? <Loader2 size={15} className="animate-spin" /> : <>{nextLabel || t('sp.continue', 'Continue')} <ArrowRight size={15} /></>}
          </button>
        </div>
      </div>
    </div>
  );
}

/* 1. Brands */

/**
 * Which makes they handle.
 *
 * First because it is the question a provider can answer instantly, and because
 * it is the same first question the customer is asked — the two sides of the
 * catalog meeting at the same point.
 */
function BrandsStep({ vertical, selected, fresh = false, onChange, onNext }) {
  const t = useServiceProT();
  const { data, isLoading } = useRepairBrandsQuery(vertical);
  const brands = useMemo(() => data?.brands || [], [data]);
  // Most repair shops fix every brand: a first setup starts with all ticked, so one tap continues.
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !fresh || !brands.length || selected.length) return;
    seeded.current = true;
    onChange(brands.map((b) => b.code));
  }, [fresh, brands, selected.length, onChange]);
  const all = brands.length > 0 && selected.length === brands.length;
  // No brand list from ZappyOne for this service yet: nothing to pick, so the pro goes on to their own work and prices.
  const none = brands.length === 0;

  if (isLoading) return <Spinner />;

  return (
    <StepShell
      title={t('sp.which_brands_do_you_work_on', 'Which brands do you work on?')}
      hint={t('sp.customers_see_these_on_your_profile_you_can_change_them_any_time', 'Customers see these on your profile. You can change them any time.')}
      onNext={onNext}
      canNext={none || selected.length > 0}
      nextLabel={none ? t('sp.continue', 'Continue') : selected.length ? t('sp.continue_with_n', 'Continue with {n}').replace('{n}', selected.length) : t('sp.pick_at_least_one', 'Pick at least one')}
    >
      {none && <p className="text-[14px] text-slate-500">{t('sp.no_brand_list_for_this_service_yet_continue_and_set_up_the_work_you_do_and_your_prices', 'No brand list for this service yet. Continue and set up the work you do and your prices.')}</p>}
      <button
        onClick={() => onChange(all ? [] : brands.map((b) => b.code))}
        className="text-xs font-bold text-zappy-600"
      >
        {all ? t('sp.clear_all', 'Clear all') : t('sp.select_all_brands', 'Select all brands')}
      </button>

      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-5">
        {brands.map((b) => {
          const on = selected.includes(b.code);
          return (
            <button
              key={b.code}
              onClick={() => onChange(on ? selected.filter((c) => c !== b.code) : [...selected, b.code])}
              className={`flex flex-col items-center gap-1.5 rounded-2xl border p-3 transition ${
                on ? 'border-zappy-500 bg-zappy-50' : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <span className="flex h-10 w-full items-center justify-center">
                <BrandLogo name={b.name} url={b.logoUrl} active={on} className="h-7 max-w-[84%]" />
              </span>
              <span className={`text-center text-[11px] font-bold leading-tight ${on ? 'text-zappy-700' : 'text-slate-600'}`}>
                {b.name}
              </span>
            </button>
          );
        })}
      </div>
    </StepShell>
  );
}

/* 2. What you fix */

/** Propose a repair the catalog is missing. Admin reviews it. */
function MissingWorkSheet({ vertical, group, cityCode, onClose }) {
  const t = useServiceProT();
  const [form, setForm] = useState({ proposedName: '', description: '' });
  const [submit, { isLoading }] = useRequestRepairCatalogAdditionMutation();

  async function send() {
    try {
      await submit({
        vertical,
        categoryCode: group?.code || '',
        cityCode,
        ...form,
      }).unwrap();
      toast.success(t('sp.sent_we_ll_review_it_and_add_it_if_it_checks_out', 'Sent - we\'ll review it and add it if it checks out.'));
      onClose();
    } catch (err) {
      toast.error(err?.data?.error || t('sp.could_not_send_that', 'Could not send that'));
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" onClick={onClose}>
      <div className="w-full space-y-3 rounded-t-3xl bg-white p-6 sm:max-w-md sm:rounded-3xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-bold text-slate-900">{t('sp.add_a_job_we_don_t_list', 'Add a job we don\'t list')}</h3>
          <button onClick={onClose} className="text-slate-400"><X size={20} /></button>
        </div>
        <p className="-mt-1 text-xs leading-relaxed text-slate-500">
          {(() => { const parts = t('sp.under_name_we_check_it_before_customers_can_book_it_it_needs_a_price_a_skill_level_and_a_quality_check_behind_it_approved_jobs_start_in_your_city_only', 'Under {name}. We check it before customers can book it - it needs a price, a skill level and a quality check behind it. Approved jobs start in your city only.').split('{name}'); return <>{parts[0]}<span className="font-semibold">{group?.name || t('sp.this_heading', 'this heading')}</span>{parts[1]}</>; })()}
        </p>
        <input
          className="input w-full text-sm"
          placeholder={t('sp.what_is_the_job_called', 'What is the job called?')}
          value={form.proposedName}
          onChange={(e) => setForm((f) => ({ ...f, proposedName: e.target.value }))}
        />
        <textarea
          rows={3}
          className="w-full resize-none rounded-xl border border-slate-200 px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-zappy-100"
          placeholder={t('sp.what_does_it_involve_and_roughly_how_long_does_it_take', 'What does it involve, and roughly how long does it take?')}
          value={form.description}
          onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
        />
        <button onClick={send} disabled={isLoading || !form.proposedName.trim()} className="btn-primary w-full">
          {isLoading ? <><Loader2 size={15} className="animate-spin" /> {t('sp.sending', 'Sending…')}</> : t('sp.send_for_review', 'Send for review')}
        </button>
      </div>
    </div>
  );
}

/**
 * The headings a customer sees, with the work under each.
 *
 * A provider picks a heading, ticks what they do, and moves on — the same
 * two-level shape the customer uses to describe a problem. Repairs above the
 * provider's skill level are shown but locked, with the reason, rather than
 * hidden: "why can't I do board work?" is answerable here instead of becoming
 * a rejection three days later.
 */
function WorkStep({ vertical, cityCode, brandCodes, onBack, onNext }) {
  const t = useServiceProT();
  const { data, isLoading, refetch } = useRepairWorkCatalogQuery({ vertical, cityCode });
  const [save, { isLoading: saving }] = useSaveRepairCapabilitiesMutation();

  const [openGroup, setOpenGroup] = useState(null);
  const [selected, setSelected] = useState(null);   // Set of repair codes
  const [skillLevel, setSkillLevel] = useState(null);
  const [missingFor, setMissingFor] = useState(null);

  const groups = useMemo(() => data?.groups || [], [data]);

  // Seed from what the server already knows, once.
  useEffect(() => {
    if (!data || selected) return;
    setSelected(new Set(groups.flatMap((g) => g.repairs.filter((r) => r.selected).map((r) => r.code))));
    setSkillLevel(data.skillLevel || 2);
  }, [data, groups, selected]);

  if (isLoading || !selected) return <Spinner />;

  const levels = data.skillLevels || [];
  // A repair can sit under two headings; count and tick it once.
  const allRepairs = [...new Map(groups.flatMap((g) => g.repairs).map((r) => [r.code, r])).values()];
  const allCodes = allRepairs.map((r) => r.code);

  /**
   * The lowest level that can carry everything currently ticked.
   *
   * The level control cannot go below this — dropping it would silently discard
   * claimed work on save, which is how a provider loses a job they thought they
   * had listed.
   */
  const requiredLevel = allRepairs
    .filter((r) => selected.has(r.code))
    .reduce((max, r) => Math.max(max, r.minSkillLevel || 1), 1);

  const needsCheck = levels.find((l) => l.level === skillLevel)?.requiresVerification;

  /**
   * Tick or untick one job.
   *
   * Claiming work above your stated level RAISES the level rather than refusing
   * the tick. The old screen greyed out anything above the default of Level 2,
   * which hid 14 of the 25 phone jobs and 17 of the 39 laptop jobs behind a
   * control most people never touched — a shop that does micro-soldering opened
   * the catalog and found more than half of it untouchable, with no way to say
   * so.
   *
   * The verification rule is untouched: the server still marks a level that
   * requires checking as `pending`, so claiming Level 4 does not send Level 4
   * work to anyone. It only means they can SAY they do it.
   */
  function toggle(code, minLevel = 1) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code); else next.add(code);
      return next;
    });
    if (minLevel > skillLevel) setSkillLevel(minLevel);
  }

  // One tap instead of opening every heading: all work at or below their level.
  const upToLevel = allRepairs.filter((r) => (r.minSkillLevel || 1) <= skillLevel).map((r) => r.code);
  const allUpToLevelTicked = upToLevel.length > 0 && upToLevel.every((c) => selected.has(c));
  function tickUpToLevel() {
    setSelected((prev) => new Set([...prev, ...upToLevel]));
  }
  // Undoing in one tap, at every level: everything, or one heading.
  function untickAll() { setSelected(new Set()); }
  function setGroup(group, on) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const r of group.repairs) { if (on) next.add(r.code); else next.delete(r.code); }
      return next;
    });
    if (on) {
      const top = group.repairs.reduce((m, r) => Math.max(m, r.minSkillLevel || 1), 1);
      if (top > skillLevel) setSkillLevel(top);
    }
  }

  async function persist() {
    try {
      const res = await save({
        vertical,
        repairCodes: [...selected],
        candidateCodes: allCodes,
        brandCodes,
        skillLevel,
        serviceModes: workModesFor(vertical),
      }).unwrap();

      if (res.skipped?.length) {
        toast.error(t('sp.n_need_a_higher_skill_level_raise_it_or_untick_them', '{n} need a higher skill level - raise it or untick them').replace('{n}', res.skipped.length));
        await refetch();
        return false;
      }
      await refetch();
      return true;
    } catch (err) {
      toast.error(err?.data?.error || t('sp.could_not_save', 'Could not save'));
      return false;
    }
  }

  /* Inside one heading */
  if (openGroup) {
    const group = groups.find((g) => g.code === openGroup);
    return (
      <>
        {missingFor && (
          <MissingWorkSheet vertical={vertical} group={group} cityCode={cityCode} onClose={() => setMissingFor(null)} />
        )}
        <StepShell
          title={group.name}
          hint={t('sp.tick_everything_you_can_do_one_job_here_answers_several_of_the_issues_customers_search_for', 'Tick everything you can do. One job here answers several of the issues customers search for.')}
          onBack={() => setOpenGroup(null)}
          onNext={async () => { if (await persist()) setOpenGroup(null); }}
          busy={saving}
          nextLabel={t('sp.save', 'Save')}
        >
          {(() => {
            const all = group.repairs.every((r) => selected.has(r.code));
            return (
              <button type="button" onClick={() => setGroup(group, !all)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white py-2.5 text-[13px] font-semibold text-slate-700 hover:border-slate-300">
                {all ? t('sp.untick_all_in_this_heading', 'Untick all in this heading') : t('sp.tick_all_in_this_heading', 'Tick all in this heading')}
              </button>
            );
          })()}
          <div className="space-y-2">
            {group.repairs.map((r) => {
              const on = selected.has(r.code);
              // Above their stated level — claimable, but it will be checked.
              const raises = r.minSkillLevel > skillLevel;
              return (
                <button
                  key={r.code}
                  onClick={() => toggle(r.code, r.minSkillLevel)}
                  className={`flex w-full items-start gap-3 rounded-2xl border p-3 text-left transition ${
                    on ? 'border-zappy-500 bg-zappy-50/60' : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                    on ? 'border-zappy-600 bg-zappy-600' : 'border-slate-300 bg-white'
                  }`}>
                    {on && <Check size={12} className="text-white" strokeWidth={3.5} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-[#0F172A]">{r.name}</span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      <span className="text-[11px] text-slate-400">{t('sp.level_n', 'Level {n}').replace('{n}', r.minSkillLevel)}</span>
                      {r.estimatedDurationMin && <span className="text-[11px] text-slate-400">{t('sp.n_min', '~{n} min').replace('{n}', r.estimatedDurationMin)}</span>}
                      {r.warrantyDays > 0 && <span className="text-[11px] text-emerald-600">{t('sp.n_day_warranty', '{n}-day warranty').replace('{n}', r.warrantyDays)}</span>}
                      {r.isLocal && <span className="text-[11px] font-semibold text-violet-600">{t('sp.added_locally', 'Added locally')}</span>}
                      {raises && (
                        <span className="text-[11px] font-semibold text-amber-600">
                          {t('sp.raises_you_to_level_n', 'Raises you to level {n}').replace('{n}', r.minSkillLevel)}
                        </span>
                      )}
                    </span>

                    {/* The customer's words for this job — what ticking it wins you. */}
                    {r.answers?.length > 0 && (
                      <span className="mt-1 block text-[11px] leading-relaxed text-slate-400">
                        {t('sp.customers_ask_for_this_as_list', 'Customers ask for this as: {list}').replace('{list}', r.answers.slice(0, 3).join(', '))}
                        {r.answers.length > 3 && ` ${t('sp.n_more', '+{n} more').replace('{n}', r.answers.length - 3)}`}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            onClick={() => setMissingFor(group.code)}
            className="flex w-full items-center justify-center gap-1.5 py-3 text-sm font-semibold text-zappy-600"
          >
            <Plus size={15} /> {t('sp.i_do_something_not_listed_here', 'I do something not listed here')}
          </button>
        </StepShell>
      </>
    );
  }

  /* The headings */
  return (
    <StepShell
      title={t('sp.what_do_you_fix', 'What do you fix?')}
      hint={t('sp.pick_your_level_and_tick_everything_at_once_or_open_a_heading_to_choose_job_by_job', 'Pick your level and tick everything at once, or open a heading to choose job by job.')}
      onBack={onBack}
      onNext={async () => { if (await persist()) onNext(); }}
      busy={saving}
      canNext={selected.size > 0}
      nextLabel={selected.size ? t('sp.continue_with_n_jobs', 'Continue with {n} jobs').replace('{n}', selected.size) : t('sp.pick_at_least_one_job', 'Pick at least one job')}
    >
      {/* Skill level drives what can be claimed, so it sits above the choice. */}
      <div className="rounded-2xl border border-slate-200 bg-white p-3.5">
        <p className="text-xs font-bold uppercase tracking-wide text-slate-500">{t('sp.your_level', 'Your level')}</p>
        <div className="mt-2 grid grid-cols-4 gap-1.5">
          {levels.map((l) => {
            const below = l.level < requiredLevel;
            return (
              <button
                key={l.level}
                onClick={() => (below
                  ? toast.error(t('sp.level_n_you_have_ticked_work_that_needs_it_untick_it_to_come_down', 'Level {n} - you have ticked work that needs it. Untick it to come down.').replace('{n}', requiredLevel))
                  : setSkillLevel(l.level))}
                className={`rounded-xl py-2 text-xs font-bold transition ${
                  skillLevel === l.level ? 'bg-zappy-600 text-white'
                    : below ? 'bg-slate-50 text-slate-300' : 'bg-slate-100 text-slate-600'
                }`}
              >
                L{l.level}
              </button>
            );
          })}
        </div>
        <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
          {(() => { const d = levels.find((l) => l.level === skillLevel)?.description; return d ? t(labelKey(d), d) : t('sp.higher_levels_unlock_harder_work', 'Higher levels unlock harder work.'); })()}
        </p>
        {needsCheck && (
          <p className="mt-1.5 flex items-start gap-1.5 text-[11px] font-semibold leading-relaxed text-amber-600">
            <AlertTriangle size={12} className="mt-px shrink-0" />
            {t('sp.this_level_is_verified_before_those_jobs_start_reaching_you', 'This level is verified before those jobs start reaching you.')}
          </p>
        )}
        <button
          type="button"
          onClick={tickUpToLevel}
          disabled={allUpToLevelTicked}
          className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-zappy-600 py-2.5 text-[13px] font-semibold text-white disabled:bg-emerald-50 disabled:text-emerald-700"
        >
          {allUpToLevelTicked
            ? <><Check size={14} /> {t('sp.all_n_jobs_up_to_level_l_ticked', 'All {n} jobs up to level {l} ticked').replace('{n}', upToLevel.length).replace('{l}', skillLevel)}</>
            : <>{t('sp.tick_all_n_jobs_up_to_level_l', 'Tick all {n} jobs up to level {l}').replace('{n}', upToLevel.length).replace('{l}', skillLevel)}</>}
        </button>
        {selected.size > 0 && (
          <button type="button" onClick={untickAll}
            className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white py-2.5 text-[13px] font-semibold text-slate-700 hover:border-slate-300">
            {t('sp.untick_all_n_jobs', 'Untick all {n} jobs').replace('{n}', selected.size)}
          </button>
        )}
        <p className="mt-1.5 text-center text-[11px] text-slate-500">{t('sp.tap_the_box_on_a_heading_to_tick_or_untick_all_of_it_or_open_it_to_choose_job_by_job', 'Tap the box on a heading to tick or untick all of it, or open it to choose job by job.')}</p>
      </div>

      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
        {groups.map((g) => {
          const Icon = CATEGORY_ICONS[g.code] || Wrench;
          const count = g.repairs.filter((r) => selected.has(r.code)).length;
          const all = count === g.repairs.length && count > 0;
          return (
            <div key={g.code} className="relative">
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setGroup(g, !all); }}
              aria-label={(all ? t('sp.untick_all_of_name', 'Untick all of {name}') : t('sp.tick_all_of_name', 'Tick all of {name}')).replace('{name}', g.name)}
              className={`absolute right-2.5 top-2.5 z-10 flex h-6 w-6 items-center justify-center rounded-md border transition ${
                all ? 'border-zappy-600 bg-zappy-600 text-white' : count ? 'border-zappy-600 bg-white text-zappy-600' : 'border-slate-300 bg-white'
              }`}
            >
              {all ? <Check size={14} strokeWidth={3.5} /> : count ? <span className="h-0.5 w-2.5 rounded bg-zappy-600" /> : null}
            </button>
            <button
              onClick={() => setOpenGroup(g.code)}
              className={`flex h-full w-full flex-col items-start gap-2 rounded-2xl border p-3 text-left transition ${
                count ? 'border-zappy-500 bg-zappy-50/50' : 'border-slate-200 bg-white hover:border-slate-300'
              }`}
            >
              <span className={`flex h-9 w-9 items-center justify-center overflow-hidden rounded-xl ${count ? 'bg-zappy-600' : 'bg-slate-100'}`}>
                {g.imageUrl
                  ? <img src={g.imageUrl} alt="" className="h-full w-full object-cover" />
                  : <Icon size={17} className={count ? 'text-white' : 'text-slate-500'} strokeWidth={1.9} />}
              </span>
              <span className="block text-[12.5px] font-bold leading-tight text-[#0F172A]">{g.name}</span>
              <span className={`text-[11px] font-semibold ${count ? 'text-zappy-600' : 'text-slate-400'}`}>
                {count ? t('sp.a_of_b_selected', '{a} of {b} selected').replace('{a}', count).replace('{b}', g.repairs.length) : t('sp.n_jobs', '{n} jobs').replace('{n}', g.repairs.length)}
              </span>
              {/*
                * Reconciles this screen against the customer's.
                *
                * They browse symptoms and see eleven under Display; a provider
                * claims fixes and sees three. Both are right — one fix answers
                * many symptoms — but without saying so, "3 jobs" next to the
                * customer's "11 issues" reads as a catalog with things missing.
                */}
              {g.problemCount > 0 && (
                <span className="text-[10.5px] text-slate-400">
                  {(g.problemCount === 1 ? t('sp.covers_n_customer_issue', 'covers {n} customer issue') : t('sp.covers_n_customer_issues', 'covers {n} customer issues')).replace('{n}', g.problemCount)}
                </span>
              )}
            </button>
            </div>
          );
        })}
      </div>
    </StepShell>
  );
}

/* 3. Where you work */

function AreaStep({ vertical, profile, onBack, onNext, onCity }) {
  const t = useServiceProT();
  const { data, isLoading } = useRepairServiceAreasQuery(vertical);
  const [save, { isLoading: saving }] = useUpsertRepairServiceAreaMutation();
  const existing = data?.areas?.[0];

  const [form, setForm] = useState(null);
  const [picking, setPicking] = useState(false);

  // A shop already told us where it is: start from its address, not a blank map.
  const shopPin = profile?.address?.location?.coordinates?.length === 2 ? profile.address.location.coordinates : null;
  const shopAddress = profile?.address?.text || '';

  useEffect(() => {
    if (!data || form) return;
    setForm({
      // Launch city by default; editable for anyone outside it.
      cityCode: existing?.cityCode || 'hyderabad',
      // 20 km by default — the cap, and what most shops actually want. Starting
      // at 10 quietly halved the reach of everyone who never touched the slider.
      radiusKm: existing?.radiusKm || 20,
      pincodes: (existing?.pincodes || []).join(', '),
      serviceModes: existing?.serviceModes || ['doorstep'],
      workshopAddress: existing?.workshopAddress || shopAddress,
      // [lng, lat], the GeoJSON order the server stores.
      center: existing?.center?.coordinates || shopPin,
      centerAddress: existing?.workshopAddress || shopAddress,
    });
  }, [data, existing, form]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading || !form) return <Spinner />;

  if (picking) {
    return (
      <div className="fixed inset-0 z-50 bg-white">
        <LocationPicker
          serviceLabel={t('sp.your_shop_location', 'Your shop location')}
          service={vertical}
          initial={form.center ? { lng: form.center[0], lat: form.center[1] } : shopPin ? { lng: shopPin[0], lat: shopPin[1] } : null}
          onCancel={() => setPicking(false)}
          onConfirm={({ address, lat, lng }) => {
            setForm((f) => ({
              ...f,
              center: [lng, lat],
              centerAddress: address,
              // The drop-off address follows the pin unless they wrote a different one themselves.
              workshopAddress: !f.workshopAddress || f.workshopAddress === f.centerAddress ? address : f.workshopAddress,
            }));
            setPicking(false);
          }}
        />
      </div>
    );
  }

  const needsWorkshop = form.serviceModes.some((m) => m === 'workshop' || m === 'pickup_repair');
  // A pin outside its own radius of the shop's address is almost always a mistake (the map opened on the phone's position).
  const pinToShopKm = form.center && shopPin ? kmBetween(form.center, shopPin) : null;
  const farKm = pinToShopKm != null && pinToShopKm > Number(form.radiusKm || 0) ? pinToShopKm : null;

  function toggleMode(key) {
    setForm((f) => ({
      ...f,
      serviceModes: f.serviceModes.includes(key)
        ? f.serviceModes.filter((m) => m !== key)
        : [...f.serviceModes, key],
    }));
  }

  /** Back keeps what was filled in, when it is complete enough to save. */
  async function back() {
    const complete = form.cityCode.trim() && form.serviceModes.length && form.center
      && (!needsWorkshop || form.workshopAddress.trim());
    if (complete) await persist({ quiet: true });
    onBack();
  }

  async function persist({ quiet = false } = {}) {
    if (!form.cityCode.trim()) { toast.error(t('sp.which_city_do_you_work_in', 'Which city do you work in?')); return; }
    if (!form.serviceModes.length) { toast.error(t('sp.pick_at_least_one_way_of_working', 'Pick at least one way of working')); return; }
    // Without a pin the radius means nothing and no customer can reach them.
    if (!form.center) { toast.error(t('sp.set_your_shop_location_on_the_map_first', 'Set your shop location on the map first')); return; }
    if (needsWorkshop && !form.workshopAddress.trim()) {
      toast.error(t('sp.a_workshop_address_is_required_for_workshop_or_pickup_work', 'A workshop address is required for workshop or pickup work'));
      return;
    }
    try {
      await save({
        vertical,
        cityCode: form.cityCode.trim().toLowerCase(),
        center: form.center,
        radiusKm: Number(form.radiusKm),
        pincodes: form.pincodes.split(',').map((s) => s.trim()).filter(Boolean),
        serviceModes: form.serviceModes,
        workshopAddress: form.workshopAddress,
      }).unwrap();
      onCity(form.cityCode.trim().toLowerCase());
      if (!quiet) onNext();
    } catch (err) {
      if (!quiet) toast.error(err?.data?.error || t('sp.could_not_save_your_area', 'Could not save your area'));
    }
  }

  return (
    <StepShell
      title={t('sp.where_do_you_work', 'Where do you work?')}
      hint={t('sp.pin_your_shop_then_say_how_far_around_it_you_will_go_jobs_outside_that_circle_never_reach_you', 'Pin your shop, then say how far around it you will go. Jobs outside that circle never reach you.')}
      onBack={back}
      onNext={() => persist()}
      busy={saving}
    >
      {/*
        * The shop pin comes first, because the radius below is measured from it
        * and means nothing without it.
        */}
      <button
        onClick={() => setPicking(true)}
        className={`flex w-full items-start gap-3 rounded-2xl border p-4 text-left transition ${
          form.center ? 'border-slate-200 bg-white' : 'border-zappy-300 bg-zappy-50/60'
        }`}
      >
        <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
          form.center ? 'bg-emerald-50' : 'bg-zappy-600'
        }`}>
          <MapPin size={17} className={form.center ? 'text-emerald-600' : 'text-white'} strokeWidth={2} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-bold text-[#0F172A]">
            {form.center ? t('sp.your_shop_location', 'Your shop location') : t('sp.set_your_shop_location', 'Set your shop location')}
          </span>
          <span className="mt-0.5 block text-[11.5px] leading-relaxed text-slate-500">
            {form.center
              ? (form.centerAddress || t('sp.pin_dropped_on_the_map', 'Pin dropped on the map'))
              : t('sp.drop_a_pin_where_your_shop_actually_is_everything_below_is_measured_from_it', 'Drop a pin where your shop actually is. Everything below is measured from it.')}
          </span>
        </span>
        <span className="shrink-0 text-[11px] font-bold text-zappy-600">
          {form.center ? t('sp.change', 'Change') : t('sp.set', 'Set')}
        </span>
      </button>
      {farKm != null && (
        <p role="alert" className="rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-[12.5px] font-semibold text-amber-900">
          {t('sp.this_pin_is_km_km_from_your_shop_address_addr_customers_near_your_shop_will_not_see_you_tap_change_and_move_the_pin_to_your_shop', 'This pin is {km} km from your shop address{addr}. Customers near your shop will not see you. Tap Change and move the pin to your shop.').replace('{km}', Math.round(farKm)).replace('{addr}', shopAddress ? ` (${shopAddress})` : '')}
        </p>
      )}

      <p className="-mt-1 px-1 text-[11px] leading-relaxed text-slate-400">
        {t('sp.this_is_a_fixed_address_not_where_you_happen_to_be_jobs_are_matched_to_your_shop_even_when_you_are_out_you_can_hand_them_to_a_technician_from_anywhere', 'This is a fixed address, not where you happen to be. Jobs are matched to your shop even when you are out - you can hand them to a technician from anywhere.')}
      </p>

      <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4">
        <div>
          <label className="text-xs font-bold uppercase tracking-wide text-slate-500">{t('sp.city', 'City')}</label>
          <input
            className="input mt-1.5 w-full text-sm"
            placeholder={t('sp.e_g_hyderabad', 'e.g. hyderabad')}
            value={form.cityCode}
            onChange={(e) => setForm((f) => ({ ...f, cityCode: e.target.value }))}
          />
        </div>

        <div>
          <div className="flex items-baseline justify-between">
            <label className="text-xs font-bold uppercase tracking-wide text-slate-500">{t('sp.how_far_from_the_shop', 'How far from the shop')}</label>
            <span className="text-sm font-black text-zappy-600">{form.radiusKm} {t('sp.km', 'km')}</span>
          </div>
          <input
            type="range"
            min={1}
            max={20}
            step={1}
            value={form.radiusKm}
            onChange={(e) => setForm((f) => ({ ...f, radiusKm: e.target.value }))}
            className="mt-2 w-full accent-zappy-600"
          />
          {/* 20km is the cap: past that the travel eats the job. */}
          <p className="mt-1 text-[11px] text-slate-400">
            {t('sp.measured_from_your_shop_pin_up_to_20_km_beyond_that_the_travel_costs_more_than_the_repair', 'Measured from your shop pin. Up to 20 km - beyond that the travel costs more than the repair.')}
          </p>
        </div>

        <div>
          <label className="text-xs font-bold uppercase tracking-wide text-slate-500">{t('sp.pincodes_you_cover', 'Pincodes you cover')}</label>
          <input
            className="input mt-1.5 w-full text-sm"
            placeholder={t('sp.500081_500084_optional', '500081, 500084 - optional')}
            value={form.pincodes}
            onChange={(e) => setForm((f) => ({ ...f, pincodes: e.target.value }))}
          />
        </div>
      </div>

      <div className="rounded-2xl border border-slate-200 bg-white p-4">
        <p className="text-xs font-bold uppercase tracking-wide text-slate-500">{t('sp.how_you_work', 'How you work')}</p>
        <div className="mt-2 space-y-2">
          {modesFor(vertical).map((m) => {
            const on = form.serviceModes.includes(m.key);
            return (
              <button
                key={m.key}
                onClick={() => toggleMode(m.key)}
                className={`flex w-full items-center gap-3 rounded-xl border p-3 text-left transition ${
                  on ? 'border-zappy-500 bg-zappy-50/60' : 'border-slate-200 bg-white'
                }`}
              >
                <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                  on ? 'border-zappy-600 bg-zappy-600' : 'border-slate-300'
                }`}>
                  {on && <Check size={12} className="text-white" strokeWidth={3.5} />}
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-[#0F172A]">{t(labelKey(m.label), m.label)}</span>
                  <span className="block text-[11px] text-slate-500">{t(labelKey(m.hint), m.hint)}</span>
                </span>
              </button>
            );
          })}
        </div>

        {needsWorkshop && (
          <div className="mt-3">
            <label className="text-xs font-bold uppercase tracking-wide text-slate-500">{t('sp.workshop_address', 'Workshop address')}</label>
            <input
              className="input mt-1.5 w-full text-sm"
              placeholder={t('sp.where_customers_drop_devices_off', 'Where customers drop devices off')}
              value={form.workshopAddress}
              onChange={(e) => setForm((f) => ({ ...f, workshopAddress: e.target.value }))}
            />
          </div>
        )}
      </div>
    </StepShell>
  );
}


/* 3b. When you are open */

/**
 * Shop hours, in the setup flow rather than buried in a profile page.
 *
 * A shop with no stated hours is invisible to a customer deciding whether it is
 * worth walking over, and takes bookings for times nobody is there. It belongs
 * with the other things that decide whether the shop is live.
 *
 * Only shops see this step. An independent technician's availability is their
 * online toggle, not a shutter.
 */
function HoursStep({ profile, onBack, onNext }) {
  const t = useServiceProT();
  const [update, { isLoading }] = useUpdateShopMeMutation();
  // Most shops keep Mon–Sat 10 to 9 and close Sunday: start there, edit if not.
  const [hours, setHours] = useState(() => (profile?.hours?.length ? profile.hours : [
    ...[1, 2, 3, 4, 5, 6].map((day) => ({ day, opensAt: '10:00', closesAt: '21:00', isClosed: false })),
    { day: 0, opensAt: '', closesAt: '', isClosed: true },
  ]));

  // Saved as they change, so stepping back and forth never loses an edit.
  const [saved, setSaved] = useState(JSON.stringify(hours));
  const [status, setStatus] = useState('');
  const current = JSON.stringify(hours);
  const persist = async () => {
    if (current === saved || incompleteDay(hours)) return true;
    setStatus('saving');
    try {
      await update({ hours }).unwrap();
      setSaved(current); setStatus('saved');
      return true;
    } catch (err) {
      setStatus('');
      toast.error(err?.data?.error || t('sp.could_not_save_your_timings', 'Could not save your timings'));
      return false;
    }
  };
  useEffect(() => {
    if (current === saved) return undefined;
    const tm = setTimeout(persist, 900);
    return () => clearTimeout(tm);
  }, [current]); // eslint-disable-line react-hooks/exhaustive-deps

  async function next() {
    // An open day with no times is a promise nobody can keep.
    const bad = incompleteDay(hours);
    if (bad) return toast.error(t('sp.set_opening_and_closing_times_for_day', 'Set opening and closing times for {day}').replace('{day}', t(labelKey(String(bad)), String(bad))));
    if (await persist()) onNext();
    return undefined;
  }

  return (
    <StepShell
      title={t('sp.when_are_you_open', 'When are you open?')}
      hint={t('sp.customers_see_this_before_booking_a_day_left_closed_takes_no_bookings', 'Customers see this before booking. A day left closed takes no bookings.')}
      onBack={async () => { await persist(); onBack(); }}
      onNext={next}
      busy={isLoading}
    >
      <WeeklyHours hours={hours} onChange={setHours} />
      {status && (
        <p className="px-1 text-xs font-semibold text-slate-500">
          {status === 'saving' ? t('sp.saving', 'Saving…') : t('sp.saved', 'Saved')}
        </p>
      )}
    </StepShell>
  );
}

/**
 * The warranty the shop gives, per repair. It rides on every price the shop has
 * for that repair and is what the customer is shown and can claim against.
 */
const WARRANTY_CHOICES = [0, 30, 60, 90, 180, 365];
function WarrantySettings({ vertical, claimed, rows, onSaved }) {
  const t = useServiceProT();
  const [setWarranty] = useSetShopWarrantyMutation();
  const current = (code, fallback) => {
    const mine = rows.filter((r) => r.repairCode === code).map((r) => r.warrantyDays || 0);
    return mine.length ? Math.max(...mine) : fallback || 0;
  };
  async function change(code, days) {
    try {
      const res = await setWarranty({ vertical, repairCode: code, warrantyDays: days }).unwrap();
      toast.success(res.updated ? (days ? t('sp.warranty_set_to_n_days', 'Warranty set to {n} days').replace('{n}', days) : t('sp.warranty_set_to_none', 'Warranty set to none')) : t('sp.saved_it_applies_once_you_set_a_price_for_this_job', 'Saved - it applies once you set a price for this job'));
      onSaved?.();
    } catch (err) {
      toast.error(err?.data?.error || t('sp.could_not_save_the_warranty', 'Could not save the warranty'));
    }
  }
  return (
    <div className="mt-3 rounded-2xl border border-slate-200 bg-white p-4">
      <p className="text-xs font-bold uppercase tracking-wide text-slate-500">{t('sp.warranty_you_give', 'Warranty you give')}</p>
      <p className="mt-0.5 text-[11px] text-slate-500">{t('sp.customers_see_this_before_they_book_and_can_claim_within_it', 'Customers see this before they book and can claim within it.')}</p>
      <div className="mt-2 divide-y divide-slate-100">
        {claimed.map((r) => (
          <label key={r.code} className="flex items-center justify-between gap-3 py-2">
            <span className="min-w-0 truncate text-[13px] text-slate-700">{r.name}</span>
            <select
              className="rounded-lg border border-slate-200 px-2 py-1 text-xs font-semibold"
              value={current(r.code, r.warrantyDays)}
              onChange={(e) => change(r.code, Number(e.target.value))}
            >
              {[...new Set([...WARRANTY_CHOICES, current(r.code, r.warrantyDays)])].sort((a, b) => a - b).map((d) => (
                <option key={d} value={d}>{d ? t('sp.n_days', '{n} days').replace('{n}', d) : t('sp.no_warranty', 'No warranty')}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
    </div>
  );
}

/* 4. Prices */

/**
 * The part grades a repair can be quoted at, best first.
 *
 * Mirrors the seeded PartQuality ranks. A technician does not price "a screen" —
 * they price an original panel and a compatible one differently, and a customer
 * choosing between two shops is really choosing between those grades. Flattening
 * that to one number is what made every shop look identical.
 */
const QUALITY_TIERS = [
  { code: 'oem', label: 'OEM / Genuine', hint: 'Manufacturer channel' },
  { code: 'premium', label: 'Premium', hint: 'High-grade compatible' },
  { code: 'standard', label: 'Standard', hint: 'Budget compatible' },
];

/** Key for one price cell — a repair, at a model, at a grade. */
function cellKey(repairCode, qualityCode) {
  return `${repairCode}::${qualityCode || '_'}`;
}

/**
 * One repair, priced for the model on screen.
 *
 * Collapsed it is a summary; expanded it offers a box per part grade — one
 * price per grade, because the grade is what the customer is actually buying.
 * No Zappy band is fetched or shown: the provider names their own number.
 */
function PriceRow({
  repair, values, onChange, existing, onRemove,
}) {
  const t = useServiceProT();
  const [open, setOpen] = useState(false);

  const tiers = repair.usesPart ? QUALITY_TIERS : [{ code: '', label: 'Your price', hint: '' }];

  function toggle() {
    setOpen((v) => !v);
  }

  // What is already live or awaiting review, so an edit starts from the truth.
  const live = tiers
    .map((tier) => existing.get(cellKey(repair.code, tier.code)))
    .filter(Boolean);
  const typed = tiers.filter((tier) => values[cellKey(repair.code, tier.code)]);

  return (
    <div className="relative rounded-2xl border border-slate-200 bg-white">
      {/* One tap: stop offering this job (undo in the message). */}
      {onRemove && (
        <button type="button" onClick={() => onRemove(repair)} aria-label={t('sp.stop_offering_name', 'Stop offering {name}').replace('{name}', repair.name)} title={t('sp.stop_offering_this_job', 'Stop offering this job')}
          className="absolute right-2 top-2 z-10 flex h-8 w-8 items-center justify-center rounded-full text-slate-400 hover:bg-rose-50 hover:text-rose-600">
          <X size={16} />
        </button>
      )}
      <button onClick={toggle} className={`flex w-full items-center gap-3 p-3.5 text-left ${onRemove ? 'pr-11' : ''}`}>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-[#0F172A]">{repair.name}</span>
          {live.length ? (
            <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              {live.map((row) => (
                <span key={row._id} className="flex items-center gap-1">
                  <span className="text-[12px] font-black text-[#0F172A]">{rupees(row.totalPaise)}</span>
                  {row.qualityCode && (
                    <span className="text-[10px] font-semibold uppercase text-slate-400">{row.qualityCode}</span>
                  )}
                  {!['approved', 'auto_approved'].includes(row.approvalStatus) && (
                    <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-[9.5px] font-bold text-amber-700">
                      {row.approvalStatus === 'rejected' ? t('sp.rejected', 'rejected') : t('sp.in_review', 'in review')}
                    </span>
                  )}
                </span>
              ))}
            </span>
          ) : typed.length ? (
            <span className="mt-0.5 block text-[11px] font-semibold text-zappy-600">
              {(typed.length === 1 ? t('sp.n_price_typed_not_saved_yet', '{n} price typed - not saved yet') : t('sp.n_prices_typed_not_saved_yet', '{n} prices typed - not saved yet')).replace('{n}', typed.length)}
            </span>
          ) : (
            <span className="mt-0.5 block text-[11px] font-semibold text-amber-600">{t('sp.no_price_yet', 'No price yet')}</span>
          )}
        </span>
        <ChevronRight size={16} className={`shrink-0 text-slate-300 transition ${open ? 'rotate-90' : ''}`} />
      </button>

      {open && (
        <div className="border-t border-slate-100 p-3.5">
          {/*
            * No band is shown here on purpose.
            *
            * Zappy still keeps a reference internally to catch a price that is
            * wildly wrong, but showing "₹1,400–₹1,800" to the person about to
            * type a number just anchors them to it — every provider converges
            * on the same figure and the marketplace stops competing. They quote
            * what the job is worth to them; the review catches the outliers.
            */}
          {repair.usesPart && (
            <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
              {(() => { const m = t('sp.quote_the_b_final_price_b_the_customer_pays_part_included_fill_only_the_grades_you_actually_fit', 'Quote the <b>final price</b> the customer pays, part included. Fill only the grades you actually fit.').split(/<b>|<\/b>/); return <>{m[0]}<strong className="font-bold text-slate-700">{m[1]}</strong>{m[2]}</>; })()}
            </p>
          )}

          <div className="mt-2 space-y-2">
            {tiers.map((tier) => {
              const k = cellKey(repair.code, tier.code);
              const row = existing.get(k);
              return (
                <div key={tier.code || 'flat'} className="flex items-center gap-2">
                  <div className="w-28 shrink-0">
                    <p className="text-[12px] font-bold text-slate-700">{t(labelKey(tier.label), tier.label)}</p>
                    {tier.hint && <p className="text-[10px] text-slate-400">{t(labelKey(tier.hint), tier.hint)}</p>}
                  </div>
                  <div className="relative flex-1">
                    <IndianRupee size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="number"
                      inputMode="numeric"
                      className="input w-full !pl-8 text-sm"
                      placeholder={row ? String(Math.round(row.totalPaise / 100)) : t('sp.not_offered', 'Not offered')}
                      value={values[k] ?? ''}
                      onChange={(e) => onChange(k, e.target.value)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * What you charge — brand, then model, then each job.
 *
 * The old version asked for ONE price per repair across every device, which is
 * not a price any technician would give: a screen for a Redmi and a screen for
 * an iPhone 16 Pro Max are not the same job or the same part. So this walks the
 * same path the trade thinks in — pick the brand, pick the model, then say what
 * that model costs for each job you do, at each part grade you fit.
 *
 * The first entry in every brand is a baseline covering every model of that
 * brand. That is not a shortcut bolted on: a brand-level row is what the pricing
 * hierarchy falls back to when a model has no row of its own, so a provider can
 * set a sensible default once and override only the handsets that differ,
 * instead of typing 150 model sheets before they can take a booking.
 */
// Every live price up or down by a whole %, always from the normal price so changes never stack; 0 puts them back.
function AdjustAllPrices({ vertical, rows }) {
  const t = useServiceProT();
  const [adjustAll, { isLoading: adjusting }] = useAdjustRepairProviderPricingMutation();
  const [percent, setPercent] = useState('');
  if (!rows.length) return null;
  async function apply(pct) {
    if (!Number.isInteger(pct) || pct < -50 || pct > 100) return toast.error(t('sp.enter_a_whole_number_from_50_to_100', 'Enter a whole number from -50 to 100'));
    try {
      const res = await adjustAll({ vertical, percent: pct }).unwrap();
      toast.success(res.note);
      setPercent('');
    } catch (err) {
      toast.error(err?.data?.error || t('sp.could_not_change_prices_try_again', 'Could not change prices. Try again.'));
    }
  }
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-3">
      <p className="text-sm font-bold text-slate-800">{t('sp.change_all_prices', 'Change all prices')}</p>
      <p className="mt-0.5 text-xs text-slate-500">{t('sp.raise_or_lower_every_price_at_once_it_always_counts_from_your_normal_prices', 'Raise or lower every price at once. It always counts from your normal prices.')}</p>
      <div className="mt-2 flex items-center gap-2">
        <input type="number" inputMode="numeric" min={-50} max={100} placeholder="10" value={percent} onChange={(e) => setPercent(e.target.value)}
          className="input w-24 text-sm" aria-label={t('sp.percent_change', 'Percent change')} />
        <span className="text-sm font-bold text-slate-500">%</span>
        <button type="button" disabled={adjusting || !percent} onClick={() => apply(Number(percent))}
          className="rounded-xl bg-zappy-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">{t('sp.apply', 'Apply')}</button>
      </div>
      {rows.some((r) => r.normalPaise != null) && (
        <button type="button" disabled={adjusting} onClick={() => apply(0)}
          className="mt-2 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm font-bold text-slate-700 disabled:opacity-50">{t('sp.back_to_normal_prices', 'Back to normal prices')}</button>
      )}
    </div>
  );
}

// The notes and tools above the price list: how pricing works, change all prices, the inspection fee.
function PricingTop({ vertical, rows }) {
  return (
    <>
      <PriceNotice />
      <AdjustAllPrices vertical={vertical} rows={rows} />
      <InspectionFeeCard vertical={vertical} />
    </>
  );
}

function PricingStep({ vertical, isShop, onBack, onNext }) {
  const t = useServiceProT();
  const { data: verticalList } = useRepairVerticalsQuery();
  const { data: catalog } = useRepairWorkCatalogQuery({ vertical });
  const { data: pricing, isLoading, refetch } = useRepairProviderPricingQuery(vertical);
  const [bulkSave, { isLoading: saving }] = useBulkRepairProviderPricingMutation();

  const brandCodes = catalog?.brands || [];
  const [saveWork] = useSaveRepairCapabilitiesMutation();

  /**
   * Take one job off this provider's work in a tap, from the price list, and
   * offer to put it back. Saved the same way as the work step, so the job
   * stops being offered to customers too.
   */
  async function setWork(codes) {
    const all = [...new Set((catalog?.groups || []).flatMap((g) => g.repairs).map((r) => r.code))];
    return saveWork({
      vertical, repairCodes: codes, candidateCodes: all, brandCodes,
      skillLevel: catalog?.skillLevel || 2, serviceModes: workModesFor(vertical),
    }).unwrap();
  }
  async function removeJob(repair) {
    const before = claimed.map((r) => r.code);
    try {
      await setWork(before.filter((c) => c !== repair.code));
      toast((tt) => (
        <span className="flex items-center gap-3 text-sm">
          {t('sp.name_removed', '{name} removed').replace('{name}', repair.name)}
          <button type="button" className="font-bold text-zappy-600"
            onClick={() => { toast.dismiss(tt.id); setWork(before).catch(() => toast.error(t('sp.could_not_put_it_back_tick_it_again_in_the_work_step', 'Could not put it back. Tick it again in the work step.'))); }}>
            {t('sp.undo', 'Undo')}
          </button>
        </span>
      ), { duration: 6000 });
    } catch (err) {
      toast.error(err?.data?.error || t('sp.that_did_not_go_through_please_try_again', 'That did not go through. Please try again.'));
    }
  }
  const [brand, setBrand] = useState(null);
  // undefined = the model list; null = the brand-level baseline; a code = that
  // specific model. The name is held alongside it because the list it came from
  // reloads when the search changes, and the open sheet must keep its title.
  const [model, setModel] = useState(undefined);
  const [modelLabel, setModelLabel] = useState('');
  const [search, setSearch] = useState('');
  const [values, setValues] = useState({});

  const activeBrand = brand || brandCodes[0] || null;

  const { data: brandsData } = useRepairBrandsQuery(vertical);
  const searchSettled = useDebounced(search.trim());
  const { data: modelsData, isFetching: loadingModels } = useRepairModelsQuery(
    // Searching server-side rather than filtering the loaded page: the endpoint
    // returns 50 at a time, and a brand that grows past that would otherwise
    // have models that exist but can never be found.
    { vertical, brandCode: activeBrand, q: searchSettled || undefined },
    { skip: !activeBrand },
  );

  // One row per job: a repair listed under two headings is still one price.
  const claimed = useMemo(() => {
    const byCode = new Map();
    for (const r of (catalog?.groups || []).flatMap((g) => g.repairs)) {
      if (r.selected && !byCode.has(r.code)) byCode.set(r.code, r);
    }
    return [...byCode.values()];
  }, [catalog]);

  /** The provider's live rows, indexed by the exact cell they belong to. */
  const existing = useMemo(() => {
    const map = new Map();
    for (const row of pricing?.pricing || []) {
      if ((row.brandCode || null) !== (activeBrand || null)) continue;
      if ((row.modelCode || null) !== (model ?? null)) continue;
      map.set(cellKey(row.repairCode, row.qualityCode), row);
    }
    return map;
  }, [pricing, activeBrand, model]);

  /** How many of this provider's rows land on a given model — the list badge. */
  const pricedCountFor = useMemo(() => {
    const counts = new Map();
    for (const row of pricing?.pricing || []) {
      if ((row.brandCode || null) !== (activeBrand || null)) continue;
      const key = row.modelCode || '__brand__';
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }, [pricing, activeBrand]);

  if (isLoading) return <Spinner />;

  const brandName = (code) => brandsData?.brands?.find((b) => b.code === code)?.name || code;
  const filtered = modelsData?.models || [];

  function setValue(key, raw) {
    setValues((v) => ({ ...v, [key]: raw }));
  }

  function openSheet(modelCode, label = '') {
    setModel(modelCode);
    setModelLabel(label);
    setValues({});
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function saveSheet() {
    const rows = [];
    for (const [key, raw] of Object.entries(values)) {
      const amount = Number(raw);
      if (!raw || !amount || amount <= 0) continue;
      const [repairCode, qualityPart] = key.split('::');
      const repair = claimed.find((r) => r.code === repairCode);
      rows.push({
        repairCode,
        brandCode: activeBrand,
        modelCode: model ?? null,
        qualityCode: qualityPart === '_' ? null : qualityPart,
        totalPaise: Math.round(amount * 100),
        warrantyDays: repair?.warrantyDays || 0,
      });
    }

    if (!rows.length) return toast.error(t('sp.enter_at_least_one_price', 'Enter at least one price'));

    try {
      const res = await bulkSave({ vertical, rows }).unwrap();
      if (res.rejectedCount) {
        toast.error(res.note, { duration: 6000 });
      } else {
        toast.success(res.note);
      }
      setValues({});
      setModel(undefined);
      refetch();
    } catch (err) {
      toast.error(err?.data?.error || t('sp.could_not_save_those_prices', 'Could not save those prices'));
    }
  }

  /* The price sheet for one model (or the brand baseline) */
  if (model !== undefined) {
    const label = model === null
      ? t('sp.every_name_model', 'Every {name} model').replace('{name}', brandName(activeBrand))
      : modelLabel || model;

    return (
      <StepShell
        title={label}
        hint={model === null
          ? t('sp.a_starting_price_for_the_whole_brand_any_model_you_price_separately_overrides_this', 'A starting price for the whole brand. Any model you price separately overrides this.')
          : t('sp.your_final_price_for_this_model_part_and_labour_together', 'Your final price for this model - part and labour together.')}
        onBack={() => { setModel(undefined); setValues({}); }}
        onNext={saveSheet}
        nextLabel={saving ? t('sp.saving', 'Saving…') : t('sp.save_prices', 'Save prices')}
        busy={saving}
      >
        {partsQuotedSeparately(vertical, verticalList?.items) && (
          <p className="mb-3 rounded-xl border border-zappy-100 bg-zappy-50 px-3 py-2.5 text-[12.5px] font-semibold leading-relaxed text-zappy-800">{t(labelKey(PARTS_NOTE.partner), PARTS_NOTE.partner)}</p>
        )}
        {!claimed.length ? (
          <div className="rounded-2xl border border-dashed border-slate-200 p-5 text-center">
            <p className="text-sm font-bold text-slate-700">{t('sp.no_jobs_selected_yet', 'No jobs selected yet')}</p>
            <p className="mt-0.5 text-xs text-slate-500">{t('sp.go_back_and_tick_the_work_you_do_first', 'Go back and tick the work you do first.')}</p>
          </div>
        ) : (
          <div className="space-y-2">
            {claimed.map((r) => (
              <PriceRow
                key={r.code}
                repair={r}
                values={values}
                onChange={setValue}
                existing={existing}
                onRemove={claimed.length > 1 ? removeJob : undefined}
              />
            ))}
          </div>
        )}
      </StepShell>
    );
  }

  /* Brand, then the model list */
  return (
    <StepShell
      title={t('sp.what_do_you_charge', 'What do you charge?')}
      hint={t('sp.set_your_own_price_for_each_job_per_brand_change_a_single_model_only_where_you_charge_differently', 'Set your own price for each job, per brand. Change a single model only where you charge differently.')}
      onBack={onBack}
      onNext={onNext}
      nextLabel={pricing?.pricing?.length ? t('sp.continue', 'Continue') : t('sp.skip_for_now', 'Skip for now')}
    >
      <PricingTop vertical={vertical} rows={pricing?.pricing || []} />
      {!brandCodes.length && (
        <div className="rounded-2xl border border-dashed border-slate-200 p-5 text-center">
          <p className="text-sm font-bold text-slate-700">{t('sp.no_brands_chosen_yet', 'No brands chosen yet')}</p>
          <p className="mt-0.5 text-xs text-slate-500">{t('sp.go_back_to_the_first_step_and_pick_the_brands_you_handle', 'Go back to the first step and pick the brands you handle.')}</p>
        </div>
      )}

      {brandCodes.length > 0 && (
        <>
          <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1">
            {brandCodes.map((code) => (
              <button
                key={code}
                onClick={() => { setBrand(code); setSearch(''); }}
                className={`shrink-0 rounded-xl px-3.5 py-2 text-xs font-bold transition ${
                  activeBrand === code ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {brandName(code)}
              </button>
            ))}
          </div>


          {/* The brand-wide baseline, before the individual handsets. */}
          <button
            onClick={() => openSheet(null)}
            className="mt-3 flex w-full items-center gap-3 rounded-2xl border border-zappy-200 bg-zappy-50/60 p-3.5 text-left"
          >
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-bold text-zappy-900">
                {t('sp.every_name_model', 'Every {name} model').replace('{name}', brandName(activeBrand))}
              </span>
              <span className="mt-0.5 block text-[11px] text-zappy-700">
                {pricedCountFor.get('__brand__')
                  ? (pricedCountFor.get('__brand__') === 1 ? t('sp.n_price_set_used_where_a_model_has_none_of_its_own', '{n} price set - used where a model has none of its own') : t('sp.n_prices_set_used_where_a_model_has_none_of_its_own', '{n} prices set - used where a model has none of its own')).replace('{n}', pricedCountFor.get('__brand__'))
                  : t('sp.set_one_price_sheet_that_covers_the_whole_brand', 'Set one price sheet that covers the whole brand')}
              </span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-zappy-400" />
          </button>

          <div className="relative mt-3">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              className="input w-full !pl-9 text-sm"
              placeholder={t('sp.search_name_models', 'Search {name} models').replace('{name}', brandName(activeBrand))}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          {loadingModels ? <Spinner pad="py-8" /> : (
            <div className="mt-2 space-y-1.5">
              {filtered.map((m) => {
                const count = pricedCountFor.get(m.code) || 0;
                return (
                  <button
                    key={m.code}
                    onClick={() => openSheet(m.code, m.name)}
                    className="flex w-full items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3 text-left transition hover:border-zappy-200"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold text-[#0F172A]">{m.name}</span>
                      <span className={`mt-0.5 block text-[11px] font-semibold ${
                        count ? 'text-emerald-600' : 'text-slate-400'
                      }`}>
                        {count ? (count === 1 ? t('sp.n_price_set', '{n} price set') : t('sp.n_prices_set', '{n} prices set')).replace('{n}', count) : t('sp.uses_the_brand_price', 'Uses the brand price')}
                      </span>
                    </span>
                    <ChevronRight size={15} className="shrink-0 text-slate-300" />
                  </button>
                );
              })}

              {!filtered.length && !loadingModels && (
                <p className="py-6 text-center text-xs text-slate-400">
                  {search
                    ? t('sp.no_brand_model_matches_q', 'No {brand} model matches "{q}".').replace('{brand}', brandName(activeBrand)).replace('{q}', search)
                    : t('sp.no_models_listed_for_this_brand_yet', 'No models listed for this brand yet.')}
                </p>
              )}

              {/* §67 — the catalog is never presented as complete. */}
              <p className="pt-2 text-center text-[11px] text-slate-400">
                {t('sp.model_not_listed_set_the_brand_price_above_it_covers_every_model_including_ones_we_have_not_added_yet', 'Model not listed? Set the brand price above - it covers every model, including ones we have not added yet.')}
              </p>
            </div>
          )}
        </>
      )}
      {isShop && claimed.length > 0 && <WarrantySettings vertical={vertical} claimed={claimed} rows={pricing?.pricing || []} onSaved={refetch} />}
    </StepShell>
  );
}

/** An approved service with nothing to set up here (pet care, helping): say so, and what brings its jobs. */
function ReadyService({ name, isShop, onHours }) {
  const t = useServiceProT();
  return (
    <div className="space-y-3">
      <div className="card flex items-start gap-3">
        <CheckCircle2 size={20} className="mt-0.5 shrink-0 text-emerald-600" />
        <div>
          <p className="font-bold text-[#0F172A]">{t('sp.name_is_ready', '{name} is ready').replace('{name}', name)}</p>
          <p className="mt-0.5 text-[13px] leading-relaxed text-slate-600">
            {isShop ? t('sp.nothing_to_set_up_here_jobs_near_you_come_to_your_shop_while_it_is_open', 'Nothing to set up here. Jobs near you come to your shop while it is open.') : t('sp.nothing_to_set_up_here_jobs_near_you_ring_while_you_are_online_and_bookings_for_later_come_inside_your_hours', 'Nothing to set up here. Jobs near you ring while you are online, and bookings for later come inside your hours.')}
          </p>
        </div>
      </div>
      <button type="button" onClick={onHours} className="btn-secondary w-full">{isShop ? t('sp.shop_hours', 'Shop & hours') : t('sp.set_my_hours', 'Set my hours')}</button>
    </div>
  );
}

/* Flow */

export default function ProviderRepairSetupPage() {
  const t = useServiceProT();
  const nav = useNavigate();
  const { data: onboarding } = useProviderOnboardingStatusQuery();

  // Every approved service has a tab: repairs have steps; the rest (pet care,
  // helping) need nothing set here, and say so, rather than vanishing.
  const others = (onboarding?.enrolments || [])
    .filter((e) => e.status === 'approved' && !e.line?.repairVertical)
    .map((e) => ({ key: `line:${e.lineCode}`, code: e.lineCode, domain: e.line?.domainCode || '', name: e.line?.name || e.lineCode.replace(/_/g, ' ') }));
  // Approved services first, else the ones they picked and are waiting on; never a default trade (a vehicles partner was shown phone repair).
  const verticals = onboarding?.repairVerticals?.length ? onboarding.repairVerticals : (onboarding?.chosenVerticals || []);
  const tabs = [...verticals, ...others.map((o) => o.key)];
  const [vertical, setVertical] = useState(null);
  const active = vertical && tabs.includes(vertical) ? vertical : tabs[0];
  const other = others.find((o) => o.key === active) || null;

  const [step, setStep] = useState('brands');

  useScrollTopOnChange(step);
  const [brandCodes, setBrandCodes] = useState(null);
  const [cityCode, setCityCode] = useState('');

  const { data: work } = useRepairWorkCatalogQuery({ vertical: active }, { skip: !active || !!other });

  // Seed brands from what they already claim, so a return visit is not blank.
  useEffect(() => {
    if (work && brandCodes === null) setBrandCodes(work.brands || []);
  }, [work, brandCodes]);

  const isShop = onboarding?.providerKind === 'shop';
  // Timings are part of a shop's details (setup step one); asked here only for a shop that never gave them, decided once so the steps do not shift mid-way.
  const [askHours, setAskHours] = useState(null);
  useEffect(() => {
    if (onboarding && askHours === null) setAskHours(isShop && !onboarding.profile?.hours?.length);
  }, [onboarding, askHours, isShop]);
  const { data: services } = useRepairVerticalsQuery();
  const lineName = (v) => services?.items?.find((i) => i.vertical === v)?.name || v;
  const LABEL = { mobile: 'Phone repair', laptop: 'Laptop repair', two_wheeler: '2-wheeler repair', four_wheeler: '4-wheeler repair', water_tank_care: 'Water & tank care', bike_wash: 'Bike wash', car_wash: 'Car wash', home_cleaning: 'Home cleaning', electrician: 'Electrician', plumbing: 'Plumbing', ac_service: 'AC service' };

  // Every step shows what is really saved, read from the same data the step uses.
  const { data: areaData } = useRepairServiceAreasQuery(active, { skip: !active || !!other });
  const { data: priceData } = useRepairProviderPricingQuery(active, { skip: !active || !!other });
  const done = useMemo(() => {
    const set = new Set();
    if (brandCodes?.length) set.add('brands');
    if (work?.selectedCount) set.add('work');
    if ((areaData?.areas || []).some((a) => a.center?.coordinates?.length === 2 || a.pincodes?.length)) set.add('area');
    if (onboarding?.profile?.hours?.length) set.add('hours');
    if (priceData?.pricing?.length) { set.add('pricing'); set.add('menu'); }
    return set;
  }, [brandCodes, work, areaData, priceData, onboarding]);

  const go = (next) => { setStep(next); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  const finish = () => { toast.success(t('sp.setup_saved_you_re_ready_for_jobs', 'Setup saved - you\'re ready for jobs')); nav(isShop ? '/shop' : '/worker'); };

  // Already set up: open on the prices (what people come back to change), not
  // at step one. Every earlier step is still a tap away in the bar above.
  const [landed, setLanded] = useState(null);
  useEffect(() => {
    if (!work || landed === active) return;
    setLanded(active);
    if (work.menu) setStep('menu');
    else if (work.selectedCount && brandCodes?.length !== 0) setStep('pricing');
  }, [work, active, landed, brandCodes]);

  if (onboarding && !tabs.length) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16 text-center">
        <p className="text-[17px] font-bold text-ink-900">{t('sp.choose_your_services_first', 'Choose your services first')}</p>
        <p className="mt-1 text-[14px] text-ink-500">{t('sp.pick_the_work_you_do_its_jobs_and_prices_are_set_up_here_after_that', 'Pick the work you do. Its jobs and prices are set up here after that.')}</p>
        <button type="button" onClick={() => nav('/provider/onboarding')} className="btn-primary mt-4 px-5">{t('sp.add_a_service', 'Add a service')}</button>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F9FAFB] pb-10">
      <header className="sticky top-0 z-20 border-b border-slate-100 bg-white">
        <div className="mx-auto max-w-2xl px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              onClick={() => nav(isShop ? '/shop' : '/worker')}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100"
            >
              <ArrowLeft size={17} strokeWidth={2.5} />
            </button>
            <div className="min-w-0">
              <p className="truncate font-bold text-[#0F172A]">{other ? other.name : t('sp.set_up_name', 'Set up {name}').replace('{name}', LABEL[active] ? t(labelKey(LABEL[active]), LABEL[active]) : lineName(active))}</p>
              <p className="text-xs text-slate-400">{t('sp.a_few_quick_steps_you_can_come_back_any_time', 'A few quick steps - you can come back any time')}</p>
            </div>
          </div>

          {tabs.length > 1 && (
            <div className="mt-2.5 flex gap-1.5 overflow-x-auto pb-0.5">
              {tabs.map((v) => (
                <button
                  key={v}
                  onClick={() => { setVertical(v); setBrandCodes(null); setStep('brands'); }}
                  className={`min-w-[110px] flex-1 whitespace-nowrap rounded-xl px-2 py-2 text-xs font-bold transition ${
                    active === v ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'
                  }`}
                >
                  {LABEL[v] ? t(labelKey(LABEL[v]), LABEL[v]) : others.find((o) => o.key === v)?.name || lineName(v)}
                </button>
              ))}
            </div>
          )}

          {!other && (
            <div className="mt-2.5">
              <StepRail steps={stepsFor(!!askHours, !!work?.menu)} current={step} done={done} onJump={go} />
            </div>
          )}
        </div>
      </header>

      <div className="mx-auto max-w-2xl px-4 pt-4">
        {other?.domain === 'pet_services' ? <PetRateCard category={other.code} /> : other ? <div className="space-y-4"><PriceNotice text={t(labelKey(RUNNER_NOTICE), RUNNER_NOTICE)} /><ReadyService name={other.name} isShop={isShop} onHours={() => nav(isShop ? '/shop/profile' : '/worker/hours')} /></div> : (
        <AnimatePresence mode="wait">
          <motion.div
            key={`${active}:${step}`}
            initial={{ opacity: 0, x: 12 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -12 }}
            transition={{ duration: 0.18 }}
          >
            {/* Menu services choose their inspection fee too: every service needs one. */}
            {step === 'menu' && <><InspectionFeeCard vertical={active} /><MenuEditor vertical={active} onNext={() => go('area')} /></>}
            {step === 'brands' && brandCodes !== null && !work?.menu && (
              <BrandsStep
                vertical={active}
                selected={brandCodes}
                fresh={!work?.brands?.length}
                onChange={setBrandCodes}
                onNext={() => go('work')}
              />
            )}
            {step === 'work' && (
              <WorkStep
                vertical={active}
                cityCode={cityCode}
                brandCodes={brandCodes || []}
                onBack={() => go('brands')}
                onNext={() => go('area')}
              />
            )}
            {step === 'area' && (
              <AreaStep
                vertical={active}
                profile={onboarding?.profile}
                onBack={() => go(work?.menu ? 'menu' : 'work')}
                onNext={() => (askHours ? go('hours') : work?.menu ? finish() : go('pricing'))}
                onCity={setCityCode}
              />
            )}
            {step === 'hours' && (
              <HoursStep
                profile={onboarding?.profile}
                onBack={() => go('area')}
                onNext={() => (work?.menu ? finish() : go('pricing'))}
              />
            )}
            {step === 'pricing' && (
              <PricingStep
                vertical={active}
                isShop={isShop}
                onBack={() => go(askHours ? 'hours' : 'area')}
                onNext={finish}
              />
            )}
          </motion.div>
        </AnimatePresence>
        )}

        <button
          onClick={() => nav('/provider/onboarding')}
          className="mt-4 flex w-full items-center justify-center gap-1.5 py-2 text-xs font-semibold text-slate-400"
        >
          <ShieldCheck size={13} /> {t('sp.services_verification', 'Services & verification')}
        </button>
      </div>
    </div>
  );
}
