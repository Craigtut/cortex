/**
 * Story: the conversation as exchanges, machinery underneath
 * (docs/inspector/product-design.md, "Story"). Collapsed cards answer "what
 * happened"; expanding one draws the handoffs between loops.
 */
import { useParams } from '@tanstack/react-router';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { Exchange } from '../../../src/api/types';
import { Diamond, Warning } from '@phosphor-icons/react';
import { useBlobText, useExchanges } from '../api/client';
import { Chevron, Empty, LiveDot, Prose, ViewIntro, mono } from '../components/common/primitives';
import { ExchangeGantt } from '../components/story/ExchangeGantt';
import { ExchangeSequence } from '../components/story/ExchangeSequence';
import { duration, pct, usd } from '../lib/format';
import { plainText } from '../lib/text';
import { useSelection } from '../state/selection';
import { useUi } from '../state/ui';

export function StoryView() {
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const exchanges = useExchanges(sessionId);
  const { loop } = useSelection();
  const [alertsOnly, setAlertsOnly] = useState(false);
  const [query, setQuery] = useState('');
  const follow = useUi((s) => s.follow);
  const setFollow = useUi((s) => s.setFollow);
  const bottom = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(Date.now());

  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (exchanges.data ?? []).filter(
      (e) =>
        (!alertsOnly || e.stats.alerts > 0) &&
        (loop === null || e.loops.includes(loop)) &&
        (!q || [e.userText, e.replyText, ...e.tools.map((t) => t.name)].some((s) => s?.toLowerCase().includes(q))),
    );
  }, [exchanges.data, alertsOnly, loop, query]);

  const live = list.some((e) => e.inFlight);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [live]);
  useEffect(() => {
    if (follow && live) bottom.current?.scrollIntoView({ block: 'end' });
  }, [follow, live, list.length]);

  if (exchanges.isLoading) return <Empty title="resolving exchanges" />;
  if ((exchanges.data ?? []).length === 0) return <Empty title="no exchanges yet">The story starts when a user message reaches the agent.</Empty>;

  return (
    <>
    <ViewIntro>Each card is one exchange: a user message and everything the agent did to answer it. Open a card for its model calls and tools; click any call or tool to inspect it.</ViewIntro>
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '3', padding: '4', maxWidth: '1100px' })}>
      <div className={cx(mono, css({ display: 'flex', alignItems: 'center', gap: '4', fontSize: '12px', color: 'muted' }))}>
        <span>
          {list.length} exchanges{list.length !== exchanges.data!.length ? ` of ${exchanges.data!.length}` : ''}
        </span>
        <label className={css({ display: 'inline-flex', gap: '1.5', alignItems: 'center', cursor: 'pointer' })}>
          <input type="checkbox" checked={alertsOnly} onChange={(e) => setAlertsOnly(e.target.checked)} />
          with alerts
        </label>
        <label className={css({ display: 'inline-flex', gap: '1.5', alignItems: 'center', cursor: 'pointer' })}>
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          follow
        </label>
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="filter text or tool"
          aria-label="Filter exchanges by text or tool"
          className={css({ marginLeft: 'auto', width: '220px', fontFamily: 'mono', fontSize: '12px', background: 'panel', border: '1px solid', borderColor: 'line', borderRadius: '4px', paddingX: '2', paddingY: '1', color: 'fg', _placeholder: { color: 'faint' }, _focusVisible: { borderColor: 'acid', outlineOffset: '0' } })}
        />
      </div>
      <AnimatePresence initial={false}>
        {list.map((e) => (
          <motion.div key={e.id} layout="position" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }}>
            <ExchangeCard exchange={e} now={now} />
          </motion.div>
        ))}
      </AnimatePresence>
      <div ref={bottom} />
    </div>
    </>
  );
}

function ExchangeCard({ exchange: e, now }: { exchange: Exchange; now: number }) {
  const expanded = useUi((s) => s.expanded[e.id] ?? false);
  const toggle = useUi((s) => s.toggleExpanded);
  const replyBlob = useBlobText(e.replyText ? null : e.replyRef);
  const replyText = e.replyText ?? replyBlob;
  const memory = e.steps.filter((s) => s.kind === 'memory');

  return (
    <article
      className={cx(
        css({ border: '1px solid', borderColor: 'line', borderRadius: '8px', background: 'panel', overflow: 'hidden', transition: 'border-color 120ms' }),
        expanded && css({ borderColor: 'lineStrong' }),
        e.inFlight && css({ borderColor: 'rgba(184,226,62,0.3)' }),
      )}
    >
      <button
        onClick={() => toggle(e.id)}
        aria-expanded={expanded}
        className={css({ display: 'grid', gridTemplateColumns: '40px minmax(0,1fr) 168px', gap: '3', width: '100%', textAlign: 'left', paddingY: '3', paddingX: '4', background: 'transparent', _hover: { background: 'hover' } })}
      >
        <span className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', alignSelf: 'start', fontSize: '11px', color: 'faint', paddingTop: '3px' }))}>
          <Chevron open={expanded} />
          {e.index}
        </span>
        <div className={css({ display: 'flex', flexDirection: 'column', gap: '2', minWidth: 0 })}>
          <div className={css({ display: 'flex', gap: '2.5', alignItems: 'baseline', minWidth: 0 })}>
            <span className={cx(mono, css({ fontSize: '11px', color: 'faint', flexShrink: 0, width: '34px' }))}>you</span>
            <span className={css({ color: 'fg', fontSize: '13.5px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>{e.userText ? plainText(e.userText) : '(no user message)'}</span>
          </div>
          {replyText && !expanded && (
            <div className={css({ display: 'flex', gap: '2.5', alignItems: 'baseline', minWidth: 0 })}>
              <span className={cx(mono, css({ fontSize: '11px', color: 'faint', flexShrink: 0, width: '34px' }))}>agent</span>
              <span className={css({ color: 'muted', fontSize: '13px', overflow: 'hidden' })} style={{ display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2 }}>
                {plainText(replyText)}
              </span>
            </div>
          )}
          <div className={css({ paddingLeft: '44px', paddingTop: '1', maxWidth: '640px' })}>
            <ExchangeGantt exchange={e} now={now} />
          </div>
        </div>
        <div className={cx(mono, css({ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '1', fontSize: '11px', color: 'muted' }))}>
          <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', color: 'fg' })}>
            {e.inFlight && <LiveDot state="running" />}
            {e.inFlight ? `running ${duration(now - e.startedAt)}` : e.completionMissing ? 'no completion recorded' : duration(e.stats.durationMs)}
          </span>
          <span>
            {usd(e.stats.costUsd)} · {e.stats.calls} calls
          </span>
          <span>cache {pct(e.stats.cacheReadShare)}</span>
          <span className={css({ display: 'flex', gap: '1.5', flexWrap: 'wrap', justifyContent: 'flex-end' })}>
            {e.tools.slice(0, 3).map((t) => (
              <span key={t.name} className={css({ color: 'faint' })}>
                {t.name}
                {t.count > 1 ? `×${t.count}` : ''}
              </span>
            ))}
          </span>
          {(memory.length > 0 || e.stats.alerts > 0) && (
            <span className={css({ display: 'flex', gap: '2' })}>
              {memory.length > 0 && (
                <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1', color: 'memory' })}>
                  <Diamond size={11} weight="fill" aria-hidden /> {memory.length} memory
                </span>
              )}
              {e.stats.alerts > 0 && (
                <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1', color: 'warn' })}>
                  <Warning size={11} weight="fill" aria-hidden /> {e.stats.alerts} {e.stats.alerts === 1 ? 'alert' : 'alerts'}
                </span>
              )}
            </span>
          )}
        </div>
      </button>
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2, ease: [0.2, 0, 0, 1] }} className={css({ overflow: 'hidden' })}>
            <div className={css({ borderTop: '1px solid', borderColor: 'line', paddingTop: '3', paddingRight: '4', paddingBottom: '4', paddingLeft: '60px', display: 'flex', flexDirection: 'column', gap: '4' })}>
              {e.userText && e.userText.length > 120 && <Turn who="you" text={e.userText} />}
              <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
                <p className={css({ color: 'muted', fontSize: '12.5px' })}>{e.sentence}</p>
                <ExchangeSequence exchange={e} replyText={replyText} />
              </div>
              {replyText && <Turn who="agent" text={replyText} />}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </article>
  );
}

function Turn({ who, text }: { who: string; text: string }) {
  return (
    <div className={css({ display: 'grid', gridTemplateColumns: '44px minmax(0,1fr)', gap: '2', maxWidth: '760px' })}>
      <span className={cx(mono, css({ fontSize: '11px', color: 'faint', paddingTop: '2px' }))}>{who}</span>
      <Prose text={text} clamp={10} />
    </div>
  );
}
