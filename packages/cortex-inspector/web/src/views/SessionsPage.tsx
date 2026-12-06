/** The landing page: every session the hub knows, live first. */
import { Link } from '@tanstack/react-router';
import { css } from 'styled-system/css';
import { refusalFix } from '../../../src/apps/refusals';
import { useLiveFeed, useRefused, useSessions } from '../api/client';
import { Empty, LiveDot, mono } from '../components/common/primitives';
import { clock, usd } from '../lib/format';

export function SessionsPage() {
  useLiveFeed();
  const sessions = useSessions();
  const refused = useRefused();
  const list = [...(sessions.data ?? [])].sort((a, b) => rank(a.state) - rank(b.state) || b.startedAt - a.startedAt);
  return (
    <div className={css({ maxWidth: '880px', margin: '0 auto', paddingY: '10', paddingX: '6' })}>
      <div className={css({ display: 'flex', alignItems: 'baseline', gap: '3', marginBottom: '6' })}>
        <span className={css({ fontFamily: 'mono', fontSize: '18px' })}>cortex</span>
        <span className={css({ fontFamily: 'mono', color: 'faint' })}>// inspector</span>
      </div>
      {(refused.data ?? []).map((r) => (
        <div key={`${r.version}:${r.pid ?? 'handshake'}:${r.firstAt}`} role="alert" className={css({ display: 'flex', flexDirection: 'column', gap: '1', marginBottom: '4', paddingY: '3', paddingX: '4', border: '1px solid', borderColor: 'rgba(229,172,81,0.45)', borderRadius: '8px', background: 'rgba(229,172,81,0.06)' })}>
          <span className={css({ color: 'warn', fontSize: '13px' })}>{r.connected ? "An app is connected but can't be inspected: its inspector protocol doesn't match this hub." : "An app can't connect: its inspector protocol doesn't match this hub."}</span>
          <span className={css({ color: 'fg', fontSize: '13px' })}>{refusalFix(r)}</span>
          <span className={`${mono} ${css({ color: 'faint', fontSize: '11px' })}`}>
            {r.connected ? `held since ${clock(r.firstAt)} · clears when the app exits` : `${r.attempts} attempt${r.attempts === 1 ? '' : 's'} since ${clock(r.firstAt)} · last ${clock(r.lastAt)} · clears once it stops retrying`}
          </span>
        </div>
      ))}
      {sessions.isLoading ? (
        <Empty title="loading sessions" />
      ) : list.length === 0 ? (
        <Empty title="no sessions yet">Start a Cortex process on this machine. It dials the hub on its own; attach it from here once it appears. Recordings import with <code>cortex-inspector import &lt;dir&gt;</code>.</Empty>
      ) : (
        <div className={css({ display: 'flex', flexDirection: 'column', border: '1px solid', borderColor: 'line', borderRadius: '8px', overflow: 'hidden' })}>
          <div className={css({ display: 'grid', gridTemplateColumns: COLUMNS, gap: '4', paddingY: '2', paddingX: '4', borderBottom: '1px solid', borderColor: 'line', background: 'panel', fontFamily: 'mono', fontSize: '11px', color: 'faint' })}>
            <span />
            <span>app</span>
            <span>state</span>
            <span>activity</span>
            <span>started</span>
          </div>
          {list.map((s) => (
            <Link
              key={s.id}
              to="/s/$sessionId"
              params={{ sessionId: s.id }}
              className={css({ display: 'grid', gridTemplateColumns: COLUMNS, alignItems: 'center', gap: '4', paddingY: '3', paddingX: '4', borderBottom: '1px solid', borderColor: 'line', _hover: { background: 'raised' }, _last: { borderBottom: 'none' } })}
            >
              <LiveDot state={s.state} />
              <span>
                <span className={css({ color: 'fg' })}>{s.appName}</span>
                <span className={`${mono} ${css({ color: 'faint', marginLeft: '2', fontSize: '11.5px' })}`}>pid {s.pid} · {s.source}</span>
              </span>
              <span className={`${mono} ${css({ color: 'muted', fontSize: '12px' })}`}>{s.state}</span>
              <span className={`${mono} ${css({ color: 'muted', fontSize: '12px' })}`}>{s.calls} calls · {usd(s.costUsd)}</span>
              <span className={`${mono} ${css({ color: 'faint', fontSize: '12px' })}`}>{new Date(s.startedAt).toLocaleDateString()} {clock(s.startedAt)}</span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

const COLUMNS = '16px minmax(0,1fr) 90px 150px 170px';

function rank(state: string): number {
  return state === 'attached' ? 0 : state === 'connected' ? 1 : 2;
}
