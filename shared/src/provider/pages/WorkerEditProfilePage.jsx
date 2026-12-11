import LoginSecurityCard from '../../components/account/LoginSecurityCard';
import DeleteAccountSection from '../../components/account/DeleteAccountSection';
import InvitePartnersCard from '../components/InvitePartnersCard';
import ProfilePhoto from '../../components/account/ProfilePhoto';
import { useFocusField } from '../../hooks/useFocusField';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import {
  ArrowLeft, Save, User, FileText, Wrench,
  Building2, CreditCard, AlertCircle, GraduationCap,
  Target, TrendingUp, Star, ChevronRight, ShieldCheck,
  Loader2, BarChart2, Shield, KeyRound, CalendarDays,
} from 'lucide-react';
import {
  useGetWorkerMeQuery, useUpdateWorkerProfileMutation, useSetWorkerCredentialsMutation, useAccountMeQuery,
  useProviderOnboardingStatusQuery,
} from '../../services/api';
import { STAFF_PORTAL, PARTNER_ONLY } from '../staffPortal';
import toast from 'react-hot-toast';
import { PRO_GENDERS, PRO_GENDER_HINT } from '../jobFlows';
import { useServiceProT } from '../../i18n/I18nProvider';

// Skills come from the LIVE admin catalog (/api/catalog/services), never a hardcoded
// list — a hardcoded set silently drifts from the catalog, and dispatch matches
// worker.skills to order.service by exact code, so a missing code = no eligible worker.

const ALL_NAV_SECTIONS = [
  {
    title: 'Earnings & Finance', tk: 'sec.fin',
    items: [
      { to: '/worker/earnings',  Icon: BarChart2,    k: 'earnings', label: 'Earnings Breakdown',  desc: 'Per-job breakdown & payslip',      color: 'indigo' },
      { to: '/worker/goals',     Icon: Target,       k: 'goals', label: 'Earning targets',       desc: 'Daily & weekly targets',           color: 'purple' },
      { to: '/worker/bank',      Icon: Building2,    k: 'bank', label: 'Bank & UPI Accounts',  desc: 'Manage payment destinations',      color: 'blue' },
      { to: '/worker/withdraw',  Icon: CreditCard,   k: 'withdraw', label: 'Withdraw Earnings',    desc: 'Transfer to bank or UPI',          color: 'emerald' },
    ],
  },
  {
    title: 'Services & Growth', tk: 'sec.grow',
    items: [
      // Replaces "Skills & Specialisation": what a worker may do is decided by
      // verification per service, not by a list they set themselves.
      { to: '/provider/onboarding', Icon: ShieldCheck, k: 'services', label: 'Services & Verification', desc: 'What you are approved to work on', color: 'emerald' },
      { to: '/worker/training',  Icon: GraduationCap,k: 'training', label: 'Training & Certification', desc: 'Video courses + quiz certs',   color: 'rose' },
      { to: '/worker/reviews',   Icon: Star,         k: 'reviews', label: 'My reviews',               desc: 'What customers said about you', color: 'orange' },
      { to: '/worker/appeals',   Icon: AlertCircle,  k: 'appeals', label: 'Ask us to recheck',                  desc: 'If you think a penalty is wrong',            color: 'orange' },
    ],
  },
  {
    title: 'How you are doing', tk: 'sec.how',
    items: [
      { to: '/worker/goals',     Icon: TrendingUp,   k: 'zone', label: 'Zone Benchmark',       desc: 'See how you rank nearby',          color: 'cyan' },
      { to: '/worker/kyc',       Icon: Shield,       k: 'kyc', label: 'ID documents',        desc: 'Verification & compliance',        color: 'slate' },
    ],
  },
];

// Rakshak (ZappyOne staff only): no per-job money pages; their shifts, salary and leave instead.
const NAV_SECTIONS = STAFF_PORTAL
  ? [{ title: 'My work', tk: 'sec.work', items: [{ to: '/worker/shifts', Icon: CalendarDays, k: 'shifts', label: 'Shifts, salary & leave', desc: 'Book shifts, see your month', color: 'indigo' }] },
    ...ALL_NAV_SECTIONS.map((s) => ({ ...s, items: s.items.filter((i) => !PARTNER_ONLY.has(i.to)) })).filter((s) => s.items.length)]
  : ALL_NAV_SECTIONS;

// Menu icons in ZappyOne blue and ink; green for money, amber and red only where something needs attention.
const BRAND = { bg: 'bg-zappy-50', icon: 'text-zappy-600' };
const INK = { bg: 'bg-slate-100', icon: 'text-navy-900' };
const COLOR_MAP = {
  indigo: BRAND, blue: BRAND, purple: INK, cyan: INK, violet: INK, slate: INK, orange: INK,
  emerald: { bg: 'bg-emerald-50', icon: 'text-emerald-600' },
  amber: { bg: 'bg-amber-50', icon: 'text-amber-600' },
  rose: { bg: 'bg-rose-50', icon: 'text-rose-600' },
};

const GENDER_KEY = { female: 'g.female', male: 'g.male', other: 'g.other' };

export default function WorkerEditProfilePage() {
  const t = useServiceProT();
  const nav = useNavigate();
  const { data: meData, isLoading } = useGetWorkerMeQuery();
  const { data: account } = useAccountMeQuery();
  const me = meData?.worker;
  const [updateProfile, { isLoading: isSaving }] = useUpdateWorkerProfileMutation();
  const [setCredentials, { isLoading: savingCreds }] = useSetWorkerCredentialsMutation();
  /**
   * What this worker may do is read, not edited, here.
   *
   * The page used to offer the whole service catalog as tick-boxes, capped at
   * ten, and a worker became dispatchable for whatever they ticked. Approval
   * per service replaced that, so the profile reports the outcome and sends
   * them to onboarding to change it.
   */
  const { data: providerStatus } = useProviderOnboardingStatusQuery();
  const verifiedServices = (providerStatus?.enrolments ?? []).filter((e) => e.status === 'approved');

  const [name,   setName]   = useState('');
  const [bio,    setBio]    = useState('');
  const [gender, setGender] = useState(null);
  const [loaded, setLoaded] = useState(false);
  useFocusField(loaded);
  // Login credentials
  const [username, setUsername]   = useState('');

  /** Worker ID only; the password and email live in the shared Login & security card. */
  async function saveCredentials() {
    try {
      const r = await setCredentials({ username: username.trim() }).unwrap();
      toast.success(t('sp.wep.widSaved', 'Worker ID saved: {n}. Sign in with it and your password.').replace('{n}', r.username));
      setUsername('');
    } catch (err) {
      toast.error(err.data?.error || t('sp.wep.widFail', 'Could not save your Worker ID'));
    }
  }

  if (me && !loaded) {
    setName(me.name ?? '');
    setBio(me.bio ?? '');
    setGender(me.gender ?? null);
    setLoaded(true);
  }

  const handleSave = async () => {
    if (!name.trim()) return toast.error(t('sp.wep.nameReq', 'Name is required'));

    const body = {};
    if (name.trim() !== (me?.name ?? ''))  body.name   = name.trim();
    if (bio.trim()  !== (me?.bio  ?? ''))  body.bio    = bio.trim();
    if (gender !== (me?.gender ?? null)) body.gender = gender;

    if (!Object.keys(body).length) { toast.success(t('sp.wep.noChange', 'No changes')); return; }

    const res = await updateProfile(body);
    if (res.error) {
      toast.error(res.error?.data?.error || t('sp.wep.saveFail', 'Failed to save. Try again.'));
    } else {
      toast.success(t('sp.wep.updated', 'Profile updated!'));
      nav('/worker');
    }
  };

  if (isLoading || !loaded) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50">
        <Loader2 size={24} className="animate-spin text-zappy-300" />
      </div>
    );
  }

  return (
    <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} className="min-h-screen bg-slate-50 pb-12">
      <div className="bg-white border-b border-slate-100 px-4 py-4 flex items-center gap-3 sticky top-0 z-10">
        <button onClick={() => nav('/worker')} className="p-2 rounded-lg hover:bg-slate-100">
          <ArrowLeft size={20} className="text-slate-600" />
        </button>
        <h1 className="font-semibold text-slate-800">{t('sp.wep.title', 'Profile & Settings')}</h1>
        <button onClick={handleSave} disabled={isSaving}
          className="ml-auto flex items-center gap-1.5 bg-zappy-600 text-white text-xs font-bold px-3 py-1.5 rounded-lg disabled:opacity-50">
          {isSaving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
          {isSaving ? t('sp.wep.saving', 'Saving…') : t('sp.wep.save', 'Save')}
        </button>
      </div>

      <div className="max-w-lg lg:max-w-2xl mx-auto px-4 pt-5 space-y-5">

        {/* Photo (same one as the dashboard) + stats */}
        <div data-field="photo" className="bg-white rounded-2xl p-4 flex items-center gap-4 shadow-sm">
          <ProfilePhoto url={account?.photoUrl} role="worker" size={64} />
          <div className="flex-1 min-w-0">
            <p className="font-bold text-slate-800 truncate">{me?.name || t('sp.wep.yourName', 'Your Name')}</p>
            <p className="text-xs text-slate-500 mt-0.5">
              ⭐ {t('sp.wep.stats', '{r}, {n} jobs completed').replace('{r}', me?.rating?.toFixed(1) ?? '-').replace('{n}', me?.completedJobs ?? 0)}
            </p>
          </div>
          {me?.trust?.isVerified && (
            <span className="flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded-full">
              <Shield size={9} /> {t('sp.wep.verified', 'Verified')}
            </span>
          )}
        </div>

        {/* Name */}
        <div data-field="name" className="bg-white rounded-2xl p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-3">
            <User size={15} className="text-zappy-500" />
            <span className="text-sm font-semibold text-slate-700">{t('sp.wep.display', 'Display Name')}</span>
          </div>
          <input value={name} onChange={e => setName(e.target.value)} maxLength={100} placeholder={t('sp.wep.fullName', 'Your full name')}
            className="w-full rounded-xl border border-slate-200 px-4 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-zappy-300 transition" />
        </div>

        {/* Bio */}
        <div className="bg-white rounded-2xl p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-3">
            <FileText size={15} className="text-zappy-500" />
            <span className="text-sm font-semibold text-slate-700">{t('sp.wep.bio', 'Bio')}</span>
            <span className="ml-auto text-xs text-slate-400">{bio.length}/300</span>
          </div>
          <textarea value={bio} onChange={e => setBio(e.target.value)} maxLength={300} rows={3}
            placeholder={t('sp.wep.bioPh', 'Describe your experience - shown to customers when they view your profile…')}
            className="w-full rounded-xl border border-slate-200 px-4 py-2.5 text-sm text-slate-800 resize-none focus:outline-none focus:ring-2 focus:ring-zappy-300 transition" />
        </div>

        <div className="bg-white rounded-2xl p-5 shadow-sm">
          <span className="text-sm font-semibold text-slate-700">{t('sp.wep.gender', 'Gender')}</span>
          <p className="mt-0.5 mb-3 text-xs text-slate-500">{PRO_GENDER_HINT === 'Optional. Customers who ask for a woman or a man pro (beauty, massage) are matched only with pros who set it.' ? t('sp.wep.genderHint', 'Optional. Customers who ask for a woman or a man pro (beauty, massage) are matched only with pros who set it.') : PRO_GENDER_HINT}</p>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t('sp.wep.gender', 'Gender')}>
            {PRO_GENDERS.map(([value, label]) => (
              <button key={value} type="button" role="radio" aria-checked={gender === value} onClick={() => setGender(gender === value ? null : value)}
                className={`rounded-full border px-4 py-1.5 text-sm font-semibold ${gender === value ? 'border-zappy-600 bg-zappy-50 text-zappy-700' : 'border-slate-200 text-slate-600'}`}>{GENDER_KEY[value] ? t('sp.wep.' + GENDER_KEY[value], label) : label}</button>
            ))}
          </div>
        </div>

        {/*
          Services, not skills.
          A worker used to tick up to ten codes here and become dispatchable for
          all of them, with nothing verified behind the claim. That decision now
          belongs to onboarding, where each service is approved on its own
          evidence - so this card reports the outcome and links there.
        */}
        <div className="bg-white rounded-2xl p-5 shadow-sm">
          <div className="flex items-center gap-2 mb-3">
            <ShieldCheck size={15} className="text-emerald-500" />
            <span className="text-sm font-semibold text-slate-700">{t('sp.wep.verifiedFor', 'Services you\'re verified for')}</span>
          </div>

          {verifiedServices.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {verifiedServices.map((e) => (
                <span
                  key={e._id}
                  className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-700"
                >
                  <ShieldCheck size={11} strokeWidth={2.4} />
                  {e.line?.name || e.lineCode}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500">
              {t('sp.wep.noneYet', 'Nothing yet - choose what you work on and get verified to start receiving jobs.')}
            </p>
          )}

          <button
            onClick={() => nav('/provider/onboarding')}
            className="mt-3 flex items-center gap-0.5 text-xs text-zappy-600 hover:underline"
          >
            {t('sp.wep.manage', 'Manage services & verification')} <ChevronRight size={11} />
          </button>
        </div>

        <LoginSecurityCard />

        {/* Worker ID: an easy name to sign in with instead of a phone number. */}
        <div className="rounded-card border border-line bg-white p-4">
          <div className="flex items-center gap-2">
            <KeyRound size={15} className="text-zappy-600" />
            <span className="text-[15px] font-bold text-ink-900">{t('sp.wep.wid', 'Worker ID')}</span>
          </div>
          <p className="mt-0.5 text-[13px] text-ink-500">
            {me?.username ? t('sp.wep.widYours', 'Yours is {n}. Sign in with it and your password.').replace('{n}', me.username) : t('sp.wep.widOpt', 'Optional: a short ID to sign in with instead of your phone number.')}
          </p>
          <div className="mt-3 flex gap-2">
            <input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))} maxLength={30}
              placeholder={me?.username || t('sp.wep.widPh', 'e.g. ravi_kumar')} className="input min-w-0 flex-1" aria-label={t('sp.wep.wid', 'Worker ID')} />
            <button onClick={saveCredentials} disabled={savingCreds || username.trim().length < 3} className="btn-primary px-4">
              {savingCreds && <Loader2 size={14} className="animate-spin" />} {t('sp.wep.save', 'Save')}
            </button>
          </div>
        </div>

        {/* Navigation hub */}
        {NAV_SECTIONS.map(section => (
          <div key={section.title}>
            <p className="text-xs font-bold text-slate-500 uppercase tracking-wider px-1 mb-2">{t('sp.wep.' + section.tk, section.title)}</p>
            <div className="bg-white rounded-2xl shadow-sm overflow-hidden divide-y divide-slate-100">
              {section.items.map(({ to, Icon, label, desc, color, k }) => {
                const c = COLOR_MAP[color] ?? COLOR_MAP.slate;
                return (
                  <button key={to + label} onClick={() => nav(to)}
                    className="w-full flex items-center gap-3 p-4 hover:bg-slate-50 active:bg-slate-100 transition text-left">
                    <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${c.bg}`}>
                      <Icon size={16} className={c.icon} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-slate-800">{t('sp.wep.' + k, label)}</p>
                      <p className="text-xs text-slate-500 truncate">{t('sp.wep.' + k + 'D', desc)}</p>
                    </div>
                    <ChevronRight size={14} className="text-slate-300 shrink-0" />
                  </button>
                );
              })}
            </div>
          </div>
        ))}

        <InvitePartnersCard />
        <DeleteAccountSection />
      </div>
    </motion.div>
  );
}
