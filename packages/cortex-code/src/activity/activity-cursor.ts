import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const cursor = z.object({
  sequence: z.number().int().nonnegative(),
  turn: z.object({ id: z.string() }).nullish(),
  payload: z.object({ turnId: z.string().optional() }).optional(),
});

/** An append can reach disk before the state rename. Take the higher cursor from either record. */
export async function readActivityCursor(dir: string): Promise<{ sequence: number; turn: number }> {
  let sequence = 0;
  let turn = 0;
  for (const filename of ['state.json', 'events.jsonl']) {
    const source = await readFile(join(dir, filename), 'utf8').catch(() => '');
    const lines = filename === 'state.json' ? [source] : source.trimEnd().split('\n');
    for (const line of lines) {
      if (!line) continue;
      try {
        const saved = cursor.safeParse(JSON.parse(line));
        if (!saved.success) continue;
        sequence = Math.max(sequence, saved.data.sequence);
        const id = saved.data.turn?.id ?? saved.data.payload?.turnId ?? '';
        const match = /^turn-(\d+)$/.exec(id);
        if (match) turn = Math.max(turn, Number(match[1]));
      } catch {
        // A torn final event leaves the previous complete cursor usable.
      }
    }
  }
  return { sequence, turn };
}
