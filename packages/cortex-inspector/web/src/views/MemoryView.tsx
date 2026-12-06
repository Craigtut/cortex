/**
 * Memory: per loop, what each turn call's context was made of (system head,
 * observations, history, the current turn) against the activation line, and
 * underneath on the same call-order axis, when the observer and reflector ran
 * and when swaps happened (docs/inspector/product-design.md, "Memory").
 */
import { useParams } from '@tanstack/react-router';
import { css, cx } from 'styled-system/css';
import type { MemoryEventItem, MemoryView as MemoryData } from '../../../src/api/types';
import { useMemory, useSession } from '../api/client';
import { Empty, SectionLabel, ViewIntro, mono } from '../components/common/primitives';
import { clock, tokens } from '../lib/format';
import { PARTS } from '../theme/parts';
import { useSelection } from '../state/selection';

const LABEL_COL = '120px';

export function MemoryView() {
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const session = useSession(sessionId);
  const { loop } = useSelection();
  const loops = (session.data?.loops ?? []).filter((l) => l.memory && (loop === null || l.loopPath === loop));
  return (
    <>
      <ViewIntro>
        Observational memory keeps long sessions inside the window. The observer summarizes older messages in the background; once context crosses the activation line, a swap replaces those messages with the observations. The reflector condenses observations when they grow.
      </ViewIntro>
      {loops.length === 0 ? (
        <Empty title="no observational memory">None of these loops has observational memory enabled.</Empty>
      ) : (
        <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '10', maxWidth: '1200px' })}>
          {loops.map((l) => (
            <LoopMemory key={l.loopPath} sessionId={sessionId} loopPath={l.loopPath} label={l.label} showLabel={loops.length > 1} />
          ))}
        </div>
      )}
    </>
  );
}

function LoopMemory({ sessionId, loopPath, label, showLabel }: { sessionId: string; loopPath: string; label: string; showLabel: boolean }) {
  const memory = useMemory(sessionId, loopPath);
  const d = memory.data;
  if (!d) return null;
  const buffered = d.state?.bufferedChunks ?? [];
  const bufferedTokens = buffered.reduce((n, c) => n + c.tokensObserved, 0);
  return (
    <section className={css({ display: 'flex', flexDirection: 'column', gap: '3' })}>
      {showLabel && <SectionLabel>{label}</SectionLabel>}
      <div className={cx(mono, css({ display: 'flex', flexWrap: 'wrap', columnGap: '5', rowGap: '1', fontSize: '12px', color: 'muted' }))}>
        {d.gauges && (
          <>
            <span>
              <span className={css({ color: 'memory' })}>active observations ~{tokens(d.gauges.observationTokens)}</span> in the prompt
            </span>
            <span>generation {d.gauges.generation}</span>
            <span>{d.gauges.swaps} swaps</span>
            <span>{d.gauges.reflections} reflections</span>
          </>
        )}
        <span>
          {buffered.length > 0
            ? `${buffered.length} buffered ${buffered.length === 1 ? 'chunk' : 'chunks'} (~${tokens(bufferedTokens)} observed) waiting outside the prompt for the next swap`
            : 'nothing buffered'}
        </span>
      </div>
      <SeriesChart data={d} />
      <Lifecycle data={d} />
    </section>
  );
}

const BANDS = [
  { key: 'head', label: 'system head', color: PARTS.system.color, opacity: 0.55 },
  { key: 'observations', label: 'observations', color: PARTS.observations.color, opacity: 1 },
  { key: 'history', label: 'history (verbatim)', color: PARTS.history.color, opacity: 1 },
  { key: 'turn', label: 'current turn and tail', color: PARTS.tick.color, opacity: 0.5 },
] as const;

/** Stacked per turn call in prompt order, bottom to top, against the window and activation lines. */
function SeriesChart({ data }: { data: MemoryData }) {
  const { select, selected } = useSelection();
  const s = data.series;
  if (s.length === 0) return <Empty title="no turn calls yet" />;
  const window = data.contextWindow ?? 0;
  const activation = data.gauges && window ? window * data.gauges.thresholds.activation : null;
  const observed = Math.max(...s.map((p) => p.total), 1);
  // Scale to the larger of what was used and the activation line, so the line that matters is visible.
  const max = Math.max(observed, activation ?? 0) * 1.08;
  const h = 150;
  const colW = 100 / s.length;
  const y = (t: number) => h - (t / max) * h;
  return (
    <div className={css({ display: 'grid', gap: '3', alignItems: 'start' })} style={{ gridTemplateColumns: `1fr ${LABEL_COL}` }}>
      <div className={css({ position: 'relative' })}>
        <svg width="100%" height={h} viewBox={`0 0 100 ${h}`} preserveAspectRatio="none" className={css({ display: 'block', overflow: 'visible' })}>
          {window && window <= max ? <line x1={0} x2={100} y1={y(window)} y2={y(window)} stroke="rgba(242,235,214,0.2)" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" /> : null}
          {activation ? <line x1={0} x2={100} y1={y(activation)} y2={y(activation)} stroke={PARTS.observations.color} strokeOpacity={0.7} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" /> : null}
          {s.map((p, i) => {
            const x = i * colW + colW * 0.14;
            const w = colW * 0.72;
            const turn = Math.max(0, p.total - p.head - p.observations - p.history);
            const values = { head: p.head, observations: p.observations, history: p.history, turn };
            const isSel = selected?.type === 'call' && selected.id === p.callId;
            let acc = 0;
            return (
              <g
                key={p.callId}
                role="button"
                tabIndex={0}
                aria-label={`${p.callId}: ~${tokens(p.total)} total, observations ~${tokens(p.observations)}, history ~${tokens(p.history)}`}
                onClick={() => select({ type: 'call', id: p.callId })}
                onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), select({ type: 'call', id: p.callId }))}
                style={{ cursor: 'pointer', outline: 'none' }}
              >
                <title>{`${p.callId} · ~${tokens(p.total)} · head ~${tokens(p.head)} · observations ~${tokens(p.observations)} · history ~${tokens(p.history)} · turn ~${tokens(turn)}`}</title>
                <rect x={i * colW} y={0} width={colW} height={h} fill="transparent" />
                {BANDS.map((b) => {
                  const v = values[b.key];
                  const r = <rect key={b.key} x={x} y={y(acc + v)} width={w} height={(v / max) * h} fill={b.color} fillOpacity={b.opacity} />;
                  acc += v;
                  return r;
                })}
                {isSel && <rect x={x - colW * 0.08} y={y(p.total) - 2} width={w + colW * 0.16} height={h - y(p.total) + 2} fill="none" stroke="#F2EBD6" vectorEffect="non-scaling-stroke" />}
              </g>
            );
          })}
        </svg>
        {window > max && <span className={cx(mono, css({ position: 'absolute', top: '-2px', left: 0, fontSize: '11px', color: 'faint' }))}>window {tokens(window)}, off the top of this chart</span>}
      </div>
      <div className={cx(mono, css({ display: 'flex', flexDirection: 'column', gap: '1.5', fontSize: '11px', color: 'muted' }))}>
        {[...BANDS].reverse().map((b) => (
          <span key={b.key} className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
            <span className={css({ width: '9px', height: '9px', borderRadius: '2px', flexShrink: 0 })} style={{ background: b.color, opacity: b.opacity }} />
            {b.label}
          </span>
        ))}
        <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', color: 'memory' })}>
          <span className={css({ width: '12px', borderTop: '1px dashed', borderColor: 'memory' })} /> activation {activation ? tokens(activation) : ''}
        </span>
        <span className={cx(css({ fontSize: '11px', color: 'faint' }))}>one bar per turn call</span>
      </div>
    </div>
  );
}

const LANES: Array<{ id: string; label: string; match(e: MemoryEventItem): boolean }> = [
  { id: 'observer', label: 'observer runs', match: (e) => e.kind === 'observer' },
  { id: 'reflector', label: 'reflector runs', match: (e) => e.kind === 'reflector' },
  { id: 'swap', label: 'swaps', match: (e) => e.kind === 'swap' || e.kind === 'activation' || e.kind === 'reflection' },
  { id: 'trouble', label: 'errors', match: (e) => e.kind === 'error' || e.kind === 'gap' || e.kind === 'overflow_drop' || e.kind === 'recovered' },
];

/**
 * Lifecycle on the chart's axis: an event at time t sits at the boundary
 * before the first turn call that started after t, so "this swap happened
 * before c31" reads straight down from the bar.
 */
function Lifecycle({ data }: { data: MemoryData }) {
  const { select, selected } = useSelection();
  const s = data.series;
  if (s.length === 0) return null;
  const pos = (ts: number) => {
    const i = s.findIndex((p) => p.ts > ts);
    const at = i === -1 ? s.length : i;
    return (at / s.length) * 100;
  };
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1.5' })}>
      {LANES.map((lane) => {
        const items = data.events.filter(lane.match);
        if (items.length === 0 && lane.id === 'trouble') return null;
        return (
          <div key={lane.id} className={css({ display: 'grid', gap: '3', alignItems: 'center' })} style={{ gridTemplateColumns: `1fr ${LABEL_COL}` }}>
            <div className={css({ position: 'relative', height: '14px', borderBottom: '1px solid', borderColor: 'line' })}>
              {items.map((e) => {
                const isSel = selected?.type === 'memory' && selected.id === e.id;
                const color = e.kind === 'error' || e.outcome === 'error' ? 'var(--colors-danger)' : 'var(--colors-memory)';
                const label = `${e.sentence} · ${clock(e.ts)}`;
                const left = pos(e.ts);
                if (e.endTs && e.endTs > e.ts) {
                  const right = Math.max(pos(e.endTs), left + 0.6);
                  return (
                    <button key={e.id} title={label} aria-label={label} onClick={() => select({ type: 'memory', id: e.id })} className={css({ position: 'absolute', top: '3px', height: '8px', borderRadius: '2px', minWidth: '4px' })} style={{ left: `${left}%`, width: `${right - left}%`, background: color, opacity: e.outcome && e.outcome !== 'ok' ? 0.45 : 0.85, outline: isSel ? '1px solid #F2EBD6' : undefined }} />
                  );
                }
                return (
                  <button key={e.id} title={label} aria-label={label} onClick={() => select({ type: 'memory', id: e.id })} className={css({ position: 'absolute', top: '3px', width: '8px', height: '8px', transform: 'translateX(-50%) rotate(45deg)' })} style={{ left: `${left}%`, background: e.kind === 'swap' ? 'transparent' : color, border: `1px solid ${color}`, outline: isSel ? '1px solid #F2EBD6' : undefined }} />
                );
              })}
            </div>
            <span className={cx(mono, css({ fontSize: '11px', color: 'muted' }))}>
              {lane.label} <span className={css({ color: 'faint' })}>{items.length}</span>
            </span>
          </div>
        );
      })}
      <div className={cx(mono, css({ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'faint' }))} style={{ marginRight: `calc(${LABEL_COL} + 12px)` }}>
        <span>{s[0]!.callId}</span>
        <span>turn calls, in order</span>
        <span>{s[s.length - 1]!.callId}</span>
      </div>
    </div>
  );
}
