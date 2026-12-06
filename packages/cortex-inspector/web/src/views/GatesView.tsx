/**
 * Gates: every gate a tool call went through (docs/inspector/product-design.md,
 * "Gates"). The funnel counts tool calls at each stage and filters the
 * decisions below; asks show a person's permission prompts end to end.
 */
import { useParams } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { AskItem, GatesReport } from '../../../src/api/types';
import { useGates } from '../api/client';
import { Empty, SectionLabel, ViewIntro, mono } from '../components/common/primitives';
import { clock, duration } from '../lib/format';
import { isSelected, useSelection } from '../state/selection';

type Filter = 'all' | 'refused' | 'permission' | 'safety' | 'sandbox';
type Decision = GatesReport['decisions'][number];

/** One tool call and every gate it passed, in order. Decisions with no tool call stand alone. */
interface Row {
  key: string;
  ts: number;
  loopPath: string | null;
  toolName: string;
  toolCallId: string | null;
  args: string | null;
  gates: Decision[];
  refused: Decision | null;
  waitMs: number;
}

function toRows(decisions: Decision[]): Row[] {
  const rows: Row[] = [];
  const byTool = new Map<string, Row>();
  for (const d of decisions) {
    let row = d.toolCallId ? byTool.get(d.toolCallId) : undefined;
    if (!row) {
      row = { key: d.toolCallId ?? `seq-${d.seq}`, ts: d.ts, loopPath: d.loopPath, toolName: d.toolName, toolCallId: d.toolCallId, args: d.args, gates: [], refused: null, waitMs: 0 };
      rows.push(row);
      if (d.toolCallId) byTool.set(d.toolCallId, row);
    }
    row.gates.push(d);
    if (d.kind === 'safety' && d.command) row.args = d.command;
    if (d.decision !== 'allow' && !row.refused) row.refused = d;
    row.waitMs = Math.max(row.waitMs, d.waitMs ?? 0);
  }
  return rows;
}

const SHOWN = 300;

export function GatesView() {
  const { sessionId } = useParams({ from: '/s/$sessionId' });
  const gates = useGates(sessionId);
  const { loop } = useSelection();
  const [filter, setFilter] = useState<Filter>('all');
  const rows = useMemo(() => {
    const all = toRows((gates.data?.decisions ?? []).filter((d) => loop === null || d.loopPath === loop));
    if (filter === 'all') return all;
    if (filter === 'refused') return all.filter((r) => r.refused);
    return all.filter((r) => r.gates.some((d) => d.kind === filter && (filter === 'sandbox' || d.decision !== 'allow')));
  }, [gates.data, loop, filter]);
  if (!gates.data) return null;
  const { funnel, asks } = gates.data;
  if (funnel.requested === 0 && gates.data.decisions.length === 0) {
    return <Empty title="no tool calls yet">Tool calls appear here with every permission, Bash safety and sandbox decision made about them.</Empty>;
  }
  return (
    <>
      <ViewIntro>
        Each tool call passes the permission gate (your resolver, the duplex broker, or an automatic rule), then Bash safety layers, then runs, sometimes inside the sandbox. Pick a stage to see its decisions.
      </ViewIntro>
      <div className={css({ padding: '4', display: 'flex', flexDirection: 'column', gap: '8', maxWidth: '1200px' })}>
        <Funnel funnel={funnel} filter={filter} onFilter={setFilter} />
        <section>
          <SectionLabel right={<span className={cx(mono, css({ fontSize: '11px', color: 'muted' }))}>{rows.length} tool calls{rows.length > SHOWN ? `, latest ${SHOWN} shown` : ''}</span>}>
            {filter === 'all' ? 'decisions by tool call' : `decisions · ${FILTER_LABEL[filter]}`}
          </SectionLabel>
          {rows.length === 0 ? <p className={css({ color: 'faint', fontSize: '12.5px' })}>Nothing at this stage.</p> : <Decisions rows={rows.slice(-SHOWN)} />}
        </section>
        {asks.length > 0 && <Asks asks={asks.filter((a) => loop === null || a.loopPath === loop)} />}
      </div>
    </>
  );
}

const FILTER_LABEL: Record<Filter, string> = { all: 'all', refused: 'refused', permission: 'permission denials', safety: 'safety blocks', sandbox: 'sandbox denials' };

function Funnel({ funnel, filter, onFilter }: { funnel: GatesReport['funnel']; filter: Filter; onFilter(f: Filter): void }) {
  const passedPermission = funnel.requested - funnel.permissionDenied;
  const passedSafety = passedPermission - funnel.safetyBlocked;
  const stages: Array<{ label: string; count: number; lost?: { count: number; label: string; filter: Filter } }> = [
    { label: 'requested', count: funnel.requested },
    { label: 'past permissions', count: passedPermission, lost: { count: funnel.permissionDenied, label: 'denied', filter: 'permission' } },
    { label: 'past Bash safety', count: passedSafety, lost: { count: funnel.safetyBlocked, label: 'blocked', filter: 'safety' } },
    { label: funnel.unfinished ? `ran · ${funnel.unfinished} without a result` : 'ran', count: funnel.executed + funnel.unfinished, lost: { count: funnel.sandboxDenied, label: 'sandbox denied', filter: 'sandbox' } },
  ];
  const max = Math.max(1, funnel.requested);
  return (
    <section>
      <SectionLabel
        right={
          filter !== 'all' && (
            <button onClick={() => onFilter('all')} className={cx(mono, css({ fontSize: '11px', color: 'muted', background: 'transparent', _hover: { color: 'fg' } }))}>
              show all decisions
            </button>
          )
        }
      >
        tool calls through the gates
      </SectionLabel>
      <div className={css({ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '3' })}>
        {stages.map((s) => (
          <div key={s.label} className={css({ display: 'flex', flexDirection: 'column', gap: '1.5', minWidth: 0 })}>
            <div className={cx(mono, css({ display: 'flex', alignItems: 'baseline', gap: '2' }))}>
              <span className={css({ fontSize: '18px', color: 'fg' })}>{s.count.toLocaleString()}</span>
              <span className={css({ fontSize: '11px', color: 'faint' })}>{s.label}</span>
            </div>
            <div className={css({ height: '6px', background: 'raised', borderRadius: '3px', overflow: 'hidden' })} aria-hidden>
              <div className={css({ height: '100%', background: 'muted', borderRadius: '3px' })} style={{ width: `${(s.count / max) * 100}%` }} />
            </div>
            {s.lost &&
              (s.lost.count > 0 ? (
                <button
                  onClick={() => onFilter(filter === s.lost!.filter ? 'all' : s.lost!.filter)}
                  aria-pressed={filter === s.lost.filter}
                  className={cx(
                    mono,
                    css({ alignSelf: 'flex-start', fontSize: '11px', color: 'danger', background: 'transparent', borderBottom: '1px solid transparent', _hover: { borderBottomColor: 'danger' } }),
                    filter === s.lost.filter && css({ borderBottomColor: 'danger' }),
                  )}
                >
                  {s.lost.count} {s.lost.label}
                </button>
              ) : (
                <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>none {s.lost.label}</span>
              ))}
          </div>
        ))}
      </div>
    </section>
  );
}

/** Short gate names: the Bash layer that blocked, or the gate that passed it. */
function gateLabel(d: Decision): string {
  if (d.kind === 'safety') return d.decision === 'block' ? (d.by ?? 'safety').replace(/_/g, ' ') : 'safety';
  if (d.kind === 'sandbox') return d.by && d.by !== 'unknown' ? `sandbox ${d.by}` : 'sandbox';
  return d.by === 'hook' ? 'permission' : d.by === 'auto' ? 'auto' : (d.by ?? 'permission');
}

/** Waits under this are automatic rulings, not a person; bars scale to at least this much. */
const HUMAN_WAIT_MS = 1000;

function Decisions({ rows }: { rows: Row[] }) {
  const { selected, select } = useSelection();
  const maxWait = Math.max(HUMAN_WAIT_MS * 10, ...rows.map((r) => r.waitMs));
  const cell = css({ paddingY: '1.5', paddingRight: '3', verticalAlign: 'top' });
  return (
    <div className={css({ overflowX: 'auto' })}>
      <table className={cx(mono, css({ width: '100%', minWidth: '900px', tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: '12px' }))}>
        <colgroup>
          {[72, 96, 80, undefined, 230, 110, 110].map((w, i) => (
            <col key={i} style={w ? { width: `${w}px` } : undefined} />
          ))}
        </colgroup>
        <thead>
          <tr className={css({ color: 'faint', fontSize: '11px', textAlign: 'left' })}>
            {['time', 'loop', 'tool', 'arguments', 'gates', 'outcome', 'wait'].map((h) => (
              <th key={h} className={cx(cell, css({ fontWeight: 'normal', borderBottom: '1px solid', borderColor: 'line' }))}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((d) => {
            const ref = d.toolCallId ? ({ type: 'tool', id: d.toolCallId } as const) : null;
            const refused = d.refused;
            const active = ref !== null && isSelected(selected, ref);
            return (
              <tr
                key={d.key}
                onClick={ref ? () => select(ref) : undefined}
                className={cx(css({ borderBottom: '1px solid', borderColor: 'line', color: 'muted' }), ref && css({ cursor: 'pointer', _hover: { background: 'hover' } }), active && css({ background: 'hover', color: 'fg' }))}
              >
                <td className={cx(cell, css({ color: 'faint', whiteSpace: 'nowrap' }))}>{clock(d.ts)}</td>
                <td className={cx(cell, css({ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }))} title={d.loopPath ?? undefined}>
                  {d.loopPath ?? '·'}
                </td>
                <td className={cx(cell, css({ color: 'fg', whiteSpace: 'nowrap' }))}>{d.toolName}</td>
                <td className={cell} title={d.args ?? undefined}>
                  <span className={css({ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })}>{d.args ?? '·'}</span>
                  {refused?.reason && <span className={css({ display: 'block', color: 'danger', fontFamily: 'sans', fontSize: '12px', marginTop: '0.5' })}>{refused.reason}</span>}
                </td>
                <td className={cx(cell, css({ color: 'faint', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }))} title={d.gates.map(gateLabel).join(' → ')}>
                  {d.gates.map((g, i) => (
                    <span key={`${g.seq}-${g.kind}`} className={cx(g.decision !== 'allow' ? css({ color: 'danger' }) : css({ color: 'muted' }))}>
                      {i > 0 && <span className={css({ color: 'faint' })}> → </span>}
                      {gateLabel(g)}
                    </span>
                  ))}
                </td>
                <td className={cx(cell, css({ whiteSpace: 'nowrap' }), refused && css({ color: 'danger' }))}>
                  {!refused ? 'allowed' : refused.decision === 'block' ? 'blocked' : refused.kind === 'sandbox' ? 'sandbox denied' : 'denied'}
                </td>
                <td className={cx(cell, css({ whiteSpace: 'nowrap' }))}>
                  {d.waitMs >= HUMAN_WAIT_MS ? (
                    <span className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5' })}>
                      <span className={css({ display: 'inline-block', height: '4px', background: 'warn', borderRadius: '2px', minWidth: '2px' })} style={{ width: `${Math.max(2, (d.waitMs / maxWait) * 50)}px` }} aria-hidden />
                      {duration(d.waitMs)}
                    </span>
                  ) : d.waitMs > 0 ? (
                    <span className={css({ color: 'faint' })}>{duration(d.waitMs)}</span>
                  ) : (
                    <span className={css({ color: 'faint' })}>·</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** An ask a person saw: voiced, slow, refused, or still open. The rest were answered by a rule. */
function waitedForAPerson(a: AskItem): boolean {
  return a.voicedAt !== null || a.settledAt === null || a.settledAt - a.openedAt >= HUMAN_WAIT_MS || a.decision === 'deny';
}

function Asks({ asks }: { asks: AskItem[] }) {
  const [all, setAll] = useState(false);
  const human = asks.filter(waitedForAPerson);
  const shown = all ? asks : human;
  const automatic = asks.length - human.length;
  return (
    <section>
      <SectionLabel
        right={
          <span className={cx(mono, css({ fontSize: '11px', color: 'muted', display: 'inline-flex', gap: '3' }))}>
            {asks.length} asks · {automatic} answered within {duration(HUMAN_WAIT_MS)}
            {automatic > 0 && (
              <button onClick={() => setAll((v) => !v)} className={css({ color: 'muted', background: 'transparent', _hover: { color: 'fg', textDecoration: 'underline' } })}>
                {all ? 'only asks that waited' : 'show all'}
              </button>
            )}
          </span>
        }
      >
        permission asks
      </SectionLabel>
      {shown.length === 0 && <p className={css({ color: 'faint', fontSize: '12.5px' })}>No ask waited for a person: every one was answered by a rule within {duration(HUMAN_WAIT_MS)}.</p>}
      <div className={cx(mono, css({ display: 'flex', flexDirection: 'column', fontSize: '12px' }))}>
        {shown.slice(-SHOWN).map((a) => {
          const end = a.settledAt ?? null;
          return (
            <div key={a.askId} className={css({ display: 'grid', gridTemplateColumns: '80px 160px 1fr 90px', gap: '3', paddingY: '1.5', borderBottom: '1px solid', borderColor: 'line', color: 'muted' })}>
              <span className={css({ color: 'faint' })}>{clock(a.openedAt)}</span>
              <span className={css({ color: 'fg', overflow: 'hidden', textOverflow: 'ellipsis' })}>{a.kind}</span>
              <span>
                opened
                {a.voicedAt !== null && ` · voiced +${duration(a.voicedAt - a.openedAt)}`}
                {end !== null ? ` · settled +${duration(end - a.openedAt)}` : ' · waiting'}
              </span>
              <span className={cx(a.decision === 'deny' && css({ color: 'danger' }), a.decision === null && css({ color: 'warn' }))}>{a.decision === 'allow' ? 'allowed' : a.decision === 'deny' ? 'denied' : end ? 'no ruling' : 'open'}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
