/**
 * Cache verdict as glyph plus label: never color alone.
 * hit ● acid · partial ◐ amber · miss ○ amber · break ✕ cinnabar · cold ◌ faint
 */
import { css } from 'styled-system/css';
import type { CacheVerdict } from '../../../../src/api/types';

const STYLE: Record<CacheVerdict, { glyph: string; color: string; label: string }> = {
  hit: { glyph: '●', color: 'var(--colors-live)', label: 'hit' },
  partial: { glyph: '◐', color: 'var(--colors-warn)', label: 'partial' },
  miss: { glyph: '○', color: 'var(--colors-warn)', label: 'miss' },
  break: { glyph: '✕', color: 'var(--colors-danger)', label: 'break' },
  cold: { glyph: '◌', color: 'var(--colors-faint)', label: 'cold' },
  none: { glyph: '·', color: 'var(--colors-ghost)', label: 'no verdict' },
};

export function verdictColor(verdict: CacheVerdict): string {
  return STYLE[verdict].color;
}

export function VerdictGlyph({ verdict, label = false }: { verdict: CacheVerdict; label?: boolean }) {
  const s = STYLE[verdict];
  return (
    <span title={`cache · ${s.label}`} className={css({ display: 'inline-flex', alignItems: 'center', gap: '1', fontFamily: 'mono', fontSize: '11px', lineHeight: 1 })} style={{ color: s.color }}>
      <span aria-hidden>{s.glyph}</span>
      {label && <span>{s.label}</span>}
    </span>
  );
}
