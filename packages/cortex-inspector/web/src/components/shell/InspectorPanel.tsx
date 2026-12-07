/**
 * The right-hand inspector: one panel per entity type, opened by selection.
 * Every panel starts with its sentence and key numbers, then the detail.
 */
import { Diamond, Prohibit, X } from '@phosphor-icons/react';
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import { agentReference } from '../../../../src/mcp/reference';
import type { EntityRef } from '../../../../src/api/types';
import { useCalls, useMemoryEvents, useSession, useTool } from '../../api/client';
import { chars, clock, duration, pct, tokens, usd } from '../../lib/format';
import { useSelection } from '../../state/selection';
import { Chip, Disclosure, Empty, EntityLink, Readout, SectionLabel, mono } from '../common/primitives';
import { CallInspector } from '../inspector/CallInspector';
import { ExchangePanel } from '../inspector/ExchangePanel';
import { LoopState } from '../inspector/LoopState';
import { LineDiff } from '../inspector/ChangesTab';
import { BlobText, BlobTree, MessageBlob } from '../inspector/content';
import { ContextBar, PartLegend } from '../viz/ContextBar';
import { VerdictGlyph } from '../viz/VerdictGlyph';

export function InspectorPanel({ sessionId, selected, onClose }: { sessionId: string; selected: EntityRef; onClose(): void }) {
  const [copied, setCopied] = useState(false);
  const reference = agentReference(sessionId, selected);
  const copy = () => {
    void navigator.clipboard?.writeText(reference).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <aside className={css({ display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, borderLeft: '1px solid', borderColor: 'line', background: 'panel' })}>
      <div className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '2', height: '34px', paddingX: '4', borderBottom: '1px solid', borderColor: 'line', fontSize: '11px', color: 'faint', flexShrink: 0 }))}>
        <span>{selected.type}</span>
        <span className={css({ flex: 1 })} />
        <button onClick={copy} title={`Copies: ${reference}`} className={css({ background: 'transparent', color: copied ? 'live' : 'muted', _hover: { color: 'fg' } })}>
          {copied ? 'copied' : 'copy for agent'}
        </button>
        <button onClick={onClose} title="close (esc)" aria-label="Close panel" className={css({ display: 'inline-grid', placeItems: 'center', width: '22px', height: '22px', borderRadius: '4px', background: 'transparent', color: 'muted', _hover: { color: 'fg', background: 'hover' } })}>
          <X size={13} weight="bold" aria-hidden />
        </button>
      </div>
      <div className={css({ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column' })}>
        {selected.type === 'call' && <CallInspector key={selected.id} sessionId={sessionId} callId={selected.id} />}
        {selected.type === 'tool' && <ToolPanel sessionId={sessionId} toolCallId={selected.id} />}
        {selected.type === 'memory' && <MemoryPanel sessionId={sessionId} id={selected.id} />}
        {selected.type === 'loop' && <LoopPanel sessionId={sessionId} loopPath={selected.id} />}
        {selected.type === 'exchange' && <ExchangePanel sessionId={sessionId} id={selected.id} />}
        {selected.type === 'log' && <Empty title="log entries open through their exchange" />}
      </div>
    </aside>
  );
}

/** A reference an agent can act on even without context: what it is, and how to look it up. */
function ToolPanel({ sessionId, toolCallId }: { sessionId: string; toolCallId: string }) {
  const tool = useTool(sessionId, toolCallId);
  const { select } = useSelection();
  if (tool.isLoading) return <Empty title="resolving tool call" />;
  if (!tool.data) return <Empty title="tool call not found" />;
  const t = tool.data;
  const blocked = t.safety?.decision === 'block';
  const denied = t.permission?.decision === 'deny';
  const outcome = t.inFlight ? 'running' : blocked ? 'blocked' : denied ? 'denied' : t.completionMissing ? 'not recorded' : t.isError ? 'error' : 'ok';
  const bad = blocked || denied || t.isError;
  return (
    <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '4' })}>
      <div className={cx(mono, css({ display: 'flex', gap: '2', alignItems: 'baseline' }))}>
        <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '14px' })} style={{ color: bad ? 'var(--colors-danger)' : 'var(--colors-fg)' }}>
          {(blocked || denied) && <Prohibit size={14} weight="bold" aria-hidden />}
          {t.toolName}
        </span>
        <span className={css({ fontSize: '11px', color: 'faint' })}>
          {t.loopPath} · {clock(t.startedAt)}
        </span>
      </div>
      <p className={css({ color: 'muted', fontSize: '13px' })}>{t.summary}</p>
      <div className={css({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: '3' })}>
        <Readout label="duration" value={t.inFlight ? 'running' : blocked || denied ? 'did not run' : duration(t.durationMs)} />
        <Readout label="outcome" value={outcome} {...(bad ? { tone: 'danger' as const } : {})} />
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '0.5' })}>
          <span className={css({ fontFamily: 'mono', fontSize: '11px', color: 'faint' })}>requested by</span>
          {t.callId ? <EntityLink onClick={() => select({ type: 'call', id: t.callId! })}>{t.callId}</EntityLink> : <span className={mono}>·</span>}
        </div>
      </div>
      {t.sideCalls.length > 0 && (
        <div>
          <SectionLabel right={<span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{usd(t.sideCalls.reduce((sum, c) => sum + (c.costUsd ?? 0), 0))}</span>}>model calls it made</SectionLabel>
          <div className={css({ display: 'flex', gap: '3', flexWrap: 'wrap' })}>
            {t.sideCalls.map((c) => (
              <EntityLink key={c.callId} onClick={() => select({ type: 'call', id: c.callId })}>
                {c.callId} · {c.purpose}
                {c.costUsd !== null ? ` · ${usd(c.costUsd)}` : ''}
              </EntityLink>
            ))}
          </div>
        </div>
      )}
      <div>
        <SectionLabel>gates</SectionLabel>
        <div className={css({ display: 'flex', alignItems: 'center', gap: '1.5', flexWrap: 'wrap' })}>
          <Gate label="requested" ok />
          <Gate label={t.permission ? `permission · ${t.permission.decision} by ${t.permission.decidedBy}${t.permission.waitMs ? ` · waited ${duration(t.permission.waitMs)}` : ''}` : 'permission · not asked'} ok={t.permission?.decision !== 'deny'} muted={!t.permission} />
          <Gate label={t.safety ? `safety · ${t.safety.decision}${t.safety.layer ? ` (${t.safety.layer})` : ''}` : 'safety · n/a'} ok={t.safety?.decision !== 'block'} muted={!t.safety} />
          <Gate label={t.inFlight ? 'executing' : blocked || denied ? 'not executed' : t.completionMissing ? 'no completion recorded' : t.isError ? 'failed' : 'executed'} ok={!bad} muted={blocked || denied || t.completionMissing} />
          {t.persisted && <Gate label={`result ${t.persisted.mode} · ${chars(t.persisted.originalSize)} → ${chars(t.persisted.keptSize)}`} ok />}
        </div>
        {t.safety?.reason && <p className={css({ color: blocked ? 'danger' : 'warn', fontSize: '12.5px', marginTop: '2' })}>{t.safety.reason}</p>}
      </div>
      <div>
        <SectionLabel>arguments</SectionLabel>
        <BlobTree blobRef={t.argsRef} depth={2} />
      </div>
      <div>
        <SectionLabel>result</SectionLabel>
        {t.resultRef ? <ResultBlob blobRef={t.resultRef} /> : <span className={cx(mono, css({ color: 'faint', fontSize: '11px' }))}>{t.inFlight ? 'pending' : 'not recorded'}</span>}
      </div>
    </div>
  );
}

function ResultBlob({ blobRef }: { blobRef: string }) {
  return <MessageBlob blobRef={blobRef} clamp={16} />;
}

function Gate({ label, ok, muted }: { label: string; ok: boolean; muted?: boolean }) {
  return (
    <>
      <span
        className={cx(mono, css({ fontSize: '11px', paddingX: '1.5', lineHeight: '20px', borderRadius: '4px', border: '1px solid' }))}
        style={{ color: muted ? 'var(--colors-faint)' : ok ? 'var(--colors-fg)' : 'var(--colors-danger)', borderColor: muted ? 'var(--colors-line)' : ok ? 'var(--colors-line-strong)' : 'rgba(216,85,63,0.45)' }}
      >
        {label}
      </span>
      <span className={css({ color: 'faint', fontSize: '11px', _last: { display: 'none' } })}>→</span>
    </>
  );
}

function MemoryPanel({ sessionId, id }: { sessionId: string; id: string }) {
  const events = useMemoryEvents(sessionId);
  const { select } = useSelection();
  const event = events.data?.find((e) => e.id === id);
  if (events.isLoading) return <Empty title="resolving memory event" />;
  if (!event) return <Empty title="memory event not found" />;
  const numbers = Object.entries(event.numbers);
  return (
    <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '4' })}>
      <div className={cx(mono, css({ display: 'flex', gap: '2', alignItems: 'baseline' }))}>
        <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '14px', color: 'memory' })}>
          <Diamond size={12} weight="fill" aria-hidden /> {event.kind}
        </span>
        <span className={css({ fontSize: '11px', color: 'faint' })}>
          {event.loopPath} · {clock(event.ts)}
          {event.endTs ? ` · ${duration(event.endTs - event.ts)}` : ''}
        </span>
      </div>
      <p className={css({ color: 'muted', fontSize: '13px' })}>{event.sentence}</p>
      <div className={css({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: '3' })}>
        {event.outcome && <Readout label="outcome" value={event.outcome} {...(event.outcome !== 'ok' ? { tone: 'warn' as const } : {})} />}
        {event.trigger && <Readout label="trigger" value={event.trigger} />}
        {numbers.map(([k, v]) => (
          <Readout key={k} label={k.replace(/([A-Z])/g, ' $1').toLowerCase()} value={/tokens|Tokens/.test(k) ? tokens(v) : /share|utilization/i.test(k) ? pct(v) : String(v)} />
        ))}
      </div>
      {event.callId && (
        <span className={css({ fontSize: '12px', color: 'faint' })}>
          ran as <EntityLink onClick={() => select({ type: 'call', id: event.callId! })}>{event.callId}</EntityLink>
        </span>
      )}
      {event.refs.observations && (
        <div>
          <SectionLabel>observations written</SectionLabel>
          <BlobText blobRef={event.refs.observations} clamp={14} />
        </div>
      )}
      {event.refs.previous && event.refs.next && (
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
          <SectionLabel>what changed</SectionLabel>
          <LineDiff before={event.refs.previous} after={event.refs.next} />
          <Disclosure summary={<span className={cx(mono, css({ fontSize: '11.5px', color: 'muted' }))}>before, in full</span>}>
            <BlobText blobRef={event.refs.previous} />
          </Disclosure>
          <Disclosure summary={<span className={cx(mono, css({ fontSize: '11.5px', color: 'muted' }))}>after, in full</span>}>
            <BlobText blobRef={event.refs.next} />
          </Disclosure>
        </div>
      )}
    </div>
  );
}

function LoopPanel({ sessionId, loopPath }: { sessionId: string; loopPath: string }) {
  const session = useSession(sessionId);
  const calls = useCalls(sessionId, loopPath);
  const { select } = useSelection();
  const loop = session.data?.loops.find((l) => l.loopPath === loopPath);
  if (!loop) return <Empty title="loop not found" />;
  const m = loop.memory;
  const recent = [...(calls.data ?? [])].reverse().slice(0, 12);
  return (
    <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '4' })}>
      <div className={cx(mono, css({ display: 'flex', gap: '2', alignItems: 'baseline' }))}>
        <span className={css({ fontSize: '14px', color: 'fg' })}>{loop.label}</span>
        <span className={css({ fontSize: '11px', color: 'faint' })}>
          {loop.role} · {loop.modelId} · {loop.provider}
        </span>
      </div>
      <div className={css({ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0,1fr))', gap: '3' })}>
        <Readout label="calls" value={loop.calls} />
        <Readout label="cost" value={usd(loop.costUsd)} />
        <Readout label="cache read" value={pct(loop.cacheReadShare)} />
        <Readout label="state" value={loop.disposed ? 'disposed' : loop.inFlight ? 'running' : session.data?.session.state === 'ended' ? 'offline' : session.data?.session.state === 'recorded' ? 'recorded' : 'idle'} {...(loop.inFlight ? { tone: 'live' as const } : {})} />
      </div>
      {loop.lastParts.length > 0 && (
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
          <SectionLabel>latest context</SectionLabel>
          <ContextBar parts={loop.lastParts} capacity={loop.contextWindow} thresholds={m && loop.contextWindow ? [{ at: loop.contextWindow * m.thresholds.activation, label: 'memory activation' }] : []} size="full" />
          <PartLegend parts={loop.lastParts} />
        </div>
      )}
      {m && (
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '2.5' })}>
          <SectionLabel>memory</SectionLabel>
          <Gauge label="context use → next swap" value={m.utilization ?? 0} mark={m.thresholds.activation} format={pct} />
          {m.reflectionAt ? <Gauge label="observations → next reflection" value={m.observationTokens / m.reflectionAt} mark={1} format={() => `${tokens(m.observationTokens)} / ${tokens(m.reflectionAt)}`} /> : null}
          <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>
            generation {m.generation} · {m.observerRuns} observer runs · {m.swaps} swaps · {m.reflections} reflections · {m.bufferedChunks} buffered chunks
          </span>
        </div>
      )}
      <LoopState sessionId={sessionId} loopPath={loopPath} agentId={loop.agentId} />
      <div>
        <SectionLabel>recent calls</SectionLabel>
        {recent.map((c) => (
          <button key={c.callId} onClick={() => select({ type: 'call', id: c.callId })} className={css({ display: 'grid', gridTemplateColumns: '40px 14px 100px 1fr 56px', gap: '2', alignItems: 'center', width: '100%', textAlign: 'left', paddingY: '1', background: 'transparent', _hover: { background: 'hover' } })}>
            <span className={cx(mono, css({ fontSize: '11px', color: 'muted' }))}>{c.callId}</span>
            <VerdictGlyph verdict={c.purpose === 'turn' ? c.verdict : 'none'} />
            <span className={cx(mono, css({ fontSize: '11px', color: 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }))}>{c.purpose}</span>
            <ContextBar parts={c.parts} capacity={loop.contextWindow} size="micro" />
            <span className={cx(mono, css({ fontSize: '11px', color: 'faint', textAlign: 'right' }))}>{c.durationMs ? duration(c.durationMs) : ''}</span>
          </button>
        ))}
      </div>
      {loop.disposed && <Chip>disposed</Chip>}
    </div>
  );
}

function Gauge({ label, value, mark, format }: { label: string; value: number; mark: number; format(v: number): string }) {
  const max = Math.max(1, value, mark) * 1.05;
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
      <div className={cx(mono, css({ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'muted' }))}>
        <span>{label}</span>
        <span className={css({ color: 'fg' })}>{format(value)}</span>
      </div>
      <div className={css({ position: 'relative', height: '6px', borderRadius: '3px', background: 'rgba(242,235,214,0.06)' })}>
        <div className={css({ position: 'absolute', left: 0, top: 0, bottom: 0, borderRadius: '3px', background: 'memory', opacity: 0.85 })} style={{ width: `${(value / max) * 100}%` }} />
        <div className={css({ position: 'absolute', top: '-3px', bottom: '-3px', width: '1px', background: 'fg' })} style={{ left: `${(mark / max) * 100}%` }} />
      </div>
    </div>
  );
}
