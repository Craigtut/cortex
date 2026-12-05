/**
 * The console: Cortex's own log lines, collapsed to one status line until
 * opened. Filters by level and by the loop selected in the rail.
 */
import { useMemo, useState } from 'react';
import { css, cx } from 'styled-system/css';
import { useLogs } from '../../api/client';
import { clock } from '../../lib/format';
import { useSelection } from '../../state/selection';
import { useUi } from '../../state/ui';
import { mono } from '../common/primitives';

const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
const LEVEL_COLOR = { debug: 'var(--colors-ghost)', info: 'var(--colors-muted)', warn: 'var(--colors-warn)', error: 'var(--colors-danger)' } as const;

export function ConsoleDrawer({ sessionId }: { sessionId: string }) {
  const open = useUi((s) => s.consoleOpen);
  const toggle = useUi((s) => s.toggleConsole);
  const { loop } = useSelection();
  const logs = useLogs(sessionId);
  const [min, setMin] = useState<(typeof LEVELS)[number]>('info');
  const lines = useMemo(() => {
    const floor = LEVELS.indexOf(min);
    return (logs.data ?? []).filter((l) => LEVELS.indexOf(l.level) >= floor && (loop === null || l.loopPath === null || l.loopPath === loop));
  }, [logs.data, min, loop]);
  const warnings = (logs.data ?? []).filter((l) => l.level === 'warn' || l.level === 'error').length;
  const last = logs.data?.[logs.data.length - 1];

  return (
    <div className={css({ borderTop: '1px solid', borderColor: 'line', background: 'panel' })}>
      <button onClick={toggle} className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '3', width: '100%', height: '26px', paddingX: '4', fontSize: '11px', color: 'faint', background: 'transparent', textAlign: 'left', _hover: { color: 'muted' } }))}>
        <span>{open ? '▾' : '▸'} console</span>
        <span>{logs.data?.length ?? 0} lines{warnings ? ` · ${warnings} warn/error` : ''}</span>
        {!open && last && <span className={css({ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'ghost' })}>{last.message}</span>}
      </button>
      {open && (
        <div className={css({ height: '220px', display: 'flex', flexDirection: 'column', borderTop: '1px solid', borderColor: 'line' })}>
          <div className={cx(mono, css({ display: 'flex', gap: '3', paddingX: '4', paddingY: '1.5', fontSize: '11px' }))}>
            {LEVELS.map((l) => (
              <button key={l} onClick={() => setMin(l)} className={css({ background: 'transparent', color: min === l ? 'fg' : 'faint', textDecoration: min === l ? 'underline' : 'none', textUnderlineOffset: '3px' })}>
                {l}+
              </button>
            ))}
            {loop && <span className={css({ color: 'faint' })}>· {loop}</span>}
          </div>
          <div className={cx(mono, css({ flex: 1, overflow: 'auto', paddingX: '4', paddingBottom: '2', fontSize: '11.5px', lineHeight: '1.6' }))}>
            {lines.map((l) => (
              <div key={l.seq} className={css({ display: 'grid', gridTemplateColumns: '64px 44px 120px 1fr', gap: '3' })}>
                <span className={css({ color: 'ghost' })}>{clock(l.ts)}</span>
                <span style={{ color: LEVEL_COLOR[l.level] }}>{l.level}</span>
                <span className={css({ color: 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>{l.loopPath ?? '·'}</span>
                <span className={css({ color: 'muted', whiteSpace: 'pre-wrap', wordBreak: 'break-word' })}>{l.message}</span>
              </div>
            ))}
            {lines.length === 0 && <div className={css({ color: 'ghost', paddingY: '2' })}>no lines at this level</div>}
          </div>
        </div>
      )}
    </div>
  );
}
