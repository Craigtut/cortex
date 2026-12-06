/**
 * The Context tab: the request as Cortex composes it, top to bottom. Zones in
 * prompt order (system head, slots, observations, history, ephemeral tail,
 * current turn), each part a row that opens to its messages, the tool
 * declarations listed one by one, and the cache breakpoints drawn where the
 * fixed and stable prefixes end.
 */
import { useMemo } from 'react';
import { css, cx } from 'styled-system/css';
import type { CallDetail, CallPart, MessageRow } from '../../../../src/api/types';
import { useBlob } from '../../api/client';
import { tokens } from '../../lib/format';
import { ZONES, type ZoneId } from '../../theme/parts';
import { Chip, Disclosure, mono } from '../common/primitives';
import { JsonTree } from './content';
import { MessageList, PartTag } from './MessageRows';

interface ToolDecl {
  name?: string;
  description?: string;
  parameters?: unknown;
}

const STABILITY: Record<ZoneId, { label: string; tone: 'fixed' | 'stable' | 'volatile' }> = {
  head: { label: 'fixed', tone: 'fixed' },
  slots: { label: 'fixed', tone: 'fixed' },
  observations: { label: 'stable', tone: 'stable' },
  history: { label: 'stable', tone: 'stable' },
  tail: { label: 'rebuilt each turn', tone: 'volatile' },
  turn: { label: 'grows this turn', tone: 'volatile' },
};

export function PromptMap({ call, openPart }: { call: CallDetail; openPart: number | null }) {
  const total = Math.max(call.totalTokens, 1);
  const zones = useMemo(
    () =>
      ZONES.map((zone) => {
        const parts = call.callParts.map((part, index) => ({ part, index })).filter(({ part }) => zone.kinds.includes(part.kind));
        return { zone, parts, tokens: parts.reduce((n, p) => n + p.part.tokens, 0) };
      }),
    [call],
  );
  const bp = call.breakpoints;

  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1' })}>
      <p className={css({ color: 'muted', fontSize: '12.5px', marginBottom: '2', maxWidth: '62ch' })}>
        The request in the order Cortex sends it. Prompt caches read from the top down, so the fixed and stable zones are reused turn after turn; the ephemeral tail and the current turn are rebuilt every time.
      </p>
      {zones.map(({ zone, parts, tokens: zoneTokens }) => (
        <div key={zone.id}>
          <section className={css({ paddingY: '2' })}>
            <header className={css({ display: 'flex', alignItems: 'baseline', gap: '2', marginBottom: '1' })}>
              <h3 className={cx(mono, css({ fontSize: '11px', color: 'fg', textTransform: 'uppercase', letterSpacing: '0.06em' }))}>{zone.label}</h3>
              <span className={css({ fontSize: '12px', color: 'faint', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>{zone.description}</span>
              <span className={cx(mono, css({ fontSize: '11px', color: STABILITY[zone.id].tone === 'volatile' ? 'warn' : 'faint' }))}>{STABILITY[zone.id].label}</span>
              <span className={cx(mono, css({ fontSize: '11px', color: 'muted', width: '52px', textAlign: 'right' }))}>{zoneTokens ? `~${tokens(zoneTokens)}` : ''}</span>
            </header>
            {parts.length === 0 ? (
              <p className={cx(mono, css({ fontSize: '11px', color: 'faint', paddingLeft: '5' }))}>none in this request</p>
            ) : (
              parts.map(({ part, index }) => (
                <PartRow key={`${index}-${openPart === index}`} call={call} part={part} index={index} total={total} open={openPart === index} />
              ))
            )}
          </section>
          {bp && zone.id === 'slots' && <Breakpoint label="fixed prefix ends" at={bp.slotEnd} detail="above: identical every turn" />}
          {bp && zone.id === 'history' && <Breakpoint label="stable prefix ends" at={bp.boundary} detail="below: rebuilt every turn, not expected to hit" strong />}
        </div>
      ))}
    </div>
  );
}

function Breakpoint({ label, at, detail, strong }: { label: string; at: number; detail: string; strong?: boolean }) {
  return (
    <div className={css({ display: 'flex', alignItems: 'center', gap: '2', paddingY: '1', minWidth: 0 })} title={`cache breakpoint · ${detail}`}>
      <span className={css({ flex: '0 0 12px', borderTop: '1px dashed' })} style={{ borderColor: strong ? 'var(--colors-live)' : 'var(--colors-line-strong)' }} />
      <span className={cx(mono, css({ fontSize: '11px', whiteSpace: 'nowrap' }))} style={{ color: strong ? 'var(--colors-live)' : 'var(--colors-muted)' }}>
        {label} · message {at}
      </span>
      <span className={css({ flex: 1, borderTop: '1px dashed' })} style={{ borderColor: strong ? 'var(--colors-live)' : 'var(--colors-line-strong)' }} />
      <span className={css({ fontSize: '11.5px', color: 'faint', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 })}>{detail}</span>
    </div>
  );
}

function PartRow({ call, part, index, total, open }: { call: CallDetail; part: CallPart; index: number; total: number; open: boolean }) {
  const rows = call.messages.filter((m) => m.partIndex === index);
  const fresh = rows.filter((r) => r.isNew).length;
  const isTools = part.kind === 'tools';
  const right = (
    <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '2', flexShrink: 0 })}>
      <span className={css({ width: '64px', height: '4px', background: 'rgba(242,235,214,0.06)', borderRadius: '2px', overflow: 'hidden' })}>
        <span className={css({ display: 'block', height: '100%', background: 'muted' })} style={{ width: `${Math.max(2, (part.tokens / total) * 100)}%` }} />
      </span>
      <span className={cx(mono, css({ fontSize: '11px', color: 'muted', width: '52px', textAlign: 'right' }))}>~{tokens(part.tokens)}</span>
    </span>
  );
  return (
    <Disclosure
      defaultOpen={open}
      summary={
        <>
          <PartTag part={part} />
          {part.changed && <Chip tone="warn">changed since previous call</Chip>}
          {fresh > 0 && fresh < rows.length && <Chip>{fresh} new</Chip>}
        </>
      }
      count={isTools ? <ToolCount call={call} /> : `${rows.length} ${rows.length === 1 ? 'message' : 'messages'}`}
      right={right}
    >
      {isTools ? <ToolList call={call} /> : <MessageList rows={rows} parts={call.callParts} />}
    </Disclosure>
  );
}

/** Tool declarations ride on system messages as `toolsAdded`. */
function useToolDecls(call: CallDetail): { decls: ToolDecl[]; loading: boolean } {
  const systemRows: MessageRow[] = call.messages.filter((m) => m.role === 'system');
  // Hooks need a fixed count; Cortex sends at most a couple of system messages.
  const a = useBlob<{ toolsAdded?: ToolDecl[] }>(systemRows[0]?.ref ?? null);
  const b = useBlob<{ toolsAdded?: ToolDecl[] }>(systemRows[1]?.ref ?? null);
  const c = useBlob<{ toolsAdded?: ToolDecl[] }>(systemRows[2]?.ref ?? null);
  const decls = [a.data, b.data, c.data].flatMap((m) => m?.toolsAdded ?? []);
  return { decls, loading: a.isLoading || b.isLoading || c.isLoading };
}

function ToolCount({ call }: { call: CallDetail }) {
  const { decls, loading } = useToolDecls(call);
  return <>{loading ? 'tools' : `${decls.length} ${decls.length === 1 ? 'tool' : 'tools'}`}</>;
}

function ToolList({ call }: { call: CallDetail }) {
  const { decls, loading } = useToolDecls(call);
  if (loading) return <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>loading</span>;
  if (decls.length === 0) return <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>no tool declarations recorded on the system messages</span>;
  const sized = decls.map((d) => ({ d, size: Math.round(JSON.stringify(d).length / 4) })).sort((x, y) => y.size - x.size);
  const max = Math.max(...sized.map((s) => s.size), 1);
  return (
    <div className={css({ display: 'flex', flexDirection: 'column' })}>
      <p className={css({ fontSize: '12px', color: 'faint', marginBottom: '1' })}>Largest first. Sizes are estimates from the declaration JSON (name, description and schema).</p>
      {sized.map(({ d, size }) => (
        <Disclosure
          key={d.name}
          dense
          summary={
            <>
              <span className={cx(mono, css({ fontSize: '12px', color: 'fg' }))}>{d.name}</span>
              <span className={css({ fontSize: '12px', color: 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 })}>{(d.description ?? '').split('\n')[0]}</span>
            </>
          }
          right={
            <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '2', flexShrink: 0 })}>
              <span className={css({ height: '4px', borderRadius: '1px', background: 'part.tools' })} style={{ width: `${Math.max(3, (size / max) * 64)}px` }} />
              <span className={cx(mono, css({ fontSize: '11px', color: 'muted', width: '44px', textAlign: 'right' }))}>~{tokens(size)}</span>
            </span>
          }
        >
          <div className={css({ display: 'flex', flexDirection: 'column', gap: '2', paddingBottom: '2' })}>
            {d.description && <p className={css({ whiteSpace: 'pre-wrap', fontSize: '12px', color: 'muted', lineHeight: '1.5' })}>{d.description}</p>}
            <JsonTree value={d.parameters} depth={2} name="parameters" />
          </div>
        </Disclosure>
      ))}
    </div>
  );
}
