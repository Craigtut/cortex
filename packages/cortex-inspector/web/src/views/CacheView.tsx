/**
 * Cache: whether prompt caching works, what breaks it, and what that costs
 * (docs/inspector/product-design.md, "Cache"). Per loop, one bar per call of
 * input tokens split into read from cache, written to it, and uncached, with
 * breaks marked; then breaks grouped by cause, money by loop and purpose, and
 * the hints that explain a cache that never works.
 */
import { useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { CacheCallRow, CacheReport } from '../../../src/api/types';
import { useCacheReport, useSession } from '../api/client';
import { Empty, SectionLabel, ViewIntro, mono } from '../components/common/primitives';
import { VerdictGlyph } from '../components/viz/VerdictGlyph';
import { duration, pct, tokens, usd } from '../lib/format';
import { isSelected, useSelection } from '../state/selection';
import { PARTS } from '../theme/parts';

const SERIES = [
  { key: 'read', label: 'read from cache', color: 'var(--colors-live)' },
  { key: 'written', label: 'written to cache', color: PARTS.tools.color },
  { key: 'uncached', label: 'uncached', color: 'rgba(242,235,214,0.30)' },
] as const;

export function CacheView() {
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const report = useCacheReport(sessionId);
  const session = useSession(sessionId);
  const { loop } = useSelection();
  const labels = new Map((session.data?.loops ?? []).map((l) => [l.loopPath, l.label]));
  if (!report.data) return null;
  const calls = report.data.calls.filter((c) => loop === null || c.loopPath === loop);
  if (calls.length === 0) return <Empty title="no calls yet" />;
  const loops = [...new Set(calls.map((c) => c.loopPath ?? '(none)'))];
  return (
    <>
      <ViewIntro>Prompt caches reuse the longest unchanged prefix of the previous request. Each bar is one call's input; a cross marks a break, where something early in the prompt changed and the rest had to be written again.</ViewIntro>
      <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '8', maxWidth: '1200px' })}>
        <Hints report={report.data} />
        <Legend />
        {loops.map((l) => (
          <LoopStrip key={l} label={labels.get(l) ?? l} calls={calls.filter((c) => (c.loopPath ?? '(none)') === l)} />
        ))}
        <Causes causes={report.data.causes.filter((c) => loop === null || c.callIds.some((id) => calls.some((k) => k.callId === id)))} />
        <div className={css({ display: 'grid', gridTemplateColumns: { base: '1fr', lg: '1fr 1fr' }, gap: '8' })}>
          <Money title="cost by loop" rows={report.data.byLoop.map((l) => ({ label: labels.get(l.loopPath) ?? l.loopPath, calls: l.calls, costUsd: l.costUsd, note: `cache ${pct(l.input ? l.read / l.input : null)}` }))} />
          <Money title="cost by purpose" rows={report.data.byPurpose.map((p) => ({ label: p.purpose, calls: p.calls, costUsd: p.costUsd }))} />
        </div>
      </div>
    </>
  );
}

function Legend() {
  return (
    <div className={cx(mono, css({ display: 'flex', flexWrap: 'wrap', gap: '4', fontSize: '11px', color: 'muted' }))}>
      {SERIES.map((s) => (
        <span key={s.key} className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
          <span className={css({ width: '9px', height: '9px', borderRadius: '2px' })} style={{ background: s.color }} />
          {s.label}
        </span>
      ))}
      <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
        <VerdictGlyph verdict="break" />
        break
      </span>
    </div>
  );
}

/**
 * One loop's turn calls: verdicts compare a call with the previous one of the
 * same stream, so other purposes (observer, utility) would read as noise here.
 */
function LoopStrip({ label, calls: loopCalls }: { label: string; calls: CacheCallRow[] }) {
  const { selected, select } = useSelection();
  const turns = loopCalls.filter((c) => c.purpose === 'turn');
  const calls = turns.length > 0 ? turns : loopCalls;
  const others = loopCalls.length - calls.length;
  const [hover, setHover] = useState<number | null>(null);
  const total = (c: CacheCallRow) => c.read + c.written + c.uncached;
  const max = Math.max(1, ...calls.map(total));
  const read = calls.reduce((n, c) => n + c.read, 0);
  const all = calls.reduce((n, c) => n + total(c), 0);
  const breaks = calls.filter((c) => c.verdict === 'break').length;
  const neverCached = calls.length >= 2 && calls.every((c) => c.read === 0 && c.written === 0);
  const hovered = hover !== null ? calls[hover] : null;
  const H = 120;
  return (
    <section>
      <SectionLabel
        right={
          <span className={cx(mono, css({ fontSize: '11px', color: 'muted' }))}>
            {calls.length} {turns.length ? 'turn calls' : 'calls'} · {pct(all ? read / all : null)} read from cache · {breaks} breaks
            {others > 0 && <span className={css({ color: 'faint' })}> · {others} other calls not shown</span>}
          </span>
        }
      >
        {label}
      </SectionLabel>
      {neverCached && <p className={css({ color: 'warn', fontSize: '12.5px', marginBottom: '2' })}>This loop never read from or wrote to the cache: its requests carry no cache breakpoints, or the provider does not cache them.</p>}
      <div className={css({ position: 'relative' })} onMouseLeave={() => setHover(null)}>
        <div className={css({ display: 'flex', alignItems: 'flex-end', gap: '2px', height: `${H + 14}px` })}>
          {calls.map((c, i) => {
            const t = total(c);
            const active = isSelected(selected, { type: 'call', id: c.callId });
            return (
              <button
                key={c.callId}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onClick={() => select({ type: 'call', id: c.callId })}
                aria-label={`${c.callId}: ${c.verdict}, ${tokens(c.read)} read, ${tokens(c.written)} written, ${tokens(c.uncached)} uncached`}
                className={css({ flex: '1 1 0', minWidth: '2px', maxWidth: '18px', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', background: 'transparent', padding: 0, position: 'relative' })}
                style={{ opacity: hover !== null && hover !== i ? 0.55 : 1 }}
              >
                <span className={css({ height: '14px', display: 'flex', alignItems: 'center' })}>{c.verdict === 'break' && <VerdictGlyph verdict="break" />}</span>
                <span className={css({ width: '100%', display: 'flex', flexDirection: 'column-reverse', borderRadius: '2px 2px 0 0', overflow: 'hidden', outline: active ? '1.5px solid var(--colors-fg)' : 'none', outlineOffset: '1px' })} style={{ height: `${Math.max(1, (t / max) * H)}px` }}>
                  {SERIES.map((s) => (
                    <span key={s.key} style={{ height: `${t ? (c[s.key] / t) * 100 : 0}%`, background: s.color }} />
                  ))}
                </span>
              </button>
            );
          })}
        </div>
        <div className={css({ height: '1px', background: 'lineStrong' })} />
        {hovered && (
          <div
            className={cx(mono, css({ position: 'absolute', top: 0, zIndex: 2, pointerEvents: 'none', background: 'raised', border: '1px solid', borderColor: 'lineStrong', borderRadius: '6px', padding: '2', fontSize: '11px', color: 'muted', minWidth: '210px' }))}
            style={{ left: `min(calc(${((hover! + 0.5) / calls.length) * 100}% + 12px), calc(100% - 230px))` }}
          >
            <div className={css({ color: 'fg', marginBottom: '1' })}>
              {hovered.callId} · {hovered.purpose} · {hovered.verdict}
            </div>
            <div>read {tokens(hovered.read)} · written {tokens(hovered.written)} · uncached {tokens(hovered.uncached)}</div>
            <div>{usd(hovered.costUsd)}{hovered.lostTokens ? ` · lost ${tokens(hovered.lostTokens)}` : ''}</div>
            {hovered.cause && <div className={css({ color: 'danger', marginTop: '1', whiteSpace: 'normal' })}>{hovered.cause}</div>}
          </div>
        )}
      </div>
    </section>
  );
}

function Causes({ causes }: { causes: CacheReport['causes'] }) {
  const { select } = useSelection();
  const max = Math.max(1, ...causes.map((c) => c.lostTokens));
  return (
    <section>
      <SectionLabel>breaks by cause</SectionLabel>
      {causes.length === 0 ? (
        <p className={css({ color: 'faint', fontSize: '12.5px' })}>No breaks: every call reused what the previous one cached.</p>
      ) : (
        <div className={cx(mono, css({ display: 'flex', flexDirection: 'column', fontSize: '12px' }))}>
          {causes.map((c) => (
            <div key={c.cause} className={css({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 200px 50px 110px', alignItems: 'center', gap: '3', paddingY: '1.5', borderBottom: '1px solid', borderColor: 'line' })}>
              <span className={css({ color: 'fg', fontFamily: 'sans', fontSize: '12.5px' })}>{c.cause}</span>
              <span className={css({ display: 'flex', alignItems: 'center', gap: '2', color: 'muted' })}>
                <span className={css({ height: '6px', background: 'danger', borderRadius: '3px', minWidth: '2px', flexShrink: 0 })} style={{ width: `${(c.lostTokens / max) * 100}px` }} aria-hidden />
                <span className={css({ whiteSpace: 'nowrap' })}>{tokens(c.lostTokens)} lost</span>
              </span>
              <span className={css({ color: 'muted' })}>{c.breaks}×</span>
              <button onClick={() => select({ type: 'call', id: c.callIds[c.callIds.length - 1]! })} className={css({ color: 'muted', background: 'transparent', fontSize: '11px', textAlign: 'right', _hover: { color: 'fg', textDecoration: 'underline' } })}>
                latest {c.callIds[c.callIds.length - 1]}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function Money({ title, rows }: { title: string; rows: Array<{ label: string; calls: number; costUsd: number; note?: string }> }) {
  const max = Math.max(1e-9, ...rows.map((r) => r.costUsd));
  return (
    <section>
      <SectionLabel>{title}</SectionLabel>
      <div className={cx(mono, css({ display: 'flex', flexDirection: 'column', fontSize: '12px' }))}>
        {rows.map((r) => (
          <div key={r.label} className={css({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 120px 70px', alignItems: 'center', gap: '3', paddingY: '1.5', borderBottom: '1px solid', borderColor: 'line', color: 'muted' })}>
            <span className={css({ color: 'fg', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>
              {r.label} <span className={css({ color: 'faint' })}>· {r.calls} calls{r.note ? ` · ${r.note}` : ''}</span>
            </span>
            <span className={css({ height: '6px', background: 'muted', borderRadius: '3px', minWidth: '2px' })} style={{ width: `${(r.costUsd / max) * 100}%` }} aria-hidden />
            <span className={css({ textAlign: 'right' })}>{usd(r.costUsd)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function Hints({ report }: { report: CacheReport }) {
  const hints: string[] = [];
  for (const m of report.uncachedModels) hints.push(`${m.modelId} never reported a cache read or write across ${m.calls} calls: the provider is not caching for it.`);
  if (report.expired.count) {
    hints.push(`The cache expired ${report.expired.count} ${report.expired.count === 1 ? 'time' : 'times'} while idle (longest gap ${duration(report.expired.maxIdleMs)}${report.expired.retentionMs ? ` against ${duration(report.expired.retentionMs)} retention` : ''}).`);
  }
  if (hints.length === 0) return null;
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1.5', padding: '3', border: '1px solid', borderColor: 'line', borderLeft: '2px solid', borderLeftColor: 'warn', borderRadius: '4px', fontSize: '12.5px', color: 'muted' })}>
      {hints.map((h) => (
        <p key={h}>{h}</p>
      ))}
    </div>
  );
}
