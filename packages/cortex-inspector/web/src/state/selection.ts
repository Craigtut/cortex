/**
 * The selected entity and loop filter, kept in the URL so every selection is a
 * deep link. `sel` is `<type>:<id>` (call:c19, tool:toolu_..., memory:..., loop:reasoner).
 */
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect } from 'react';
import type { EntityRef } from '../../../src/api/types';
import type { SessionSearch } from '../router';

export function parseRef(sel: string | undefined): EntityRef | null {
  if (!sel) return null;
  const i = sel.indexOf(':');
  if (i < 0) return null;
  const type = sel.slice(0, i);
  const id = sel.slice(i + 1);
  if (type === 'call' || type === 'tool' || type === 'exchange' || type === 'loop' || type === 'memory') return { type, id };
  return null;
}

export function refString(ref: EntityRef): string {
  return `${ref.type}:${ref.id}`;
}

export function useSelection() {
  const search = useSearch({ from: '/s/$sessionId' });
  const navigate = useNavigate();
  const selected = parseRef(search.sel);
  const select = useCallback(
    (ref: EntityRef | null) => {
      void navigate({ to: '.', search: keep((prev) => ({ ...prev, sel: ref ? refString(ref) : undefined })), replace: false });
    },
    [navigate],
  );
  const setLoop = useCallback(
    (loop: string | null) => {
      void navigate({ to: '.', search: keep((prev) => ({ ...prev, loop: loop ?? undefined })) });
    },
    [navigate],
  );
  return { selected, select, loop: search.loop ?? null, setLoop };
}

export function isSelected(selected: EntityRef | null, ref: EntityRef): boolean {
  return selected !== null && selected.type === ref.type && selected.id === ref.id;
}

/** Escape closes the inspector. */
export function useEscapeToClear(clear: () => void, active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') clear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clear, active]);
}

/**
 * `to: '.'` keeps whichever session view is open, so the router cannot type
 * the search reducer against one route. Every session view shares SessionSearch.
 */
function keep(fn: (prev: SessionSearch) => Record<string, string | undefined>): never {
  return ((prev: SessionSearch) => {
    const next = fn(prev);
    return Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined));
  }) as never;
}
