/**
 * Design-system primitives: readouts, chips, tabs, section headers, empty
 * states. Mono for mechanism, sans for prose (docs/brand-vision.md).
 */
import type { ReactNode } from 'react';
import { css, cx } from 'styled-system/css';

export const mono = css({ fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' });

/** A labeled value in readout style: `label · value`. */
export function Readout({ label, value, tone, title }: { label: string; value: ReactNode; tone?: 'live' | 'warn' | 'danger' | 'muted'; title?: string }) {
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', minWidth: 0 })} title={title}>
      <span className={css({ fontFamily: 'mono', fontSize: '10px', color: 'faint', textTransform: 'lowercase', letterSpacing: '0.02em' })}>{label}</span>
      <span
        className={cx(
          mono,
          css({ fontSize: '13px', color: 'fg', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
          tone === 'live' && css({ color: 'live' }),
          tone === 'warn' && css({ color: 'warn' }),
          tone === 'danger' && css({ color: 'danger' }),
          tone === 'muted' && css({ color: 'muted' }),
        )}
      >
        {value}
      </span>
    </div>
  );
}

export function Chip({ children, tone, onClick, title }: { children: ReactNode; tone?: 'memory' | 'warn' | 'danger' | 'live' | undefined; onClick?: () => void; title?: string }) {
  const Tag = onClick ? 'button' : 'span';
  return (
    <Tag
      onClick={onClick}
      title={title}
      className={cx(
        mono,
        css({
          display: 'inline-flex',
          alignItems: 'center',
          gap: '1',
          fontSize: '11px',
          lineHeight: '18px',
          paddingX: '1.5',
          borderRadius: '4px',
          border: '1px solid',
          borderColor: 'line',
          color: 'muted',
          background: 'transparent',
          whiteSpace: 'nowrap',
          _hover: onClick ? { borderColor: 'lineStrong', color: 'fg' } : {},
        }),
        tone === 'memory' && css({ color: 'memory', borderColor: 'rgba(152,135,239,0.35)' }),
        tone === 'warn' && css({ color: 'warn', borderColor: 'rgba(229,172,81,0.35)' }),
        tone === 'danger' && css({ color: 'danger', borderColor: 'rgba(216,85,63,0.4)' }),
        tone === 'live' && css({ color: 'live', borderColor: 'rgba(184,226,62,0.35)' }),
      )}
    >
      {children}
    </Tag>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: Array<{ id: T; label: string; count?: number }>; value: T; onChange(id: T): void }) {
  return (
    <div role="tablist" className={css({ display: 'flex', gap: '4', borderBottom: '1px solid', borderColor: 'line', paddingX: '4' })}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          role="tab"
          aria-selected={tab.id === value}
          onClick={() => onChange(tab.id)}
          className={cx(
            css({
              fontFamily: 'mono',
              fontSize: '12px',
              paddingY: '2',
              color: 'faint',
              borderBottom: '1px solid transparent',
              marginBottom: '-1px',
              background: 'transparent',
              _hover: { color: 'muted' },
            }),
            tab.id === value && css({ color: 'fg', borderBottomColor: 'acid' }),
          )}
        >
          {tab.label}
          {tab.count !== undefined && <span className={css({ color: 'ghost', marginLeft: '1.5' })}>{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function SectionLabel({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className={css({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '2', marginBottom: '2' })}>
      <span className={css({ fontFamily: 'mono', fontSize: '10.5px', color: 'faint', textTransform: 'lowercase', letterSpacing: '0.04em' })}>{children}</span>
      {right}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className={css({ padding: '10', textAlign: 'center', color: 'faint', display: 'flex', flexDirection: 'column', gap: '2', alignItems: 'center' })}>
      <span className={css({ fontFamily: 'mono', color: 'muted' })}>{title}</span>
      {children && <span className={css({ maxWidth: '420px', fontSize: '12.5px' })}>{children}</span>}
    </div>
  );
}

export function LiveDot({ state }: { state: 'attached' | 'connected' | 'ended' | 'recorded' | 'running' | 'idle' }) {
  const color = state === 'attached' || state === 'running' ? 'var(--colors-live)' : state === 'connected' ? 'var(--colors-warn)' : 'var(--colors-ghost)';
  const pulse = state === 'attached' || state === 'running';
  return (
    <span
      aria-label={state}
      className={css({ position: 'relative', display: 'inline-block', width: '7px', height: '7px', borderRadius: '50%', flexShrink: 0 })}
      style={{ background: color, boxShadow: pulse ? `0 0 0 3px ${state === 'running' ? 'rgba(184,226,62,0.14)' : 'rgba(184,226,62,0.10)'}` : undefined }}
    />
  );
}

/** Long text with a show-all toggle, for message content. */
export function Prose({ text, clamp = 8 }: { text: string; clamp?: number }) {
  return (
    <details className={css({ '&[open] .clamp': { display: 'block', WebkitLineClamp: 'unset' } })}>
      <summary className={css({ listStyle: 'none', cursor: 'pointer', '&::-webkit-details-marker': { display: 'none' } })}>
        <div
          className={cx(
            'clamp',
            css({ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'muted', fontSize: '12.5px', overflow: 'hidden' }),
          )}
          style={{ display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: clamp }}
        >
          {text}
        </div>
      </summary>
    </details>
  );
}
