/**
 * The context part color language (docs/inspector/product-design.md). One
 * color per part, everywhere. Order is the order parts sit in a request.
 */
import type { PartKind } from '../../../src/api/types';

export interface PartStyle {
  label: string;
  color: string;
  hatched?: boolean;
  description: string;
}

export const PARTS: Record<PartKind, PartStyle> = {
  system: { label: 'system', color: '#338ced', description: 'Base prompt plus Cortex operational rules' },
  tools: { label: 'tools', color: '#84b9f3', description: 'Tool declarations, carried in the system head' },
  slot: { label: 'slots', color: '#00a888', description: 'Consumer slots' },
  observations: { label: 'observations', color: '#9887ef', description: 'Active observational memory' },
  history: { label: 'history', color: '#5d6356', description: 'Older conversation, inside the stable prefix' },
  stable_injection: { label: 'injection', color: '#e24d8b', description: 'Ephemeral context and loaded skills (stable)' },
  headline: { label: 'headline', color: '#d28e05', description: "The talker's status block of running work" },
  volatile_injection: { label: 'volatile', color: '#e24d8b', hatched: true, description: 'Background task state that churns every tick' },
  tick: { label: 'turn', color: '#a9ae9b', description: "The current turn's messages" },
};

export const PART_ORDER: PartKind[] = ['system', 'tools', 'slot', 'observations', 'history', 'stable_injection', 'headline', 'volatile_injection', 'tick'];

/** CSS background for a part: solid, or a 45° hatch for volatile parts. */
export function partFill(kind: PartKind): string {
  const style = PARTS[kind];
  if (!style.hatched) return style.color;
  return `repeating-linear-gradient(45deg, ${style.color} 0 3px, ${style.color}55 3px 6px)`;
}

export function partLabel(kind: PartKind, name?: string): string {
  if (kind === 'slot' && name) return name.startsWith('_') ? name.slice(1) : name;
  if ((kind === 'stable_injection' || kind === 'volatile_injection') && name) return name;
  return PARTS[kind].label;
}
