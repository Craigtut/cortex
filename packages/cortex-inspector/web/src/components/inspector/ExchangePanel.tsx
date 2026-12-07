/**
 * The exchange panel: one user message and everything done to answer it.
 * Numbers first, then what was said, the steps in order with links to every
 * call and tool, and for duplex sessions the handoff trail between loops.
 */
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { ExchangeStep } from '../../../../src/api/types';
import { useDuplexLog, useExchanges } from '../../api/client';
import { foldTools, handoffTrail } from '../../lib/handoffs';
import { clock, duration, pct, relative, usd } from '../../lib/format';
import { useSelection } from '../../state/selection';
import { Empty, EntityLink, Prose, Readout, SectionLabel, mono } from '../common/primitives';
import { VerdictGlyph } from '../viz/VerdictGlyph';
import { BlobText } from './content';

export function ExchangePanel({ sessionId, id }: { sessionId: string; id: string }) {
  const exchanges = useExchanges(sessionId);
  const log = useDuplexLog(sessionId);
  const { select } = useSelection();
  if (exchanges.isLoading) return <Empty title="resolving exchange" />;
  const x = exchanges.data?.find((e) => e.id === id);
  if (!x) return <Empty title="exchange not found" />;
  const trail = handoffTrail(log.data ?? [], id);
  // In passthrough the log holds only the utterance and reply, which the steps already show.
  const handoffs = trail.some((r) => r.type === 'directive' || r.type === 'delivery');

  return (
    <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '4' })}>
      <div className={cx(mono, css({ display: 'flex', gap: '2', alignItems: 'baseline' }))}>
        <span className={css({ fontSize: '14px', color: 'fg' })}>exchange {x.index}</span>
        <span className={css({ fontSize: '11px', color: 'faint' })}>
          {x.id} · {clock(x.startedAt)} · {x.inFlight ? 'in flight' : x.completionMissing ? 'no completion recorded' : duration(x.stats.durationMs)}
          {x.loops.length > 0 ? ` · ${x.loops.join(', ')}` : ''}
        </span>
      </div>
      <p className={css({ color: 'muted', fontSize: '13px' })}>{x.sentence}</p>
      <div className={css({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: '3' })}>
        <Readout label="calls" value={`${x.stats.calls}${x.stats.backgroundCalls ? ` · ${x.stats.backgroundCalls} bg` : ''}`} title="background calls are observer and reflector work charged to this exchange" />
        <Readout label="tools" value={x.stats.toolCalls} />
        <Readout label="cost" value={usd(x.stats.costUsd)} />
        <Readout label="cache read" value={pct(x.stats.cacheReadShare)} {...(x.stats.cacheReadShare !== null && x.stats.cacheReadShare < 0.5 ? { tone: 'warn' as const } : {})} />
        <Readout label="memory events" value={x.stats.memoryEvents} />
        <Readout label="alerts" value={x.stats.alerts} {...(x.stats.alerts ? { tone: 'warn' as const } : {})} />
      </div>
      <div>
        <SectionLabel>user</SectionLabel>
        {x.userText ? <Prose text={x.userText} clamp={6} /> : <span className={cx(mono, css({ color: 'faint', fontSize: '11px' }))}>no user message (a scheduled or internal run)</span>}
      </div>
      <div>
        <SectionLabel>reply</SectionLabel>
        {x.replyText ? <Prose text={x.replyText} clamp={8} /> : x.replyRef ? <BlobText blobRef={x.replyRef} /> : <span className={cx(mono, css({ color: 'faint', fontSize: '11px' }))}>{x.inFlight ? 'not yet' : x.completionMissing ? 'no reply recorded' : 'nothing said'}</span>}
      </div>
      <div>
        <SectionLabel right={<span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{x.steps.length}</span>}>steps</SectionLabel>
        <div className={css({ display: 'flex', flexDirection: 'column' })}>
          {x.steps.map((s, i) => (
            <StepRow key={i} step={s} start={x.startedAt} />
          ))}
        </div>
      </div>
      {handoffs && (
        <div>
          <SectionLabel right={<span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>duplex log</span>}>handoffs</SectionLabel>
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
            {trail.map((row) => (
              <div key={row.seq} className={css({ display: 'grid', gridTemplateColumns: '52px minmax(0,1fr)', gap: '2', fontSize: '12px' })}>
                <span className={cx(mono, css({ color: 'faint', fontSize: '11px' }))}>{relative(x.startedAt, row.ts)}</span>
                <div className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', minWidth: 0 })}>
                  <span className={mono}>
                    <span className={css({ color: 'fg' })}>#{row.seq} {row.type}</span>
                    <span className={css({ color: 'faint' })}>
                      {' '}
                      · {row.loopPath}
                      {row.causedBy !== null ? ` · after #${row.causedBy}` : ''}
                      {row.outcome ? ` · ${row.outcome}` : ''}
                    </span>
                  </span>
                  {row.text && <span className={css({ color: 'muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>{row.text}</span>}
                  {row.links.length > 0 && (
                    <span className={css({ display: 'flex', gap: '3', flexWrap: 'wrap' })}>
                      {row.links.map((l) => (
                        <EntityLink key={l.label} onClick={() => select(l.ref)}>
                          {l.label}
                        </EntityLink>
                      ))}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function StepRow({ step, start }: { step: ExchangeStep; start: number }) {
  const { select } = useSelection();
  const run = step.run;
  return (
    <div className={css({ display: 'grid', gridTemplateColumns: '52px minmax(0,1fr)', gap: '2', paddingY: '1', borderBottom: '1px solid', borderColor: 'line', fontSize: '12px', _last: { borderBottom: 'none' } })}>
      <span className={cx(mono, css({ color: 'faint', fontSize: '11px' }))}>{relative(start, step.ts)}</span>
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '1', minWidth: 0 })}>
        <span className={cx(mono, css({ display: 'flex', gap: '2', alignItems: 'baseline', minWidth: 0 }))}>
          <span className={css({ color: step.kind === 'memory' ? 'memory' : 'fg' })}>{step.kind}</span>
          <span className={css({ color: 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>
            {step.loopPath ?? ''} · {step.label}
          </span>
          {step.ref && (
            <EntityLink onClick={() => select(step.ref!)} {...(step.kind === 'memory' ? { tone: 'memory' as const } : {})}>
              open
            </EntityLink>
          )}
        </span>
        {run && (run.calls.length > 0 || run.tools.length > 0) && (
          <span className={css({ display: 'flex', gap: '2', flexWrap: 'wrap', alignItems: 'center' })}>
            {run.calls.map((c) => (
              <button key={c.callId} onClick={() => select({ type: 'call', id: c.callId })} title={`${c.purpose} · ${duration(c.durationMs)}`} className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1', fontSize: '11px', color: 'muted', background: 'transparent', _hover: { color: 'fg', textDecoration: 'underline' } }))}>
                <VerdictGlyph verdict={c.verdict} />
                {c.callId}
              </button>
            ))}
            {run.costUsd > 0 && <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{usd(run.costUsd)}</span>}
          </span>
        )}
        {run && run.tools.length > 0 && <ToolGroups tools={run.tools} />}
      </div>
    </div>
  );
}

/** Tool calls folded by name and outcome ("Bash ×25"); a group opens to its calls. */
function ToolGroups({ tools }: { tools: NonNullable<ExchangeStep['run']>['tools'] }) {
  const { select } = useSelection();
  const [open, setOpen] = useState<string | null>(null);
  const groups = foldTools(tools);
  const shown = groups.find((g) => g.key === open);
  const chip = css({ fontFamily: 'mono', fontSize: '11px', paddingX: '1.5', lineHeight: '18px', borderRadius: '3px', border: '1px solid', background: 'transparent', _hover: { borderColor: 'lineStrong' } });
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
      <span className={css({ display: 'flex', gap: '1.5', flexWrap: 'wrap' })}>
        {groups.map((g) => (
          <button
            key={g.key}
            onClick={() => (g.tools.length === 1 ? select({ type: 'tool', id: g.tools[0]!.toolCallId }) : setOpen(open === g.key ? null : g.key))}
            aria-expanded={g.tools.length > 1 ? open === g.key : undefined}
            className={chip}
            style={{ color: g.failed ? 'var(--colors-danger)' : 'var(--colors-part-tools)', borderColor: open === g.key ? 'var(--colors-line-strong)' : 'var(--colors-line)' }}
          >
            {g.name}
            {g.tools.length > 1 ? ` ×${g.tools.length}` : ''}
            {g.failed ? ` ${g.failed}` : ''}
          </button>
        ))}
      </span>
      {shown && (
        <span className={css({ display: 'flex', gap: '2', flexWrap: 'wrap', paddingLeft: '1' })}>
          {shown.tools.map((t, i) => (
            <button key={t.toolCallId} onClick={() => select({ type: 'tool', id: t.toolCallId })} title={t.toolCallId} className={cx(mono, css({ fontSize: '11px', color: 'muted', background: 'transparent', _hover: { color: 'fg', textDecoration: 'underline' } }))}>
              {shown.name} {i + 1}
              {t.callId ? ` · ${t.callId}` : ''}
            </button>
          ))}
        </span>
      )}
    </div>
  );
}
