/**
 * The collapsed card's process strip: one thin lane per loop across the
 * exchange's duration. Runs are bars, calls are ticks colored by verdict,
 * memory events are violet diamonds, handoffs are small arrows between lanes.
 * Reads as "where did the time go, and who did the work" in one glance.
 */
import { css } from 'styled-system/css';
import type { Exchange } from '../../../../src/api/types';
import { verdictColor } from '../viz/VerdictGlyph';

const LANE = 8;
const GAP = 5;

export function ExchangeGantt({ exchange, now }: { exchange: Exchange; now: number }) {
  const start = exchange.startedAt;
  const observedEnd = (step: Exchange['steps'][number]) =>
    step.run?.endTs ?? step.run?.calls.reduce((last, c) => Math.max(last, c.startedAt + (c.durationMs ?? 0)), step.ts) ?? step.ts;
  const end = Math.max(exchange.endedAt ?? (exchange.inFlight ? now : exchange.steps.reduce((last, step) => Math.max(last, observedEnd(step)), start)), start + 1);
  const span = end - start;
  const x = (ts: number) => `${Math.min(100, Math.max(0, ((ts - start) / span) * 100))}%`;
  const lanes = laneOrder(exchange.loops);
  const laneIndex = new Map(lanes.map((l, i) => [l, i]));
  const height = lanes.length * LANE + (lanes.length - 1) * GAP;
  const top = (loop: string | null) => (laneIndex.get(loop ?? '') ?? 0) * (LANE + GAP);

  const single = lanes.length <= 1;
  return (
    <div className={css({ display: 'grid', columnGap: '2', alignItems: 'center' })} style={{ gridTemplateColumns: single ? '1fr' : '64px 1fr' }} aria-hidden>
      {!single && (
        <div className={css({ display: 'flex', flexDirection: 'column', fontFamily: 'mono', fontSize: '11px', color: 'faint', lineHeight: `${LANE}px` })} style={{ gap: GAP }}>
          {lanes.map((l) => (
            <span key={l} className={css({ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' })}>
              {shortLoop(l)}
            </span>
          ))}
        </div>
      )}
      <div className={css({ position: 'relative' })} style={{ height }}>
        {lanes.map((l, i) => (
          <div key={l} className={css({ position: 'absolute', left: 0, right: 0, height: '1px', background: 'line' })} style={{ top: i * (LANE + GAP) + LANE / 2 }} />
        ))}
        {exchange.steps.map((step, i) => {
          if (step.kind === 'run' && step.run) {
            const runEnd = step.run.endTs ?? (exchange.inFlight ? now : observedEnd(step));
            return (
              <div key={i} className={css({ position: 'absolute', borderRadius: '2px', background: 'rgba(242,235,214,0.16)' })} style={{ left: x(step.ts), width: `calc(${x(runEnd)} - ${x(step.ts)})`, minWidth: 2, top: top(step.loopPath), height: LANE }}>
                {step.run.calls.length > 0 &&
                  step.run.calls.map((c, j) => (
                    <span
                      key={c.callId}
                      title={`${c.callId} · ${c.verdict}`}
                      className={css({ position: 'absolute', top: '1px', bottom: '1px', width: '2px', borderRadius: '1px' })}
                      style={{ left: `${((j + 0.5) / step.run!.calls.length) * 100}%`, background: c.inFlight ? 'var(--colors-live)' : verdictColor(c.verdict) }}
                    />
                  ))}
              </div>
            );
          }
          if (step.kind === 'memory') {
            return <span key={i} title={step.label} className={css({ position: 'absolute', width: '5px', height: '5px', transform: 'translate(-50%, -50%) rotate(45deg)', background: 'memory' })} style={{ left: x(step.ts), top: top(step.loopPath) + LANE / 2 }} />;
          }
          if (step.kind === 'directive' || step.kind === 'delivery') {
            const from = step.kind === 'directive' ? 'talker' : step.loopPath;
            const to = step.kind === 'directive' ? (lanes.find((l) => l !== 'talker') ?? 'reasoner') : 'talker';
            const y1 = top(from) + LANE / 2;
            const y2 = top(to) + LANE / 2;
            return (
              <span
                key={i}
                title={step.label}
                className={css({ position: 'absolute', width: '1px', background: 'muted', opacity: 0.7 })}
                style={{ left: x(step.ts), top: Math.min(y1, y2), height: Math.abs(y2 - y1) }}
              />
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}

export function laneOrder(loops: readonly string[]): string[] {
  const rank = (l: string) => (l === 'talker' ? 0 : l === 'reasoner' ? 1 : 2);
  return [...new Set(loops)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function shortLoop(loopPath: string): string {
  const parts = loopPath.split('/');
  if (parts.length === 1) return loopPath;
  return `sub ${parts[parts.length - 1]!.slice(0, 4)}`;
}
