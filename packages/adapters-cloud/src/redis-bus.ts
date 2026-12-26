import crypto from 'node:crypto';
import type { BusEvent, EventBusAdapter } from '../../shared-protocol/src/index.ts';

export interface RedisLike {
  xadd(key: string, id: string, ...args: string[]): Promise<string>;
  xrange(key: string, start: string, end: string): Promise<Array<[string, string[]]>>;
  set(key: string, value: string, pxFlag: 'PX', ttlMs: number, nxFlag: 'NX'): Promise<'OK' | null>;
  eval(script: string, numKeys: number, ...args: string[]): Promise<number>;
  quit?(): Promise<void>;
}

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export class RedisEventBusAdapter implements EventBusAdapter {
  readonly driverName = 'redis';
  private redis: RedisLike;
  private localListeners = new Map<string, Set<(ev: BusEvent) => void>>();

  constructor(redis: RedisLike) {
    this.redis = redis;
  }

  async publish(channel: string, type: string, payload: Record<string, unknown>): Promise<BusEvent> {
    const timestamp = new Date().toISOString();
    const id = await this.redis.xadd(
      `mio:stream:${channel}`,
      '*',
      'type', type,
      'payload', JSON.stringify(payload),
      'timestamp', timestamp
    );
    const ev: BusEvent = { id, channel, type, payload, timestamp };
    const subs = this.localListeners.get(channel);
    if (subs) {
      for (const fn of subs) { try { fn(ev); } catch { /* noop */ } }
    }
    return ev;
  }

  async getHistory(channel: string, afterEventId?: string): Promise<BusEvent[]> {
    const start = afterEventId ? `(${afterEventId}` : '-';
    const entries = await this.redis.xrange(`mio:stream:${channel}`, start, '+');
    return entries.map(([id, fields]) => {
      const map: Record<string, string> = {};
      for (let i = 0; i < fields.length; i += 2) map[fields[i]] = fields[i + 1];
      return {
        id,
        channel,
        type: map.type ?? 'event',
        payload: map.payload ? (JSON.parse(map.payload) as Record<string, unknown>) : {},
        timestamp: map.timestamp ?? new Date().toISOString(),
      };
    });
  }

  subscribe(channel: string, onEvent: (ev: BusEvent) => void): () => void {
    let set = this.localListeners.get(channel);
    if (!set) { set = new Set(); this.localListeners.set(channel, set); }
    set.add(onEvent);
    return () => { set?.delete(onEvent); };
  }

  async acquireSessionLock(convId: string, ttlMs: number): Promise<string | null> {
    const token = crypto.randomUUID();
    const ok = await this.redis.set(`mio:lock:session:${convId}`, token, 'PX', ttlMs, 'NX');
    return ok === 'OK' ? token : null;
  }

  async releaseSessionLock(convId: string, token: string): Promise<boolean> {
    const res = await this.redis.eval(RELEASE_LOCK_LUA, 1, `mio:lock:session:${convId}`, token);
    return res === 1;
  }

  async close(): Promise<void> {
    await this.redis.quit?.();
  }
}