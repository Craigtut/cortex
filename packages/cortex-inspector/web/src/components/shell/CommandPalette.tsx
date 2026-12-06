/**
 * The command palette (⌘K, or / outside a text field): go to a view, run an
 * action, open a loop, exchange, call or tool by id or name, or search the
 * session's text. Everything it opens goes through the same selection as a
 * click, so the result is a deep link.
 */
import { useNavigate } from '@tanstack/react-router';
import { MagnifyingGlass } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { css, cx } from 'styled-system/css';
import { useCalls, useDuplexLog, useExchanges, useSearch, useSession, useTools } from '../../api/client';
import { catalog, hitItem, rank, type PaletteItem, type PaletteTarget, type PaletteView } from '../../lib/palette';
import { useSelection } from '../../state/selection';
import { useUi } from '../../state/ui';
import { mono } from '../common/primitives';

const VIEW_ROUTE = {
  story: '/s/$sessionId',
  timeline: '/s/$sessionId/timeline',
  context: '/s/$sessionId/context',
  memory: '/s/$sessionId/memory',
  cache: '/s/$sessionId/cache',
  gates: '/s/$sessionId/gates',
} as const satisfies Record<PaletteView, string>;

/** Mounted once per session; listens for the shortcut and renders the overlay when open. */
export function CommandPalette({ sessionId }: { sessionId: string }) {
  const open = useUi((s) => s.paletteOpen);
  const setPalette = useUi((s) => s.setPalette);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = isTextField(e.target);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette(!useUi.getState().paletteOpen);
      } else if (e.key === '/' && !typing && !useUi.getState().paletteOpen) {
        e.preventDefault();
        setPalette(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPalette]);
  return open ? <Palette sessionId={sessionId} close={() => setPalette(false)} /> : null;
}

/** The header button that opens the palette. */
export function PaletteButton() {
  const setPalette = useUi((s) => s.setPalette);
  const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
  return (
    <button
      onClick={() => setPalette(true)}
      title="go to a view, an entity by id, or search the session's text"
      className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '2', fontSize: '11.5px', paddingX: '2', lineHeight: '24px', borderRadius: '4px', border: '1px solid', borderColor: 'line', color: 'faint', background: 'transparent', whiteSpace: 'nowrap', _hover: { color: 'fg', borderColor: 'lineStrong' } }))}
    >
      <MagnifyingGlass size={12} />
      search
      <kbd className={css({ fontFamily: 'mono', fontSize: '10.5px', color: 'faint' })}>{mac ? '⌘K' : 'ctrl K'}</kbd>
    </button>
  );
}

function Palette({ sessionId, close }: { sessionId: string; close: () => void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const session = useSession(sessionId);
  const exchanges = useExchanges(sessionId);
  const calls = useCalls(sessionId);
  const tools = useTools(sessionId);
  const search = useSearch(sessionId, query);
  const log = useDuplexLog(sessionId);
  const run = useRunTarget(sessionId);
  const listRef = useRef<HTMLDivElement>(null);

  const items = useMemo(
    () => catalog({ loops: session.data?.loops ?? [], exchanges: exchanges.data ?? [], calls: calls.data ?? [], tools: tools.data ?? [] }),
    [session.data, exchanges.data, calls.data, tools.data],
  );
  const textSearch = query.trim().length >= 3;
  const results = useMemo(() => {
    const { strong, weak } = rank(items, query);
    const exchangeOf = (agentId: string | null, seq: number) => log.data?.find((e) => e.seq === seq && e.agentId === agentId)?.exchangeId ?? null;
    const hits = textSearch ? (search.data ?? []).map((h, i) => hitItem(h, query.trim(), i, exchangeOf)).filter((h): h is PaletteItem => h !== null).slice(0, 12) : [];
    // An id or name typed exactly comes first; otherwise the text hits lead.
    return [...strong, ...hits, ...weak];
  }, [items, query, textSearch, search.data, log.data]);

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-row="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const choose = (item: PaletteItem | undefined) => {
    if (!item) return;
    close();
    run(item.target);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(results[active]);
    }
  };
  // Escape closes the palette only, so the selection behind it stays: catch it
  // at window capture, before the shell's own Escape handler sees it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [close]);

  let lastSection = '';
  return (
    <div onMouseDown={close} className={css({ position: 'fixed', inset: 0, zIndex: 50, background: 'rgba(5,7,5,0.55)', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', paddingTop: '12vh' })}>
      <div
        role="dialog"
        aria-label="command palette"
        onMouseDown={(e) => e.stopPropagation()}
        className={css({ width: 'min(680px, 92vw)', maxHeight: '64vh', display: 'flex', flexDirection: 'column', background: 'panel', border: '1px solid', borderColor: 'lineStrong', borderRadius: '6px', boxShadow: '0 24px 60px rgba(0,0,0,0.5)', overflow: 'hidden' })}
      >
        <div className={css({ display: 'flex', alignItems: 'center', gap: '2', paddingX: '3', borderBottom: '1px solid', borderColor: 'line' })}>
          <MagnifyingGlass size={14} className={css({ color: 'faint', flexShrink: 0 })} />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder="a view, c44, a tool name, or text to find"
            aria-activedescendant={results[active] ? `pal-${active}` : undefined}
            className={cx(mono, css({ flex: 1, height: '42px', background: 'transparent', border: 'none', outline: 'none', color: 'fg', fontSize: '13px', _placeholder: { color: 'faint' } }))}
          />
          {textSearch && search.isFetching && <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>searching</span>}
        </div>
        <div ref={listRef} role="listbox" className={css({ overflow: 'auto', paddingY: '1' })}>
          {results.map((item, i) => {
            const header = item.section !== lastSection ? item.section : null;
            lastSection = item.section;
            return (
              <div key={item.key}>
                {header && <div className={cx(mono, css({ fontSize: '10.5px', color: 'faint', paddingX: '3', paddingTop: '2', paddingBottom: '1', textTransform: 'uppercase', letterSpacing: '0.06em' }))}>{header}</div>}
                <div
                  id={`pal-${i}`}
                  role="option"
                  aria-selected={i === active}
                  data-row={i}
                  onMouseMove={() => setActive(i)}
                  onClick={() => choose(item)}
                  className={cx(
                    css({ display: 'grid', gridTemplateColumns: 'minmax(0, 220px) minmax(0, 1fr)', gap: '3', alignItems: 'baseline', paddingX: '3', paddingY: '1.5', cursor: 'pointer', borderLeft: '2px solid transparent' }),
                    i === active && css({ background: 'hover', borderLeftColor: 'acid' }),
                  )}
                >
                  <span className={cx(item.section === 'text' ? undefined : mono, css({ fontSize: '12.5px', color: 'fg', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }))}>
                    {item.section === 'text' ? <Highlight text={item.title} query={query.trim()} /> : item.title}
                  </span>
                  <span className={cx(mono, css({ fontSize: '11px', color: 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }))}>{item.detail}</span>
                </div>
              </div>
            );
          })}
          {results.length === 0 && (
            <div className={cx(mono, css({ fontSize: '12px', color: 'faint', paddingX: '3', paddingY: '3' }))}>
              {textSearch && search.isFetching ? 'searching the session' : query.trim().length < 3 ? 'no view, entity or action matches · type 3+ characters to search text' : 'nothing matches'}
            </div>
          )}
        </div>
        <div className={cx(mono, css({ display: 'flex', gap: '4', paddingX: '3', paddingY: '1.5', borderTop: '1px solid', borderColor: 'line', fontSize: '10.5px', color: 'faint', whiteSpace: 'nowrap', overflow: 'hidden' }))}>
          <span>↑↓ move</span>
          <span>↵ open</span>
          <span>esc close</span>
          <span className={css({ flex: 1 })} />
          <span className={css({ overflow: 'hidden', textOverflow: 'ellipsis' })}>3+ characters also searches messages, responses, tools, logs, observations</span>
        </div>
      </div>
    </div>
  );
}

function Highlight({ text, query }: { text: string; query: string }) {
  const at = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className={css({ background: 'rgba(185,224,74,0.22)', color: 'fg', borderRadius: '2px' })}>{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  );
}

function useRunTarget(sessionId: string) {
  const navigate = useNavigate();
  const { select } = useSelection();
  const ui = useUi();
  return (target: PaletteTarget) => {
    switch (target.kind) {
      case 'view':
        void navigate({ to: VIEW_ROUTE[target.view], params: { sessionId }, search: (prev: Record<string, unknown>) => prev });
        return;
      case 'select':
        select(target.ref);
        return;
      case 'log':
        ui.showConsole(target.text);
        return;
      case 'action':
        if (target.action === 'console') ui.toggleConsole();
        else if (target.action === 'follow') ui.setFollow(!ui.follow);
        else if (target.action === 'sessions') void navigate({ to: '/' });
        else void navigator.clipboard?.writeText(window.location.href).catch(() => undefined);
    }
  };
}

function isTextField(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}
