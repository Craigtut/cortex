/**
 * The call panel (docs/inspector/product-design.md, "Inspector panels / Call"):
 * header and sentence, the full context bar, then Changes, Context, Response
 * and Raw. Arrow keys step through the loop's calls.
 */
import { CaretLeft, CaretRight, Diamond } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { CallDetail } from '../../../../src/api/types';
import { useCall, useBlob } from '../../api/client';
import { duration, tokens, usd } from '../../lib/format';
import { useSelection } from '../../state/selection';
import { Chip, Empty, EntityLink, Readout, SectionLabel, Tabs, mono } from '../common/primitives';
import { ContextBar, PartLegend } from '../viz/ContextBar';
import { ChangesTab } from './ChangesTab';
import { BlobTree, MessageContent } from './content';
import { PromptMap } from './PromptMap';

type Tab = 'changes' | 'context' | 'response' | 'raw';

export function CallInspector({ sessionId, callId }: { sessionId: string; callId: string }) {
  const call = useCall(sessionId, callId);
  const { select } = useSelection();
  const [tab, setTab] = useState<Tab>('changes');
  const [highlight, setHighlight] = useState<number | null>(null);
  const [openPart, setOpenPart] = useState<number | null>(null);
  const [scaleMode, setScaleMode] = useState<'auto' | 'fit' | 'window'>('auto');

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
  // A small request in a 1M window is a sliver; fit to content unless asked.
  const smallShare = d.contextWindow ? d.totalTokens / d.contextWindow < 0.25 : false;
  const fit = scaleMode === 'fit' || (scaleMode === 'auto' && smallShare);
  const openInMap = (i: number) => {
    setTab('context');
    setOpenPart(i);
  };

  return (
    <div className={css({ display: 'flex', flexDirection: 'column', minHeight: 0 })}>
      <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '3', borderBottom: '1px solid', borderColor: 'line' })}>
        <div className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '2', fontSize: '12px' }))}>
          <span className={css({ color: 'fg', fontSize: '14px' })}>{d.callId}</span>
          <span className={css({ color: 'faint' })}>
            {d.loopPath ?? 'no loop'} · {d.purpose} · {d.modelId}
          </span>
          {d.parentToolCallId && (
            <EntityLink onClick={() => select({ type: 'tool', id: d.parentToolCallId! })} title="the tool call that made this model call">
              made by tool
            </EntityLink>
          )}
          <span className={css({ flex: 1 })} />
          <NavButton dir="previous" target={d.previousCallId} />
          <NavButton dir="next" target={d.nextCallId} />
        </div>
        <p className={css({ color: 'muted', fontSize: '13px' })}>{d.sentence}</p>
        <div className={css({ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0,1fr))', gap: '3' })}>
          <Readout label="duration" value={d.inFlight ? 'streaming' : d.completionMissing ? 'not recorded' : duration(d.durationMs)} {...(d.inFlight ? { tone: 'live' as const } : {})} />
          <Readout label="first token" value={duration(d.ttftMs)} />
          <Readout label="input" value={`~${tokens(d.totalTokens)}`} />
          <Readout label="output" value={tokens(d.usage?.output)} />
          <Readout label={d.usage?.totalFromProvider ? 'billed cost' : 'estimated cost'} value={usd(d.usage?.costUsd)} />
        </div>
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '1.5' })}>
          <div className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '2', fontSize: '11px', color: 'muted' }))}>
            <span>context</span>
            <span className={css({ flex: 1 })} />
            {d.contextWindow && (
              <span role="group" aria-label="Bar scale" className={css({ display: 'inline-flex', border: '1px solid', borderColor: 'line', borderRadius: '4px', overflow: 'hidden' })}>
                {(['fit', 'window'] as const).map((m) => (
                  <button
                    key={m}
                    aria-pressed={(m === 'fit') === fit}
                    onClick={() => setScaleMode(m)}
                    className={cx(css({ paddingX: '2', lineHeight: '18px', fontSize: '11px', fontFamily: 'mono', background: 'transparent', color: 'faint', _hover: { color: 'fg' } }), (m === 'fit') === fit && css({ background: 'raised', color: 'fg' }))}
                  >
                    {m === 'fit' ? 'fit content' : 'full window'}
                  </button>
                ))}
              </span>
            )}
          </div>
          <ContextBar parts={d.callParts} capacity={fit ? null : d.contextWindow} cached={d.usage?.cacheRead ?? null} thresholds={fit ? [] : thresholds} size="full" highlight={highlight} onPartClick={openInMap} />
        </div>
        <PartLegend parts={d.callParts} onHover={setHighlight} onClick={openInMap} />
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
          { id: 'context', label: 'prompt map', count: d.messages.length },
          { id: 'response', label: 'response' },
          { id: 'raw', label: 'raw' },
        ]}
      />
      <div className={css({ padding: '4', overflow: 'auto', flex: 1 })}>
        {tab === 'changes' && <ChangesTab sessionId={sessionId} call={d} />}
        {tab === 'context' && <PromptMap call={d} openPart={openPart} />}
        {tab === 'response' && <ResponseTab call={d} />}
        {tab === 'raw' && (
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '4' })}>
            {d.httpAttempts?.map(a => (
              <div key={a.attempt} className={mono}>
                Attempt {a.attempt} · HTTP {a.status}{a.retryAfter && ` · Retry-After ${a.retryAfter}`}
              </div>
            ))}
            <SectionLabel>logical provider request</SectionLabel>
            <BlobTree blobRef={d.payloadRef} depth={1} />
            <SectionLabel>response</SectionLabel>
            <BlobTree blobRef={d.responseRef} depth={1} />
          </div>
        )}
      </div>
    </div>
  );
}

function NavButton({ dir, target }: { dir: 'previous' | 'next'; target: string | null }) {
  const { select } = useSelection();
  const Icon = dir === 'previous' ? CaretLeft : CaretRight;
  return (
    <button
      disabled={!target}
      title={`${dir} call in this stream (${dir === 'previous' ? '←' : '→'})`}
      aria-label={`${dir} call`}
      onClick={() => target && select({ type: 'call', id: target })}
      className={css({ display: 'inline-grid', placeItems: 'center', width: '26px', height: '24px', borderRadius: '4px', border: '1px solid', borderColor: 'line', background: 'transparent', color: 'muted', _disabled: { opacity: 0.35, cursor: 'default' }, _hover: { borderColor: 'lineStrong', color: 'fg' } })}
    >
      <Icon size={12} weight="bold" aria-hidden />
    </button>
  );
}

function ResponseTab({ call }: { call: CallDetail }) {
  const { select } = useSelection();
  const response = useBlob<Parameters<typeof MessageContent>[0]['message']>(call.responseRef);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '4' })}>
      {call.inFlight && <span className={cx(mono, css({ color: 'live', fontSize: '11.5px' }))}>streaming · the response lands when the call completes</span>}
      {response.data ? <MessageContent message={response.data} onToolCall={(id) => select({ type: 'tool', id })} /> : !call.inFlight && <span className={cx(mono, css({ color: 'faint', fontSize: '11px' }))}>no response recorded</span>}
      {call.tools.length > 0 && (
        <div>
          <SectionLabel>tool calls</SectionLabel>
          <div className={css({ display: 'flex', flexWrap: 'wrap', gap: '1.5' })}>
            {call.tools.map((t) => (
              <Chip key={t.toolCallId} tone={t.isError ? 'danger' : undefined} onClick={() => select({ type: 'tool', id: t.toolCallId })}>
                {t.toolName}
                {t.durationMs ? ` · ${duration(t.durationMs)}` : ''}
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
            <button key={m.id} onClick={() => select({ type: 'memory', id: m.id })} className={css({ display: 'flex', alignItems: 'center', gap: '1.5', textAlign: 'left', background: 'transparent', color: 'memory', fontSize: '12px', paddingY: '0.5', _hover: { textDecoration: 'underline' } })}>
              <Diamond size={10} weight="fill" aria-hidden /> {m.sentence}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

