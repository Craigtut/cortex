/**
 * Message rows for the call panel: one line per request message, opening to
 * its full content. Rows can carry a part column (which slot or zone the
 * message sits in) and an added/removed mark.
 */
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { CallPart, MessageRow } from '../../../../src/api/types';
import { tokens } from '../../lib/format';
import { partFill, partLabel } from '../../theme/parts';
import { useSelection } from '../../state/selection';
import { Chevron, mono } from '../common/primitives';
import { MessageBlob } from './content';

export function MessageList({ rows, parts, mark, showPart }: { rows: MessageRow[]; parts: readonly CallPart[]; mark?: 'added' | 'removed'; showPart?: boolean }) {
  const max = Math.max(...rows.map((r) => r.tokens), 1);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column' })}>
      {rows.map((row) => (
        <MessageLine key={`${row.index}-${row.ref}`} row={row} max={max} part={parts[row.partIndex]} {...(mark ? { mark } : {})} {...(showPart ? { showPart } : {})} />
      ))}
    </div>
  );
}

export function PartTag({ part }: { part: CallPart | undefined }) {
  if (!part) return <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>unknown</span>;
  return (
    <span className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '11px', color: 'muted', minWidth: 0 }))} title={partLabel(part.kind, part.name)}>
      <span className={css({ width: '8px', height: '8px', borderRadius: '2px', flexShrink: 0 })} style={{ background: partFill(part.kind) }} />
      <span className={css({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>{partLabel(part.kind, part.name)}</span>
    </span>
  );
}

function MessageLine({ row, max, part, mark, showPart }: { row: MessageRow; max: number; part: CallPart | undefined; mark?: 'added' | 'removed'; showPart?: boolean }) {
  const [open, setOpen] = useState(false);
  const { select } = useSelection();
  const columns = showPart ? '14px 28px 120px 76px minmax(0,1fr) 44px' : '14px 28px 76px minmax(0,1fr) 54px 44px';
  return (
    <div className={css({ borderTop: '1px solid', borderColor: 'line', _first: { borderTop: 'none' } })}>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className={css({ display: 'grid', gap: '2', alignItems: 'center', width: '100%', paddingY: '1.5', paddingX: '1', background: 'transparent', textAlign: 'left', borderRadius: '3px', _hover: { background: 'hover' } })}
        style={{ gridTemplateColumns: columns }}
      >
        <Chevron open={open} size={11} />
        <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))} title={`message ${row.index} in the request`}>
          {row.index}
        </span>
        {showPart && <PartTag part={part} />}
        <span className={cx(mono, css({ fontSize: '11px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: mark === 'removed' ? 'danger' : mark === 'added' ? 'live' : 'faint' }))}>
          {mark === 'removed' ? '− ' : mark === 'added' ? '+ ' : ''}
          {roleLabel(row.role)}
        </span>
        <span className={css({ fontSize: '12px', color: 'muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textDecoration: mark === 'removed' ? 'line-through' : 'none', textDecorationColor: 'rgba(242,235,214,0.3)' })}>
          {row.trimmed && <span className={css({ color: 'warn' })}>trimmed −{tokens(row.trimmed.savedTokens)} · </span>}
          {row.preview}
        </span>
        {!showPart && <span className={css({ height: '4px', borderRadius: '1px', justifySelf: 'end' })} style={{ width: `${Math.max(4, (row.tokens / max) * 54)}px`, background: part ? partFill(part.kind) : 'var(--colors-ghost)' }} />}
        <span className={cx(mono, css({ fontSize: '11px', color: 'faint', textAlign: 'right' }))}>
          {row.isNew && !mark ? <span className={css({ color: 'live' })}>new </span> : null}~{tokens(row.tokens)}
        </span>
      </button>
      {open && (
        <div className={css({ paddingLeft: '10', paddingBottom: '2.5', paddingRight: '2' })}>
          <MessageBlob blobRef={row.ref} onToolCall={(id) => select({ type: 'tool', id })} />
        </div>
      )}
    </div>
  );
}

function roleLabel(role: string): string {
  return role === 'toolResult' ? 'tool result' : role;
}
