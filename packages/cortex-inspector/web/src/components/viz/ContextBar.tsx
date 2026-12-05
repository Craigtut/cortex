/**
 * The context bar: one request's context window as one horizontal bar
 * (docs/inspector/product-design.md, "The context bar"). Width means tokens.
 *
 * - segments in the part colors, proportional to calibrated tokens
 * - a capacity frame as wide as the model's window, free space left empty
 * - the measured cache read as an underline from the left edge
 * - ticks for thresholds (memory activation) on the frame
 *
 * The same component renders as a micro bar in lists and as the full,
 * hoverable bar in the call inspector.
 */
import { useState } from 'react';
import { css, cx } from 'styled-system/css';
import type { PartKind } from '../../../../src/api/types';
import { partFill, partLabel } from '../../theme/parts';
import { tokens as fmt } from '../../lib/format';

export interface BarPart {
  kind: PartKind;
  name?: string;
  tokens: number;
  changed?: boolean;
}

export interface ContextBarProps {
  parts: readonly BarPart[];
  /** Model window (or contextWindowLimit). Without it the bar fills the width. */
  capacity?: number | null;
  /** Measured cache read, in tokens. */
  cached?: number | null;
  thresholds?: ReadonlyArray<{ at: number; label: string }>;
  size?: 'micro' | 'small' | 'full';
  /** Scale against this many tokens instead (to align several bars). */
  scaleTo?: number;
  onPartClick?(index: number): void;
  highlight?: number | null;
  className?: string;
}

const HEIGHT = { micro: 4, small: 12, full: 28 } as const;

export function ContextBar({ parts, capacity, cached, thresholds, size = 'small', scaleTo, onPartClick, highlight, className }: ContextBarProps) {
  const [hover, setHover] = useState<number | null>(null);
  const total = parts.reduce((n, p) => n + p.tokens, 0);
  const scale = scaleTo ?? Math.max(capacity ?? 0, total, 1);
  const h = HEIGHT[size];
  const gap = size === 'micro' ? 1 : 2;
  const shown = hover ?? highlight ?? null;

  return (
    <div className={cx(css({ position: 'relative', width: '100%' }), className)}>
      <div
        className={css({ position: 'relative', width: '100%', borderRadius: '3px', overflow: 'visible' })}
        style={{ height: h, background: capacity ? 'rgba(242,235,214,0.035)' : undefined, boxShadow: capacity ? 'inset 0 0 0 1px rgba(242,235,214,0.07)' : undefined }}
      >
        <div className={css({ display: 'flex', height: '100%', width: '100%' })} style={{ gap }}>
          {parts.map((part, i) =>
            part.tokens <= 0 ? null : (
              <div
                key={`${part.kind}-${part.name ?? ''}-${i}`}
                onMouseEnter={size === 'micro' ? undefined : () => setHover(i)}
                onMouseLeave={size === 'micro' ? undefined : () => setHover(null)}
                onClick={onPartClick ? () => onPartClick(i) : undefined}
                className={css({ height: '100%', transition: 'opacity 120ms, filter 120ms', minWidth: '1px' })}
                style={{
                  width: `${(part.tokens / scale) * 100}%`,
                  background: partFill(part.kind),
                  borderRadius: size === 'micro' ? 1 : 2,
                  opacity: shown !== null && shown !== i ? 0.35 : 1,
                  cursor: onPartClick ? 'pointer' : 'default',
                  outline: part.changed && size === 'full' ? '1px solid rgba(242,235,214,0.85)' : undefined,
                  outlineOffset: part.changed ? 1 : undefined,
                }}
                title={size === 'micro' ? undefined : `${partLabel(part.kind, part.name)} · ~${fmt(part.tokens)}`}
              />
            ),
          )}
        </div>
        {thresholds?.map((t) => (
          <div
            key={t.label}
            title={`${t.label} · ${fmt(t.at)}`}
            className={css({ position: 'absolute', top: '-3px', bottom: '-3px', width: '1px', background: 'memory', opacity: 0.85 })}
            style={{ left: `${(t.at / scale) * 100}%` }}
          />
        ))}
      </div>
      {cached !== undefined && cached !== null && cached > 0 && (
        <div
          title={`read from cache · ${fmt(cached)} (measured)`}
          className={css({ height: size === 'micro' ? '1px' : '2px', marginTop: size === 'micro' ? '1px' : '3px', background: 'live', borderRadius: '1px', opacity: 0.8 })}
          style={{ width: `${Math.min(1, cached / scale) * 100}%` }}
        />
      )}
      {size === 'full' && (
        <div className={css({ height: '18px', marginTop: '1', fontFamily: 'mono', fontSize: '11px', color: 'muted' })}>
          {shown !== null && parts[shown] ? (
            <span>
              <span style={{ color: 'var(--colors-fg)' }}>{partLabel(parts[shown]!.kind, parts[shown]!.name)}</span> · ~{fmt(parts[shown]!.tokens)} · {Math.round((parts[shown]!.tokens / Math.max(total, 1)) * 100)}% of context
              {parts[shown]!.changed ? ' · changed since previous call' : ''}
            </span>
          ) : (
            <span className={css({ color: 'faint' })}>
              ~{fmt(total)}
              {capacity ? ` of ${fmt(capacity)} window (${Math.round((total / capacity) * 100)}%)` : ''}
              {cached ? ` · ${fmt(cached)} read from cache` : ''}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** A direct-labeled legend for a bar: swatch, part, tokens. */
export function PartLegend({ parts, onHover, onClick }: { parts: readonly BarPart[]; onHover?(index: number | null): void; onClick?(index: number): void }) {
  return (
    <div className={css({ display: 'flex', flexWrap: 'wrap', rowGap: '1.5', columnGap: '4' })}>
      {parts.map((part, i) =>
        part.tokens <= 0 ? null : (
          <button
            key={`${part.kind}-${part.name ?? ''}-${i}`}
            onMouseEnter={() => onHover?.(i)}
            onMouseLeave={() => onHover?.(null)}
            onClick={() => onClick?.(i)}
            className={css({ display: 'inline-flex', alignItems: 'center', gap: '1.5', fontFamily: 'mono', fontSize: '11px', color: 'muted', background: 'transparent', _hover: { color: 'fg' } })}
          >
            <span className={css({ width: '8px', height: '8px', borderRadius: '2px', flexShrink: 0 })} style={{ background: partFill(part.kind) }} />
            {partLabel(part.kind, part.name)}
            <span className={css({ color: 'faint' })}>~{fmt(part.tokens)}</span>
          </button>
        ),
      )}
    </div>
  );
}
