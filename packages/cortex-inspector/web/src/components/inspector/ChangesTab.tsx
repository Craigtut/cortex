/**
 * Changes: what differs from the previous call of this cache stream. The two
 * bars on one scale with the shared prefix bracketed, the cache verdict and
 * its cause, then the message diff. Messages compare by content key, every
 * row says which part it sits in, and a removed/added pair in the same part
 * reads as one edit with a line diff.
 */
import { css, cx } from 'styled-system/css';
import type { CallDetail, CallPart, MessageRow } from '../../../../src/api/types';
import { textOf, useBlob, useCall } from '../../api/client';
import { tokens } from '../../lib/format';
import { diffLines, foldDiff } from '../../lib/text';
import { partLabel } from '../../theme/parts';
import { useSelection } from '../../state/selection';
import { Disclosure, EntityLink, SectionLabel, mono } from '../common/primitives';
import { ContextBar } from '../viz/ContextBar';
import { VerdictGlyph } from '../viz/VerdictGlyph';
import { MessageList, PartTag } from './MessageRows';

export function ChangesTab({ sessionId, call }: { sessionId: string; call: CallDetail }) {
  const previous = useCall(sessionId, call.previousCallId);
  const prev = previous.data ?? null;
  const cache = call.cache;
  const { select } = useSelection();

  if (!call.previousCallId) {
    return (
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
        <CacheLine call={call} />
        <p className={css({ color: 'muted', fontSize: '12.5px' })}>First call of this stream, so there is nothing to compare against.</p>
      </div>
    );
  }
  const scale = Math.max(call.totalTokens, prev?.totalTokens ?? 0, 1);
  const prefixTokens = sumBefore(call.messages, cache.commonPrefix);
  const currentKeys = new Set(call.messages.map((m) => m.key));
  const removed = prev ? prev.messages.filter((m) => !currentKeys.has(m.key)) : [];
  const added = call.messages.filter((m) => m.isNew);
  const { edits, onlyRemoved, onlyAdded } = pairEdits(removed, prev?.callParts ?? [], added, call.callParts);
  const divergenceAt = cache.divergence ? sumBefore(call.messages, cache.divergence.index) : null;
  const ruleColor = cache.verdict === 'break' ? 'var(--colors-danger)' : 'var(--colors-warn)';

  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '4' })}>
      <CacheLine call={call} />
      <div className={css({ position: 'relative', display: 'grid', gridTemplateColumns: '52px 1fr', rowGap: '2', columnGap: '3', alignItems: 'center' })}>
        <button onClick={() => select({ type: 'call', id: call.previousCallId! })} title="open the previous call" className={cx(mono, css({ fontSize: '11px', color: 'muted', background: 'transparent', textAlign: 'left', _hover: { color: 'fg', textDecoration: 'underline' } }))}>
          {call.previousCallId}
        </button>
        <div>{prev ? <ContextBar parts={prev.callParts} cached={prev.usage?.cacheRead ?? null} scaleTo={scale} size="small" /> : <div className={css({ height: '12px' })} />}</div>
        <span className={cx(mono, css({ fontSize: '11px', color: 'fg' }))}>{call.callId}</span>
        <div>
          <ContextBar parts={call.callParts} cached={call.usage?.cacheRead ?? null} scaleTo={scale} size="small" />
        </div>
        <div className={css({ gridColumn: '2', position: 'relative', height: '20px' })}>
          {prefixTokens > 0 && (
            <div className={css({ position: 'absolute', top: '2px', left: 0, height: '6px', borderLeft: '1px solid', borderRight: '1px solid', borderBottom: '1px solid', borderColor: 'live', opacity: 0.7 })} style={{ width: `${(prefixTokens / scale) * 100}%` }} />
          )}
          <span className={cx(mono, css({ position: 'absolute', top: '10px', left: 0, fontSize: '11px', color: 'live', whiteSpace: 'nowrap' }))}>
            shared with {call.previousCallId} · first {cache.commonPrefix} messages · ~{tokens(prefixTokens)}
          </span>
        </div>
        {divergenceAt !== null && (
          <div className={css({ position: 'absolute', top: '-4px', bottom: '18px', width: '0', borderLeft: '1px dashed', pointerEvents: 'none' })} style={{ borderColor: ruleColor, left: `calc(52px + 12px + (100% - 64px) * ${divergenceAt / scale})` }} />
        )}
      </div>
      {cache.divergence && (
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '1', paddingY: '2', paddingX: '3', borderRadius: '6px', background: 'raised' })}>
          <span className={cx(mono, css({ fontSize: '11px', color: 'muted' }))}>
            first difference at message {cache.divergence.index}
            {cache.divergence.previousPartKind
              ? ` · was ${partLabel(cache.divergence.previousPartKind, cache.divergence.previousPartName)}, now ${cache.divergence.partKind ? partLabel(cache.divergence.partKind, cache.divergence.partName) : 'unknown'}`
              : cache.divergence.partKind
                ? ` · in ${partLabel(cache.divergence.partKind, cache.divergence.partName)}`
                : ''}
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
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
        <SectionLabel>
          {[
            edits.length ? `${edits.length} edited` : null,
            onlyAdded.length ? `${onlyAdded.length} added` : null,
            onlyRemoved.length ? `${onlyRemoved.length} removed` : null,
            call.removed.microcompacted ? `${call.removed.microcompacted} trimmed by microcompaction` : null,
            call.removed.failsafeHidden ? `${call.removed.failsafeHidden} hidden by failsafe` : null,
          ]
            .filter(Boolean)
            .join(' · ') || 'no message changes'}
        </SectionLabel>
        {edits.map((e) => (
          <EditRow key={`${e.before.ref}-${e.after.ref}`} edit={e} />
        ))}
        {onlyRemoved.length > 0 && (
          <Disclosure defaultOpen={onlyRemoved.length <= 6} summary={<span className={cx(mono, css({ fontSize: '12px', color: 'danger' }))}>removed</span>} count={`${onlyRemoved.length} messages · ~${tokens(sumAll(onlyRemoved))}`}>
            <MessageList rows={onlyRemoved} parts={prev?.callParts ?? []} mark="removed" showPart />
          </Disclosure>
        )}
        {onlyAdded.length > 0 && (
          <Disclosure defaultOpen={onlyAdded.length <= 6} summary={<span className={cx(mono, css({ fontSize: '12px', color: 'live' }))}>added</span>} count={`${onlyAdded.length} messages · ~${tokens(sumAll(onlyAdded))}`}>
            <MessageList rows={onlyAdded} parts={call.callParts} mark="added" showPart />
          </Disclosure>
        )}
      </div>
    </div>
  );
}

interface Edit {
  before: MessageRow;
  after: MessageRow;
  part: CallPart | undefined;
  moved: boolean;
}

/** Pair each removed message with the first added one in the same named part. */
function pairEdits(removed: MessageRow[], prevParts: readonly CallPart[], added: MessageRow[], parts: readonly CallPart[]) {
  const id = (p: CallPart | undefined) => (p ? `${p.kind}:${p.name ?? ''}` : '?');
  const pool = [...added];
  const edits: Edit[] = [];
  const onlyRemoved: MessageRow[] = [];
  for (const r of removed) {
    const want = id(prevParts[r.partIndex]);
    const at = pool.findIndex((a) => id(parts[a.partIndex]) === want && a.role === r.role && want !== 'tick:' && want !== 'history:');
    if (at >= 0) {
      const a = pool.splice(at, 1)[0]!;
      edits.push({ before: r, after: a, part: parts[a.partIndex], moved: a.index !== r.index });
    } else onlyRemoved.push(r);
  }
  return { edits, onlyRemoved, onlyAdded: pool };
}

function EditRow({ edit }: { edit: Edit }) {
  return (
    <Disclosure
      summary={
        <>
          <span className={cx(mono, css({ fontSize: '12px', color: 'warn' }))}>edited</span>
          <PartTag part={edit.part} />
          <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>
            {edit.moved ? `message ${edit.before.index} → ${edit.after.index}` : `message ${edit.after.index}`} · ~{tokens(edit.before.tokens)} → ~{tokens(edit.after.tokens)}
          </span>
        </>
      }
    >
      <LineDiff before={edit.before.ref} after={edit.after.ref} />
    </Disclosure>
  );
}

export function LineDiff({ before, after }: { before: string; after: string }) {
  const a = useBlob<unknown>(before);
  const b = useBlob<unknown>(after);
  if (a.isLoading || b.isLoading) return <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>loading</span>;
  const lines = foldDiff(diffLines(textOf(a.data) ?? JSON.stringify(a.data, null, 2), textOf(b.data) ?? JSON.stringify(b.data, null, 2)));
  return (
    <pre className={cx(mono, css({ fontSize: '11.5px', lineHeight: '1.6', whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: 'canvas', borderRadius: '4px', paddingY: '2', maxHeight: '420px', overflow: 'auto' }))}>
      {lines.map((line, i) =>
        line.op === 'fold' ? (
          <div key={i} className={css({ color: 'faint', paddingX: '2.5' })}>
            ··· {line.count} unchanged lines
          </div>
        ) : (
          <div
            key={i}
            className={cx(css({ paddingX: '2.5' }), line.op === 'add' && css({ background: 'rgba(184,226,62,0.08)', color: 'fg' }), line.op === 'del' && css({ background: 'rgba(216,85,63,0.10)', color: 'muted' }), line.op === 'same' && css({ color: 'faint' }))}
          >
            <span aria-hidden className={css({ display: 'inline-block', width: '14px', color: line.op === 'add' ? 'live' : line.op === 'del' ? 'danger' : 'faint' })}>
              {line.op === 'add' ? '+' : line.op === 'del' ? '−' : ' '}
            </span>
            {line.text || ' '}
          </div>
        ),
      )}
    </pre>
  );
}

export function CacheLine({ call }: { call: CallDetail }) {
  const c = call.cache;
  const input = c.read + c.written + c.uncached;
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
      <div className={css({ display: 'flex', alignItems: 'baseline', gap: '3' })}>
        <VerdictGlyph verdict={c.verdict} label />
        <span className={css({ color: 'fg', fontSize: '13px' })}>{c.sentence}</span>
      </div>
      {input > 0 && (
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
          <div className={css({ display: 'flex', height: '6px', gap: '2px' })}>
            <span title={`read ${c.read}`} className={css({ background: 'live', borderRadius: '2px' })} style={{ width: `${(c.read / input) * 100}%` }} />
            <span title={`written ${c.written}`} className={css({ background: 'warn', borderRadius: '2px' })} style={{ width: `${(c.written / input) * 100}%` }} />
            <span title={`uncached ${c.uncached}`} className={css({ background: 'ghost', borderRadius: '2px' })} style={{ width: `${(c.uncached / input) * 100}%` }} />
          </div>
          <span className={cx(mono, css({ fontSize: '11px', color: 'muted' }))}>
            <span className={css({ color: 'live' })}>read {tokens(c.read)}</span> · <span className={css({ color: 'warn' })}>written {tokens(c.written)}</span> · uncached {tokens(c.uncached)}
            {c.lostTokens > 0 ? ` · ${tokens(c.lostTokens)} cached before and written again` : ''}
          </span>
        </div>
      )}
      {c.previousCallId && c.verdict !== 'cold' && <EntityLinkToPrevious id={c.previousCallId} />}
    </div>
  );
}

function EntityLinkToPrevious({ id }: { id: string }) {
  const { select } = useSelection();
  return (
    <span className={css({ fontSize: '12px', color: 'faint' })}>
      compared with <EntityLink onClick={() => select({ type: 'call', id })}>{id}</EntityLink>
    </span>
  );
}

function sumBefore(rows: readonly MessageRow[], before: number): number {
  return rows.filter((r) => r.index < before).reduce((n, r) => n + r.tokens, 0);
}

function sumAll(rows: readonly MessageRow[]): number {
  return rows.reduce((n, r) => n + r.tokens, 0);
}
