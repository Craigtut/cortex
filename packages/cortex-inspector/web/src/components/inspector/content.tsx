/**
 * Rendering for recorded content: pi messages (text, thinking, tool calls,
 * tool results) and arbitrary JSON as a collapsible tree.
 */
import { useState, type ReactNode } from 'react';
import { css, cx } from 'styled-system/css';
import { useBlob } from '../../api/client';
import { mono } from '../common/primitives';

interface ContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  data?: string;
  mimeType?: string;
}

interface PiMessage {
  role?: string;
  content?: string | ContentPart[];
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

/** One message's content, loaded by blob ref. */
export function MessageBlob({ blobRef, onToolCall }: { blobRef: string; onToolCall?(id: string): void }) {
  const blob = useBlob<PiMessage>(blobRef);
  if (blob.isLoading) return <span className={cx(mono, css({ color: 'ghost', fontSize: '11px' }))}>loading</span>;
  if (!blob.data) return <span className={cx(mono, css({ color: 'danger', fontSize: '11px' }))}>blob unavailable</span>;
  return <MessageContent message={blob.data} {...(onToolCall ? { onToolCall } : {})} />;
}

export function MessageContent({ message, onToolCall }: { message: PiMessage; onToolCall?(id: string): void }) {
  const parts: ContentPart[] = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content ?? []);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
      {message.role === 'toolResult' && (
        <span className={cx(mono, css({ fontSize: '10.5px' }), message.isError ? css({ color: 'danger' }) : css({ color: 'faint' }))}>
          result of {message.toolName ?? 'tool'}
          {message.isError ? ' · error' : ''}
        </span>
      )}
      {parts.map((part, i) => (
        <Part key={i} part={part} {...(onToolCall ? { onToolCall } : {})} />
      ))}
    </div>
  );
}

function Part({ part, onToolCall }: { part: ContentPart; onToolCall?(id: string): void }) {
  if (part.type === 'thinking') {
    return (
      <Collapsible label={`thinking · ${(part.thinking ?? '').length} chars`}>
        <pre className={pre}>{part.thinking}</pre>
      </Collapsible>
    );
  }
  if (part.type === 'toolCall') {
    return (
      <div className={css({ border: '1px solid', borderColor: 'line', borderRadius: '6px', padding: '2' })}>
        <div className={cx(mono, css({ display: 'flex', justifyContent: 'space-between', fontSize: '11.5px', marginBottom: '1' }))}>
          <span className={css({ color: 'fg' })}>→ {part.name}</span>
          {part.id && onToolCall && (
            <button onClick={() => onToolCall(part.id!)} className={css({ background: 'transparent', color: 'faint', _hover: { color: 'fg' } })}>
              open tool call
            </button>
          )}
        </div>
        <JsonTree value={part.arguments} depth={1} />
      </div>
    );
  }
  if (part.type === 'image') return <span className={cx(mono, css({ color: 'faint', fontSize: '11px' }))}>image · {part.mimeType}</span>;
  return <pre className={cx(pre, css({ color: 'fg' }))}>{part.text ?? JSON.stringify(part)}</pre>;
}

const pre = css({ fontFamily: 'mono', fontSize: '11.5px', lineHeight: '1.55', whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'muted', margin: 0 });

export function Collapsible({ label, children, open: initial = false, right }: { label: ReactNode; children: ReactNode; open?: boolean; right?: ReactNode }) {
  const [open, setOpen] = useState(initial);
  return (
    <div>
      <button onClick={() => setOpen((o) => !o)} className={cx(mono, css({ display: 'flex', width: '100%', gap: '2', alignItems: 'baseline', fontSize: '11px', color: 'faint', background: 'transparent', textAlign: 'left', _hover: { color: 'muted' } }))}>
        <span>{open ? '▾' : '▸'}</span>
        <span className={css({ flex: 1 })}>{label}</span>
        {right}
      </button>
      {open && <div className={css({ paddingTop: '1.5', paddingLeft: '3.5' })}>{children}</div>}
    </div>
  );
}

/** A collapsible JSON tree; long strings clamp until clicked. */
export function JsonTree({ value, depth = 2, name }: { value: unknown; depth?: number; name?: string }) {
  return (
    <div className={cx(mono, css({ fontSize: '11.5px', lineHeight: '1.6' }))}>
      <Node value={value} depth={depth} {...(name !== undefined ? { name } : {})} />
    </div>
  );
}

function Node({ value, depth, name }: { value: unknown; depth: number; name?: string }) {
  const [open, setOpen] = useState(depth > 0);
  const key = name !== undefined ? <span className={css({ color: 'part.tools' })}>{name}: </span> : null;
  if (value === null || typeof value !== 'object') {
    return (
      <div className={css({ wordBreak: 'break-word' })}>
        {key}
        <Leaf value={value} />
      </div>
    );
  }
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, unknown>);
  const brackets = Array.isArray(value) ? ['[', ']'] : ['{', '}'];
  return (
    <div>
      <button onClick={() => setOpen((o) => !o)} className={css({ background: 'transparent', color: 'muted', textAlign: 'left', fontFamily: 'mono', fontSize: 'inherit', _hover: { color: 'fg' } })}>
        {key}
        {brackets[0]}
        {!open && <span className={css({ color: 'ghost' })}> {entries.length} {Array.isArray(value) ? 'items' : 'keys'} </span>}
        {!open && brackets[1]}
      </button>
      {open && (
        <>
          <div className={css({ paddingLeft: '3.5', borderLeft: '1px solid', borderColor: 'line', marginLeft: '1' })}>
            {entries.map(([k, v]) => (
              <Node key={k} name={k} value={v} depth={depth - 1} />
            ))}
          </div>
          <span className={css({ color: 'muted' })}>{brackets[1]}</span>
        </>
      )}
    </div>
  );
}

function Leaf({ value }: { value: unknown }) {
  const [full, setFull] = useState(false);
  if (typeof value === 'string') {
    const long = value.length > 240;
    return (
      <span onClick={long ? () => setFull((f) => !f) : undefined} className={css({ color: 'bone', whiteSpace: 'pre-wrap', cursor: long ? 'pointer' : 'text' })} style={{ opacity: 0.85 }}>
        "{long && !full ? `${value.slice(0, 240)}… (${value.length} chars)` : value}"
      </span>
    );
  }
  if (typeof value === 'number') return <span className={css({ color: 'part.headline' })}>{value}</span>;
  if (typeof value === 'boolean') return <span className={css({ color: 'part.slot' })}>{String(value)}</span>;
  return <span className={css({ color: 'ghost' })}>null</span>;
}

/** A blob shown as a JSON tree. */
export function BlobTree({ blobRef, depth = 1 }: { blobRef: string | null; depth?: number }) {
  const blob = useBlob<unknown>(blobRef);
  if (!blobRef) return <span className={cx(mono, css({ color: 'ghost', fontSize: '11px' }))}>not recorded</span>;
  if (blob.isLoading) return <span className={cx(mono, css({ color: 'ghost', fontSize: '11px' }))}>loading</span>;
  return <JsonTree value={blob.data} depth={depth} />;
}
