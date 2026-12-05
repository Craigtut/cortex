/**
 * Exchanges the one-time `#token=` from the hub's terminal link for a session
 * cookie, then renders the app. Without a valid session, explains how to get one.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { css } from 'styled-system/css';
import { api } from '../../api/client';

export function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<'checking' | 'ok' | 'denied'>('checking');
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const run = async () => {
      const token = new URLSearchParams(location.hash.slice(1)).get('token');
      if (token) {
        history.replaceState(null, '', location.pathname + location.search);
        try {
          await api.login(token);
        } catch (err) {
          setMessage(err instanceof Error ? err.message : String(err));
        }
      }
      const who = await api.whoami().catch(() => ({ authenticated: false }));
      setState(who.authenticated ? 'ok' : 'denied');
    };
    void run();
  }, []);

  if (state === 'ok') return <>{children}</>;
  return (
    <div className={css({ height: '100%', display: 'grid', placeItems: 'center' })}>
      <div className={css({ display: 'flex', flexDirection: 'column', gap: '3', maxWidth: '440px', fontFamily: 'mono', fontSize: '12.5px', color: 'muted' })}>
        <span className={css({ color: 'fg', fontSize: '15px' })}>cortex inspector</span>
        {state === 'checking' ? (
          <span>resolving</span>
        ) : (
          <>
            <span>This page needs the link the hub printed when it started. Links work once.</span>
            <span className={css({ color: 'faint' })}>Restart `cortex-inspector` or use the latest `ui ·` line in its output.</span>
            {message && <span className={css({ color: 'danger' })}>{message}</span>}
          </>
        )}
      </div>
    </div>
  );
}
