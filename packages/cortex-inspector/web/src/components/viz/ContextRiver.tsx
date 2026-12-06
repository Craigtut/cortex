/**
 * The context river: one step per agentic call of a loop, stacked by context
 * part, so growth, memory swaps (history cut, observations up), reflections
 * and cache breaks read as one picture. Used compact in the overview strip
 * and large in the Context view.
 *
 * Overlays: measured cache read (acid line), the window limit and the memory
 * activation threshold (rules), break notches (cinnabar) and swap diamonds
 * (violet).
 */
import { useMemo, useState } from 'react';
import { css } from 'styled-system/css';
import type { CallListItem, MemoryEventItem, PartKind } from '../../../../src/api/types';
import { PART_ORDER, PARTS, partLabel } from '../../theme/parts';
import { tokens as fmt, duration } from '../../lib/format';

export interface RiverProps {
  calls: readonly CallListItem[];
  memoryEvents?: readonly MemoryEventItem[];
  capacity?: number | null;
  activationAt?: number | null;
  height: number;
  selectedCallId?: string | null;
  onSelect?(callId: string): void;
  compact?: boolean;
  /** Scale to the largest observed context instead of the model window. */
  fit?: boolean;
}

interface Column {
  call: CallListItem;
  stacks: Array<{ kind: PartKind; tokens: number }>;
  total: number;
  cached: number;
  swapBefore: boolean;
  reflectBefore: boolean;
}

export function ContextRiver({ calls, memoryEvents = [], capacity, activationAt, height, selectedCallId, onSelect, compact, fit }: RiverProps) {
  const [hover, setHover] = useState<number | null>(null);
  const columns = useMemo<Column[]>(() => {
    const turns = calls.filter((c) => c.purpose === 'turn');
    const swaps = memoryEvents.filter((e) => e.kind === 'swap').map((e) => e.ts);
    const reflections = memoryEvents.filter((e) => e.kind === 'reflection' || (e.kind === 'reflector' && e.outcome === 'ok')).map((e) => e.endTs ?? e.ts);
    return turns.map((call, i) => {
      const byKind = new Map<PartKind, number>();
      for (const p of call.parts) byKind.set(p.kind, (byKind.get(p.kind) ?? 0) + p.tokens);
      const prevTs = i > 0 ? turns[i - 1]!.startedAt : 0;
      return {
        call,
        stacks: PART_ORDER.filter((k) => byKind.has(k)).map((k) => ({ kind: k, tokens: byKind.get(k)! })),
        total: call.totalTokens,
        cached: call.usage?.cacheRead ?? 0,
        swapBefore: swaps.some((ts) => ts > prevTs && ts <= call.startedAt),
        reflectBefore: reflections.some((ts) => ts > prevTs && ts <= call.startedAt),
      };
    });
  }, [calls, memoryEvents]);

  if (columns.length === 0) {
    return <div className={css({ height: `${height}px`, display: 'flex', alignItems: 'center', fontFamily: 'mono', fontSize: '11px', color: 'faint' })}>no agentic calls yet</div>;
  }

  const observed = Math.max(...columns.map((c) => c.total), 1);
  const max = fit ? observed * 1.12 : Math.max(capacity ?? 0, observed);
  const top = compact ? 4 : 10;
  const plot = height - top;
  const n = columns.length;
  const colW = 100 / n;
  const barW = Math.max(colW * (compact ? 0.78 : 0.72), 0.2);
  const y = (tokens: number) => top + plot - (tokens / max) * plot;
  const hovered = hover !== null ? columns[hover] : null;

  return (
    <div className={css({ position: 'relative', width: '100%' })} onMouseLeave={() => setHover(null)}>
      <svg width="100%" height={height} viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" className={css({ display: 'block', overflow: 'visible' })}>
        {capacity && capacity <= max ? <line x1={0} x2={100} y1={y(capacity)} y2={y(capacity)} stroke="rgba(242,235,214,0.18)" strokeWidth={1} vectorEffect="non-scaling-stroke" strokeDasharray="2 3" /> : null}
        {activationAt && activationAt <= max ? <line x1={0} x2={100} y1={y(activationAt)} y2={y(activationAt)} stroke="#9887ef" strokeOpacity={0.55} strokeWidth={1} vectorEffect="non-scaling-stroke" strokeDasharray="4 3" /> : null}
        {columns.map((col, i) => {
          const x = i * colW + (colW - barW) / 2;
          let acc = 0;
          const selected = col.call.callId === selectedCallId;
          return (
            <g key={col.call.callId} opacity={hover !== null && hover !== i ? 0.55 : 1}>
              {col.stacks.map((s) => {
                const y0 = y(acc + s.tokens);
                const h = (s.tokens / max) * plot;
                acc += s.tokens;
                return <rect key={s.kind} x={x} y={y0} width={barW} height={Math.max(h - (compact ? 0 : 0.6), 0)} fill={PARTS[s.kind].color} fillOpacity={PARTS[s.kind].hatched ? 0.6 : 1} />;
              })}
              {selected && <rect x={x - colW * 0.08} y={top - 2} width={barW + colW * 0.16} height={plot + 2} fill="none" stroke="#F2EBD6" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
              <rect
                x={i * colW}
                y={0}
                width={colW}
                height={height}
                fill="transparent"
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onClick={() => onSelect?.(col.call.callId)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect?.(col.call.callId);
                  }
                }}
                {...(onSelect ? { role: 'button', tabIndex: 0, 'aria-label': `${col.call.callId}, ${fmt(col.total)} tokens, cache ${col.call.verdict}` } : {})}
                style={{ cursor: onSelect ? 'pointer' : 'default', outline: 'none' }}
              />
            </g>
          );
        })}
        <polyline
          points={columns.map((c, i) => `${i * colW + colW / 2},${y(c.cached)}`).join(' ')}
          fill="none"
          stroke="#B8E23E"
          strokeWidth={compact ? 1 : 1.5}
          vectorEffect="non-scaling-stroke"
          strokeOpacity={0.9}
          pointerEvents="none"
        />
      </svg>
      {/* Markers in HTML so they keep their shape at any width. */}
      <div className={css({ position: 'absolute', inset: 0, pointerEvents: 'none' })}>
        {columns.map((col, i) => {
          const left = `${i * colW + colW / 2}%`;
          return (
            <span key={col.call.callId}>
              {col.call.verdict === 'break' && (
                <span title="cache break" className={css({ position: 'absolute', width: '5px', height: '5px', transform: 'translateX(-50%) rotate(45deg)', background: 'danger' })} style={{ left, top: y(col.total) - 8 }} />
              )}
              {col.swapBefore && (
                <span title="memory swap before this call" className={css({ position: 'absolute', bottom: '-6px', width: '5px', height: '5px', transform: 'translateX(-50%) rotate(45deg)', border: '1px solid', borderColor: 'memory' })} style={{ left }} />
              )}
              {col.reflectBefore && (
                <span title="reflection before this call" className={css({ position: 'absolute', bottom: '-6px', width: '5px', height: '5px', transform: 'translateX(-50%) rotate(45deg)', background: 'memory' })} style={{ left }} />
              )}
            </span>
          );
        })}
      </div>
      {hovered && !compact && (
        <div
          className={css({ position: 'absolute', top: 0, zIndex: 5, pointerEvents: 'none', background: 'raised', border: '1px solid', borderColor: 'lineStrong', borderRadius: '6px', padding: '2.5', minWidth: '220px', boxShadow: '0 8px 24px rgba(0,0,0,0.5)' })}
          style={{ left: `min(calc(${((hover! + 0.5) / n) * 100}% + 12px), calc(100% - 240px))` }}
        >
          <RiverTooltip col={hovered} />
        </div>
      )}
      {hovered && compact && (
        <div className={css({ position: 'absolute', right: 0, top: '-16px', fontFamily: 'mono', fontSize: '11px', color: 'muted', pointerEvents: 'none', whiteSpace: 'nowrap' })}>
          {hovered.call.callId} · ~{fmt(hovered.total)} · {hovered.call.verdict} · read {fmt(hovered.cached)}
        </div>
      )}
    </div>
  );
}

function RiverTooltip({ col }: { col: Column }) {
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1', fontFamily: 'mono', fontSize: '11px' })}>
      <div className={css({ color: 'fg' })}>
        {col.call.callId} · ~{fmt(col.total)} · {duration(col.call.durationMs)}
      </div>
      {[...col.stacks].reverse().map((s) => (
        <div key={s.kind} className={css({ display: 'flex', justifyContent: 'space-between', gap: '4', color: 'muted' })}>
          <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
            <span className={css({ width: '7px', height: '7px', borderRadius: '2px' })} style={{ background: PARTS[s.kind].color }} />
            {partLabel(s.kind)}
          </span>
          <span>~{fmt(s.tokens)}</span>
        </div>
      ))}
      <div className={css({ display: 'flex', justifyContent: 'space-between', color: 'live', borderTop: '1px solid', borderColor: 'line', paddingTop: '1' })}>
        <span>read from cache</span>
        <span>{fmt(col.cached)}</span>
      </div>
      {col.swapBefore && <div className={css({ color: 'memory' })}>memory swapped before this call</div>}
      {col.call.verdict === 'break' && <div className={css({ color: 'danger' })}>cache break</div>}
    </div>
  );
}
