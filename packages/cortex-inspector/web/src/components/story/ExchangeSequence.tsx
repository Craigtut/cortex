/**
 * The expanded card: a sequence diagram with one column per loop. Speech and
 * runs sit in their loop's column; directives and deliveries cross between
 * columns as arrows, so the talker/reasoner handoff is drawn, not described.
 * Every row opens its entity in the inspector.
 */
import { css, cx } from 'styled-system/css';
import type { Exchange, ExchangeStep } from '../../../../src/api/types';
import { useBlobText } from '../../api/client';
import { duration, usd } from '../../lib/format';
import { isSelected, useSelection } from '../../state/selection';
import { Chip, mono } from '../common/primitives';
import { VerdictGlyph } from '../viz/VerdictGlyph';
import { laneOrder, shortLoop } from './ExchangeGantt';

export function ExchangeSequence({ exchange }: { exchange: Exchange }) {
  const lanes = laneOrder(exchange.loops);
  const cols = `repeat(${lanes.length}, minmax(0, 1fr))`;
  const steps = exchange.steps.filter((s) => s.kind !== 'utterance');
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '0' })}>
      <div className={css({ display: 'grid', gap: '4', paddingBottom: '1.5', borderBottom: '1px solid', borderColor: 'line', marginBottom: '1' })} style={{ gridTemplateColumns: cols }}>
        {lanes.map((l) => (
          <span key={l} className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>
            {l === 'talker' || l === 'reasoner' ? l : shortLoop(l)}
          </span>
        ))}
      </div>
      <div className={css({ position: 'relative' })}>
        {/* lifelines */}
        <div className={css({ position: 'absolute', inset: 0, display: 'grid', gap: '4', pointerEvents: 'none' })} style={{ gridTemplateColumns: cols }}>
          {lanes.map((l) => (
            <div key={l} className={css({ borderLeft: '1px dashed', borderColor: 'line', marginLeft: '3px' })} />
          ))}
        </div>
        {steps.map((step, i) => (
          <StepRow key={i} step={step} lanes={lanes} cols={cols} />
        ))}
      </div>
    </div>
  );
}

function StepRow({ step, lanes, cols }: { step: ExchangeStep; lanes: string[]; cols: string }) {
  const lane = Math.max(0, lanes.indexOf(step.loopPath ?? 'talker'));
  if (step.kind === 'directive' || step.kind === 'delivery') {
    const from = step.kind === 'directive' ? lanes.indexOf('talker') : lane;
    const to = step.kind === 'directive' ? lanes.findIndex((l) => l !== 'talker') : lanes.indexOf('talker');
    return <Handoff step={step} from={Math.max(0, from)} to={Math.max(0, to)} lanes={lanes.length} cols={cols} />;
  }
  return (
    <div className={css({ display: 'grid', gap: '4', paddingY: '1' })} style={{ gridTemplateColumns: cols }}>
      <div style={{ gridColumn: `${lane + 1}` }} className={css({ minWidth: 0, position: 'relative', paddingLeft: '3.5' })}>
        <span className={css({ position: 'absolute', left: '0', top: '7px', width: '7px', height: '7px', borderRadius: '50%', border: '1px solid', borderColor: 'lineStrong', background: 'canvas' })} />
        <StepBody step={step} />
      </div>
    </div>
  );
}

function StepBody({ step }: { step: ExchangeStep }) {
  const { selected, select } = useSelection();
  const text = useStepText(step);
  if (step.kind === 'speech') {
    return (
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '0.5' })}>
        <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>said</span>
        <span className={css({ color: 'fg', fontSize: '12.5px', whiteSpace: 'pre-wrap' })}>{text ?? '…'}</span>
      </div>
    );
  }
  if (step.kind === 'memory') {
    const ref = step.ref;
    return (
      <button
        onClick={() => ref && select(ref)}
        className={cx(
          css({ display: 'flex', alignItems: 'center', gap: '2', textAlign: 'left', background: 'transparent', color: 'memory', fontSize: '12px', borderRadius: '4px', paddingX: '1', marginX: '-1', _hover: { background: 'hover' } }),
          ref && isSelected(selected, ref) && css({ background: 'raised' }),
        )}
      >
        <span className={css({ width: '6px', height: '6px', transform: 'rotate(45deg)', background: 'memory', flexShrink: 0 })} />
        {step.label}
      </button>
    );
  }
  if (step.kind === 'run' && step.run) {
    const run = step.run;
    const turnCalls = run.calls.filter((c) => c.purpose === 'turn');
    return (
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
        <span className={cx(mono, css({ display: 'flex', gap: '2', alignItems: 'baseline', fontSize: '11px', color: 'muted' }))}>
          <span className={css({ color: 'fg' })}>{step.label.toLowerCase()}</span>
          <span>{duration(run.endTs !== null ? run.endTs - step.ts : null)}</span>
          <span>{usd(run.costUsd)}</span>
          {run.outcome && run.outcome !== 'ok' && <span className={css({ color: 'warn' })}>{run.outcome}</span>}
        </span>
        <div className={css({ display: 'flex', flexWrap: 'wrap', gap: '1', alignItems: 'center' })}>
          {turnCalls.map((c) => (
            <button
              key={c.callId}
              onClick={() => select({ type: 'call', id: c.callId })}
              title={`${c.callId} · ${c.verdict} · ${duration(c.durationMs)}`}
              className={cx(
                mono,
                css({ display: 'inline-flex', alignItems: 'center', gap: '1', fontSize: '11px', paddingX: '1.5', lineHeight: '18px', borderRadius: '4px', border: '1px solid', borderColor: 'line', background: 'transparent', color: 'muted', _hover: { borderColor: 'lineStrong', color: 'fg' } }),
                isSelected(selected, { type: 'call', id: c.callId }) && css({ borderColor: 'bone', color: 'fg' }),
              )}
            >
              <VerdictGlyph verdict={c.verdict} />
              {c.callId}
            </button>
          ))}
          {run.tools.map((t) => (
            <Chip key={t.toolCallId} tone={t.isError ? 'danger' : undefined} onClick={() => select({ type: 'tool', id: t.toolCallId })} title={`${t.name} · ${duration(t.durationMs)}`}>
              {t.name} <span className={css({ color: 'faint' })}>{duration(t.durationMs)}</span>
            </Chip>
          ))}
          {run.calls.length > turnCalls.length && (
            <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>+{run.calls.length - turnCalls.length} side calls</span>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '0.5' })}>
      <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>{step.label.toLowerCase()}</span>
      {text && <span className={css({ color: 'muted', fontSize: '12px', whiteSpace: 'pre-wrap' })}>{text}</span>}
    </div>
  );
}

function Handoff({ step, from, to, cols }: { step: ExchangeStep; from: number; to: number; lanes: number; cols: string }) {
  const text = useStepText(step);
  const left = Math.min(from, to);
  const right = Math.max(from, to);
  const rightward = to > from;
  const decision = step.delivery ? deliveryWords(step.delivery) : null;
  return (
    <div className={css({ display: 'grid', gap: '4', paddingY: '1.5' })} style={{ gridTemplateColumns: cols }}>
      {/* Spans lifeline to lifeline: from 3px into the left column to 3px into the right one. */}
      <div style={{ gridColumn: `${left + 1} / ${right + 1}`, marginLeft: 3, marginRight: 'calc(-1rem - 4px)' }} className={css({ display: 'flex', flexDirection: 'column', gap: '1', minWidth: 0, position: 'relative' })}>
        <div className={css({ position: 'relative', height: '9px' })}>
          <div className={css({ position: 'absolute', left: 0, right: 0, top: '4px', height: '1px', background: 'muted' })} />
          <span className={css({ position: 'absolute', top: 0, color: 'muted', fontSize: '9px', lineHeight: '9px' })} style={rightward ? { right: -2 } : { left: -2 }}>
            {rightward ? '▶' : '◀'}
          </span>
        </div>
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', marginLeft: '3', marginRight: '3', paddingX: '1.5', paddingY: '1', background: 'panel', borderRadius: '4px', alignSelf: 'flex-start', maxWidth: '100%' })}>
          <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>
            {step.kind === 'directive' ? step.label.toLowerCase() : 'delivery'}
            {decision ? ` · ${decision}` : ''}
          </span>
          {text && <span className={css({ color: 'muted', fontSize: '12px', whiteSpace: 'pre-wrap', lineClamp: 3 })}>{text}</span>}
        </div>
      </div>
    </div>
  );
}

function useStepText(step: ExchangeStep): string | null {
  const blob = useBlobText(step.text ? null : step.textRef);
  return step.text ?? blob;
}

function deliveryWords(d: NonNullable<ExchangeStep['delivery']>): string {
  const wake = d.wake?.replace(/_/g, ' ');
  const via = d.via ? `via ${d.via}` : null;
  const held = d.heldMs ? `held ${duration(d.heldMs)}` : 'held 0 ms';
  return [wake, via, held].filter(Boolean).join(', ');
}
