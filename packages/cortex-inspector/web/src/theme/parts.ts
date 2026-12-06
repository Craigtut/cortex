/**
 * The context part color language (docs/inspector/product-design.md). One
 * color per part, everywhere. Order is the order parts sit in a request, and
 * zones group them the way Cortex composes a prompt.
 */
import type { PartKind } from '../../../src/api/types';

export interface PartStyle {
  label: string;
  color: string;
  hatched?: boolean;
  description: string;
}

export const PARTS: Record<PartKind, PartStyle> = {
  system: { label: 'system', color: '#338ced', description: "The consumer's base prompt plus Cortex's operational rules" },
  tools: { label: 'tools', color: '#84b9f3', description: 'Tool declarations, carried in the system head' },
  slot: { label: 'slot', color: '#00a888', description: 'Consumer slots, in their fixed order' },
  observations: { label: 'observations', color: '#9887ef', description: 'Active observational memory: older conversation, summarized' },
  history: { label: 'history', color: '#5d6356', description: 'Earlier conversation, verbatim' },
  stable_injection: { label: 'ephemeral', color: '#e24d8b', description: 'Ephemeral context for this turn (environment, loaded skills)' },
  headline: { label: 'headline', color: '#d28e05', description: "The talker's status block of running work (duplex)" },
  volatile_injection: { label: 'volatile', color: '#e24d8b', hatched: true, description: 'Background task state that changes every tick' },
  tick: { label: 'current turn', color: '#a9ae9b', description: "This turn's messages: the user message, tool calls and results" },
};

export const PART_ORDER: PartKind[] = ['system', 'tools', 'slot', 'observations', 'history', 'stable_injection', 'headline', 'volatile_injection', 'tick'];

export { ZONES, zoneOf, partLabel, type ZoneId } from '../../../src/analysis/prompt-zones';

/** CSS background for a part: solid, or a 45° hatch for volatile parts. */
export function partFill(kind: PartKind): string {
  const style = PARTS[kind];
  if (!style.hatched) return style.color;
  return `repeating-linear-gradient(45deg, ${style.color} 0 3px, ${style.color}55 3px 6px)`;
}
