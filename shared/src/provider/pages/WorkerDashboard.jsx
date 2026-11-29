import { useEffect, useState, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { motion, AnimatePresence } from 'framer-motion';
import {
  LogOut, ChevronRight, ShieldCheck, X, Menu, Bell, BadgeIndianRupee, Briefcase,
  Clock, Star, MapPin, Radio, PhoneCall,
} from 'lucide-react';
import { useAccountMeQuery, useWorkforceMeQuery,
  useGetWorkerMeQuery, useGoOnlineMutation, useGoOfflineMutation, useGetEarningsQuery,
  useGetKycStatusQuery, useListNotificationsQuery, useLogoutMutation, useProviderOnboardingStatusQuery,
} from '../../services/api';
import { setOnline } from '../../modules/worker/workerSlice';
import { selectAuth, logout } from '../../modules/auth/authSlice';
import { useGeolocation } from '../../hooks/useGeolocation';
import { reverseGeocode } from '../../utils/reverseGeocode';
import { getSocket } from '../../services/socket';
import { API_BASE } from '../../services/apiBase';
import { formatPaise } from '../../utils/money';
import { ZappyWordmark } from '../../components/common/ZappyLogo';
import WorkerOnboarding from './WorkerOnboarding';
import DuesCard from '../DuesCard';
import StaffDutyCard from '../StaffDutyCard';
import LeadBoardCard from '../components/LeadBoardCard';
import StaffWaitingCard from '../StaffWaitingCard';
import { STAFF_PORTAL } from '../staffPortal';
import { STAFF_HELP_PHONE } from '../partnerPages';
import { useInWorkerFrame, useFrameGoOnline } from '../WorkerFrame';
import MyAreaChip from '../../components/worker/MyAreaChip';
import HotZonesCard from '../../components/worker/HotZonesCard';
import BusyCard from '../../components/worker/BusyCard';
import ProviderServicesCard from '../../components/provider/ProviderServicesCard';
import { useProviderJobs } from '../useProviderJobs';
import MissingPhotosCard from '../../components/worker/MissingPhotosCard';
import ActiveJobBar from '../../components/worker/ActiveJobBar';
import RateCustomerPrompt from '../../components/worker/RateCustomerPrompt';
import { last7, weekDeltaPct, hm, ratingLabel, kycBannerText } from '../workerHome';
import {
  Avatar, GreetingCard, StatCard, Panel, EarningsOverview,
  WorkerSidebar, WorkerBottomNav, OnlineControl, MENU_ITEMS, inr,
} from '../../components/worker/DashboardUI';
import toast from 'react-hot-toast';
import { useLivePoll } from '../../hooks/useSocket';
import { useI18n, useServiceProT } from '../../i18n/I18nProvider';
import { labelKey } from '../../i18n/translations';

/**
 * Rakshak home — the partner-app home every gig worker knows.
 *
 *   online switch → what's in your hands now → open work near you
 *   → today's money → the week → your tools
 *
 * Online is the master switch: while it's on, the app shares location and new
 * work rings (JobOfferHost); while it's off, nothing does. Work of every kind
 * (repair, pet, helping) comes from one source, useProviderJobs.
 */

const KINDS = ['repair', 'pet', 'helping'];

function NotifBell({ token, onTap }) {
  const t = useServiceProT();
  const { data } = useListNotificationsQuery({ page: 1, unreadOnly: true }, { skip: !token, pollingInterval: useLivePoll(60000) });
  const [bump, setBump] = useState(0);
  useEffect(() => {
    if (!token) return undefined;
    const socket = getSocket(token);
    const handler = () => setBump((b) => b + 1);
    socket.on('notification', handler);
    return () => socket.off('notification', handler);
  }, [token]);
  const count = (data?.unread ?? 0) + bump;
  return (
    <button
      type="button"
      onClick={onTap}
      aria-label={count ? t('sp.wdash.notifN', 'Notifications, {n} unread').replace('{n}', count) : t('sp.wdash.notif', 'Notifications')}
      className="relative flex h-9 w-9 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
    >
      <Bell size={17} strokeWidth={2.2} />
      {count > 0 && (
        <span className="absolute -right-1 -top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-red-500 px-0.5 text-[9px] font-bold text-white">
          {count > 99 ? '99+' : count}
        </span>
      )}
    </button>
  );
}

export default function WorkerDashboard() {
  const t = useServiceProT();
  const { lang } = useI18n();
  // ZappyOne staff see their shift and salary here (server workforce/); partners get { staff: false }.
  const { data: staffMe } = useWorkforceMeQuery();
  const nav = useNavigate();
  const dispatch = useDispatch();
  const { accessToken: token } = useSelector(selectAuth);

  const { data: meData, refetch: refetchMe } = useGetWorkerMeQuery(undefined, { pollingInterval: useLivePoll(60000), skip: !token });
  const { data: todayData } = useGetEarningsQuery('today', { skip: !token });
  const { data: weekData } = useGetEarningsQuery('week', { skip: !token });
  const { data: kycData } = useGetKycStatusQuery(undefined, { skip: !token });
  const { data: notifData } = useListNotificationsQuery({ page: 1, unreadOnly: true }, { skip: !token, pollingInterval: useLivePoll(60000) });
  const { data: providerStatus } = useProviderOnboardingStatusQuery();
  const { mine, open, notApproved } = useProviderJobs({ kinds: KINDS });
  const [goOnline] = useGoOnlineMutation();
  const [goOffline] = useGoOfflineMutation();
  const [callLogout] = useLogoutMutation();
  const { getCurrent } = useGeolocation();

  const [areaName, setAreaName] = useState(null);
  const [toggling, setToggling] = useState(false);
  const [onlineSec, setOnlineSec] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const framed = useInWorkerFrame();
  const onlineStart = useRef(null);

  const me = meData?.worker;
  const isOnline = me?.isOnline ?? false;
  const kycStatus = kycData?.kyc?.status;
  const kycApproved = kycStatus === 'approved';
  const unreadCount = notifData?.unread ?? 0;
  // Service verification collects the same documents; don't ask twice while it's in flight.
  const verificationInFlight = (providerStatus?.enrolments || []).some((e) => ['pending_review', 'approved'].includes(e.status));

  // The same photo as settings and setup: the account's, or the verified ID selfie.
  const { data: account } = useAccountMeQuery();
  const avatarUrl = account?.photoUrl || null;

  // Online clock, from the server's stamp so it survives a refresh.
  useEffect(() => {
    if (!isOnline) { onlineStart.current = null; setOnlineSec(0); return undefined; }
    const base = me?.onlineSince ? Date.parse(me.onlineSince) : (onlineStart.current ??= Date.now());
    const tick = () => setOnlineSec(Math.max(0, Math.floor((Date.now() - base) / 1000)));
    tick();
    const id = setInterval(tick, 30000);
    return () => clearInterval(id);
  }, [isOnline, me?.onlineSince]);

  useEffect(() => { dispatch(setOnline(isOnline)); }, [isOnline, dispatch]);

  // Verification can be revoked while online.
  useEffect(() => {
    if (!token) return undefined;
    const socket = getSocket(token);
    const onRejected = ({ reason }) => {
      dispatch(setOnline(false));
      toast.error(reason ? t('sp.wdash.kycRej', 'Documents not approved: {n}').replace('{n}', reason) : t('sp.wdash.kycRej2', 'ZappyOne could not approve your documents. Please send them again.'), { duration: 8000 });
      refetchMe?.();
    };
    socket.on('kyc.rejected', onRejected);
    return () => socket.off('kyc.rejected', onRejected);
  }, [token, dispatch, refetchMe, t]);

  // Location is shared app-wide while online (provider/OnlineLocation), not only on this page.

  // Opened (or reloaded) while already online: name the area from the last
  // position the server has, not only at the moment they tapped Go online.
  const lastCoords = me?.currentLocation?.coordinates;
  useEffect(() => {
    if (!isOnline || areaName || lastCoords?.length !== 2 || (!lastCoords[0] && !lastCoords[1])) return;
    reverseGeocode(lastCoords[1], lastCoords[0])
      .then(({ primary, secondary }) => setAreaName(secondary ? `${primary}, ${secondary.split(',')[0]}` : primary))
      .catch(() => {});
  }, [isOnline, areaName, lastCoords?.[0], lastCoords?.[1]]); // eslint-disable-line react-hooks/exhaustive-deps

  useFrameGoOnline(() => toggleOnline());

  // After every hook, so the hook count never changes.
  if (meData && !me?.onboardingComplete) return <WorkerOnboarding onComplete={refetchMe} />;

  async function toggleOnline() {
    if (!kycApproved) { toast.error(t('sp.wdash.needApp', 'Get approved for a service first, then go online')); nav('/provider/onboarding'); return; }
    setToggling(true);
    try {
      if (isOnline) {
        await goOffline().unwrap();
        setAreaName(null);
        toast.success(t('sp.wdash.nowOff', 'You are offline. No new work will ring.'));
      } else {
        const pos = await getCurrent();
        // The server refuses worse than 500 m (a laptop's IP guess); 100–500 m works, with a tip.
        if (pos.accuracy > 100 && pos.accuracy <= 500) {
          toast(t('sp.wdash.weak', 'Your location is not clear. Go near a window or outside.'), { duration: 5000 });
        }
        await goOnline({ lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy ?? null }).unwrap();
        toast.success(t('sp.wdash.nowOn', 'You are online. New work near you will ring.'));
        // Allowed once, a job also shows as a phone notification while this tab is in the background.
        try { if (window.Notification?.permission === 'default') window.Notification.requestPermission(); } catch { /* not supported */ }
        reverseGeocode(pos.lat, pos.lng)
          .then(({ primary, secondary }) => setAreaName(secondary ? `${primary}, ${secondary.split(',')[0]}` : primary))
          .catch(() => {});
      }
      refetchMe();
    } catch (err) {
      if (err?.data?.code === 'ON_TRIP') {
        toast.error(err.data.error);
        if (err.data.job?.link) nav(err.data.job.link);
      } else {
        toast.error(err?.data?.error || err?.message || t('sp.wdash.statusFail', 'Could not change your status'));
      }
    } finally {
      setToggling(false);
    }
  }

  function handleNav(item) {
    setDrawerOpen(false);
    if (item?.to) nav(item.to);
  }

  async function signOut() {
    try { await callLogout().unwrap(); } catch { /* signing out locally either way */ }
    dispatch(logout());
    nav('/worker/login');
  }

  const firstName = (me?.name || t('sp.wdash.there', 'there')).trim().split(/\s+/)[0];
  const initials = (me?.name || 'W').split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  const rating = ratingLabel(me);

  const week = last7(weekData?.dailyBreakdown);
  const deltaPct = weekDeltaPct(weekData?.dailyBreakdown);

  const stats = [
    // Staff are salaried (provider/staffPortal): no per-job earnings tile on Rakshak.
    ...(STAFF_PORTAL ? [] : [{ Icon: BadgeIndianRupee, tone: 'green', label: t('sp.wdash.today', 'Today'), value: inr(todayData?.earningsRupees ?? 0), sub: t('sp.wdash.earnings', 'Earnings'), onClick: () => nav('/worker/earnings') }]),
    { Icon: Briefcase, tone: 'blue', label: t('sp.wdash.jobsToday', 'Jobs today'), value: todayData?.jobs ?? 0, sub: t('sp.wdash.completed', 'Completed'), onClick: () => nav('/worker/work') },
    { Icon: Clock, tone: 'cyan', label: t('sp.wdash.online', 'Online'), value: isOnline ? hm(onlineSec) : t('sp.wdash.off', 'Off'), sub: isOnline ? t('sp.wdash.session', 'This session') : t('sp.wdash.goOnline', 'Go online') },
    { Icon: Star, tone: 'amber', label: t('sp.wdash.rating', 'Rating'), value: rating, sub: (me?.completedJobs ?? 0) === 1 ? t('sp.wdash.job1', '1 job') : t('sp.wdash.jobN', '{n} jobs').replace('{n}', me?.completedJobs ?? 0), onClick: () => nav('/worker/reviews') },
  ];

  return (
    <div className={`min-h-screen bg-[#F4F7FB] ${framed ? '' : 'lg:pl-64'}`}>
      {!framed && <WorkerSidebar activeKey="dashboard" unread={unreadCount} onNavigate={handleNav} onGoOnline={toggleOnline} isOnline={isOnline} onSignOut={signOut} />}

      <AnimatePresence>
        {drawerOpen && (
          <>
            <motion.div className="fixed inset-0 z-50 bg-black/40 lg:hidden" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setDrawerOpen(false)} />
            <motion.aside
              className="fixed inset-y-0 left-0 z-50 w-72 overflow-y-auto bg-white p-4 lg:hidden"
              initial={{ x: '-100%' }} animate={{ x: 0 }} exit={{ x: '-100%' }}
              transition={{ type: 'spring', stiffness: 400, damping: 38 }}
            >
              <div className="flex items-center justify-between px-2 py-2">
                <ZappyWordmark size={22} />
                <button type="button" onClick={() => setDrawerOpen(false)} className="rounded-full p-1.5 hover:bg-slate-100" aria-label={t('sp.wdash.closeMenu', 'Close menu')}>
                  <X size={18} className="text-slate-500" />
                </button>
              </div>
              <nav className="mt-2 space-y-1">
                {MENU_ITEMS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => handleNav(item)}
                    className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-[14px] font-semibold text-slate-600 hover:bg-slate-100"
                  >
                    <item.Icon size={18} strokeWidth={2.2} />
                    <span className="flex-1 text-left">{t(labelKey(item.label), item.label)}</span>
                  </button>
                ))}
                {STAFF_PORTAL && (
                  <a href={`tel:+91${STAFF_HELP_PHONE}`} className="flex w-full items-center gap-3 rounded-xl bg-rose-50 px-3 py-2.5 text-[14px] font-bold text-rose-700">
                    <PhoneCall size={18} /> <span>{t('sp.wdash.callHelp', 'Call ZappyOne help')}</span>
                  </a>
                )}
                <button type="button" onClick={signOut} className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-[14px] font-semibold text-rose-600 hover:bg-rose-50">
                  <LogOut size={18} /> <span>{t('sp.wdash.signOut', 'Sign out')}</span>
                </button>
              </nav>
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3 lg:px-8">
          <div className="flex min-w-0 items-center gap-2.5">
            <button type="button" className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-slate-100 lg:hidden" onClick={() => setDrawerOpen(true)} aria-label={t('sp.wdash.openMenu', 'Open menu')}>
              <Menu size={20} className="text-slate-700" />
            </button>
            <span className="lg:hidden"><ZappyWordmark size={20} /></span>
            <h1 className="hidden truncate text-[18px] font-bold text-navy lg:block">{t('sp.wdash.hello', 'Hello, {n}').replace('{n}', firstName)}</h1>
            {/* On a big screen the greeting card is not shown: where they are lives up here instead. */}
            {isOnline && (
              <span className="hidden min-w-0 lg:block">
                <MyAreaChip label={areaName} coordinates={lastCoords} live />
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 lg:gap-3">
            <div className="hidden lg:block">
              <OnlineControl isOnline={isOnline} busy={toggling} disabled={!kycApproved} onToggle={toggleOnline} />
            </div>
            <NotifBell token={token} onTap={() => nav('/worker/notifications')} />
            <button type="button" onClick={() => nav('/worker/profile')} aria-label={t('sp.wdash.profile', 'Profile')}>
              <Avatar url={avatarUrl} initials={initials} size={36} />
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-5xl flex-col gap-5 px-4 pb-28 pt-4 lg:px-8 lg:pb-10">
        {!STAFF_PORTAL && kycApproved && <MissingPhotosCard />}
        {token && kycData && !kycApproved && !verificationInFlight && (
          <button
            type="button"
            onClick={() => nav('/provider/onboarding')}
            className={`flex w-full items-center gap-3 rounded-2xl border p-3.5 text-left ${kycStatus === 'rejected' ? 'border-red-200 bg-red-50' : 'border-amber-200 bg-amber-50'}`}
          >
            <ShieldCheck size={18} className={kycStatus === 'rejected' ? 'text-red-600' : 'text-amber-600'} />
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-semibold text-navy">
                {t(kycStatus === 'pending_review' ? 'sp.wdash.kyc.pending' : kycStatus === 'rejected' ? 'sp.wdash.kyc.rejected' : 'sp.wdash.kyc.none', kycBannerText(kycStatus))}
              </span>
              <span className="block text-[12px] text-slate-500">{t('sp.wdash.verifyOnce', 'You verify once. Your ID is reused for every service you add.')}</span>
            </span>
            <ChevronRight size={18} className="shrink-0 text-slate-400" />
          </button>
        )}

        {/* ZappyOne staff: their shift, check-in and salary; everyone else: what they owe. */}
        {staffMe?.staff ? <StaffDutyCard me={staffMe} /> : STAFF_PORTAL ? <StaffWaitingCard /> : <DuesCard />}
        {/* A partner's team lead gives out their group's jobs. */}
        {me?.shopId && me?.team?.role === 'lead' && <LeadBoardCard />}
        {/* Where surge is on for their services: go there, earn more (jobs/surge). Partners only. */}
        {isOnline && !STAFF_PORTAL && !staffMe?.staff && <BusyCard />}
        {isOnline && !STAFF_PORTAL && <HotZonesCard coords={lastCoords} />}

        <div className="lg:hidden">
          <GreetingCard name={firstName} locationLabel={areaName} isOnline={isOnline} busy={toggling} disabled={!kycApproved} onToggle={toggleOnline} />
        </div>

        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:gap-3">
          {stats.map((s) => <StatCard key={s.label} {...s} />)}
        </div>

        <div className="grid gap-5 lg:grid-cols-3">
          <div className="space-y-5 lg:col-span-2">
            <Panel
              title={t('sp.wdash.inHands', 'In your hands')}
              action={<button type="button" onClick={() => nav('/worker/work')} className="text-[13px] font-semibold text-zappy-600 hover:underline">{t('sp.wdash.allWork', 'All work')}</button>}
            >
              {mine.length ? (
                <div className="space-y-2">
                  {mine.slice(0, 3).map((j) => (
                    <button
                      key={`${j.kind}-${j.id}`}
                      type="button"
                      onClick={() => nav(j.to)}
                      className="flex w-full items-center gap-3 rounded-xl bg-slate-50 px-3.5 py-3 text-left hover:bg-slate-100"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] font-semibold capitalize text-navy">{j.title}</span>
                        <span className="block truncate text-[12.5px] capitalize text-slate-500">{j.subtitle}</span>
                      </span>
                      <span className={`shrink-0 rounded-full px-2.5 py-1 text-[12px] font-semibold ${j.attention ? 'bg-amber-100 text-amber-800' : 'bg-white text-slate-600'}`}>{j.status}</span>
                      <ChevronRight size={16} className="shrink-0 text-slate-400" />
                    </button>
                  ))}
                  {mine.length > 3 && <p className="text-[12.5px] text-slate-500">{t('sp.wdash.more', 'and {n} more on your Work page').replace('{n}', mine.length - 3)}</p>}
                </div>
              ) : (
                <p className="text-[14px] text-slate-500">{t('sp.wdash.nothing', 'Nothing in hand.')} {isOnline ? t('sp.wdash.willRing', 'New work will ring when it comes in.') : t('sp.wdash.goStart', 'Go online to start getting work.')}</p>
              )}
            </Panel>

            <Panel
              title={`${t('sp.wdash.openNear', 'Open near you')}${open.length ? `, ${open.length}` : ''}`}
              action={open.length > 0 && <button type="button" onClick={() => nav('/worker/work')} className="text-[13px] font-semibold text-zappy-600 hover:underline">{t('sp.wdash.seeAll', 'See all')}</button>}
            >
              {!isOnline ? (
                <button type="button" onClick={toggleOnline} disabled={toggling} className="flex w-full items-center gap-3 rounded-xl bg-zappy-50 px-3.5 py-3 text-left">
                  <Radio size={18} className="text-zappy-600" />
                  <span className="flex-1 text-[14px] font-medium text-navy">{t('sp.wdash.goSee', 'Go online to see and take open work near you')}</span>
                  <ChevronRight size={16} className="text-slate-400" />
                </button>
              ) : open.length ? (
                <div className="space-y-2">
                  {open.slice(0, 2).map((j) => (
                    <button
                      key={`${j.kind}-${j.id}`}
                      type="button"
                      onClick={() => nav('/worker/work')}
                      className="flex w-full items-center gap-3 rounded-xl bg-slate-50 px-3.5 py-3 text-left hover:bg-slate-100"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] font-semibold capitalize text-navy">{j.service}, {j.title}</span>
                        <span className="flex items-center gap-1 truncate text-[12.5px] text-slate-500">
                          <MapPin size={12} /> {[j.km != null ? t('sp.wdash.km', '{n} km').replace('{n}', j.km) : null, j.where].filter(Boolean).join(', ')}
                        </span>
                      </span>
                      {!STAFF_PORTAL && <span className="shrink-0 text-[15px] font-bold tabular-nums text-emerald-700">{formatPaise(j.earningPaise)}</span>}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="text-[14px] text-slate-500">
                  {notApproved.length ? t('sp.wdash.getVerified', 'Get verified for more services to see open work here.') : t('sp.wdash.noOpen', 'No open work near you right now.')}
                </p>
              )}
            </Panel>
          </div>

          <div className="space-y-5">
            <ProviderServicesCard />
            {!STAFF_PORTAL && (
              <EarningsOverview
                weekRupees={weekData?.earningsRupees ?? 0}
                deltaPct={deltaPct}
                points={week.map((d) => ({ label: new Date(d.date).toLocaleDateString(`${lang}-IN`, { weekday: 'short' }), value: Math.round(d.earningsPaise / 100) }))}
                onViewDetails={() => nav('/worker/earnings')}
              />
            )}
          </div>
        </div>
      </main>
      <ActiveJobBar jobs={mine} />
      {!STAFF_PORTAL && <RateCustomerPrompt />}

      <WorkerBottomNav activeKey="dashboard" onNavigate={handleNav} />
    </div>
  );
}
