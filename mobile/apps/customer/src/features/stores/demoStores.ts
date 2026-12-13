/**
 * Seeded test stores are named "[DEMO] …" by the server's dev seed scripts
 * (onboarding/seed/run-demo-providers, pet/seed). They are not real stores and
 * are never listed to customers. The Shop model has no isDemo flag yet, so the
 * name is the only marker (backend item in docs/redesign/REPORT.md).
 */
export const isDemoStore = (s: { businessName?: string }) => /^\s*\[demo\]/i.test(s.businessName || '');
