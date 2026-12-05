import { describe, expect, it } from 'vitest';
import { DeliveryScheduler, type DeliveryTraceEvent } from '../../src/duplex/delivery-scheduler.js';
import { NOOP_LOGGER } from '../../src/noop-logger.js';

function scheduler(options: { idle: () => boolean; now: () => number }) {
  const events: DeliveryTraceEvent[] = [];
  const delivered: string[] = [];
  const s = new DeliveryScheduler(
    { deliver: (content) => delivered.push(content), talkerIdle: options.idle, trace: (event) => events.push(event) },
    {
      minDeliverySpacingMs: 0,
      whenIdleDegradeMs: 1_000,
      idlePollMs: 10,
      interruptBucketCapacity: 3,
      interruptRefillMs: 1_000,
      deliveryDedupWindowMs: 1_000,
      deliveryDedupMaxEntries: 10,
      now: options.now,
      logger: NOOP_LOGGER,
    },
  );
  return { s, events, delivered };
}

describe('DeliveryScheduler trace', () => {
  it('reports each landing with the path that let it through and how long it was held', () => {
    let now = 1_000;
    let idle = false;
    const { s, events, delivered } = scheduler({ idle: () => idle, now: () => now });

    s.enqueue('urgent', 'interrupt');
    expect(events.at(-1)).toEqual({ decision: 'delivered', wake: 'interrupt', via: 'interrupt', heldMs: 0 });

    s.enqueue('later', 'when_idle');
    expect(delivered).toEqual(['urgent']);
    now += 200;
    idle = true;
    s.enqueue('also-later', 'when_idle');
    expect(events.slice(1)).toEqual([
      { decision: 'delivered', wake: 'when_idle', via: 'idle', heldMs: 200 },
      { decision: 'delivered', wake: 'when_idle', via: 'idle', heldMs: 0 },
    ]);
    s.destroy();
  });

  it('reports a when_idle delivery that waited out its lull as degraded', () => {
    let now = 1_000;
    const { s, events } = scheduler({ idle: () => false, now: () => now });
    s.enqueue('waiting', 'when_idle');
    expect(events).toEqual([]);
    now += 1_500;
    s.enqueue('trigger-pump', 'when_idle');
    expect(events[0]).toEqual({ decision: 'delivered', wake: 'when_idle', via: 'degraded', heldMs: 1_500 });
    s.destroy();
  });

  it('reports dropped held deliveries, and nothing when none were held', () => {
    const { s, events } = scheduler({ idle: () => false, now: () => 1_000 });
    expect(s.dropPending()).toBe(0);
    expect(events).toEqual([]);
    s.enqueue('a', 'when_idle');
    s.enqueue('b', 'when_idle');
    expect(s.dropPending()).toBe(2);
    expect(events).toEqual([{ decision: 'dropped', count: 2 }]);
    s.destroy();
  });
});
