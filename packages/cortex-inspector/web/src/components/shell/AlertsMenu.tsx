/**
 * Header alert count. Opens a list; each alert jumps to its entity. Severity
 * carries a glyph and a word, never color alone.
 */
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { Alert, SessionSummary } from '../../../../src/api/types';
import { clock } from '../../lib/format';
import { useSelection } from '../../state/selection';
import { mono } from '../common/primitives';

const GLYPH: Record<Alert['severity'], string> = { warning: '▲', serious: '◆', critical: '✕' };

export function severityColor(severity: Alert['severity']): string {
  return severity === 'warning' ? 'var(--colors-warn)' : 'var(--colors-danger)';
}

export function AlertsMenu({ summary }: { summary: SessionSummary }) {
  const [open, setOpen] = useState(false);
  const { select } = useSelection();
  const alerts = [...summary.alerts].sort((a, b) => b.ts - a.ts);
  const worst = alerts.some((a) => a.severity !== 'warning') ? 'serious' : alerts.length ? 'warning' : null;
  return (
    <div className={css({ position: 'relative' })}>
      <button
        onClick={() => setOpen((o) => !o)}
        className={cx(mono, css({ fontSize: '12px', paddingX: '2', paddingY: '1', borderRadius: '4px', border: '1px solid', borderColor: 'line', background: 'transparent', color: 'muted', _hover: { borderColor: 'lineStrong' } }))}
        style={worst ? { color: severityColor(worst), borderColor: worst === 'warning' ? 'rgba(229,172,81,0.35)' : 'rgba(216,85,63,0.4)' } : undefined}
        title="alerts"
      >
        {worst ? `${GLYPH[worst]} ${alerts.length} alerts` : 'no alerts'}
      </button>
      {open && alerts.length > 0 && (
        <div className={css({ position: 'absolute', right: 0, top: '34px', zIndex: 20, width: '420px', maxHeight: '420px', overflow: 'auto', background: 'raised', border: '1px solid', borderColor: 'lineStrong', borderRadius: '8px', boxShadow: '0 12px 32px rgba(0,0,0,0.55)' })}>
          {alerts.map((a) => (
            <button
              key={a.id}
              onClick={() => {
                if (a.target) select(a.target.type === 'log' ? null : a.target);
                setOpen(false);
              }}
              className={css({ display: 'grid', gridTemplateColumns: '14px 1fr auto', gap: '2', width: '100%', textAlign: 'left', paddingY: '2.5', paddingX: '3', borderBottom: '1px solid', borderColor: 'line', background: 'transparent', _hover: { background: 'hover' }, _last: { borderBottom: 'none' } })}
            >
              <span className={mono} style={{ color: severityColor(a.severity) }}>{GLYPH[a.severity]}</span>
              <span className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', minWidth: 0 })}>
                <span className={css({ fontSize: '12.5px', color: 'fg' })}>{a.message}</span>
                <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>{a.kind.replace(/_/g, ' ')} · {a.loopPath ?? 'session'}</span>
              </span>
              <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>{clock(a.ts)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
