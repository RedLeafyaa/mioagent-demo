import crypto from 'node:crypto';
import type { BusEvent, EventBusAdapter } from '../../shared-protocol/src/index.ts';

interface LockEntry {
  token: string;
  expiresAt: number;
}

export class MemoryEventBusAdapter implements EventBusAdapter {
  readonly driverName = 'memory';
  private seq = 0;
  private history = new Map<string, BusEvent[]>();
  private listeners = new Map<string, Set<(ev: BusEvent) => void>>();
  private locks = new Map<string, LockEntry>();
  private maxHistoryPerChannel: number;

  constructor(maxHistoryPerChannel = 500) {
    this.maxHistoryPerChannel = maxHistoryPerChannel;
  }

  async publish(channel: string, type: string, payload: Record<string, unknown>): Promise<BusEvent> {
    const ev: BusEvent = {
      id: `${Date.now()}-${++this.seq}`,
      channel,
      type,
      payload,
      timestamp: new Date().toISOString(),
    };
    const arr = this.history.get(channel) ?? [];
    arr.push(ev);
    if (arr.length > this.maxHistoryPerChannel) {
      arr.splice(0, arr.length - this.maxHistoryPerChannel);
    }
    this.history.set(channel, arr);
    const subs = this.listeners.get(channel);
    if (subs) {
      for (const fn of subs) {
        try { fn(ev); } catch { /* isolate subscriber error */ }
      }
    }
    return ev;
  }

  async getHistory(channel: string, afterEventId?: string): Promise<BusEvent[]> {
    const arr = this.history.get(channel) ?? [];
    if (!afterEventId) return [...arr];
    const idx = arr.findIndex((e) => e.id === afterEventId);
    return idx >= 0 ? arr.slice(idx + 1) : [...arr];
  }

  subscribe(channel: string, onEvent: (ev: BusEvent) => void): () => void {
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(onEvent);
    return () => {
      set?.delete(onEvent);
      if (set && set.size === 0) this.listeners.delete(channel);
    };
  }

  async acquireSessionLock(convId: string, ttlMs: number): Promise<string | null> {
    const now = Date.now();
    const existing = this.locks.get(convId);
    if (existing && existing.expiresAt > now) {
      return null;
    }
    const token = crypto.randomUUID();
    this.locks.set(convId, { token, expiresAt: now + ttlMs });
    return token;
  }

  async releaseSessionLock(convId: string, token: string): Promise<boolean> {
    const existing = this.locks.get(convId);
    if (!existing || existing.token !== token) return false;
    this.locks.delete(convId);
    return true;
  }
}