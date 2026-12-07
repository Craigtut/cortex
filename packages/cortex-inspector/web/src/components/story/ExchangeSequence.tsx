/**
 * The expanded card. A run reads as a list of model calls, one row each, with
 * the tools that call asked for inline, memory events interleaved where they
 * happened, and stretches of uneventful calls folded. Multi-loop exchanges
 * add one column per loop with the talker/reasoner handoffs drawn as arrows.
 */
import { ArrowLeft, ArrowRight, Prohibit } from '@phosphor-icons/react';
import { css, cx } from 'styled-system/css';
import type { Exchange, ExchangeStep } from '../../../../src/api/types';
import { useBlobText } from '../../api/client';
import { duration, usd } from '../../lib/format';
import { plainText } from '../../lib/text';
import { isSelected, useSelection } from '../../state/selection';
import { Disclosure, Prose, mono } from '../common/primitives';
import { VerdictGlyph } from '../viz/VerdictGlyph';
import { laneOrder, shortLoop } from './ExchangeGantt';

type Run = NonNullable<ExchangeStep['run']>;
type Call = Run['calls'][number];
type Tool = Run['tools'][number];

export function ExchangeSequence({ exchange, replyText }: { exchange: Exchange; replyText: string | null }) {
  const lanes = laneOrder(exchange.loops);
  const steps = dropEchoedReply(exchange.steps.filter((s) => s.kind !== 'utterance'), replyText);
  const memory = steps.filter((s) => s.kind === 'memory');
  if (lanes.length <= 1) {
    // Single loop: no lanes, just the runs, memory interleaved into them.
    const runs = steps.filter((s) => s.kind === 'run');
    const loose = steps.filter((s) => s.kind !== 'run' && s.kind !== 'memory');
    return (
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '3' })}>
        {runs.map((step, i) => (
          <RunBlock key={i} step={step} memory={memory.filter((m) => inRun(m, step, runs[i + 1]))} showHeader={runs.length > 1} />
        ))}
        {loose.map((step, i) => (
          <OtherStep key={`o${i}`} step={step} />
        ))}
      </div>
    );
  }
  const cols = `repeat(${lanes.length}, minmax(0, 1fr))`;
  return (
    <div>
      <div className={css({ display: 'grid', gap: '4', paddingBottom: '1.5', borderBottom: '1px solid', borderColor: 'line', marginBottom: '1' })} style={{ gridTemplateColumns: cols }}>
        {lanes.map((l) => (
          <span key={l} className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>
            {l === 'talker' || l === 'reasoner' ? l : shortLoop(l)}
          </span>
        ))}
      </div>
      <div className={css({ position: 'relative' })}>
        <div className={css({ position: 'absolute', inset: 0, display: 'grid', gap: '4', pointerEvents: 'none' })} style={{ gridTemplateColumns: cols }}>
          {lanes.map((l) => (
            <div key={l} className={css({ borderLeft: '1px dashed', borderColor: 'line', marginLeft: '3px' })} />
          ))}
        </div>
        {steps
          .filter((s) => s.kind !== 'memory')
          .map((step, i, all) => {
            const lane = Math.max(0, lanes.indexOf(step.loopPath ?? 'talker'));
            if (step.kind === 'directive' || step.kind === 'delivery') {
              const from = step.kind === 'directive' ? lanes.indexOf('talker') : lane;
              const to = step.kind === 'directive' ? lanes.findIndex((l) => l !== 'talker') : lanes.indexOf('talker');
              return <Handoff key={i} step={step} from={Math.max(0, from)} to={Math.max(0, to)} cols={cols} />;
            }
            const next = all.slice(i + 1).find((s) => s.kind === 'run' && s.loopPath === step.loopPath);
            return (
              <div key={i} className={css({ display: 'grid', gap: '4', paddingY: '1.5' })} style={{ gridTemplateColumns: cols }}>
                <div style={{ gridColumn: `${lane + 1}` }} className={css({ minWidth: 0, position: 'relative', paddingLeft: '3.5' })}>
                  <span className={css({ position: 'absolute', left: '0', top: '6px', width: '7px', height: '7px', borderRadius: '50%', border: '1px solid', borderColor: 'lineStrong', background: 'canvas' })} />
                  {step.kind === 'run' ? <RunBlock step={step} memory={memory.filter((m) => m.loopPath === step.loopPath && inRun(m, step, next))} showHeader /> : <OtherStep step={step} />}
                </div>
              </div>
            );
          })}
      </div>
    </div>
  );
}

/** The final speech step repeats the reply already shown in the card header. */
function dropEchoedReply(steps: ExchangeStep[], replyText: string | null): ExchangeStep[] {
  const last = [...steps].reverse().find((s) => s.kind === 'speech');
  if (!last || !replyText) return steps;
  if (last.text !== undefined && last.text.trim() !== replyText.trim()) return steps;
  return steps.filter((s) => s !== last);
}

function inRun(memory: ExchangeStep, run: ExchangeStep, next: ExchangeStep | undefined): boolean {
  return memory.ts >= run.ts && (next === undefined || memory.ts < next.ts);
}

type Row = { kind: 'call'; call: Call; tools: Tool[] } | { kind: 'memory'; step: ExchangeStep } | { kind: 'fold'; rows: Array<{ call: Call; tools: Tool[] }> };

/** Calls in order, memory events placed by time, runs of 3+ quiet calls folded. */
function buildRows(run: Run, memory: ExchangeStep[]): Row[] {
  const toolsBy = new Map<string, Tool[]>();
  for (const t of run.tools) if (t.callId) toolsBy.set(t.callId, [...(toolsBy.get(t.callId) ?? []), t]);
  const calls = run.calls.filter((c) => c.purpose === 'turn');
  const raw: Row[] = [];
  let m = 0;
  const sortedMemory = [...memory].sort((a, b) => a.ts - b.ts);
  for (const call of calls) {
    while (m < sortedMemory.length && sortedMemory[m]!.ts < call.startedAt) raw.push({ kind: 'memory', step: sortedMemory[m++]! });
    raw.push({ kind: 'call', call, tools: toolsBy.get(call.callId) ?? [] });
  }
  while (m < sortedMemory.length) raw.push({ kind: 'memory', step: sortedMemory[m++]! });

  const quiet = (r: Row, i: number) =>
    r.kind === 'call' && i > 0 && i < raw.length - 1 && !r.call.inFlight && !r.call.completionMissing && (r.call.verdict === 'hit' || r.call.verdict === 'cold') && r.tools.every((t) => !t.isError && !t.blocked);
  const out: Row[] = [];
  let k = 0;
  while (k < raw.length) {
    let end = k;
    while (end < raw.length && quiet(raw[end]!, end)) end++;
    if (end - k >= 3) {
      out.push({ kind: 'fold', rows: raw.slice(k, end).map((r) => r as { kind: 'call'; call: Call; tools: Tool[] }) });
      k = end;
    } else {
      out.push(raw[k]!);
      k++;
    }
  }
  return out;
}

function RunBlock({ step, memory, showHeader }: { step: ExchangeStep; memory: ExchangeStep[]; showHeader: boolean }) {
  const run = step.run!;
  const rows = buildRows(run, memory);
  const side = run.calls.length - run.calls.filter((c) => c.purpose === 'turn').length;
  const orphanTools = run.tools.filter((t) => !t.callId);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
      {showHeader && (
        <span className={cx(mono, css({ display: 'flex', gap: '2', alignItems: 'baseline', fontSize: '11px', color: 'muted', marginBottom: '0.5' }))}>
          <span className={css({ color: 'fg' })}>{step.label.toLowerCase()}</span>
          {run.endTs !== null && <span>{duration(run.endTs - step.ts)}</span>}
          <span>{usd(run.costUsd)}</span>
          {run.outcome && run.outcome !== 'ok' && <span className={css({ color: 'warn' })}>{run.outcome}</span>}
        </span>
      )}
      <div className={css({ display: 'flex', flexDirection: 'column' })}>
        {rows.map((row, i) => {
          if (row.kind === 'call') return <CallRow key={row.call.callId} call={row.call} tools={row.tools} />;
          if (row.kind === 'memory') return <MemoryRow key={`m${i}`} step={row.step} />;
          return <FoldRow key={`f${i}`} rows={row.rows} />;
        })}
        {orphanTools.length > 0 && (
          <div className={css({ display: 'flex', gap: '1', flexWrap: 'wrap', paddingY: '1' })}>
            {orphanTools.map((t) => (
              <ToolChip key={t.toolCallId} tool={t} />
            ))}
          </div>
        )}
      </div>
      {side > 0 && <span className={cx(mono, css({ fontSize: '11px', color: 'faint', marginTop: '1' }))}>+{side} side {side === 1 ? 'call' : 'calls'} (memory or compaction)</span>}
    </div>
  );
}

const rowGrid = css({ display: 'grid', gridTemplateColumns: '92px minmax(0,1fr) 56px', gap: '3', alignItems: 'center', minHeight: '28px', borderRadius: '4px', paddingX: '1.5', marginX: '-1.5' });

function CallRow({ call, tools }: { call: Call; tools: Tool[] }) {
  const { selected, select } = useSelection();
  const ref = { type: 'call' as const, id: call.callId };
  return (
    <div className={cx(rowGrid, css({ _hover: { background: 'hover' } }), isSelected(selected, ref) && css({ background: 'raised' }))}>
      <button onClick={() => select(ref)} title={`open ${call.callId}`} className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '12px', color: 'fg', background: 'transparent', textAlign: 'left', _hover: { textDecoration: 'underline' } }))}>
        <VerdictGlyph verdict={call.inFlight ? 'none' : call.verdict} />
        {call.callId}
      </button>
      <div className={css({ display: 'flex', gap: '1', flexWrap: 'wrap', minWidth: 0 })}>
        {(call.completionMissing || tools.length === 0) && <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{call.inFlight ? 'thinking' : call.completionMissing ? 'no completion recorded' : 'answered'}</span>}
        {tools.map((t) => <ToolChip key={t.toolCallId} tool={t} />)}
      </div>
      <span className={cx(mono, css({ fontSize: '11px', color: 'faint', textAlign: 'right' }))}>{call.inFlight ? '' : duration(call.durationMs)}</span>
    </div>
  );
}

function ToolChip({ tool }: { tool: Tool }) {
  const { selected, select } = useSelection();
  const ref = { type: 'tool' as const, id: tool.toolCallId };
  const tone = tool.blocked || tool.isError ? 'danger' : undefined;
  const ms = tool.durationMs !== null && tool.durationMs >= 1 ? duration(tool.durationMs) : null;
  return (
    <button
      onClick={() => select(ref)}
      title={tool.blocked ? `${tool.name} was blocked and did not run` : tool.isError ? `${tool.name} returned an error` : `open ${tool.name}`}
      className={cx(
        mono,
        css({ display: 'inline-flex', alignItems: 'center', gap: '1', fontSize: '11px', lineHeight: '20px', paddingX: '1.5', borderRadius: '4px', border: '1px solid', borderColor: 'line', background: 'transparent', color: 'muted', _hover: { borderColor: 'lineStrong', color: 'fg', background: 'hover' } }),
        tone === 'danger' && css({ color: 'danger', borderColor: 'rgba(216,85,63,0.45)' }),
        isSelected(selected, ref) && css({ borderColor: 'bone', color: 'fg' }),
      )}
    >
      {tool.blocked && <Prohibit size={11} weight="bold" aria-hidden />}
      {tool.name}
      {tool.blocked ? <span>blocked</span> : tool.isError ? <span>error</span> : ms && <span className={css({ color: 'faint' })}>{ms}</span>}
    </button>
  );
}

function MemoryRow({ step }: { step: ExchangeStep }) {
  const { selected, select } = useSelection();
  const ref = step.ref;
  return (
    <button
      onClick={() => ref && select(ref)}
      className={cx(rowGrid, css({ textAlign: 'left', background: 'transparent', color: 'memory', fontSize: '12px', _hover: { background: 'hover' } }), ref && isSelected(selected, ref) && css({ background: 'raised' }))}
    >
      <span className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '11px' }))}>
        <span className={css({ width: '6px', height: '6px', transform: 'rotate(45deg)', background: 'memory', flexShrink: 0, marginLeft: '2px', marginRight: '2px' })} />
        memory
      </span>
      <span className={css({ gridColumn: 'span 2' })}>{step.label}</span>
    </button>
  );
}

function FoldRow({ rows }: { rows: Array<{ call: Call; tools: Tool[] }> }) {
  const counts = new Map<string, number>();
  for (const r of rows) for (const t of r.tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
  const summary = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(' · ');
  const ms = rows.reduce((n, r) => n + (r.call.durationMs ?? 0), 0);
  return (
    <Disclosure
      dense
      summary={
        <span className={cx(mono, css({ fontSize: '11.5px', color: 'muted' }))}>
          {rows[0]!.call.callId}–{rows[rows.length - 1]!.call.callId} · {rows.length} calls, all cached{summary ? ` · ${summary}` : ''}
        </span>
      }
      right={<span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{duration(ms)}</span>}
    >
      {rows.map((r) => (
        <CallRow key={r.call.callId} call={r.call} tools={r.tools} />
      ))}
    </Disclosure>
  );
}

function OtherStep({ step }: { step: ExchangeStep }) {
  const text = useStepText(step);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
      <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{step.kind === 'speech' ? 'said' : step.label.toLowerCase()}</span>
      {text && <Prose text={plainText(text)} clamp={4} />}
    </div>
  );
}

function Handoff({ step, from, to, cols }: { step: ExchangeStep; from: number; to: number; cols: string }) {
  const text = useStepText(step);
  const left = Math.min(from, to);
  const right = Math.max(from, to);
  const rightward = to > from;
  const decision = step.delivery ? deliveryWords(step.delivery) : null;
  const Arrow = rightward ? ArrowRight : ArrowLeft;
  return (
    <div className={css({ display: 'grid', gap: '4', paddingY: '1.5' })} style={{ gridTemplateColumns: cols }}>
      {/* Spans lifeline to lifeline: from 3px into the left column to 3px into the right one. */}
      <div style={{ gridColumn: `${left + 1} / ${right + 1}`, marginLeft: 3, marginRight: 'calc(-1rem - 4px)' }} className={css({ display: 'flex', flexDirection: 'column', gap: '1', minWidth: 0, position: 'relative' })}>
        <div className={css({ position: 'relative', height: '11px' })}>
          <div className={css({ position: 'absolute', left: 0, right: 0, top: '5px', height: '1px', background: 'muted' })} />
          <Arrow size={11} weight="bold" aria-hidden className={css({ position: 'absolute', top: 0, color: 'muted' })} style={rightward ? { right: -3 } : { left: -3 }} />
        </div>
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', marginLeft: '3', marginRight: '3', paddingX: '1.5', paddingY: '1', background: 'panel', borderRadius: '4px', alignSelf: 'flex-start', maxWidth: '100%' })}>
          <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>
            {step.kind === 'directive' ? step.label.toLowerCase() : 'delivery'}
            {decision ? ` · ${decision}` : ''}
          </span>
          {text && <Prose text={plainText(text)} clamp={3} />}
        </div>
      </div>
    </div>
  );
}

function useStepText(step: ExchangeStep): string | null {
  const blob = useBlobText(step.text ? null : step.textRef);
  return step.text ?? blob;
}

function deliveryWords(d: NonNullable<ExchangeStep['delivery']>): string {
  const wake = d.wake?.replace(/_/g, ' ');
  const via = d.via ? `via ${d.via}` : null;
  const held = d.heldMs ? `held ${duration(d.heldMs)}` : null;
  return [wake, via, held].filter(Boolean).join(', ');
}
