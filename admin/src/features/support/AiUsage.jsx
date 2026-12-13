import { lazy, Suspense, useState } from 'react';
import { Card, Spinner } from '../../ui/kit';
import { ChevronDown, ChevronUp, Gauge } from 'lucide-react';

// The panel's body is its own chunk: fetched the first time the panel is opened, never on other routes
// or while it stays closed (admin's lazy() convention: config/sections.jsx, ServicesHub.jsx).
const AiUsagePanel = lazy(() => import('./aiUsage/AiUsagePanel'));

/**
 * The assistant's token use and estimated cost, per UTC day and month, and today's platform-wide budget,
 * on the Support page (support area; the server checks support:read on /support/ai/usage).
 */
export default function AiUsage() {
  const [open, setOpen] = useState(false);
  return (
    <Card className="p-4">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="w-full flex items-center gap-2 text-left">
        <Gauge size={16} className="text-violet-600" />
        <span className="text-sm font-semibold text-slate-800 flex-1">AI assistant usage and budget</span>
        {open ? <ChevronUp size={16} className="text-slate-400" /> : <ChevronDown size={16} className="text-slate-400" />}
      </button>
      {open ? (
        <div className="mt-3">
          <Suspense fallback={<Spinner />}>
            <AiUsagePanel />
          </Suspense>
        </div>
      ) : null}
    </Card>
  );
}
