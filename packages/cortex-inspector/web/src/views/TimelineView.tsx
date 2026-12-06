/**
 * Timeline: all activity on one time axis, for latency, concurrency and
 * "what was happening when" (docs/inspector/product-design.md, "Timeline").
 * Lanes per loop with tool calls and memory beneath, a side-calls lane, and
 * directive and delivery edges. Wall time or call order.
 */
import { useParams } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { css, cx } from 'styled-system/css';
import { useCalls, useDuplexLog, useMemoryEvents, useSession, useTools } from '../api/client';
import { Empty, ViewIntro, mono } from '../components/common/primitives';
import { TimelineCanvas } from '../components/timeline/TimelineCanvas';
import { buildEdges, buildLanes, lastActivity } from '../components/timeline/model';
import { FULL_VIEW, invert, orderScale, wallScale, type AxisMode, type View } from '../lib/time-scale';
import { useSelection } from '../state/selection';
import { PARTS } from '../theme/parts';

export function TimelineView() {
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const session = useSession(sessionId);
  const calls = useCalls(sessionId);
  const tools = useTools(sessionId);
  const memory = useMemoryEvents(sessionId);
  const log = useDuplexLog(sessionId);
  const { selected, select, loop } = useSelection();
  const [mode, setMode] = useState<AxisMode>('time');
  const [view, setView] = useState<View>(FULL_VIEW);

  const data = useMemo(() => {
    if (!session.data || !calls.data) return null;
    const live = session.data.session.endedAt === null;
    const now = live ? Date.now() : lastActivity(calls.data, tools.data ?? [], memory.data ?? []);
    const lanes = buildLanes({ loops: session.data.loops, calls: calls.data, tools: tools.data ?? [], memory: memory.data ?? [], loopFilter: loop, now });
    const items = lanes.flatMap((l) => [...l.calls, ...l.tools, ...l.memory]);
    if (items.length === 0) return null;
    const full = { start: Math.min(...items.map((i) => i.start)), end: Math.max(...items.map((i) => i.end ?? i.start)) };
    const starts = lanes.flatMap((l) => l.calls.map((c) => c.start));
    const norm = mode === 'order' ? orderScale(starts, full) : wallScale(full);
    return { lanes, full, starts: [...new Set(starts)].sort((a, b) => a - b), norm, edges: buildEdges(log.data ?? [], calls.data, tools.data ?? []) };
  }, [session.data, calls.data, tools.data, memory.data, log.data, loop, mode]);

  if (!data) return <Empty title="nothing on the timeline yet" />;
  const { full, norm } = data;
  // In call order, label call starts rather than round clock times.
  const orderTicks = mode === 'order' ? pickEvery(data.starts.filter((t) => norm(t) >= view.from && norm(t) <= view.to), 8) : null;
  const zoomed = view.from > 0 || view.to < 1;

  return (
    <>
      <ViewIntro
        right={
          <div className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '3', fontSize: '11px' }))}>
            {zoomed && (
              <button onClick={() => setView(FULL_VIEW)} className={css({ color: 'muted', background: 'transparent', _hover: { color: 'fg' } })}>
                fit session
              </button>
            )}
            <div role="radiogroup" aria-label="axis" className={css({ display: 'flex', border: '1px solid', borderColor: 'line', borderRadius: '4px', overflow: 'hidden' })}>
              {(['time', 'order'] as const).map((m) => (
                <button
                  key={m}
                  role="radio"
                  aria-checked={mode === m}
                  onClick={() => {
                    setMode(m);
                    setView(FULL_VIEW);
                  }}
                  className={cx(css({ paddingX: '2', paddingY: '0.5', color: 'muted', background: 'transparent', _hover: { color: 'fg' } }), mode === m && css({ color: 'fg', background: 'hover' }))}
                >
                  {m === 'time' ? 'wall time' : 'call order'}
                </button>
              ))}
            </div>
          </div>
        }
      >
        Calls fill green with the share read from cache, so cold and broken calls stand out hollow. Tool calls hang beneath, hatched while waiting for permission. Scroll to zoom, drag to pan.
      </ViewIntro>
      <div className={css({ padding: '4', paddingTop: '2' })}>
        <Legend />
        <TimelineCanvas
          lanes={data.lanes}
          edges={data.edges}
          norm={norm}
          denorm={(n) => invert(norm, full, n)}
          orderTicks={orderTicks}
          view={view}
          onView={setView}
          selected={selected}
          onSelect={select}
        />
      </div>
    </>
  );
}

function pickEvery<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  const step = Math.ceil(items.length / count);
  return items.filter((_, i) => i % step === 0);
}

function Legend() {
  const swatch = (color: string, label: string, shape: 'bar' | 'thin' | 'diamond' = 'bar') => (
    <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
      <span
        className={css({ display: 'inline-block' })}
        style={
          shape === 'diamond'
            ? { width: 7, height: 7, background: color, transform: 'rotate(45deg)' }
            : { width: 12, height: shape === 'thin' ? 4 : 9, background: color, borderRadius: 2 }
        }
      />
      {label}
    </span>
  );
  return (
    <div className={cx(mono, css({ display: 'flex', flexWrap: 'wrap', gap: '4', fontSize: '11px', color: 'muted', marginBottom: '2' }))}>
      {swatch('rgba(184,226,62,0.85)', 'read from cache')}
      {swatch('rgba(242,235,214,0.26)', 'rest of the input')}
      {swatch(PARTS.tools.color, 'tool call', 'thin')}
      {swatch('#E5AC51', 'permission wait', 'thin')}
      {swatch('#9887ef', 'memory run · swap', 'diamond')}
      {swatch('#D8553F', 'break · refused · error', 'diamond')}
      <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
        <span className={css({ width: '14px', height: '1.5px', background: 'live' })} />
        delivery
      </span>
      <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
        <span className={css({ width: '14px', height: '1.5px', background: 'muted' })} />
        directive
      </span>
    </div>
  );
}
