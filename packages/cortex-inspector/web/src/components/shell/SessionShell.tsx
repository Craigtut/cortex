/**
 * The session layout (docs/inspector/product-design.md, Information
 * architecture): header with health numbers, the overview strip, view tabs
 * with the loop filter, the active view, the inspector, and the console
 * drawer. A single-loop session shows no loop chrome beyond one chip.
 */
import { Link, Outlet, useParams, useRouterState } from '@tanstack/react-router';
import { CaretDown } from '@phosphor-icons/react';
import { useEffect, useState, type ReactNode } from 'react';
import { css, cx } from 'styled-system/css';
import type { EntityRef, LoopSummary, SessionSummary } from '../../../../src/api/types';
import { api, useCalls, useLiveFeed, useMemoryEvents, useSession } from '../../api/client';
import { pct, tokens, usd } from '../../lib/format';
import { useDismiss } from '../../lib/useDismiss';
import { isSelected, useEscapeToClear, useSelection } from '../../state/selection';
import { Empty, LiveDot, mono } from '../common/primitives';
import { ContextRiver } from '../viz/ContextRiver';
import { ConsoleDrawer } from './ConsoleDrawer';
import { InspectorPanel } from './InspectorPanel';
import { AlertsMenu } from './AlertsMenu';
import { CostMenu } from './CostMenu';
import { CommandPalette, PaletteButton } from './CommandPalette';

export function SessionShell() {
  useLiveFeed();
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const session = useSession(sessionId);
  const { selected, select, loop } = useSelection();
  useEscapeToClear(() => select(null), selected !== null);
  useReportSelection(sessionId, selected, loop);

  if (session.isLoading) return <Empty title="resolving session" />;
  if (!session.data) return <Empty title="session not found">{String(session.error ?? '')}</Empty>;
  const summary = session.data;

  return (
    <div className={css({ height: '100%', display: 'grid', gridTemplateRows: '46px 1fr auto', overflow: 'hidden' })}>
      <Header summary={summary} />
      <div
        className={css({ display: 'grid', minHeight: 0, overflow: 'hidden' })}
        style={{ gridTemplateColumns: selected ? 'minmax(0,1fr) minmax(480px, 40%)' : 'minmax(0,1fr)' }}
      >
        <main className={css({ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 })}>
          <OverviewStrip summary={summary} />
          <ViewTabs sessionId={sessionId} summary={summary} />
          <div className={css({ flex: 1, minHeight: 0, overflow: 'auto' })}>
            <Outlet />
          </div>
        </main>
        {selected && <InspectorPanel sessionId={sessionId} selected={selected} onClose={() => select(null)} />}
      </div>
      <ConsoleDrawer sessionId={sessionId} />
      <CommandPalette sessionId={sessionId} />
    </div>
  );
}

/** Keep the hub's notion of "what is open" current, for coding agents (MCP get_selection). */
function useReportSelection(sessionId: string, selected: EntityRef | null, loop: string | null) {
  const view = useRouterState({ select: (st) => st.location.pathname.split('/')[3] || 'story' });
  const key = `${sessionId}|${selected ? `${selected.type}:${selected.id}` : ''}|${loop ?? ''}|${view}`;
  useEffect(() => {
    const t = setTimeout(() => void api.setSelection({ sessionId, entity: selected, loopPath: loop, view }).catch(() => undefined), 200);
    return () => clearTimeout(t);
    // The key captures every input; the objects themselves change identity each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

function Header({ summary }: { summary: SessionSummary }) {
  const s = summary.session;
  const { select } = useSelection();
  const fullest = summary.loops
    .filter((l) => l.lastContextTokens && l.contextWindow)
    .map((l) => ({ loop: l, share: l.lastContextTokens! / l.contextWindow! }))
    .sort((a, b) => b.share - a.share)[0];
  const single = summary.loops.length === 1 ? summary.loops[0]! : null;
  return (
    <header className={css({ display: 'flex', alignItems: 'center', gap: '5', paddingX: '4', borderBottom: '1px solid', borderColor: 'line', background: 'panel' })}>
      <Link to="/" title="all sessions" className={css({ fontFamily: 'mono', fontSize: '13px', color: 'muted', _hover: { color: 'fg' } })}>
        cortex<span className={css({ color: 'faint' })}> //</span>
      </Link>
      <div className={css({ display: 'flex', alignItems: 'center', gap: '2', minWidth: 0 })}>
        <LiveDot state={s.state} />
        <span className={css({ fontWeight: 500 })}>{s.appName}</span>
        <span className={cx(mono, css({ color: 'faint', fontSize: '11.5px', whiteSpace: 'nowrap' }))}>
          pid {s.pid} · {s.state} · cortex {s.cortexVersion}
        </span>
        {single && (
          <button
            onClick={() => select({ type: 'loop', id: single.loopPath })}
            title="open the loop: model, latest context, memory, recent calls"
            className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '11.5px', paddingX: '2', lineHeight: '22px', borderRadius: '4px', border: '1px solid', borderColor: 'line', color: 'muted', background: 'transparent', whiteSpace: 'nowrap', _hover: { color: 'fg', borderColor: 'lineStrong', background: 'hover' } }))}
          >
            <LiveDot state={single.inFlight ? 'running' : 'idle'} />
            {single.label.toLowerCase()} · {single.modelId ?? 'model'}
          </button>
        )}
        {(s.state === 'attached' || s.state === 'connected') && <AttachToggle sessionId={s.id} attached={s.state === 'attached'} />}
      </div>
      <div className={css({ flex: 1 })} />
      <PaletteButton />
      <CostMenu summary={summary} />
      <Kpi label="cache read" value={pct(summary.totals.cacheReadShare)} tone={summary.totals.cacheReadShare !== null && summary.totals.cacheReadShare < 0.5 ? 'warn' : undefined} />
      <Kpi
        label={`context${fullest && !single ? ` · ${fullest.loop.label.toLowerCase()}` : ''}`}
        value={fullest ? `${tokens(fullest.loop.lastContextTokens)} · ${pct(fullest.share)}` : '·'}
        tone={fullest && fullest.share > 0.85 ? 'warn' : undefined}
        hint={fullest ? contextHint(fullest.loop.contextBasis) : undefined}
        to="context"
        sessionId={s.id}
      />
      <Kpi label="calls" value={`${summary.totals.calls} · ${summary.totals.toolCalls} tools`} to="story" sessionId={s.id} />
      <AlertsMenu summary={summary} />
    </header>
  );
}

/** Detaching stops recording, so it asks once inline. */
function AttachToggle({ sessionId, attached }: { sessionId: string; attached: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    await api.attach(sessionId, !attached).catch(() => undefined);
    setBusy(false);
    setConfirming(false);
  };
  const button = css({ fontSize: '11px', paddingX: '2', lineHeight: '20px', borderRadius: '4px', border: '1px solid', borderColor: 'lineStrong', color: 'muted', background: 'transparent', _hover: { color: 'fg' }, _disabled: { opacity: 0.5 } });
  if (attached && confirming) {
    return (
      <span className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '11px', color: 'muted' }))}>
        stop recording?
        <button disabled={busy} onClick={() => void run()} className={cx(button, css({ color: 'warn', borderColor: 'rgba(229,172,81,0.45)' }))}>
          detach
        </button>
        <button onClick={() => setConfirming(false)} className={button}>
          cancel
        </button>
      </span>
    );
  }
  return (
    <button disabled={busy} onClick={() => (attached ? setConfirming(true) : void run())} className={cx(mono, button)}>
      {attached ? 'detach' : 'attach'}
    </button>
  );
}

/** Where the context figure came from, in the words the header tooltip uses. */
function contextHint(basis: LoopSummary['contextBasis']): string {
  switch (basis) {
    case 'measured': return 'The next request, as the provider measured it';
    case 'anchored': return "The next request: the provider's last measurement plus what changed since, estimated";
    case 'estimate': return 'The next request, estimated (nothing measured since history changed)';
    default: return "The latest call's context, estimated from its size";
  }
}

function Kpi({ label, value, tone, to, sessionId, hint }: { label: string; value: string; tone?: 'warn' | undefined; to?: 'context' | 'story'; sessionId?: string; hint?: string | undefined }) {
  const body = (
    <>
      <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{label}</span>
      <span className={cx(mono, css({ fontSize: '12.5px' }), tone === 'warn' ? css({ color: 'warn' }) : css({ color: 'fg' }))}>{value}</span>
    </>
  );
  const box = css({ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.25, borderRadius: '4px', paddingX: '1.5', paddingY: '0.5' });
  if (!to || !sessionId) return <div className={box} title={hint}>{body}</div>;
  return (
    <Link
      to={to === 'context' ? '/s/$sessionId/context' : '/s/$sessionId'}
      params={{ sessionId }}
      search={(prev: Record<string, unknown>) => prev}
      title={[hint, to === 'context' ? 'open the context view' : 'open the story'].filter(Boolean).join('. ')}
      className={cx(box, css({ _hover: { background: 'hover', '& span:first-child': { color: 'muted' } } }))}
    >
      {body}
    </Link>
  );
}

function peak(calls: ReadonlyArray<{ loopPath: string | null; purpose: string; totalTokens: number }>, loopPath: string): number {
  return calls.filter((c) => c.loopPath === loopPath && c.purpose === 'turn').reduce((n, c) => Math.max(n, c.totalTokens), 0);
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
        <div key={l.loopPath} className={css({ display: 'grid', gridTemplateColumns: '88px 1fr', alignItems: 'end', gap: '3' })}>
          <button
            onClick={() => select({ type: 'loop', id: l.loopPath })}
            title="open this loop"
            className={cx(mono, css({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '0.5', fontSize: '11px', color: 'muted', background: 'transparent', textAlign: 'left', paddingBottom: '1px', borderRadius: '3px', _hover: { color: 'fg' } }), isSelected(selected, { type: 'loop', id: l.loopPath }) && css({ color: 'fg' }))}
          >
            <span>{l.label.toLowerCase()}</span>
            <span className={css({ color: 'faint' })}>peak ~{tokens(peak(calls.data ?? [], l.loopPath))}</span>
          </button>
          <ContextRiver
            compact
            fit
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
  { to: '/s/$sessionId', label: 'story', exact: true, built: true },
  { to: '/s/$sessionId/context', label: 'context', built: true },
  { to: '/s/$sessionId/memory', label: 'memory', built: true },
  { to: '/s/$sessionId/timeline', label: 'timeline', built: true },
  { to: '/s/$sessionId/cache', label: 'cache', built: true },
  { to: '/s/$sessionId/gates', label: 'gates', built: true },
] as const;

function ViewTabs({ sessionId, summary }: { sessionId: string; summary: SessionSummary }) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return (
    <div className={css({ display: 'flex', alignItems: 'center', gap: '5', paddingX: '4', borderBottom: '1px solid', borderColor: 'line', flexShrink: 0 })}>
      {VIEWS.map((v) => {
        const href = v.to.replace('$sessionId', sessionId);
        const active = 'exact' in v ? path === href || path === `${href}/` : path.startsWith(href);
        if (!v.built) {
          return (
            <span key={v.label} title="not built yet" aria-disabled className={cx(mono, css({ fontSize: '12px', paddingY: '2', color: 'faint', opacity: 0.6, cursor: 'default' }))}>
              {v.label} <span className={css({ fontSize: '11px' })}>soon</span>
            </span>
          );
        }
        return (
          <Link
            key={v.label}
            to={v.to}
            params={{ sessionId }}
            search={(prev: Record<string, unknown>) => prev}
            className={cx(
              mono,
              css({ fontSize: '12px', paddingY: '2', color: 'muted', borderBottom: '1px solid transparent', marginBottom: '-1px', _hover: { color: 'fg' } }),
              active && css({ color: 'fg', borderBottomColor: 'acid' }),
            )}
          >
            {v.label}
          </Link>
        );
      })}
      <span className={css({ flex: 1 })} />
      {summary.loops.length > 1 && <LoopFilter loops={summary.loops} />}
    </div>
  );
}

/** Multi-loop sessions: filter views to one loop. Inspecting a loop is a separate action (its name in the strip). */
function LoopFilter({ loops }: { loops: LoopSummary[] }) {
  const { loop, setLoop } = useSelection();
  const top = loops.filter((l) => l.depth === 0);
  const subs = loops.filter((l) => l.depth > 0);
  const [open, setOpen] = useState(false);
  const menu = useDismiss<HTMLDivElement>(open, () => setOpen(false));
  const seg = (active: boolean) =>
    cx(mono, css({ fontSize: '11.5px', paddingX: '2', lineHeight: '22px', background: 'transparent', color: 'muted', whiteSpace: 'nowrap', _hover: { color: 'fg' } }), active && css({ background: 'raised', color: 'fg' }));
  const activeSub = subs.find((l) => l.loopPath === loop);
  return (
    <div role="group" aria-label="Filter by loop" className={css({ display: 'inline-flex', alignItems: 'center', border: '1px solid', borderColor: 'line', borderRadius: '4px', marginY: '1.5', position: 'relative' })}>
      <button aria-pressed={loop === null} onClick={() => setLoop(null)} className={seg(loop === null)}>
        all loops
      </button>
      {top.map((l) => (
        <button key={l.loopPath} aria-pressed={loop === l.loopPath} onClick={() => setLoop(l.loopPath)} className={seg(loop === l.loopPath)}>
          {l.label.toLowerCase()}
        </button>
      ))}
      {subs.length > 0 && (
        <div ref={menu}>
          <button aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((o) => !o)} className={cx(seg(!!activeSub), css({ display: 'inline-flex', alignItems: 'center', gap: '1' }))}>
            {activeSub ? activeSub.label.toLowerCase() : `sub-agents · ${subs.length}`}
            <CaretDown size={10} weight="bold" aria-hidden />
          </button>
          {open && (
            <div role="menu" className={css({ position: 'absolute', right: 0, top: 'calc(100% + 4px)', zIndex: 20, minWidth: '220px', background: 'raised', border: '1px solid', borderColor: 'lineStrong', borderRadius: '6px', paddingY: '1', boxShadow: '0 8px 24px rgba(0,0,0,0.5)' })}>
              {subs.map((l) => (
                <MenuItem key={l.loopPath} active={loop === l.loopPath} onClick={() => { setLoop(l.loopPath); setOpen(false); }}>
                  <span className={css({ flex: 1 })}>{l.label.toLowerCase()}</span>
                  <span className={css({ color: 'faint' })}>{l.calls} calls</span>
                </MenuItem>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function MenuItem({ children, active, onClick }: { children: ReactNode; active: boolean; onClick(): void }) {
  return (
    <button role="menuitem" onClick={onClick} className={cx(mono, css({ display: 'flex', gap: '3', width: '100%', textAlign: 'left', fontSize: '11.5px', paddingX: '3', paddingY: '1.5', background: 'transparent', color: 'muted', _hover: { background: 'hover', color: 'fg' } }), active && css({ color: 'fg' }))}>
      {children}
    </button>
  );
}
