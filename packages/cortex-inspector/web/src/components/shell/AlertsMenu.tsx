/**
 * Header alert count. Opens a list, worst first, with repeats of the same
 * alert grouped. Each alert jumps to its entity. Severity carries an icon and
 * a word, never color alone. Closes on Escape or a click outside.
 */
import { Warning, WarningOctagon, XCircle } from '@phosphor-icons/react';
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { Alert, SessionSummary } from '../../../../src/api/types';
import { groupAlerts } from '../../../../src/analysis/alert-groups';
import { clock } from '../../lib/format';
import { useSelection } from '../../state/selection';
import { mono } from '../common/primitives';
import { useDismiss } from '../../lib/useDismiss';

const ICON = { warning: Warning, serious: WarningOctagon, critical: XCircle } as const;

export function severityColor(severity: Alert['severity']): string {
  return severity === 'warning' ? 'var(--colors-warn)' : 'var(--colors-danger)';
}

export function AlertsMenu({ summary }: { summary: SessionSummary }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss<HTMLDivElement>(open, () => setOpen(false));
  const { select } = useSelection();
  const groups = groupAlerts(summary.alerts);
  const worst = groups[0]?.severity ?? null;
  const Icon = worst ? ICON[worst] : null;
  const jump = (a: Alert) => {
    if (a.target) select(a.target.type === 'log' ? null : a.target);
    setOpen(false);
  };
  return (
    <div ref={ref} className={css({ position: 'relative' })}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="menu"
        disabled={!worst}
        className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '12px', paddingX: '2', paddingY: '1', borderRadius: '4px', border: '1px solid', borderColor: 'line', background: 'transparent', color: 'muted', _hover: { borderColor: 'lineStrong' } }))}
        style={worst ? { color: severityColor(worst), borderColor: worst === 'warning' ? 'rgba(229,172,81,0.35)' : 'rgba(216,85,63,0.4)' } : undefined}
      >
        {Icon && <Icon size={13} weight="fill" aria-hidden />}
        {worst ? `${summary.alerts.length} ${summary.alerts.length === 1 ? 'alert' : 'alerts'}` : 'no alerts'}
      </button>
      {open && groups.length > 0 && (
        <div role="menu" className={css({ position: 'absolute', right: 0, top: '34px', zIndex: 20, width: '440px', maxHeight: '460px', overflow: 'auto', background: 'raised', border: '1px solid', borderColor: 'lineStrong', borderRadius: '8px', boxShadow: '0 12px 32px rgba(0,0,0,0.55)' })}>
          {groups.map((g) => {
            const GIcon = ICON[g.severity];
            const a = g.latest;
            return (
              <div key={g.key} className={css({ borderBottom: '1px solid', borderColor: 'line', _last: { borderBottom: 'none' } })}>
                <button
                  role="menuitem"
                  onClick={() => jump(a)}
                  className={css({ display: 'grid', gridTemplateColumns: '16px 1fr auto', gap: '2', width: '100%', textAlign: 'left', paddingY: '2.5', paddingX: '3', background: 'transparent', _hover: { background: 'hover' } })}
                >
                  <GIcon size={14} weight="fill" aria-hidden style={{ color: severityColor(g.severity), marginTop: 2 }} />
                  <span className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', minWidth: 0 })}>
                    <span className={css({ fontSize: '12.5px', color: 'fg' })}>{a.message}</span>
                    <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>
                      {g.severity} · {a.kind.replace(/_/g, ' ')} · {a.loopPath ?? 'session'}
                    </span>
                  </span>
                  <span className={cx(mono, css({ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.5', fontSize: '11px', color: 'faint' }))}>
                    {g.all.length > 1 && <span className={css({ color: 'muted' })}>×{g.all.length}</span>}
                    {clock(a.ts)}
                  </span>
                </button>
                {g.all.length > 1 && (
                  <div className={css({ display: 'flex', flexWrap: 'wrap', gap: '1', paddingLeft: '9', paddingRight: '3', paddingBottom: '2.5' })}>
                    {[...g.all]
                      .sort((x, y) => x.ts - y.ts)
                      .filter((x) => x.target && x.target.type !== 'log')
                      .map((x) => (
                        <button key={x.id} onClick={() => jump(x)} title={x.message} className={cx(mono, css({ fontSize: '11px', paddingX: '1.5', lineHeight: '18px', borderRadius: '3px', border: '1px solid', borderColor: 'line', background: 'transparent', color: 'muted', _hover: { color: 'fg', borderColor: 'lineStrong' } }))}>
                          {x.target!.id}
                        </button>
                      ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
