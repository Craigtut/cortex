/**
 * The reported-state half of the loop panel: budget, context slots and tools,
 * skills, MCP servers, sub-agents, delivery queues, and the agent's
 * resolution notes. The app reports these at attach and on request, so the
 * section says how old they are and offers a refresh while attached.
 */
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import { api, useSession, useStateSnapshots } from '../../api/client';
import { clock, tokens, usd } from '../../lib/format';
import { loopState, queuesNeedAttention } from '../../lib/loop-state';
import { useSelection } from '../../state/selection';
import { Chip, Disclosure, EntityLink, SectionLabel, mono } from '../common/primitives';
import { BlobText } from './content';

const quiet = cx(mono, css({ fontSize: '11px', color: 'faint' }));

export function LoopState({ sessionId, loopPath, agentId }: { sessionId: string; loopPath: string; agentId: string | null }) {
  const snapshots = useStateSnapshots(sessionId);
  const session = useSession(sessionId);
  const { select } = useSelection();
  const [refreshing, setRefreshing] = useState<'idle' | 'busy' | 'failed'>('idle');
  const s = loopState(snapshots.data ?? [], loopPath, agentId);
  const attached = session.data?.session.state === 'attached';
  const refresh = async () => {
    setRefreshing('busy');
    const result = await api.refreshState(sessionId).catch(() => ({ ok: false }));
    setRefreshing(result.ok ? 'idle' : 'failed');
  };
  const nothing = !s.budget && !s.context && !s.skills && !s.mcp && !s.subagents && !s.queues && !s.resolution;

  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '3' })}>
      <SectionLabel
        right={
          <span className={css({ display: 'inline-flex', gap: '2', alignItems: 'center' })}>
            <span className={quiet}>{s.asOf ? `as of ${clock(s.asOf)}` : ''}</span>
            {attached && (
              <button onClick={() => void refresh()} disabled={refreshing === 'busy'} className={cx(mono, css({ fontSize: '11px', color: refreshing === 'failed' ? 'warn' : 'muted', background: 'transparent', _hover: { color: 'fg' }, _disabled: { opacity: 0.5 } }))}>
                {refreshing === 'busy' ? 'asking' : refreshing === 'failed' ? 'refresh failed · retry' : 'refresh'}
              </button>
            )}
          </span>
        }
      >
        reported state
      </SectionLabel>
      {nothing && <span className={quiet}>{attached ? 'nothing reported yet · refresh asks the app' : 'the app reported no state for this loop'}</span>}

      {s.resolution && s.resolution.length > 0 && (
        <Disclosure summary={<span className={css({ fontSize: '12.5px' })}>resolution notes</span>} count={s.resolution.length} defaultOpen={s.resolution.some((n) => n.severity === 'degraded')}>
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
            {s.resolution.map((n) => (
              <div key={n.code} className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', fontSize: '12px' })}>
                <span className={mono} style={{ color: n.severity === 'degraded' ? 'var(--colors-warn)' : 'var(--colors-muted)' }}>
                  {n.code} · {n.severity}
                </span>
                <span className={css({ color: 'fg' })}>{n.summary}</span>
                {n.remedy && <span className={css({ color: 'muted' })}>{n.remedy}</span>}
              </div>
            ))}
          </div>
        </Disclosure>
      )}

      {s.budget && (
        <div className={cx(mono, css({ display: 'flex', gap: '2', alignItems: 'baseline', flexWrap: 'wrap', fontSize: '12px' }))}>
          <span className={css({ color: 'faint', fontSize: '11px', width: '72px' })}>budget</span>
          <span>
            {s.budget.turns}
            {s.budget.maxTurns !== null ? ` / ${s.budget.maxTurns}` : ''} turns
          </span>
          <span className={css({ color: 'faint' })}>·</span>
          <span>
            {usd(s.budget.costUsd)}
            {s.budget.maxCostUsd !== null ? ` / ${usd(s.budget.maxCostUsd)}` : ' · no cap'}
          </span>
          {s.budget.breached && <Chip tone="danger">breached</Chip>}
        </div>
      )}

      {s.context && (
        <Disclosure summary={<span className={css({ fontSize: '12.5px' })}>slots and tools</span>} count={[`${s.context.slots.length} slots`, s.context.toolNames && `${s.context.toolNames.length} tools`, s.context.messages !== null && `${s.context.messages} messages`, s.context.tokens !== null && `${tokens(s.context.tokens)} tokens`, s.context.thinkingLevel && `thinking ${s.context.thinkingLevel}`].filter(Boolean).join(' · ')}>
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '2' })}>
            {s.context.slots.map((slot) => (
              <Disclosure key={slot.name} dense summary={<span className={cx(mono, css({ fontSize: '12px', color: 'part.slot' }))}>{slot.name}</span>}>
                <BlobText blobRef={slot.content} clamp={10} empty="empty slot" />
              </Disclosure>
            ))}
            {s.context.ephemeral && (
              <Disclosure dense summary={<span className={cx(mono, css({ fontSize: '12px', color: 'muted' }))}>ephemeral tail</span>}>
                <BlobText blobRef={s.context.ephemeral} clamp={10} />
              </Disclosure>
            )}
            {s.context.toolNames && s.context.toolNames.length > 0 && (
              <div className={css({ display: 'flex', gap: '1.5', flexWrap: 'wrap', paddingTop: '1' })}>
                {s.context.toolNames.map((t) => (
                  <span key={t} className={cx(mono, css({ fontSize: '11px', color: 'part.tools' }))}>
                    {t}
                  </span>
                ))}
              </div>
            )}
          </div>
        </Disclosure>
      )}

      {s.skills && s.skills.length > 0 && (
        <Disclosure summary={<span className={css({ fontSize: '12.5px' })}>skills</span>} count={s.skills.length}>
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
            {s.skills.map((k) => (
              <div key={k.name} className={css({ display: 'grid', gridTemplateColumns: 'minmax(0, 160px) minmax(0, 1fr)', gap: '2', fontSize: '12px' })}>
                <span className={cx(mono, css({ color: k.modelInvocable ? 'fg' : 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }))} title={k.modelInvocable ? undefined : 'not model-invocable'}>
                  {k.name}
                </span>
                <span className={css({ color: 'muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })} title={k.description}>
                  {k.source ? `${k.source} · ` : ''}
                  {k.description}
                </span>
              </div>
            ))}
          </div>
        </Disclosure>
      )}

      {s.mcp && s.mcp.length > 0 && (
        <Disclosure summary={<span className={css({ fontSize: '12.5px' })}>MCP servers</span>} count={`${s.mcp.filter((m) => m.connected).length} of ${s.mcp.length} connected`} defaultOpen={s.mcp.some((m) => !m.connected)}>
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '1.5' })}>
            {s.mcp.map((m) => (
              <div key={m.serverName} className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', fontSize: '12px' })}>
                <span className={mono}>
                  <span style={{ color: m.connected ? 'var(--colors-live)' : 'var(--colors-danger)' }}>●</span> {m.serverName}
                  <span className={css({ color: 'faint' })}>
                    {' '}
                    · {m.connected ? 'connected' : 'disconnected'}
                    {m.reconnectAttempts ? ` · ${m.reconnectAttempts} reconnect attempts` : ''} · {m.tools.length} tools
                  </span>
                </span>
                {m.tools.length > 0 && <span className={cx(mono, css({ fontSize: '11px', color: 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }))}>{m.tools.join(' · ')}</span>}
              </div>
            ))}
          </div>
        </Disclosure>
      )}

      {s.subagents && (s.subagents.active.length > 0 || s.subagents.recent.length > 0) && (
        <Disclosure summary={<span className={css({ fontSize: '12.5px' })}>sub-agents</span>} count={`${s.subagents.active.length} active · ${s.subagents.recent.length} ended`} defaultOpen={s.subagents.active.length > 0}>
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '1.5' })}>
            {s.subagents.active.map((a) => (
              <div key={a.taskId} className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', fontSize: '12px' })}>
                <span className={css({ display: 'flex', gap: '2', alignItems: 'baseline' })}>
                  <EntityLink onClick={() => select({ type: 'loop', id: a.loopPath })}>{a.taskId.slice(0, 8)}</EntityLink>
                  <span className={quiet}>
                    {a.status}
                    {a.background ? ' · background' : ''}
                    {a.turnsUsed !== null ? ` · ${a.turnsUsed} turns` : ''}
                    {a.costUsd !== null ? ` · ${usd(a.costUsd)}` : ''}
                    {a.lastToolName ? ` · last ${a.lastToolName}` : ''}
                  </span>
                </span>
                {a.instructions && <BlobText blobRef={a.instructions} clamp={3} />}
              </div>
            ))}
            {s.subagents.recent.map((r) => (
              <span key={`${r.taskId}-${r.endedAt ?? ''}`} className={css({ display: 'flex', gap: '2', alignItems: 'baseline', fontSize: '12px' })}>
                <EntityLink onClick={() => select({ type: 'loop', id: r.loopPath })} {...(r.error ? { tone: 'danger' as const } : {})}>
                  {r.taskId.slice(0, 8)}
                </EntityLink>
                <span className={quiet}>
                  {r.status}
                  {r.endedAt ? ` · ended ${clock(r.endedAt)}` : ''}
                  {r.error ? ` · ${r.error}` : ''}
                </span>
              </span>
            ))}
          </div>
        </Disclosure>
      )}

      {s.queues && (
        <Disclosure
          summary={<span className={css({ fontSize: '12.5px' })}>delivery queues</span>}
          count={`${s.queues.parked} parked · ${s.queues.silent} silent · ${s.queues.background.length} background${s.queues.piNext !== null ? ` · ${s.queues.piNext} queued in pi` : ''}${s.queues.deadLetters.length ? ` · ${s.queues.deadLetters.length} dead-lettered` : ''}`}
          defaultOpen={queuesNeedAttention(s.queues)}
          {...(s.queues.deadLetters.length ? { right: <Chip tone="danger">dead letters</Chip> } : {})}
        >
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '1.5', fontSize: '12px' })}>
            {s.queues.background.map((b) => (
              <span key={b.taskId} className={quiet}>
                waiting to deliver · {b.kind} {b.taskId.slice(0, 8)}
              </span>
            ))}
            {s.queues.deadLetters.map((d) => (
              <div key={`${d.taskId}-${d.at ?? ''}`} className={css({ display: 'flex', flexDirection: 'column', gap: '0.5' })}>
                <span className={mono} style={{ color: 'var(--colors-danger)' }}>
                  {d.kind} {d.taskId.slice(0, 8)} · gave up after {d.attempts} attempts{d.at ? ` · ${clock(d.at)}` : ''}
                </span>
                <span className={css({ color: 'muted' })}>{d.lastError}</span>
              </div>
            ))}
            {!queuesNeedAttention(s.queues) && <span className={quiet}>nothing waiting</span>}
          </div>
        </Disclosure>
      )}
    </div>
  );
}
