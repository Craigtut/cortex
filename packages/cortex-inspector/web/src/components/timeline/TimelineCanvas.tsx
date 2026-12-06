/**
 * The Timeline's drawing surface: an axis, one lane per loop (calls on top,
 * their tool calls beneath, a memory row under that), a side-calls lane, and
 * handoff edges across lanes. Scroll or pinch to zoom around the pointer,
 * drag or scroll sideways to pan, click to inspect.
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { css, cx } from 'styled-system/css';
import type { EntityRef } from '../../../../src/api/types';
import { mono } from '../common/primitives';
import { clock, duration } from '../../lib/format';
import { pan, timeTicks, zoom, type Normalize, type View } from '../../lib/time-scale';
import { PARTS } from '../../theme/parts';
import type { CallBar, Edge, Lane, MemoryMark, ToolBar } from './model';

const LABEL_W = 150;
const AXIS_H = 24;
const CALL_H = 14;
const TOOL_H = 6;
const MEMORY_H = 12;
const GAP = 10;
const MIN_W = 2;

const COLOR = {
  read: 'rgba(184,226,62,0.85)',
  body: 'rgba(242,235,214,0.26)',
  tool: PARTS.tools.color,
  memory: '#9887ef',
  danger: '#D8553F',
  line: 'rgba(242,235,214,0.08)',
  edgeDirective: 'rgba(242,235,214,0.55)',
  edgeDelivery: 'rgba(184,226,62,0.75)',
};

interface Layout {
  lane: Lane;
  top: number;
  callY: number;
  toolY: number;
  memoryY: number;
  height: number;
}

type Hit = { item: CallBar | ToolBar | MemoryMark; x: number; y: number };

export function TimelineCanvas(props: {
  lanes: Lane[];
  edges: Edge[];
  norm: Normalize;
  /** Inverse of `norm` for the axis: the timestamp at a normalized position. */
  denorm: (n: number) => number;
  orderTicks: number[] | null;
  view: View;
  onView(view: View): void;
  selected: EntityRef | null;
  onSelect(ref: EntityRef): void;
}) {
  const { lanes, edges, norm, denorm, view, onView, selected, onSelect } = props;
  const ref = useRef<HTMLDivElement>(null);
  const width = useWidth(ref);
  const [hit, setHit] = useState<Hit | null>(null);
  const drag = useRef<{ x: number; view: View } | null>(null);
  const plotW = Math.max(1, width - LABEL_W);
  const x = (ts: number) => LABEL_W + ((norm(ts) - view.from) / (view.to - view.from)) * plotW;

  const layouts = useMemo(() => {
    let top = AXIS_H + 6;
    return lanes.map((lane): Layout => {
      const callY = top + 4;
      const toolY = callY + CALL_H + 4;
      const hasTools = lane.tools.length > 0;
      const memoryY = (hasTools ? toolY + TOOL_H : callY + CALL_H) + 5;
      const height = (lane.memory.length ? memoryY + MEMORY_H : hasTools ? toolY + TOOL_H : callY + CALL_H) - top + GAP;
      const layout = { lane, top, callY, toolY, memoryY, height };
      top += height;
      return layout;
    });
  }, [lanes]);
  const totalH = (layouts.at(-1)?.top ?? AXIS_H) + (layouts.at(-1)?.height ?? 0) + 4;
  const laneByKey = new Map(layouts.map((l) => [l.lane.key, l]));

  // Wheel zoom needs a non-passive listener to stop the page from scrolling.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      if (px < LABEL_W) return;
      e.preventDefault();
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !e.ctrlKey) {
        onView(pan(view, (e.deltaX / plotW) * (view.to - view.from)));
      } else {
        onView(zoom(view, view.from + ((px - LABEL_W) / plotW) * (view.to - view.from), Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.002))));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [view, onView, plotW]);

  const onPointerDown = (e: ReactPointerEvent) => {
    if ((e.target as Element).closest('[data-item]')) return;
    drag.current = { x: e.clientX, view };
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    if (!drag.current) return;
    const dx = e.clientX - drag.current.x;
    onView(pan(drag.current.view, (-dx / plotW) * (drag.current.view.to - drag.current.view.from)));
  };
  const onPointerUp = () => (drag.current = null);

  const span = (start: number, end: number) => {
    const x0 = x(start);
    return { x0, w: Math.max(MIN_W, x(end) - x0) };
  };
  const visible = (start: number, end: number) => x(end) >= LABEL_W - 4 && x(start) <= width + 4;
  const isSel = (type: EntityRef['type'], id: string) => selected?.type === type && selected.id === id;
  const hover = (item: Hit['item'], px: number, py: number) => () => setHit({ item, x: px, y: py });

  const ticks = props.orderTicks ?? timeTicks(denorm(view.from), denorm(view.to), Math.max(2, Math.floor(plotW / 110)));

  return (
    <div ref={ref} className={css({ position: 'relative', width: '100%', userSelect: 'none', cursor: drag.current ? 'grabbing' : 'grab' })} onMouseLeave={() => setHit(null)}>
      {width > 0 && (
        <svg width={width} height={totalH} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} className={css({ display: 'block' })}>
          <defs>
            <pattern id="tl-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="4" height="4" fill="rgba(229,172,81,0.25)" />
              <line x1="0" y1="0" x2="0" y2="4" stroke="#E5AC51" strokeWidth="1.5" />
            </pattern>
            <clipPath id="tl-plot">
              <rect x={LABEL_W} y={0} width={plotW} height={totalH} />
            </clipPath>
          </defs>
          {ticks.map((t) => {
            const tx = x(t);
            if (tx < LABEL_W || tx > width) return null;
            return (
              <g key={t}>
                <line x1={tx} x2={tx} y1={AXIS_H - 4} y2={totalH} stroke={COLOR.line} />
                <text x={tx + 3} y={AXIS_H - 9} fill="rgba(242,235,214,0.54)" fontSize={10.5} fontFamily="DM Mono, monospace">
                  {clock(t)}
                </text>
              </g>
            );
          })}
          {layouts.map((l) => (
            <g key={l.lane.key}>
              <line x1={0} x2={width} y1={l.top + l.height - GAP / 2} y2={l.top + l.height - GAP / 2} stroke={COLOR.line} />
              <text x={8 + l.lane.depth * 12} y={l.callY + 11} fill={l.lane.side ? 'rgba(242,235,214,0.54)' : 'rgba(242,235,214,0.74)'} fontSize={11.5} fontFamily="DM Mono, monospace">
                {truncate(l.lane.label, 18 - l.lane.depth * 2)}
              </text>
              {l.lane.memory.length > 0 && (
                <text x={8 + l.lane.depth * 12} y={l.memoryY + 9} fill={COLOR.memory} fillOpacity={0.8} fontSize={10} fontFamily="DM Mono, monospace">
                  memory
                </text>
              )}
            </g>
          ))}
          <g clipPath="url(#tl-plot)">
            {layouts.flatMap((l) => [
              ...l.lane.calls.filter((c) => visible(c.start, c.end)).map((c) => {
                const { x0, w } = span(c.start, c.end);
                const h = l.lane.side ? CALL_H - 4 : CALL_H;
                const readW = c.cacheShare !== null ? w * c.cacheShare : 0;
                const sel = isSel('call', c.id);
                return (
                  <g key={`c-${c.id}`} data-item onClick={() => onSelect({ type: 'call', id: c.id })} onMouseEnter={hover(c, x0 + w / 2, l.callY)} className={css({ cursor: 'pointer' })}>
                    <rect x={x0} y={l.callY} width={w} height={h} rx={2} fill={COLOR.body} stroke={sel ? '#F2EBD6' : c.error ? COLOR.danger : 'none'} strokeWidth={sel ? 1.5 : 1} strokeDasharray={c.inFlight ? '3 2' : undefined} />
                    {readW > 0.5 && <rect x={x0} y={l.callY} width={readW} height={h} rx={2} fill={COLOR.read} pointerEvents="none" />}
                    {c.verdict === 'break' && <path d={`M${x0} ${l.callY - 1} l4 0 l-4 5 z`} fill={COLOR.danger} pointerEvents="none" />}
                    <rect x={x0 - 2} y={l.callY - 3} width={w + 4} height={h + 6} fill="transparent" />
                  </g>
                );
              }),
              ...l.lane.tools.filter((t) => visible(t.start, t.end)).map((t) => {
                const { x0, w } = span(t.start, t.end);
                const waitW = t.waitMs > 0 ? Math.min(w, x(t.start + t.waitMs) - x0) : 0;
                const sel = isSel('tool', t.id);
                return (
                  <g key={`t-${t.id}`} opacity={t.unfinished ? 0.45 : 1} data-item onClick={() => onSelect({ type: 'tool', id: t.id })} onMouseEnter={hover(t, x0 + w / 2, l.toolY)} className={css({ cursor: 'pointer' })}>
                    <rect x={x0} y={l.toolY} width={w} height={TOOL_H} rx={1.5} fill={t.refused ? COLOR.danger : COLOR.tool} fillOpacity={0.85} stroke={sel ? '#F2EBD6' : 'none'} />
                    {waitW >= 1 && <rect x={x0} y={l.toolY} width={waitW} height={TOOL_H} fill="url(#tl-hatch)" pointerEvents="none" />}
                    <rect x={x0 - 2} y={l.toolY - 3} width={w + 4} height={TOOL_H + 6} fill="transparent" />
                  </g>
                );
              }),
              ...l.lane.memory.filter((m) => visible(m.start, m.end ?? m.start)).map((m) => {
                const x0 = x(m.start);
                const cy = l.memoryY + MEMORY_H / 2;
                const sel = isSel('memory', m.id);
                return (
                  <g key={`m-${m.id}`} opacity={m.unfinished ? 0.45 : 1} data-item onClick={() => onSelect({ type: 'memory', id: m.id })} onMouseEnter={hover(m, x0, l.memoryY)} className={css({ cursor: 'pointer' })}>
                    {m.end !== null ? (
                      <rect x={x0} y={l.memoryY + 2} width={Math.max(MIN_W, x(m.end) - x0)} height={MEMORY_H - 4} rx={2} fill={COLOR.memory} fillOpacity={0.55} stroke={sel ? '#F2EBD6' : m.failed ? COLOR.danger : 'none'} />
                    ) : (
                      <path d={`M${x0} ${cy - 4} l4 4 l-4 4 l-4 -4 z`} fill={m.failed ? COLOR.danger : COLOR.memory} stroke={sel ? '#F2EBD6' : 'none'} />
                    )}
                    <rect x={x0 - 4} y={l.memoryY} width={Math.max(8, m.end !== null ? x(m.end) - x0 + 8 : 8)} height={MEMORY_H} fill="transparent" />
                  </g>
                );
              }),
            ])}
            {edges.map((e, i) => {
              const from = laneByKey.get(e.from.lane);
              const to = laneByKey.get(e.to.lane);
              if (!from || !to) return null;
              const x1 = x(e.from.ts);
              const y1 = e.from.row === 'tool' ? from.toolY + TOOL_H / 2 : from.callY + CALL_H / 2;
              const x2 = x(e.to.ts);
              const y2 = to.callY + CALL_H / 2;
              const bend = Math.max(20, Math.abs(y2 - y1) * 0.5);
              return (
                <path
                  key={i}
                  d={`M${x1} ${y1} C${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`}
                  fill="none"
                  stroke={e.kind === 'delivery' ? COLOR.edgeDelivery : COLOR.edgeDirective}
                  strokeWidth={1.2}
                  pointerEvents="none"
                />
              );
            })}
          </g>
        </svg>
      )}
      {hit && <Tooltip hit={hit} width={width} />}
    </div>
  );
}

function Tooltip({ hit, width }: { hit: Hit; width: number }) {
  const { item } = hit;
  const dur = item.end !== null ? item.end - item.start : null;
  return (
    <div
      className={cx(mono, css({ position: 'absolute', zIndex: 3, pointerEvents: 'none', background: 'raised', border: '1px solid', borderColor: 'lineStrong', borderRadius: '6px', padding: '2', fontSize: '11px', color: 'muted', width: '280px' }))}
      style={{ left: Math.min(Math.max(LABEL_W, hit.x + 10), width - 290), top: hit.y + 22 }}
    >
      <div className={css({ color: 'fg', marginBottom: '1' })}>
        {item.label}
        {dur !== null && dur > 0 ? ` · ${duration(dur)}` : ''} · {clock(item.start)}
      </div>
      <div className={css({ fontFamily: 'sans', fontSize: '12px', whiteSpace: 'normal' })}>{item.detail}</div>
    </div>
  );
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
