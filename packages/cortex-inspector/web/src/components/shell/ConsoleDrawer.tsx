/**
 * The console: Cortex's own log lines, collapsed to one status line until
 * opened. Filters by level, by text, and by the loop selected in the rail.
 * Rows are virtualized, so a long session's log stays responsive.
 */
import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState } from 'react';
import { css, cx } from 'styled-system/css';
import { useLogs } from '../../api/client';
import { clock } from '../../lib/format';
import { filterLogs, LOG_LEVELS, type LogLevel } from '../../lib/logs';
import { useSelection } from '../../state/selection';
import { useUi } from '../../state/ui';
import { mono } from '../common/primitives';

const LEVEL_COLOR = { debug: 'var(--colors-faint)', info: 'var(--colors-muted)', warn: 'var(--colors-warn)', error: 'var(--colors-danger)' } as const;

export function ConsoleDrawer({ sessionId }: { sessionId: string }) {
  const open = useUi((s) => s.consoleOpen);
  const toggle = useUi((s) => s.toggleConsole);
  const logs = useLogs(sessionId);
  const warnings = (logs.data ?? []).filter((l) => l.level === 'warn' || l.level === 'error').length;
  const last = logs.data?.[logs.data.length - 1];

  return (
    <div className={css({ borderTop: '1px solid', borderColor: 'line', background: 'panel' })}>
      <button onClick={toggle} className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '3', width: '100%', height: '26px', paddingX: '4', fontSize: '11px', color: 'faint', background: 'transparent', textAlign: 'left', _hover: { color: 'muted' } }))}>
        <span>{open ? '▾' : '▸'} console</span>
        <span>{logs.data?.length ?? 0} lines{warnings ? ` · ${warnings} warn/error` : ''}</span>
        {!open && last && <span className={css({ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'faint' })}>{last.message}</span>}
      </button>
      {open && <ConsoleBody sessionId={sessionId} />}
    </div>
  );
}

function ConsoleBody({ sessionId }: { sessionId: string }) {
  const { loop } = useSelection();
  const logs = useLogs(sessionId);
  const text = useUi((s) => s.consoleFilter);
  const setText = useUi((s) => s.setConsoleFilter);
  const [min, setMin] = useState<LogLevel>('info');
  const lines = useMemo(() => filterLogs(logs.data ?? [], { min, loop, text }), [logs.data, min, loop, text]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: lines.length, getScrollElement: () => scrollRef.current, estimateSize: () => 19, overscan: 12 });

  // Stay pinned to the newest line unless the reader scrolled up.
  const pinned = useRef(true);
  useEffect(() => {
    if (pinned.current && lines.length > 0) virtualizer.scrollToIndex(lines.length - 1, { align: 'end' });
  }, [lines.length, virtualizer]);

  return (
    <div className={css({ height: '240px', display: 'flex', flexDirection: 'column', borderTop: '1px solid', borderColor: 'line' })}>
      <div className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '3', paddingX: '4', paddingY: '1', fontSize: '11px' }))}>
        {LOG_LEVELS.map((l) => (
          <button key={l} onClick={() => setMin(l)} className={css({ background: 'transparent', color: min === l ? 'fg' : 'faint', textDecoration: min === l ? 'underline' : 'none', textUnderlineOffset: '3px' })}>
            {l}+
          </button>
        ))}
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="filter text"
          aria-label="filter log lines by text"
          className={cx(mono, css({ width: '220px', height: '20px', paddingX: '2', fontSize: '11px', background: 'bg', border: '1px solid', borderColor: 'line', borderRadius: '3px', color: 'fg', outline: 'none', _focus: { borderColor: 'lineStrong' }, _placeholder: { color: 'faint' } }))}
        />
        {text && (
          <button onClick={() => setText('')} className={css({ background: 'transparent', color: 'faint', _hover: { color: 'fg' } })}>
            clear
          </button>
        )}
        <span className={css({ color: 'faint' })}>
          {lines.length} shown{loop ? ` · ${loop}` : ''}
        </span>
      </div>
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className={cx(mono, css({ flex: 1, overflow: 'auto', paddingX: '4', fontSize: '11.5px', lineHeight: '1.6' }))}
      >
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualizer.getVirtualItems().map((row) => {
            const l = lines[row.index]!;
            return (
              <div
                key={row.key}
                data-index={row.index}
                ref={virtualizer.measureElement}
                className={css({ display: 'grid', gridTemplateColumns: '64px 44px 120px 1fr', gap: '3', position: 'absolute', left: 0, right: 0 })}
                style={{ transform: `translateY(${row.start}px)` }}
              >
                <span className={css({ color: 'faint' })}>{clock(l.ts)}</span>
                <span style={{ color: LEVEL_COLOR[l.level] }}>{l.level}</span>
                <span className={css({ color: 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>{l.loopPath ?? '·'}</span>
                <span className={css({ color: 'muted', whiteSpace: 'pre-wrap', wordBreak: 'break-word' })}>{l.message}</span>
              </div>
            );
          })}
        </div>
        {lines.length === 0 && <div className={css({ color: 'faint', paddingY: '2' })}>{text ? `no lines contain "${text}" at this level` : 'no lines at this level'}</div>}
      </div>
    </div>
  );
}
