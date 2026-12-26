import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import readline from 'node:readline';

export interface DshTaskRequest {
  convId: string;
  prompt: string;
  cwd: string;
  systemPrompt?: string;
}

export interface DshStreamEvent {
  type: string;
  taskId: string;
  data?: Record<string, unknown>;
}

interface WorkerSlot {
  id: number;
  proc: ChildProcessWithoutNullStreams | null;
  ready: boolean;
  inflight: number;
  handlers: Map<string, (ev: DshStreamEvent) => void>;
}

/**
 * Pure Node.js/TS Persistent DSH Worker Pool (1..4 warm workers).
 * Replaces per-conversation Python->Node cold spawns; multiplexes 100+ concurrent
 * sessions over NDJSON stdio with least-loaded routing and per-task cancellation.
 */
export class DshWorkerPool {
  readonly poolSize: number;
  private bridgeScriptPath: string;
  private slots: WorkerSlot[] = [];

  constructor(poolSize = 1, bridgeScriptPath = 'packages/l1_dsh_engine/bridges/dsh-daemon-bridge.js') {
    this.poolSize = Math.max(1, Math.min(8, poolSize));
    this.bridgeScriptPath = bridgeScriptPath;
    for (let i = 0; i < this.poolSize; i++) {
      this.slots.push({ id: i, proc: null, ready: false, inflight: 0, handlers: new Map() });
    }
  }

  getStats(): { poolSize: number; activeWorkers: number; totalInflight: number } {
    return {
      poolSize: this.poolSize,
      activeWorkers: this.slots.filter((s) => s.proc !== null).length,
      totalInflight: this.slots.reduce((acc, s) => acc + s.inflight, 0),
    };
  }

  pickLeastLoaded(): WorkerSlot {
    let best = this.slots[0];
    for (const slot of this.slots) {
      if (slot.inflight < best.inflight) best = slot;
    }
    return best;
  }

  async ensureWorker(slot: WorkerSlot, env: Record<string, string> = {}): Promise<void> {
    if (slot.proc && !slot.proc.killed) return;
    const child = spawn(process.execPath, [this.bridgeScriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    slot.proc = child;
    slot.ready = true;
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as DshStreamEvent;
        const cb = msg.taskId ? slot.handlers.get(msg.taskId) : undefined;
        if (cb) cb(msg);
      } catch { /* ignore non-JSON diagnostic lines */ }
    });
    child.on('exit', () => {
      slot.proc = null;
      slot.ready = false;
      for (const [taskId, cb] of slot.handlers) {
        cb({ type: 'error', taskId, data: { message: 'DSH worker exited unexpectedly' } });
      }
      slot.handlers.clear();
      slot.inflight = 0;
    });
  }

  async dispatch(
    req: DshTaskRequest,
    onEvent: (ev: DshStreamEvent) => void
  ): Promise<{ taskId: string; workerId: number; cancel: () => void }> {
    const slot = this.pickLeastLoaded();
    const taskId = `task_${crypto.randomBytes(6).toString('hex')}`;
    slot.inflight++;
    const wrapped = (ev: DshStreamEvent) => {
      onEvent(ev);
      if (ev.type === 'done' || ev.type === 'error' || ev.type === 'cancelled') {
        if (slot.handlers.delete(taskId)) {
          slot.inflight = Math.max(0, slot.inflight - 1);
        }
      }
    };
    slot.handlers.set(taskId, wrapped);
    if (slot.proc && !slot.proc.killed) {
      slot.proc.stdin.write(JSON.stringify({ op: 'run', taskId, ...req }) + '\n');
    }
    return {
      taskId,
      workerId: slot.id,
      cancel: () => {
        if (slot.proc && !slot.proc.killed) {
          slot.proc.stdin.write(JSON.stringify({ op: 'cancel', taskId }) + '\n');
        }
        wrapped({ type: 'cancelled', taskId });
      },
    };
  }

  async stopAll(): Promise<void> {
    for (const slot of this.slots) {
      if (slot.proc && !slot.proc.killed) {
        slot.proc.kill('SIGTERM');
      }
      slot.proc = null;
      slot.handlers.clear();
      slot.inflight = 0;
    }
  }
}