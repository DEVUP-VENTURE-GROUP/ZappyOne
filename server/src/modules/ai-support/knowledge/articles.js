/**
 * How support works in the apps, for the assistant to explain. Each article
 * states only what the code does (the file it was checked against is noted),
 * so the assistant never has to guess at a process.
 *
 * FAQs and policy pages are NOT here: they live in the Content collection,
 * edited by admins (Admin → Content), and the assistant reads them from there
 * (ai-support/knowledge.js). Add a pro-facing FAQ with audience "worker" and
 * the assistant can use it at once. Change these articles only when the
 * process they describe changes.
 *
 * audience: 'customer' | 'servicepro' | 'all'
 */
module.exports = [
  {
    id: 'art:support-tickets',
    audience: 'all',
    title: 'Talking to the ZappyOne team (support tickets)',
    // engagement/support-ticket.service.js SLA_HOURS, support-ticket.model.js statuses
    body: [
      'Open Help & Support (Talk to ZappyOne) and tap New message to raise a ticket. Pick a topic, add a subject and the details.',
      'The team aims to send a first reply within 1 hour for urgent tickets, 2 hours for high, 4 hours for normal and 24 hours for low priority.',
      'Ticket statuses: Open (waiting for the team), In Progress (the team is working on it), Awaiting You (the team needs your reply), Resolved, Closed.',
      'Replies arrive in the ticket and as a notification. You can reply inside the ticket while it is open. You can also email support@zappyone.com.',
    ].join('\n'),
  },
  {
    id: 'art:assistant-limits',
    audience: 'all',
    title: 'What the ZappyOne Assistant can and cannot do',
    body: [
      'The ZappyOne Assistant is an AI. It explains how ZappyOne works, looks up your own bookings, tickets and (for pros) payouts and verification status, and raises a ticket with the human team for you.',
      'It cannot issue refunds, change or release payouts, approve or reject verification, cancel or reschedule bookings, suspend or restore accounts, or decide disputes. Those are done by the ZappyOne team or by you in the app.',
      'It never needs your Aadhaar number, card number, CVV, OTP, PIN, password or bank details. Never share them in the chat.',
    ].join('\n'),
  },
  {
    id: 'art:customer-disputes',
    audience: 'customer',
    title: 'Problems with a completed booking (disputes)',
    // dispute/dispute.model.js; customer app /disputes
    body: [
      'A dispute is for a specific booking where money may need to be decided, for example poor work, damage, or a charge you disagree with. Open Help & Support → Disputes to raise or follow one.',
      'A general support ticket is for everything else: account, app problems, questions, complaints.',
      'The ZappyOne team reviews every dispute and decides the outcome. Neither the assistant nor the provider can promise a refund before that review.',
    ].join('\n'),
  },
  {
    id: 'art:customer-safety',
    audience: 'customer',
    title: 'Safety during a job (SOS)',
    // customer app tracking SosSheet; jobs.routes customer SOS
    body: [
      'If you feel unsafe during an active job, use the SOS button on the job tracking screen. It alerts the ZappyOne team straight away.',
      'In an emergency, call 112 first.',
    ].join('\n'),
  },
  {
    id: 'art:pro-payouts',
    audience: 'servicepro',
    title: 'Payouts (withdrawing your earnings)',
    // payout/payout.model.js lifecycle and money-flow comments
    body: [
      'A payout request moves through: Requested → Approved → Processing → Paid. The team may also reject a request, and a transfer that fails at the bank is marked Failed.',
      'When a payout is approved or processing, the amount is reserved from your wallet so it cannot be requested twice. If a payout fails, the amount is credited back to your wallet.',
      'Paid is final and carries the transfer reference. Questions about a specific payout that is stuck or missing need the ZappyOne team: raise a ticket with the topic Payments and dues.',
    ].join('\n'),
  },
  {
    id: 'art:pro-verification',
    audience: 'servicepro',
    title: 'Verification (KYC) status',
    // worker.model.js / shop.model.js kyc.status enum
    body: [
      'Verification statuses: Not submitted (documents not sent yet), Pending review (the team is checking your documents), Approved, Rejected (see the reason in the app and resubmit), Suspended.',
      'Only the ZappyOne team approves or rejects verification. If your review is taking long or you think a rejection is wrong, raise a ticket with the topic Verification.',
      'Never send Aadhaar numbers or document photos in the chat. Upload documents only through the verification screens in the app.',
    ].join('\n'),
  },
  {
    id: 'art:pro-onboarding',
    audience: 'servicepro',
    title: 'Joining ZappyOne as a pro or partner',
    // onboarding/ (domain → service line → per-service verification)
    body: [
      'Sign-up picks the area of work (domain), then the service lines you offer, and each service line has its own verification steps.',
      'You can take jobs for a service line once its verification is approved.',
    ].join('\n'),
  },
  {
    id: 'art:pro-single-device',
    audience: 'servicepro',
    title: 'Signed out on another device',
    // middlewares/auth.js single-device enforcement for workers
    body: [
      'A pro account can be signed in on one phone at a time. Signing in on a new phone signs the old one out, with the message "Signed in on another device".',
      'If you did not sign in elsewhere, sign in again and raise a ticket with the topic My account.',
    ].join('\n'),
  },
  {
    id: 'art:pro-safety',
    audience: 'servicepro',
    title: 'Safety on a job (pro SOS)',
    // worker/sos.service.js, worker-features.routes /sos
    body: [
      'If you feel unsafe on a job, use SOS in the ServicePro app. It alerts the ZappyOne team straight away. In an emergency, call 112 first.',
    ].join('\n'),
  },
];
