/**
 * Design-system primitives: readouts, chips, tabs, section labels, empty
 * states, and the two interaction vocabularies used everywhere:
 *
 * - Disclosure: anything that expands. A chevron, a hover background, and an
 *   explicit count of what is inside.
 * - EntityLink: anything that opens another panel. Underline on hover and a
 *   trailing arrow.
 *
 * Mono for mechanism, sans for prose (docs/brand-vision.md).
 */
import { ArrowRight, CaretRight } from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { css, cx } from 'styled-system/css';

export const mono = css({ fontFamily: 'mono', fontVariantNumeric: 'tabular-nums' });

/** A labeled value in readout style. */
export function Readout({ label, value, tone, title }: { label: string; value: ReactNode; tone?: 'live' | 'warn' | 'danger' | 'muted' | undefined; title?: string }) {
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '0.5', minWidth: 0 })} title={title}>
      <span className={css({ fontFamily: 'mono', fontSize: '11px', color: 'faint', textTransform: 'lowercase' })}>{label}</span>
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
          lineHeight: '20px',
          paddingX: '1.5',
          borderRadius: '4px',
          border: '1px solid',
          borderColor: 'line',
          color: 'muted',
          background: 'transparent',
          whiteSpace: 'nowrap',
          _hover: onClick ? { borderColor: 'lineStrong', color: 'fg', background: 'hover' } : {},
        }),
        tone === 'memory' && css({ color: 'memory', borderColor: 'rgba(152,135,239,0.35)' }),
        tone === 'warn' && css({ color: 'warn', borderColor: 'rgba(229,172,81,0.35)' }),
        tone === 'danger' && css({ color: 'danger', borderColor: 'rgba(216,85,63,0.45)' }),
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
            css({ fontFamily: 'mono', fontSize: '12px', paddingY: '2', color: 'faint', borderBottom: '1px solid transparent', marginBottom: '-1px', background: 'transparent', _hover: { color: 'muted' } }),
            tab.id === value && css({ color: 'fg', borderBottomColor: 'acid' }),
          )}
        >
          {tab.label}
          {tab.count !== undefined && <span className={css({ color: 'faint', marginLeft: '1.5' })}>{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function SectionLabel({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className={css({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '2', marginBottom: '2' })}>
      <span className={css({ fontFamily: 'mono', fontSize: '11px', color: 'faint', textTransform: 'lowercase' })}>{children}</span>
      {right}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className={css({ padding: '10', textAlign: 'center', color: 'faint', display: 'flex', flexDirection: 'column', gap: '2', alignItems: 'center' })}>
      <span className={css({ fontFamily: 'mono', color: 'muted' })}>{title}</span>
      {children && <span className={css({ maxWidth: '440px', fontSize: '12.5px' })}>{children}</span>}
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
      style={{ background: color, boxShadow: pulse ? '0 0 0 3px rgba(184,226,62,0.12)' : undefined }}
    />
  );
}

/** The chevron every expandable thing uses. */
export function Chevron({ open, size = 12 }: { open: boolean; size?: number }) {
  return (
    <CaretRight
      size={size}
      weight="bold"
      aria-hidden
      className={css({ flexShrink: 0, color: 'muted', transition: 'transform 160ms cubic-bezier(0.2,0,0,1)' })}
      style={{ transform: open ? 'rotate(90deg)' : undefined }}
    />
  );
}

/**
 * The one expand affordance. The summary row is a full-width button with a
 * chevron and a hover background; `count` says what opening it reveals.
 */
export function Disclosure({
  summary,
  count,
  right,
  children,
  defaultOpen = false,
  open: controlled,
  onToggle,
  dense,
}: {
  summary: ReactNode;
  count?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onToggle?(open: boolean): void;
  dense?: boolean;
}) {
  const [local, setLocal] = useState(defaultOpen);
  const open = controlled ?? local;
  const toggle = () => {
    setLocal(!open);
    onToggle?.(!open);
  };
  return (
    <div>
      <button
        onClick={toggle}
        aria-expanded={open}
        className={css({
          display: 'flex',
          width: '100%',
          gap: '2',
          alignItems: 'center',
          textAlign: 'left',
          background: 'transparent',
          borderRadius: '4px',
          paddingX: '1.5',
          marginX: '-1.5',
          _hover: { background: 'hover' },
        })}
        style={{ paddingTop: dense ? 3 : 5, paddingBottom: dense ? 3 : 5 }}
      >
        <Chevron open={open} />
        <span className={css({ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: '2', flexWrap: 'wrap' })}>
          {summary}
          {count !== undefined && <span className={cx(mono, css({ fontSize: '11px', color: 'faint' }))}>{count}</span>}
        </span>
        {right}
      </button>
      {open && <div className={css({ paddingTop: '1.5', paddingLeft: '5' })}>{children}</div>}
    </div>
  );
}

/** The one link treatment: opens another panel or view. */
export function EntityLink({ children, onClick, title, tone }: { children: ReactNode; onClick(): void; title?: string; tone?: 'memory' | 'danger' }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={cx(
        mono,
        css({
          display: 'inline-flex',
          alignItems: 'center',
          gap: '1',
          fontSize: '12px',
          color: 'muted',
          background: 'transparent',
          textDecorationColor: 'rgba(242,235,214,0.35)',
          _hover: { color: 'fg', textDecoration: 'underline' },
        }),
        tone === 'memory' && css({ color: 'memory', _hover: { color: 'memory' } }),
        tone === 'danger' && css({ color: 'danger', _hover: { color: 'danger' } }),
      )}
    >
      {children}
      <ArrowRight size={11} weight="bold" aria-hidden />
    </button>
  );
}

/** Long text clamped to a few lines, with an explicit control that says how much is hidden. */
export function Prose({ text, clamp = 8, mono: isMono = false }: { text: string; clamp?: number; mono?: boolean }) {
  const [open, setOpen] = useState(false);
  const lines = text.split('\n').length;
  const long = lines > clamp || text.length > clamp * 110;
  return (
    <div className={css({ display: 'flex', flexDirection: 'column', gap: '1.5', alignItems: 'flex-start' })}>
      <div
        className={cx(css({ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'fg', fontSize: '12.5px', lineHeight: '1.55', overflow: 'hidden' }), isMono && mono, isMono && css({ fontSize: '12px' }))}
        style={open || !long ? undefined : { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: clamp }}
      >
        {text}
      </div>
      {long && (
        <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className={cx(mono, css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontSize: '11px', color: 'muted', background: 'transparent', _hover: { color: 'fg' } }))}>
          <Chevron open={open} size={11} />
          {open ? 'show less' : `show all · ${text.length.toLocaleString()} chars`}
        </button>
      )}
    </div>
  );
}

/** One line under a view's tabs saying what the view shows. */
export function ViewIntro({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className={css({ display: 'flex', alignItems: 'center', gap: '4', paddingX: '4', paddingY: '2.5', borderBottom: '1px solid', borderColor: 'line' })}>
      <p className={css({ flex: 1, color: 'muted', fontSize: '12.5px' })}>{children}</p>
      {right}
    </div>
  );
}
