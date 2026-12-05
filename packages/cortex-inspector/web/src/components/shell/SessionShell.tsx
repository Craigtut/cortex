/**
 * The session layout (docs/inspector/product-design.md, Information
 * architecture): header with health numbers, the loop rail, the overview
 * strip, view tabs, the active view, the inspector, and the console drawer.
 */
import { Link, Outlet, useParams, useRouterState } from '@tanstack/react-router';
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { SessionSummary } from '../../../../src/api/types';
import { api, useCalls, useLiveFeed, useMemoryEvents, useSession } from '../../api/client';
import { pct, tokens, usd } from '../../lib/format';
import { isSelected, useEscapeToClear, useSelection } from '../../state/selection';
import { Empty, LiveDot, mono } from '../common/primitives';
import { ContextBar } from '../viz/ContextBar';
import { ContextRiver } from '../viz/ContextRiver';
import { ConsoleDrawer } from './ConsoleDrawer';
import { InspectorPanel } from './InspectorPanel';
import { AlertsMenu } from './AlertsMenu';

export function SessionShell() {
  useLiveFeed();
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const session = useSession(sessionId);
  const { selected, select } = useSelection();
  useEscapeToClear(() => select(null), selected !== null);

  if (session.isLoading) return <Empty title="resolving session" />;
  if (!session.data) return <Empty title="session not found">{String(session.error ?? '')}</Empty>;
  const summary = session.data;

  return (
    <div className={css({ height: '100%', display: 'grid', gridTemplateRows: '46px 1fr auto', overflow: 'hidden' })}>
      <Header summary={summary} />
      <div
        className={css({ display: 'grid', minHeight: 0, overflow: 'hidden' })}
        style={{ gridTemplateColumns: selected ? '232px minmax(0,1fr) minmax(460px, 38%)' : '232px minmax(0,1fr)' }}
      >
        <Rail summary={summary} />
        <main className={css({ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, borderLeft: '1px solid', borderColor: 'line' })}>
          <OverviewStrip summary={summary} />
          <ViewTabs sessionId={sessionId} />
          <div className={css({ flex: 1, minHeight: 0, overflow: 'auto' })}>
            <Outlet />
          </div>
        </main>
        {selected && <InspectorPanel sessionId={sessionId} selected={selected} onClose={() => select(null)} />}
      </div>
      <ConsoleDrawer sessionId={sessionId} />
    </div>
  );
}

function Header({ summary }: { summary: SessionSummary }) {
  const s = summary.session;
  const [busy, setBusy] = useState(false);
  const fullest = summary.loops
    .filter((l) => l.lastContextTokens && l.contextWindow)
    .map((l) => ({ loop: l, share: l.lastContextTokens! / l.contextWindow! }))
    .sort((a, b) => b.share - a.share)[0];
  const toggle = async () => {
    setBusy(true);
    await api.attach(s.id, s.state !== 'attached').catch(() => undefined);
    setBusy(false);
  };
  return (
    <header className={css({ display: 'flex', alignItems: 'center', gap: '5', paddingX: '4', borderBottom: '1px solid', borderColor: 'line', background: 'panel' })}>
      <Link to="/" className={css({ fontFamily: 'mono', fontSize: '13px', color: 'faint', _hover: { color: 'fg' } })}>
        cortex<span className={css({ color: 'ghost' })}> //</span>
      </Link>
      <div className={css({ display: 'flex', alignItems: 'center', gap: '2', minWidth: 0 })}>
        <LiveDot state={s.state} />
        <span className={css({ fontWeight: 500 })}>{s.appName}</span>
        <span className={cx(mono, css({ color: 'faint', fontSize: '11.5px' }))}>
          pid {s.pid} · {s.state} · cortex {s.cortexVersion}
        </span>
        {(s.state === 'attached' || s.state === 'connected') && (
          <button
            disabled={busy}
            onClick={() => void toggle()}
            className={cx(mono, css({ fontSize: '11px', paddingX: '2', paddingY: '0.5', borderRadius: '4px', border: '1px solid', borderColor: 'lineStrong', color: 'muted', background: 'transparent', _hover: { color: 'fg' } }))}
          >
            {s.state === 'attached' ? 'detach' : 'attach'}
          </button>
        )}
      </div>
      <div className={css({ flex: 1 })} />
      <Kpi label="cost" value={usd(summary.totals.costUsd)} />
      <Kpi label="cache read" value={pct(summary.totals.cacheReadShare)} tone={summary.totals.cacheReadShare !== null && summary.totals.cacheReadShare < 0.5 ? 'warn' : undefined} />
      <Kpi
        label={`context${fullest ? ` · ${fullest.loop.label.toLowerCase()}` : ''}`}
        value={fullest ? `${tokens(fullest.loop.lastContextTokens)} · ${pct(fullest.share)}` : '·'}
        tone={fullest && fullest.share > 0.85 ? 'warn' : undefined}
      />
      <Kpi label="calls" value={`${summary.totals.calls} · ${summary.totals.toolCalls} tools`} />
      <AlertsMenu summary={summary} />
    </header>
  );
}

function Kpi({ label, value, tone }: { label: string; value: string; tone?: 'warn' | undefined }) {
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.25 })}>
      <span className={cx(mono, css({ fontSize: '10px', color: 'faint' }))}>{label}</span>
      <span className={cx(mono, css({ fontSize: '12.5px' }), tone === 'warn' ? css({ color: 'warn' }) : css({ color: 'fg' }))}>{value}</span>
    </div>
  );
}

function Rail({ summary }: { summary: SessionSummary }) {
  const { selected, select, loop, setLoop } = useSelection();
  return (
    <nav className={css({ display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'auto', background: 'panel', paddingY: '3' })}>
      <div className={css({ paddingX: '4', marginBottom: '2', fontFamily: 'mono', fontSize: '10.5px', color: 'faint' })}>loops</div>
      <button
        onClick={() => setLoop(null)}
        className={cx(
          css({ textAlign: 'left', paddingX: '4', paddingY: '1.5', fontFamily: 'mono', fontSize: '12px', color: 'muted', background: 'transparent', _hover: { background: 'hover' } }),
          loop === null && css({ color: 'fg', background: 'raised' }),
        )}
      >
        all loops
      </button>
      {summary.loops.map((l) => {
        const active = loop === l.loopPath || isSelected(selected, { type: 'loop', id: l.loopPath });
        const memory = l.memory;
        return (
          <button
            key={l.loopPath}
            onClick={() => {
              setLoop(l.loopPath);
              select({ type: 'loop', id: l.loopPath });
            }}
            className={cx(
              css({ display: 'flex', flexDirection: 'column', gap: '1.5', textAlign: 'left', paddingY: '2', paddingRight: '4', background: 'transparent', borderLeft: '2px solid transparent', _hover: { background: 'hover' } }),
              active && css({ background: 'raised', borderLeftColor: 'acid' }),
            )}
            style={{ paddingLeft: 14 + l.depth * 12 }}
          >
            <span className={css({ display: 'flex', alignItems: 'center', gap: '2' })}>
              <LiveDot state={l.inFlight ? 'running' : 'idle'} />
              <span className={css({ fontSize: '12.5px', color: 'fg', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>{l.label}</span>
              <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>{usd(l.costUsd)}</span>
            </span>
            <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }))}>
              {l.modelId ?? 'model ·'} · {l.calls} calls
            </span>
            {l.lastParts.length > 0 && <ContextBar parts={l.lastParts} capacity={l.contextWindow} size="micro" />}
            {memory && (
              <span className={cx(mono, css({ fontSize: '10.5px', color: 'memory', opacity: 0.85 }))}>
                {memory.running ? `${memory.running === 'observer' ? 'observing' : 'reflecting'} · ` : ''}obs {tokens(memory.observationTokens)} · g{memory.generation} · {memory.swaps} swaps
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}

function OverviewStrip({ summary }: { summary: SessionSummary }) {
  const sessionId = summary.session.id;
  const calls = useCalls(sessionId);
  const events = useMemoryEvents(sessionId);
  const { selected, select, loop } = useSelection();
  const lanes = summary.loops.filter((l) => l.calls > 0 && (loop === null ? l.depth === 0 : l.loopPath === loop));
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '2.5', paddingX: '4', paddingTop: '3', paddingBottom: '3', borderBottom: '1px solid', borderColor: 'line', background: 'panel' })}>
      {lanes.map((l) => (
        <div key={l.loopPath} className={css({ display: 'grid', gridTemplateColumns: '78px 1fr', alignItems: 'end', gap: '3' })}>
          <span className={cx(mono, css({ fontSize: '11px', color: 'muted', paddingBottom: '1px' }))}>{l.label.toLowerCase()}</span>
          <ContextRiver
            compact
            height={l.role === 'talker' ? 26 : 38}
            calls={(calls.data ?? []).filter((c) => c.loopPath === l.loopPath)}
            memoryEvents={(events.data ?? []).filter((e) => e.loopPath === l.loopPath)}
            capacity={l.contextWindow}
            activationAt={l.contextWindow && l.memory ? l.contextWindow * l.memory.thresholds.activation : null}
            selectedCallId={selected?.type === 'call' ? selected.id : null}
            onSelect={(callId) => select({ type: 'call', id: callId })}
          />
        </div>
      ))}
    </div>
  );
}

const VIEWS = [
  { to: '/s/$sessionId', label: 'story', exact: true },
  { to: '/s/$sessionId/timeline', label: 'timeline' },
  { to: '/s/$sessionId/context', label: 'context' },
  { to: '/s/$sessionId/memory', label: 'memory' },
  { to: '/s/$sessionId/cache', label: 'cache' },
  { to: '/s/$sessionId/gates', label: 'gates' },
] as const;

function ViewTabs({ sessionId }: { sessionId: string }) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return (
    <div className={css({ display: 'flex', gap: '5', paddingX: '4', borderBottom: '1px solid', borderColor: 'line', flexShrink: 0 })}>
      {VIEWS.map((v) => {
        const href = v.to.replace('$sessionId', sessionId);
        const active = 'exact' in v ? path === href || path === `${href}/` : path.startsWith(href);
        return (
          <Link
            key={v.label}
            to={v.to}
            params={{ sessionId }}
            search={(prev: Record<string, unknown>) => prev}
            className={cx(
              mono,
              css({ fontSize: '12px', paddingY: '2', color: 'faint', borderBottom: '1px solid transparent', marginBottom: '-1px', _hover: { color: 'muted' } }),
              active && css({ color: 'fg', borderBottomColor: 'acid' }),
            )}
          >
            {v.label}
          </Link>
        );
      })}
    </div>
  );
}
