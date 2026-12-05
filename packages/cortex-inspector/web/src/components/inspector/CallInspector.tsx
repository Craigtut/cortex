/**
 * The call panel (docs/inspector/product-design.md, "Inspector panels / Call"):
 * header and sentence, the full context bar, then Changes, Context, Response
 * and Raw. Arrow keys step through the loop's calls.
 */
import { useEffect, useMemo, useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { CallDetail, CallPart, MessageRow } from '../../../../src/api/types';
import { useCall, useBlob } from '../../api/client';
import { duration, tokens, usd } from '../../lib/format';
import { partFill, partLabel } from '../../theme/parts';
import { useSelection } from '../../state/selection';
import { Chip, Empty, Readout, SectionLabel, Tabs, mono } from '../common/primitives';
import { ContextBar, PartLegend } from '../viz/ContextBar';
import { VerdictGlyph } from '../viz/VerdictGlyph';
import { BlobTree, Collapsible, MessageBlob, MessageContent } from './content';

type Tab = 'changes' | 'context' | 'response' | 'raw';

export function CallInspector({ sessionId, callId }: { sessionId: string; callId: string }) {
  const call = useCall(sessionId, callId);
  const { select } = useSelection();
  const [tab, setTab] = useState<Tab>('changes');
  const [highlight, setHighlight] = useState<number | null>(null);
  const [openPart, setOpenPart] = useState<number | null>(null);

  useEffect(() => {
    const d = call.data;
    if (!d) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement | null)?.tagName === 'INPUT') return;
      if (e.key === 'ArrowLeft' && d.previousCallId) select({ type: 'call', id: d.previousCallId });
      if (e.key === 'ArrowRight' && d.nextCallId) select({ type: 'call', id: d.nextCallId });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [call.data, select]);

  if (call.isLoading) return <Empty title="resolving call" />;
  if (!call.data) return <Empty title="call not found" />;
  const d = call.data;
  const thresholds = d.activationTokens ? [{ at: d.activationTokens, label: 'memory activation' }] : [];

  return (
    <div className={css({ display: 'flex', flexDirection: 'column', minHeight: 0 })}>
      <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '3', borderBottom: '1px solid', borderColor: 'line' })}>
        <div className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '2', fontSize: '12px' }))}>
          <span className={css({ color: 'fg', fontSize: '14px' })}>{d.callId}</span>
          <span className={css({ color: 'faint' })}>
            {d.loopPath ?? 'no loop'} · {d.purpose} · {d.modelId}
          </span>
          <span className={css({ flex: 1 })} />
          <NavButton label="←" title="previous call in this stream" target={d.previousCallId} />
          <NavButton label="→" title="next call in this stream" target={d.nextCallId} />
        </div>
        <p className={css({ color: 'muted', fontSize: '13px' })}>{d.sentence}</p>
        <div className={css({ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0,1fr))', gap: '3' })}>
          <Readout label="duration" value={d.inFlight ? 'streaming' : duration(d.durationMs)} {...(d.inFlight ? { tone: 'live' as const } : {})} />
          <Readout label="first token" value={duration(d.ttftMs)} />
          <Readout label="input" value={`~${tokens(d.totalTokens)}`} />
          <Readout label="output" value={tokens(d.usage?.output)} />
          <Readout label="cost" value={usd(d.usage?.costUsd)} />
        </div>
        <ContextBar parts={d.callParts} capacity={d.contextWindow} cached={d.usage?.cacheRead ?? null} thresholds={thresholds} size="full" highlight={highlight} onPartClick={(i) => { setTab('context'); setOpenPart(i); }} />
        <PartLegend parts={d.callParts} onHover={setHighlight} onClick={(i) => { setTab('context'); setOpenPart(i); }} />
        {(d.error || (d.stopReason && d.stopReason !== 'stop' && d.stopReason !== 'toolUse')) && (
          <div className={cx(mono, css({ fontSize: '11.5px', color: d.error ? 'danger' : 'warn' }))}>
            {d.error ? `error · ${d.error}` : `stop · ${d.stopReason}`}
          </div>
        )}
      </div>
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'changes', label: 'changes' },
          { id: 'context', label: 'context', count: d.messages.length },
          { id: 'response', label: 'response' },
          { id: 'raw', label: 'raw' },
        ]}
      />
      <div className={css({ padding: '4', overflow: 'auto', flex: 1 })}>
        {tab === 'changes' && <ChangesTab sessionId={sessionId} call={d} />}
        {tab === 'context' && <ContextTab call={d} openPart={openPart} />}
        {tab === 'response' && <ResponseTab call={d} />}
        {tab === 'raw' && (
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '4' })}>
            <SectionLabel>provider payload as sent</SectionLabel>
            <BlobTree blobRef={d.payloadRef} depth={1} />
            <SectionLabel>response</SectionLabel>
            <BlobTree blobRef={d.responseRef} depth={1} />
          </div>
        )}
      </div>
    </div>
  );
}

function NavButton({ label, title, target }: { label: string; title: string; target: string | null }) {
  const { select } = useSelection();
  return (
    <button
      disabled={!target}
      title={title}
      onClick={() => target && select({ type: 'call', id: target })}
      className={css({ fontFamily: 'mono', width: '24px', height: '22px', borderRadius: '4px', border: '1px solid', borderColor: 'line', background: 'transparent', color: 'muted', _disabled: { opacity: 0.3, cursor: 'default' }, _hover: { borderColor: 'lineStrong', color: 'fg' } })}
    >
      {label}
    </button>
  );
}

/**
 * Changes: the previous call's bar above this one on one scale, the shared
 * prefix bracketed, the divergence drawn as a rule through both, then the
 * cache sentence and the message diff.
 */
function ChangesTab({ sessionId, call }: { sessionId: string; call: CallDetail }) {
  const previous = useCall(sessionId, call.previousCallId);
  const prev = previous.data ?? null;
  const cache = call.cache;
  const { select } = useSelection();

  if (!call.previousCallId) {
    return (
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
        <CacheLine call={call} />
        <p className={css({ color: 'faint', fontSize: '12.5px' })}>First call of this stream, so there is nothing to compare against.</p>
      </div>
    );
  }
  const scale = Math.max(call.totalTokens, prev?.totalTokens ?? 0, 1);
  const prefixTokens = sumTokens(call.messages, cache.commonPrefix);
  const removed = prev ? prev.messages.filter((m) => !call.messages.some((c) => c.ref === m.ref)) : [];
  const added = call.messages.filter((m) => m.isNew);
  const divergenceAt = cache.divergence ? sumTokens(call.messages, cache.divergence.index) : null;

  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '4' })}>
      <CacheLine call={call} />
      <div className={css({ position: 'relative', display: 'grid', gridTemplateColumns: '52px 1fr', rowGap: '2', columnGap: '3', alignItems: 'center' })}>
        <button onClick={() => select({ type: 'call', id: call.previousCallId! })} className={cx(mono, css({ fontSize: '11px', color: 'faint', background: 'transparent', textAlign: 'left', _hover: { color: 'fg' } }))}>
          {call.previousCallId}
        </button>
        <div className={css({ position: 'relative' })}>
          {prev ? <ContextBar parts={prev.callParts} cached={prev.usage?.cacheRead ?? null} scaleTo={scale} size="small" /> : <div className={css({ height: '12px' })} />}
        </div>
        <span className={cx(mono, css({ fontSize: '11px', color: 'fg' }))}>{call.callId}</span>
        <div className={css({ position: 'relative' })}>
          <ContextBar parts={call.callParts} cached={call.usage?.cacheRead ?? null} scaleTo={scale} size="small" />
        </div>
        {/* Shared prefix bracket and divergence rule, drawn across both bars. */}
        <div className={css({ gridColumn: '2', position: 'relative', height: '16px' })}>
          {prefixTokens > 0 && (
            <div className={css({ position: 'absolute', top: '2px', left: 0, height: '6px', borderLeft: '1px solid', borderRight: '1px solid', borderBottom: '1px solid', borderColor: 'live', opacity: 0.7 })} style={{ width: `${(prefixTokens / scale) * 100}%` }} />
          )}
          <span className={cx(mono, css({ position: 'absolute', top: '6px', left: 0, fontSize: '10px', color: 'live', opacity: 0.85, whiteSpace: 'nowrap' }))} style={{ paddingTop: 4 }}>
            shared prefix · {cache.commonPrefix} messages · ~{tokens(prefixTokens)}
          </span>
        </div>
        {divergenceAt !== null && (
          <div className={css({ position: 'absolute', top: '-4px', bottom: '14px', width: '0', borderLeft: '1px dashed', borderColor: cache.verdict === 'break' ? 'danger' : 'warn', pointerEvents: 'none' })} style={{ left: `calc(52px + 12px + (100% - 64px) * ${divergenceAt / scale})` }} />
        )}
      </div>
      {cache.divergence && (
        <div className={css({ borderLeft: '2px solid', paddingLeft: '3', display: 'flex', flexDirection: 'column', gap: '1' })} style={{ borderColor: cache.verdict === 'break' ? 'var(--colors-danger)' : 'var(--colors-warn)' }}>
          <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>
            first difference · message {cache.divergence.index}
            {cache.divergence.partKind ? ` · in ${partLabel(cache.divergence.partKind, cache.divergence.partName)}` : ''}
          </span>
          <span className={css({ color: 'fg', fontSize: '13px' })}>{cache.divergence.cause}</span>
        </div>
      )}
      {cache.hints.length > 0 && (
        <ul className={css({ display: 'flex', flexDirection: 'column', gap: '1', color: 'warn', fontSize: '12px' })}>
          {cache.hints.map((h) => (
            <li key={h}>{h}</li>
          ))}
        </ul>
      )}
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '3' })}>
        <SectionLabel>
          {added.length} added · {removed.length} removed
          {call.removed.microcompacted ? ` · ${call.removed.microcompacted} trimmed by microcompaction` : ''}
          {call.removed.failsafeHidden ? ` · ${call.removed.failsafeHidden} hidden by failsafe` : ''}
        </SectionLabel>
        {removed.length > 0 && (
          <Collapsible label={`removed · ${removed.length} messages · ~${tokens(sumAll(removed))}`} open={removed.length <= 6}>
            <MessageList rows={removed} parts={prev?.callParts ?? []} mark="removed" />
          </Collapsible>
        )}
        {added.length > 0 && (
          <Collapsible label={`added · ${added.length} messages · ~${tokens(sumAll(added))}`} open={added.length <= 6}>
            <MessageList rows={added} parts={call.callParts} mark="added" />
          </Collapsible>
        )}
      </div>
    </div>
  );
}

function CacheLine({ call }: { call: CallDetail }) {
  const c = call.cache;
  const input = c.read + c.written + c.uncached;
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
      <div className={css({ display: 'flex', alignItems: 'center', gap: '3' })}>
        <VerdictGlyph verdict={c.verdict} label />
        <span className={css({ color: 'muted', fontSize: '12.5px' })}>{c.sentence}</span>
      </div>
      {input > 0 && (
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
          <div className={css({ display: 'flex', height: '6px', gap: '2px' })}>
            <span title={`read ${c.read}`} className={css({ background: 'live', borderRadius: '2px' })} style={{ width: `${(c.read / input) * 100}%` }} />
            <span title={`written ${c.written}`} className={css({ background: 'warn', borderRadius: '2px' })} style={{ width: `${(c.written / input) * 100}%` }} />
            <span title={`uncached ${c.uncached}`} className={css({ background: 'ghost', borderRadius: '2px' })} style={{ width: `${(c.uncached / input) * 100}%` }} />
          </div>
          <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>
            <span className={css({ color: 'live' })}>read {tokens(c.read)}</span> · <span className={css({ color: 'warn' })}>written {tokens(c.written)}</span> · uncached {tokens(c.uncached)}
            {c.lostTokens > 0 ? ` · ${tokens(c.lostTokens)} cached before and written again` : ''}
          </span>
        </div>
      )}
    </div>
  );
}

/** Context: messages grouped under their parts, each group a summary line until opened. */
function ContextTab({ call, openPart }: { call: CallDetail; openPart: number | null }) {
  const groups = useMemo(() => {
    return call.callParts
      .map((part, i) => ({ part, index: i, rows: call.messages.filter((m) => m.partIndex === i) }))
      .filter((g) => g.part.kind !== 'tools');
  }, [call]);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
      {groups.map((g) => (
        <PartGroup key={`${g.index}-${openPart === g.index}`} part={g.part} rows={g.rows} parts={call.callParts} open={openPart === g.index} toolsTokens={g.part.kind === 'system' ? call.callParts.find((p) => p.kind === 'tools')?.tokens ?? 0 : 0} />
      ))}
    </div>
  );
}

function PartGroup({ part, rows, parts, open, toolsTokens }: { part: CallPart; rows: MessageRow[]; parts: CallPart[]; open: boolean; toolsTokens: number }) {
  const fresh = rows.filter((r) => r.isNew).length;
  return (
    <div className={css({ border: '1px solid', borderColor: 'line', borderRadius: '6px', padding: '2.5' })}>
      <Collapsible
        open={open}
        label={
          <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '2' })}>
            <span className={css({ width: '9px', height: '9px', borderRadius: '2px' })} style={{ background: partFill(part.kind) }} />
            <span className={css({ color: 'fg' })}>{partLabel(part.kind, part.name)}</span>
            <span>
              {rows.length} {rows.length === 1 ? 'message' : 'messages'} · ~{tokens(part.tokens + toolsTokens)}
              {toolsTokens ? ` (tools ~${tokens(toolsTokens)})` : ''}
            </span>
            {part.changed && <Chip tone="warn">changed</Chip>}
            {fresh > 0 && fresh < rows.length && <Chip>{fresh} new</Chip>}
          </span>
        }
      >
        <MessageList rows={rows} parts={parts} />
      </Collapsible>
    </div>
  );
}

function MessageList({ rows, parts, mark }: { rows: MessageRow[]; parts: CallPart[]; mark?: 'added' | 'removed' }) {
  const max = Math.max(...rows.map((r) => r.tokens), 1);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column' })}>
      {rows.map((row) => (
        <MessageLine key={`${row.index}-${row.ref}`} row={row} max={max} part={parts[row.partIndex]} {...(mark ? { mark } : {})} />
      ))}
    </div>
  );
}

function MessageLine({ row, max, part, mark }: { row: MessageRow; max: number; part: CallPart | undefined; mark?: 'added' | 'removed' }) {
  const [open, setOpen] = useState(false);
  const { select } = useSelection();
  return (
    <div className={css({ borderTop: '1px solid', borderColor: 'line', _first: { borderTop: 'none' } })}>
      <button onClick={() => setOpen((o) => !o)} className={css({ display: 'grid', gridTemplateColumns: '28px 88px 1fr 54px 44px', gap: '2', alignItems: 'center', width: '100%', paddingY: '1.5', background: 'transparent', textAlign: 'left', _hover: { background: 'hover' } })}>
        <span className={cx(mono, css({ fontSize: '10.5px', color: 'ghost' }))}>{row.index}</span>
        <span className={cx(mono, css({ fontSize: '10.5px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: mark === 'removed' ? 'danger' : mark === 'added' ? 'live' : 'faint' }))}>
          {mark === 'removed' ? '− ' : mark === 'added' ? '+ ' : ''}
          {row.role}
        </span>
        <span className={css({ fontSize: '12px', color: mark === 'removed' ? 'faint' : 'muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textDecoration: mark === 'removed' ? 'line-through' : 'none', textDecorationColor: 'rgba(242,235,214,0.25)' })}>
          {row.trimmed && <span className={css({ color: 'warn' })}>trimmed −{tokens(row.trimmed.savedTokens)} · </span>}
          {row.preview}
        </span>
        <span className={css({ height: '4px', borderRadius: '1px', justifySelf: 'end' })} style={{ width: `${Math.max(4, (row.tokens / max) * 54)}px`, background: part ? partFill(part.kind) : 'var(--colors-ghost)' }} />
        <span className={cx(mono, css({ fontSize: '10.5px', color: 'faint', textAlign: 'right' }))}>
          {row.isNew && !mark ? <span className={css({ color: 'live' })}>new </span> : null}~{tokens(row.tokens)}
        </span>
      </button>
      {open && (
        <div className={css({ paddingLeft: '9', paddingBottom: '2', paddingRight: '2' })}>
          <MessageBlob blobRef={row.ref} onToolCall={(id) => select({ type: 'tool', id })} />
        </div>
      )}
    </div>
  );
}

function ResponseTab({ call }: { call: CallDetail }) {
  const { select } = useSelection();
  const response = useBlob<Parameters<typeof MessageContent>[0]['message']>(call.responseRef);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '4' })}>
      {call.inFlight && <span className={cx(mono, css({ color: 'live', fontSize: '11.5px' }))}>streaming · the response lands when the call completes</span>}
      {response.data ? <MessageContent message={response.data} onToolCall={(id) => select({ type: 'tool', id })} /> : !call.inFlight && <span className={cx(mono, css({ color: 'ghost', fontSize: '11px' }))}>no response recorded</span>}
      {call.tools.length > 0 && (
        <div>
          <SectionLabel>tool calls</SectionLabel>
          <div className={css({ display: 'flex', flexWrap: 'wrap', gap: '1.5' })}>
            {call.tools.map((t) => (
              <Chip key={t.toolCallId} tone={t.isError ? 'danger' : undefined} onClick={() => select({ type: 'tool', id: t.toolCallId })}>
                {t.toolName} · {duration(t.durationMs)}
              </Chip>
            ))}
          </div>
        </div>
      )}
      {call.usage && (
        <div className={css({ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0,1fr))', gap: '3' })}>
          <Readout label="input uncached" value={tokens(call.usage.input)} />
          <Readout label="cache read" value={tokens(call.usage.cacheRead)} tone="live" />
          <Readout label="cache write" value={tokens(call.usage.cacheWrite)} tone="warn" />
          <Readout label="output" value={tokens(call.usage.output)} />
        </div>
      )}
      {call.memoryBefore.length > 0 && (
        <div>
          <SectionLabel>memory since the previous call</SectionLabel>
          {call.memoryBefore.map((m) => (
            <button key={m.id} onClick={() => select({ type: 'memory', id: m.id })} className={css({ display: 'block', textAlign: 'left', background: 'transparent', color: 'memory', fontSize: '12px', paddingY: '0.5', _hover: { textDecoration: 'underline' } })}>
              ◆ {m.sentence}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function sumTokens(rows: readonly MessageRow[], before: number): number {
  return rows.filter((r) => r.index < before).reduce((n, r) => n + r.tokens, 0);
}

function sumAll(rows: readonly MessageRow[]): number {
  return rows.reduce((n, r) => n + r.tokens, 0);
}
