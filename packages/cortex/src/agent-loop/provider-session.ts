import { cleanupSessionResources } from '@earendil-works/pi-ai/session-resources';

const owners = new Map<string, number>();

/** Loops and in-flight requests sharing an ID release Pi's resources together. */
export function retainProviderSession(id: string | null): void {
  if (id) owners.set(id, (owners.get(id) ?? 0) + 1);
}

export function releaseProviderSession(id: string | null): void {
  if (!id) return;
  const count = owners.get(id);
  if (!count) return;
  if (count > 1) {
    owners.set(id, count - 1);
    return;
  }
  owners.delete(id);
  cleanupSessionResources(id);
}

/** Standalone callers own their session lifetime. Track streams belonging to an active loop. */
export function trackSessionStream<T extends { result(): Promise<unknown> }>(id: string | undefined, stream: T): T {
  if (id && owners.has(id)) {
    retainProviderSession(id);
    const release = () => releaseProviderSession(id);
    void stream.result().then(release, release).catch(error => process.emitWarning(error));
  }
  return stream;
}
