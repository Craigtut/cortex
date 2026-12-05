/**
 * Context: the context river per loop at full size (docs/inspector/product-design.md,
 * "Context"). Compare and handoff trail follow after review.
 */
import { useParams } from '@tanstack/react-router';
import { css, cx } from 'styled-system/css';
import { useCalls, useMemoryEvents, useSession } from '../api/client';
import { Empty, SectionLabel, mono } from '../components/common/primitives';
import { ContextRiver } from '../components/viz/ContextRiver';
import { PART_ORDER, PARTS, partFill } from '../theme/parts';
import { tokens, pct } from '../lib/format';
import { useSelection } from '../state/selection';

export function ContextView() {
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const session = useSession(sessionId);
  const calls = useCalls(sessionId);
  const events = useMemoryEvents(sessionId);
  const { selected, select, loop } = useSelection();
  const loops = (session.data?.loops ?? []).filter((l) => l.calls > 0 && (loop === null || l.loopPath === loop));
  if (loops.length === 0) return <Empty title="no agentic calls yet" />;
  return (
    <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '8', maxWidth: '1200px' })}>
      <Legend />
      {loops.map((l) => {
        const loopCalls = (calls.data ?? []).filter((c) => c.loopPath === l.loopPath);
        const turns = loopCalls.filter((c) => c.purpose === 'turn').length;
        return (
          <section key={l.loopPath}>
            <SectionLabel right={<span className={cx(mono, css({ fontSize: '10.5px', color: 'faint' }))}>{turns} turn calls · window {tokens(l.contextWindow)} · latest {tokens(l.lastContextTokens)} · cache {pct(l.cacheReadShare)}</span>}>
              {l.label}
            </SectionLabel>
            <ContextRiver
              height={l.depth > 0 ? 120 : 200}
              calls={loopCalls}
              memoryEvents={(events.data ?? []).filter((e) => e.loopPath === l.loopPath)}
              capacity={l.contextWindow}
              activationAt={l.contextWindow && l.memory ? l.contextWindow * l.memory.thresholds.activation : null}
              selectedCallId={selected?.type === 'call' ? selected.id : null}
              onSelect={(callId) => select({ type: 'call', id: callId })}
            />
          </section>
        );
      })}
    </div>
  );
}

function Legend() {
  return (
    <div className={cx(mono, css({ display: 'flex', flexWrap: 'wrap', rowGap: '2', columnGap: '4', fontSize: '11px', color: 'muted' }))}>
      {PART_ORDER.filter((k) => k !== 'volatile_injection').map((k) => (
        <span key={k} className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })} title={PARTS[k].description}>
          <span className={css({ width: '9px', height: '9px', borderRadius: '2px' })} style={{ background: partFill(k) }} />
          {PARTS[k].label}
        </span>
      ))}
      <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', color: 'live' })}>
        <span className={css({ width: '14px', height: '2px', background: 'live' })} />
        read from cache
      </span>
      <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', color: 'memory' })}>
        <span className={css({ width: '14px', borderTop: '1px dashed', borderColor: 'memory' })} />
        memory activation
      </span>
      <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
        <span className={css({ width: '5px', height: '5px', transform: 'rotate(45deg)', border: '1px solid', borderColor: 'memory' })} />
        swap
      </span>
      <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
        <span className={css({ width: '5px', height: '5px', transform: 'rotate(45deg)', background: 'danger' })} />
        cache break
      </span>
    </div>
  );
}
