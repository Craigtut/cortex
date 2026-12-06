/**
 * Cortex's prompt structure as people talk about it: the zones a request is
 * composed of, in order, and how each part is named. Shared by the web prompt
 * map and the MCP tools; colors stay in the web theme.
 */

import type { PartKind } from '../api/types.js';

export type ZoneId = 'head' | 'slots' | 'observations' | 'history' | 'tail' | 'turn';
export type Stability = 'fixed' | 'stable' | 'volatile';

export const ZONES: Array<{ id: ZoneId; label: string; kinds: PartKind[]; stability: Stability; description: string }> = [
  { id: 'head', label: 'System head', kinds: ['system', 'tools'], stability: 'fixed', description: 'Fixed for the session: base prompt, Cortex rules, tool declarations' },
  { id: 'slots', label: 'Slots', kinds: ['slot'], stability: 'fixed', description: 'Consumer context in fixed slot order' },
  { id: 'observations', label: 'Observations', kinds: ['observations'], stability: 'stable', description: 'Memory standing in for conversation that was swapped out' },
  { id: 'history', label: 'History', kinds: ['history'], stability: 'stable', description: 'Earlier turns, verbatim' },
  { id: 'tail', label: 'Ephemeral tail', kinds: ['stable_injection', 'headline', 'volatile_injection'], stability: 'volatile', description: 'Rebuilt every turn; sits before the current turn' },
  { id: 'turn', label: 'Current turn', kinds: ['tick'], stability: 'volatile', description: "This turn's messages" },
];

const KIND_LABEL: Record<PartKind, string> = {
  system: 'system',
  tools: 'tools',
  slot: 'slot',
  observations: 'observations',
  history: 'history',
  stable_injection: 'ephemeral',
  headline: 'headline',
  volatile_injection: 'volatile',
  tick: 'current turn',
};

export function zoneOf(kind: PartKind): ZoneId {
  return ZONES.find((z) => z.kinds.includes(kind))!.id;
}

/** A part's name as people say it: slots and injections carry their own names. */
export function partLabel(kind: PartKind, name?: string): string {
  if (kind === 'slot') return name ? `slot · ${name.startsWith('_') ? name.slice(1) : name}` : 'slot';
  if (kind === 'observations') return 'observations';
  if ((kind === 'stable_injection' || kind === 'volatile_injection') && name) return name;
  return KIND_LABEL[kind];
}
