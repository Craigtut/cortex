/**
 * Rendering for recorded content: pi messages (text, thinking, tool calls,
 * tool results) and arbitrary JSON as a collapsible tree.
 */
import { useState, type ReactNode } from 'react';
import { css, cx } from 'styled-system/css';
import { textOf, useBlob } from '../../api/client';
import { Disclosure, EntityLink, Prose, mono } from '../common/primitives';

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

export interface PiMessage {
  role?: string;
  content?: string | ContentPart[];
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}

const quiet = cx(mono, css({ color: 'faint', fontSize: '11px' }));

/** One message's content, loaded by blob ref. */
export function MessageBlob({ blobRef, onToolCall, clamp }: { blobRef: string; onToolCall?(id: string): void; clamp?: number }) {
  const blob = useBlob<PiMessage>(blobRef);
  if (blob.isLoading) return <span className={quiet}>loading</span>;
  if (!blob.data) return <span className={cx(mono, css({ color: 'danger', fontSize: '11px' }))}>content unavailable</span>;
  return <MessageContent message={blob.data} {...(onToolCall ? { onToolCall } : {})} {...(clamp ? { clamp } : {})} />;
}

export function MessageContent({ message, onToolCall, clamp = 12 }: { message: PiMessage; onToolCall?(id: string): void; clamp?: number }) {
  const parts: ContentPart[] = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : (message.content ?? []);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
      {message.role === 'toolResult' && (
        <span className={cx(mono, css({ fontSize: '11px' }), message.isError ? css({ color: 'danger' }) : css({ color: 'faint' }))}>
          result of {message.toolName ?? 'tool'}
          {message.isError ? ' · error' : ''}
        </span>
      )}
      {parts.map((part, i) => (
        <Part key={i} part={part} clamp={clamp} {...(onToolCall ? { onToolCall } : {})} />
      ))}
    </div>
  );
}

function Part({ part, onToolCall, clamp }: { part: ContentPart; onToolCall?(id: string): void; clamp: number }) {
  if (part.type === 'thinking') {
    return (
      <Disclosure dense summary={<span className={quiet}>thinking</span>} count={`${(part.thinking ?? '').length.toLocaleString()} chars`}>
        <Prose text={part.thinking ?? ''} clamp={20} />
      </Disclosure>
    );
  }
  if (part.type === 'toolCall') {
    return (
      <div className={css({ border: '1px solid', borderColor: 'line', borderRadius: '6px', padding: '2.5', display: 'flex', flexDirection: 'column', gap: '1.5' })}>
        <div className={css({ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '2' })}>
          <span className={cx(mono, css({ fontSize: '12px', color: 'fg' }))}>calls {part.name}</span>
          {part.id && onToolCall && <EntityLink onClick={() => onToolCall(part.id!)}>open tool call</EntityLink>}
        </div>
        <JsonTree value={part.arguments} depth={1} />
      </div>
    );
  }
  if (part.type === 'image') return <span className={quiet}>image · {part.mimeType}</span>;
  return <Prose text={part.text ?? JSON.stringify(part)} clamp={clamp} />;
}

/** A collapsible JSON tree; long strings show an explicit expand control. */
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
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className={css({ background: 'transparent', color: 'muted', textAlign: 'left', fontFamily: 'mono', fontSize: 'inherit', borderRadius: '3px', _hover: { color: 'fg', background: 'hover' } })}>
        {key}
        {brackets[0]}
        {!open && <span className={css({ color: 'faint' })}> {entries.length} {Array.isArray(value) ? 'items' : 'keys'} </span>}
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
      <span className={css({ color: 'fg', whiteSpace: 'pre-wrap', opacity: 0.88 })}>
        "{long && !full ? `${value.slice(0, 240)}…` : value}"
        {long && (
          <button onClick={() => setFull((f) => !f)} className={css({ marginLeft: '1.5', background: 'transparent', color: 'muted', fontSize: '11px', textDecoration: 'underline', textDecorationColor: 'rgba(242,235,214,0.3)', _hover: { color: 'fg' } })}>
            {full ? 'show less' : `show all ${value.length.toLocaleString()} chars`}
          </button>
        )}
      </span>
    );
  }
  if (typeof value === 'number') return <span className={css({ color: 'part.headline' })}>{value}</span>;
  if (typeof value === 'boolean') return <span className={css({ color: 'part.slot' })}>{String(value)}</span>;
  return <span className={css({ color: 'faint' })}>null</span>;
}

/** A blob shown as a JSON tree. */
export function BlobTree({ blobRef, depth = 1 }: { blobRef: string | null; depth?: number }) {
  const blob = useBlob<unknown>(blobRef);
  if (!blobRef) return <span className={quiet}>not recorded</span>;
  if (blob.isLoading) return <span className={quiet}>loading</span>;
  return <JsonTree value={blob.data} depth={depth} />;
}

/** A blob shown as readable text when it holds text, else as a tree. */
export function BlobText({ blobRef, clamp = 14, empty }: { blobRef: string | null | undefined; clamp?: number; empty?: ReactNode }) {
  const blob = useBlob<unknown>(blobRef);
  if (!blobRef) return <span className={quiet}>{empty ?? 'not recorded'}</span>;
  if (blob.isLoading) return <span className={quiet}>loading</span>;
  const text = textOf(blob.data);
  if (text !== null) return text.trim() ? <Prose text={text} clamp={clamp} /> : <span className={quiet}>{empty ?? 'empty'}</span>;
  return <JsonTree value={blob.data} depth={1} />;
}
