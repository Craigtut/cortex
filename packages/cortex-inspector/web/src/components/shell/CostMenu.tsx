/**
 * Header cost readout. Shows the lifetime total when Cortex reported its own
 * accounting at attach, else what was recorded since attach. Opens a
 * breakdown: spend before attach, and recorded spend by purpose (turns,
 * observer, reflector, utility calls), with unpriced calls called out.
 */
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { SessionSummary } from '../../../../src/api/types';
import { pct, usd } from '../../lib/format';
import { useDismiss } from '../../lib/useDismiss';
import { mono } from '../common/primitives';

const PURPOSE_LABEL: Record<string, string> = {
  turn: 'agent turns',
  observer: 'memory · observer',
  reflector: 'memory · reflector',
  webfetch: 'WebFetch summaries',
  action_classifier: 'Action safety checks',
  bash_classifier: 'Bash safety checks (legacy)',
  utility: 'utility calls',
  key_validation: 'key validation',
  other: 'other',
};

/** A share that never reads as nothing when it is something. */
function share(f: number): string {
  return f > 0 && f < 0.01 ? '<1%' : pct(f);
}

export function CostMenu({ summary }: { summary: SessionSummary }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss<HTMLDivElement>(open, () => setOpen(false));
  const cost = summary.totals.cost;
  const total = cost.lifetime?.costUsd ?? cost.recordedUsd;
  const row = css({ display: 'grid', gridTemplateColumns: '1fr auto auto', gap: '3', alignItems: 'baseline', paddingY: '1' });
  return (
    <div ref={ref} className={css({ position: 'relative' })}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title="where the cost went"
        className={css({ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.25, borderRadius: '4px', paddingX: '1.5', paddingY: '0.5', background: 'transparent', _hover: { background: 'hover', '& span:first-child': { color: 'muted' } } })}
      >
        <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{cost.lifetime ? 'cost · lifetime' : 'cost'}</span>
        <span className={cx(mono, css({ fontSize: '12.5px', color: 'fg' }))}>{usd(total)}</span>
      </button>
      {open && (
        <div role="dialog" aria-label="cost breakdown" className={css({ position: 'absolute', right: 0, top: '38px', zIndex: 20, width: '340px', background: 'raised', border: '1px solid', borderColor: 'lineStrong', borderRadius: '8px', boxShadow: '0 12px 32px rgba(0,0,0,0.55)', padding: '3', display: 'flex', flexDirection: 'column', gap: '2' })}>
          {cost.lifetime ? (
            <div className={css({ display: 'flex', flexDirection: 'column' })}>
              <div className={row}><span className={css({ fontSize: '12.5px' })}>lifetime</span><span /><span className={mono}>{usd(cost.lifetime.costUsd)}</span></div>
              <div className={row}><span className={css({ fontSize: '12.5px', color: 'muted' })}>before the inspector attached</span><span /><span className={cx(mono, css({ color: 'muted' }))}>{usd(cost.lifetime.beforeAttachUsd)}</span></div>
              <div className={row}><span className={css({ fontSize: '12.5px', color: 'muted' })}>recorded since attach</span><span /><span className={cx(mono, css({ color: 'muted' }))}>{usd(cost.recordedUsd)}</span></div>
            </div>
          ) : (
            <p className={css({ fontSize: '12px', color: 'muted' })}>Recorded calls only. Spend from before the inspector attached shows once the app reports its usage (Cortex sends it on attach).</p>
          )}
          <div className={css({ borderTop: '1px solid', borderColor: 'line', paddingTop: '2' })}>
            <div className={cx(mono, css({ fontSize: '11px', color: 'faint', marginBottom: '1' }))}>recorded, by purpose</div>
            {cost.byPurpose.length === 0 && <div className={css({ fontSize: '12px', color: 'muted' })}>no calls recorded yet</div>}
            {cost.byPurpose.map((p) => (
              <div key={p.purpose} className={row}>
                <span className={css({ fontSize: '12.5px' })}>{PURPOSE_LABEL[p.purpose] ?? p.purpose}</span>
                <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>
                  {p.calls} {p.calls === 1 ? 'call' : 'calls'}{cost.recordedUsd > 0 ? ` · ${share(p.costUsd / cost.recordedUsd)}` : ''}
                </span>
                <span className={mono}>{usd(p.costUsd)}</span>
              </div>
            ))}
          </div>
          {cost.unpricedCalls > 0 && (
            <p className={css({ fontSize: '12px', color: 'warn' })}>
              {cost.unpricedCalls} {cost.unpricedCalls === 1 ? 'call has' : 'calls have'} no price (the model has no pricing in pi), so the totals leave {cost.unpricedCalls === 1 ? 'it' : 'them'} out.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
