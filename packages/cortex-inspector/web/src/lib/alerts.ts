/** Alert grouping for the header menu: worst first, repeats folded. */
import type { Alert } from '../../../src/api/types';

const RANK: Record<Alert['severity'], number> = { critical: 0, serious: 1, warning: 2 };

export interface AlertGroup {
  key: string;
  severity: Alert['severity'];
  latest: Alert;
  all: Alert[];
}

/** Same kind, loop and message shape (numbers aside) is the same alert. */
export function groupAlerts(alerts: readonly Alert[]): AlertGroup[] {
  const groups = new Map<string, AlertGroup>();
  for (const a of alerts) {
    const key = `${a.severity}|${a.kind}|${a.loopPath ?? ''}|${a.message.replace(/\d[\d.,]*\s*[kKmM]?/g, '#')}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { key, severity: a.severity, latest: a, all: [a] });
    else {
      g.all.push(a);
      if (a.ts > g.latest.ts) g.latest = a;
    }
  }
  return [...groups.values()].sort((x, y) => RANK[x.severity] - RANK[y.severity] || y.latest.ts - x.latest.ts);
}

