/**
 * Memory: per loop, the context against the activation threshold with
 * observations as their own band, then the lifecycle lane of observer runs,
 * swaps and reflections (docs/inspector/product-design.md, "Memory"). The
 * message ribbon follows after review.
 */
import { useParams } from '@tanstack/react-router';
import { css, cx } from 'styled-system/css';
import type { MemoryEventItem, MemoryView as MemoryData } from '../../../src/api/types';
import { useMemory, useSession } from '../api/client';
import { Empty, SectionLabel, mono } from '../components/common/primitives';
import { clock, duration, tokens } from '../lib/format';
import { useSelection } from '../state/selection';

export function MemoryView() {
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const session = useSession(sessionId);
  const { loop } = useSelection();
  const loops = (session.data?.loops ?? []).filter((l) => l.memory && (loop === null || l.loopPath === loop));
  if (loops.length === 0) return <Empty title="no observational memory">None of these loops has observational memory enabled.</Empty>;
  return (
    <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '10', maxWidth: '1200px' })}>
      {loops.map((l) => (
        <LoopMemory key={l.loopPath} sessionId={sessionId} loopPath={l.loopPath} label={l.label} />
      ))}
    </div>
  );
}

function LoopMemory({ sessionId, loopPath, label }: { sessionId: string; loopPath: string; label: string }) {
  const memory = useMemory(sessionId, loopPath);
  const d = memory.data;
  if (!d) return null;
  return (
    <section className={css({ display: 'flex', flexDirection: 'column', gap: '3' })}>
      <SectionLabel right={d.gauges && <span className={cx(mono, css({ fontSize: '10.5px', color: 'memory' }))}>observations {tokens(d.gauges.observationTokens)} · generation {d.gauges.generation} · {d.gauges.swaps} swaps · {d.gauges.reflections} reflections</span>}>
        {label}
      </SectionLabel>
      <SeriesChart data={d} />
      <Lifecycle events={d.events} start={d.series[0]?.ts ?? d.events[0]?.ts ?? 0} end={Math.max(d.series[d.series.length - 1]?.ts ?? 0, ...d.events.map((e) => e.endTs ?? e.ts))} />
    </section>
  );
}

/** Per turn call: history (gray) under observations (violet), against the window and activation rules. */
function SeriesChart({ data }: { data: MemoryData }) {
  const { select, selected } = useSelection();
  const s = data.series;
  if (s.length === 0) return <Empty title="no turn calls yet" />;
  const window = data.contextWindow ?? 0;
  const activation = data.gauges && window ? window * data.gauges.thresholds.activation : null;
  const max = Math.max(window, ...s.map((p) => p.total), 1);
  const h = 140;
  const colW = 100 / s.length;
  const y = (t: number) => h - (t / max) * h;
  return (
    <div className={css({ display: 'grid', gridTemplateColumns: '1fr 120px', gap: '3', alignItems: 'start' })}>
      <svg width="100%" height={h} viewBox={`0 0 100 ${h}`} preserveAspectRatio="none" className={css({ display: 'block', overflow: 'visible' })}>
        {window ? <line x1={0} x2={100} y1={y(window)} y2={y(window)} stroke="rgba(242,235,214,0.2)" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" /> : null}
        {activation ? <line x1={0} x2={100} y1={y(activation)} y2={y(activation)} stroke="#9887ef" strokeOpacity={0.6} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" /> : null}
        {s.map((p, i) => {
          const x = i * colW + colW * 0.14;
          const w = colW * 0.72;
          const other = Math.max(0, p.total - p.history - p.observations);
          const isSel = selected?.type === 'call' && selected.id === p.callId;
          return (
            <g key={p.callId} onClick={() => select({ type: 'call', id: p.callId })} style={{ cursor: 'pointer' }}>
              <title>{`${p.callId} · total ~${tokens(p.total)} · history ~${tokens(p.history)} · observations ~${tokens(p.observations)}`}</title>
              <rect x={x} y={y(other)} width={w} height={h - y(other)} fill="#338ced" fillOpacity={0.35} />
              <rect x={x} y={y(other + p.observations)} width={w} height={(p.observations / max) * h} fill="#9887ef" />
              <rect x={x} y={y(p.total)} width={w} height={(p.history / max) * h} fill="#5d6356" />
              {isSel && <rect x={x - colW * 0.08} y={y(p.total) - 2} width={w + colW * 0.16} height={h - y(p.total) + 2} fill="none" stroke="#F2EBD6" vectorEffect="non-scaling-stroke" />}
            </g>
          );
        })}
      </svg>
      <div className={cx(mono, css({ display: 'flex', flexDirection: 'column', gap: '1.5', fontSize: '10.5px', color: 'muted' }))}>
        <Key color="#5d6356" label="history (raw)" />
        <Key color="#9887ef" label="observations" />
        <Key color="rgba(51,140,237,0.35)" label="system, tools, turn" />
        <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', color: 'memory' })}>
          <span className={css({ width: '12px', borderTop: '1px dashed', borderColor: 'memory' })} /> activation
        </span>
      </div>
    </div>
  );
}

function Key({ color, label }: { color: string; label: string }) {
  return (
    <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
      <span className={css({ width: '9px', height: '9px', borderRadius: '2px' })} style={{ background: color }} />
      {label}
    </span>
  );
}

const LANES: Array<{ id: string; label: string; match(e: MemoryEventItem): boolean }> = [
  { id: 'observer', label: 'observer', match: (e) => e.kind === 'observer' },
  { id: 'reflector', label: 'reflector', match: (e) => e.kind === 'reflector' },
  { id: 'swap', label: 'swaps', match: (e) => e.kind === 'swap' || e.kind === 'activation' || e.kind === 'reflection' },
  { id: 'trouble', label: 'errors', match: (e) => e.kind === 'error' || e.kind === 'gap' || e.kind === 'overflow_drop' || e.kind === 'recovered' },
];

/** Observer and reflector runs as bars over time, swaps and errors as marks. */
function Lifecycle({ events, start, end }: { events: MemoryEventItem[]; start: number; end: number }) {
  const { select, selected } = useSelection();
  const span = Math.max(end - start, 1);
  const x = (ts: number) => `${Math.max(0, Math.min(100, ((ts - start) / span) * 100))}%`;
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1.5' })}>
      {LANES.map((lane) => {
        const items = events.filter(lane.match);
        if (items.length === 0 && lane.id === 'trouble') return null;
        return (
          <div key={lane.id} className={css({ display: 'grid', gridTemplateColumns: '1fr 120px', gap: '3', alignItems: 'center' })}>
            <div className={css({ position: 'relative', height: '14px', borderBottom: '1px solid', borderColor: 'line' })}>
              {items.map((e) => {
                const isSel = selected?.type === 'memory' && selected.id === e.id;
                const color = e.kind === 'error' || e.outcome === 'error' ? 'var(--colors-danger)' : 'var(--colors-memory)';
                const title = `${e.sentence} · ${clock(e.ts)}`;
                if (e.endTs && e.endTs > e.ts) {
                  return (
                    <button key={e.id} title={title} onClick={() => select({ type: 'memory', id: e.id })} className={css({ position: 'absolute', top: '3px', height: '8px', borderRadius: '2px', minWidth: '3px' })} style={{ left: x(e.ts), width: `calc(${x(e.endTs)} - ${x(e.ts)})`, background: color, opacity: e.outcome && e.outcome !== 'ok' ? 0.45 : 0.85, outline: isSel ? '1px solid #F2EBD6' : undefined }} />
                  );
                }
                return (
                  <button key={e.id} title={title} onClick={() => select({ type: 'memory', id: e.id })} className={css({ position: 'absolute', top: '3px', width: '8px', height: '8px', transform: 'translateX(-50%) rotate(45deg)' })} style={{ left: x(e.ts), background: e.kind === 'swap' ? 'transparent' : color, border: `1px solid ${color}`, outline: isSel ? '1px solid #F2EBD6' : undefined }} />
                );
              })}
            </div>
            <span className={cx(mono, css({ fontSize: '10.5px', color: 'muted' }))}>
              {lane.label} <span className={css({ color: 'faint' })}>{items.length}</span>
            </span>
          </div>
        );
      })}
      <div className={cx(mono, css({ display: 'flex', justifyContent: 'space-between', fontSize: '10px', color: 'ghost', marginRight: '132px' }))}>
        <span>{clock(start)}</span>
        <span>{duration(span)}</span>
        <span>{clock(end)}</span>
      </div>
    </div>
  );
}
