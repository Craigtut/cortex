/** The newest id in `ids` matching `family`, or undefined. Ties keep catalog order. */
export function newestInFamily(ids: readonly string[], family: RegExp): string | undefined {
  let best: { id: string; version: number[] } | undefined;
  for (const id of ids) {
    const match = family.exec(id);
    if (!match) continue;
    const version = match.slice(1).map((part) => (part === undefined ? 0 : Number(part)));
    if (!best || compareVersions(version, best.version) > 0) best = { id, version };
  }
  return best?.id;
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}
