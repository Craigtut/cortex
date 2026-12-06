/**
 * Cache verdict as a shape plus label, never color alone. Shapes are drawn,
 * not font glyphs, so they render the same on every platform.
 * hit: filled circle · partial: half · miss: ring · break: cross · cold: dashed ring
 */
import { css } from 'styled-system/css';
import type { CacheVerdict } from '../../../../src/api/types';

const STYLE: Record<CacheVerdict, { color: string; label: string }> = {
  hit: { color: 'var(--colors-live)', label: 'hit' },
  partial: { color: 'var(--colors-warn)', label: 'partial' },
  miss: { color: 'var(--colors-warn)', label: 'miss' },
  break: { color: 'var(--colors-danger)', label: 'break' },
  cold: { color: 'var(--colors-faint)', label: 'cold' },
  none: { color: 'var(--colors-ghost)', label: 'no verdict' },
};

export function verdictColor(verdict: CacheVerdict): string {
  return STYLE[verdict].color;
}

function Shape({ verdict }: { verdict: CacheVerdict }) {
  const common = { width: 9, height: 9, viewBox: '0 0 10 10', 'aria-hidden': true } as const;
  switch (verdict) {
    case 'hit':
      return <svg {...common}><circle cx="5" cy="5" r="4" fill="currentColor" /></svg>;
    case 'partial':
      return (
        <svg {...common}>
          <circle cx="5" cy="5" r="3.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <path d="M5 1.5 A3.5 3.5 0 0 1 5 8.5 Z" fill="currentColor" />
        </svg>
      );
    case 'miss':
      return <svg {...common}><circle cx="5" cy="5" r="3.5" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>;
    case 'break':
      return <svg {...common}><path d="M2 2 L8 8 M8 2 L2 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>;
    case 'cold':
      return <svg {...common}><circle cx="5" cy="5" r="3.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeDasharray="1.6 1.4" /></svg>;
    default:
      return <svg {...common}><circle cx="5" cy="5" r="1.4" fill="currentColor" /></svg>;
  }
}

export function VerdictGlyph({ verdict, label = false }: { verdict: CacheVerdict; label?: boolean }) {
  const s = STYLE[verdict];
  return (
    <span title={`cache · ${s.label}`} className={css({ display: 'inline-flex', alignItems: 'center', gap: '1', fontFamily: 'mono', fontSize: '11px', lineHeight: 1, flexShrink: 0 })} style={{ color: s.color }}>
      <Shape verdict={verdict} />
      {label && <span>{s.label}</span>}
    </span>
  );
}
