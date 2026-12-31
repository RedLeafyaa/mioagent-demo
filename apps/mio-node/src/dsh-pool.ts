import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export interface DshRuntimeInfo {
  version: string;
  bin: string;
  source: 'env' | 'pointer' | 'legacy';
  dshHome: string;
  npmCache: string;
}

export interface DshPoolTaskRequest {
  taskId: string;
  conversationKey: string;
  conversationId: string;
  tenantId: string;
  userId: string;
  ownerKey: string;
  capabilityToken: string;
  depth: number;
  scope: 'full' | 'readonly';
  model: string;
  reasoningEffort?: 'off' | 'low' | 'high' | 'max';
  generation?: number;
  isSubagent?: boolean;
  prompt: string;
  cwd: string;
  seedMessages?: Array<{ role: string; content: string }>;
  disposeAfterTurn?: boolean;
}

export interface DshPoolEvent {
  type: string;
  taskId?: string;
  text?: string;
  delta?: boolean;
  callId?: string;
  tool?: string;
  input?: unknown;
  status?: string;
  result?: unknown;
  error?: unknown;
  kind?: string;
  summary?: string;
  reason?: { kind?: string; error?: { message?: string } };
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DshWarmPoolOptions {
  repoRoot: string;
  loopbackUrl: string;
  internalSecret: string;
  llmBaseUrl: string;
  llmApiKey: string;
  defaultModel: string;
  poolSize?: number;
  maxTasksPerWorker?: number;
  maxRssBytes?: number;
  startupTimeoutMs?: number;
  watchdogIntervalMs?: number;
  watchdogPingTimeoutMs?: number;
  maxConsecutivePingMisses?: number;
  extraPatchPath?: string;
  dshHome?: string;
}

const DISABLED_PLUGINS = [
  'headless-runner',
  'session-title-llm',
  'working-directory-context',
  'agent-instructions',
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-fs-search',
  'tool-plugin-manager',
  'tool-web',
  'tool-goal',
  'tool-skill',
  'tool-todo',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-workflow',
  'tool-jobs',
  'session-persistence-jsonl',
  'session-query-sqlite',
  'session-checkpoint-policy',
  'agent-team',
  'tool-agent-team',
];

function writeMode0600(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

function hashSlot(key: string, mod: number): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % Math.max(1, mod);
}

export function resolveDshRuntime(repoRoot: string): DshRuntimeInfo | null {
  const dshRoot = path.join(repoRoot, 'dsh-standalone');
  const dshHome = path.join(dshRoot, '.dsh-home');
  const npmCache = path.join(dshRoot, '.npm-cache');

  const explicit = (process.env.MIRROR_DSH_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) {
    return { version: 'custom', bin: explicit, source: 'env', dshHome, npmCache };
  }

  const ptrPath = path.join(dshRoot, '.dsh-runtime.json');
  if (fs.existsSync(ptrPath)) {
    try {
      const ptr = JSON.parse(fs.readFileSync(ptrPath, 'utf8'));
      const ver = String(ptr.current || '').trim();
      const rawBin = String(ptr.bin || '').trim();
      const candidate = rawBin
        ? (path.isAbsolute(rawBin) ? rawBin : path.resolve(repoRoot, rawBin))
        : (ver ? path.join(dshRoot, '.dsh-runtimes', ver, 'node_modules', '.bin', 'dsh') : '');
      if (candidate && fs.existsSync(candidate)) {
        return { version: ver || 'unknown', bin: candidate, source: 'pointer', dshHome, npmCache };
      }
    } catch {}
  }

  const legacyBin = path.join(dshRoot, '.dsh-runtime', 'node_modules', '.bin', 'dsh');
  if (fs.existsSync(legacyBin)) {
    let ver = 'legacy';
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dshRoot, '.dsh-runtime', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'));
      if (pkg?.version) ver = String(pkg.version);
    } catch {}
    return { version: ver, bin: legacyBin, source: 'legacy', dshHome, npmCache };
  }

  return null;
}

interface PoolSlot {
  id: number;
  proc: ChildProcessWithoutNullStreams | null;
  ready: boolean;
  draining: boolean;
  startPromise: Promise<void> | null;
  retryTimer: NodeJS.Timeout | null;
  retiring: Promise<void> | null;
  patchPath: string | null;
  inflight: number;
  handledTasks: number;
  lastRssBytes: number;
  unhealthyUntil: number;
  consecutivePingMisses: number;
  consecutiveCrashes: number;
  intentionalStop: boolean;
  activeBin: string | null;
  activeVersion: string | null;
  handlers: Map<string, (ev: DshPoolEvent) => void>;
  ctrlWaiters: Map<string, { resolve: (ev: DshPoolEvent) => void; timer: NodeJS.Timeout }>;
}

/**
 * High-concurrency persistent DSH Warm Pool (`poolSize` 1..8, recommended 4 on 4C8G).
 * Eliminates per-turn cold spawns & `stdio-mcp.ts` subprocesses via in-process tools.
 */
export class DshWarmPool {
  readonly poolSize: number;
  readonly maxTasksPerWorker: number;
  readonly maxRssBytes: number;
  readonly startupTimeoutMs: number;
  readonly watchdogIntervalMs: number;
  readonly watchdogPingTimeoutMs: number;
  readonly maxConsecutivePingMisses: number;
  readonly extraPatchPath: string;
  private readonly opts: DshWarmPoolOptions;
  private readonly slots: PoolSlot[] = [];
  private readonly taskToSlot = new Map<string, PoolSlot>();
  private onCompactionCommitted?: (ev: { conversationKey: string; conversationId: string; ownerKey: string; summary: string; taskId?: string }) => void;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private watchdogBusy = false;
  private keepWarm = false;
  private closed = false;

  constructor(opts: DshWarmPoolOptions) {
    this.opts = opts;
    this.poolSize = Math.max(1, Math.min(8, Number(opts.poolSize ?? process.env.MIO_DSH_POOL_SIZE ?? 2) || 2));
    this.maxTasksPerWorker = Math.max(50, Number(opts.maxTasksPerWorker ?? process.env.MIO_DSH_MAX_TASKS_PER_WORKER ?? 3000) || 3000);
    this.maxRssBytes = Math.max(128 * 1024 * 1024, Number(opts.maxRssBytes ?? 512 * 1024 * 1024));
    this.startupTimeoutMs = Math.max(5000, Number(opts.startupTimeoutMs ?? 35000));
    this.watchdogIntervalMs = Math.max(50, Number(opts.watchdogIntervalMs ?? process.env.MIO_DSH_WATCHDOG_MS ?? 15_000) || 15_000);
    this.watchdogPingTimeoutMs = Math.max(30, Number(opts.watchdogPingTimeoutMs ?? 5_000) || 5_000);
    this.maxConsecutivePingMisses = Math.max(1, Number(opts.maxConsecutivePingMisses ?? 2) || 2);
    this.extraPatchPath = String(opts.extraPatchPath ?? process.env.MIO_DSH_EXTRA_PATCH ?? '').trim();
    for (let i = 0; i < this.poolSize; i++) {
      this.slots.push({
        id: i,
        proc: null,
        ready: false,
        draining: false,
        startPromise: null,
        retryTimer: null,
        retiring: null,
        patchPath: null,
        inflight: 0,
        handledTasks: 0,
        lastRssBytes: 0,
        unhealthyUntil: 0,
        consecutivePingMisses: 0,
        consecutiveCrashes: 0,
        intentionalStop: false,
        activeBin: null,
        activeVersion: null,
        handlers: new Map(),
        ctrlWaiters: new Map(),
      });
    }
    this.watchdogTimer = setInterval(() => {
      void this.runWatchdogSweep();
    }, this.watchdogIntervalMs);
    if (typeof this.watchdogTimer.unref === 'function') this.watchdogTimer.unref();
  }

  private async runWatchdogSweep(): Promise<void> {
    if (this.closed || this.watchdogBusy) return;
    this.watchdogBusy = true;
    try {
      if (this.keepWarm) this.checkRuntimeUpdate();
      await Promise.all(this.slots.map(async (slot) => {
        // Even retiring workers need watchdog coverage until their last turn finishes.
        if (!slot.proc || !slot.ready || slot.proc.killed || slot.intentionalStop) return;
        const proc = slot.proc;
        try {
          const ev = await this.sendCtrl(slot, 'ping', this.watchdogPingTimeoutMs);
          if (slot.proc !== proc) return;
          if (ev.type === 'pong') {
            slot.consecutivePingMisses = 0;
            slot.consecutiveCrashes = 0;
            slot.unhealthyUntil = 0;
            return;
          }
          throw new Error('UNEXPECTED_PONG');
        } catch {
          if (this.closed || !slot.proc || slot.proc !== proc || slot.intentionalStop) return;
          slot.consecutivePingMisses += 1;
          if (slot.consecutivePingMisses >= this.maxConsecutivePingMisses) {
            const backoffMs = Math.min(15_000, 2_000 * Math.pow(2, Math.max(0, slot.consecutivePingMisses - this.maxConsecutivePingMisses)));
            slot.unhealthyUntil = Date.now() + backoffMs;
            slot.ready = false;
            try { slot.proc.kill('SIGKILL'); } catch {}
          }
        }
      }));
    } finally {
      this.watchdogBusy = false;
    }
  }

  private isReady(slot: PoolSlot): boolean {
    const p = slot.proc;
    return !this.closed && slot.ready && !slot.draining && !slot.intentionalStop &&
      slot.unhealthyUntil <= Date.now() && !!p && !p.killed && p.exitCode === null &&
      p.signalCode === null && p.stdin.writable;
  }

  isPoolHealthy(): boolean {
    return this.slots.some((s) => this.isReady(s));
  }

  // Only explicitly warmed pools are maintained. One retry per slot, including
  // failures before spawn (e.g. the runtime has not been installed yet).
  private scheduleRestart(slot: PoolSlot, failed: boolean): void {
    if (this.closed || slot.retryTimer) return;
    if (failed) {
      slot.consecutiveCrashes += 1;
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(5, slot.consecutiveCrashes - 1));
      slot.unhealthyUntil = Math.max(slot.unhealthyUntil, Date.now() + delay);
    }
    if (!this.keepWarm) return;
    const delay = Math.max(0, slot.unhealthyUntil - Date.now());
    if (failed) console.warn(`[dsh-pool] worker=${slot.id} unavailable retryInMs=${delay}`);
    slot.retryTimer = setTimeout(() => {
      slot.retryTimer = null;
      if (this.closed || !this.keepWarm || slot.proc || slot.startPromise) return;
      if (slot.unhealthyUntil > Date.now()) return this.scheduleRestart(slot, false);
      // ensureSlotReady schedules the next attempt on failure.
      void this.ensureSlotReady(slot).catch(() => {});
    }, delay);
    slot.retryTimer.unref();
  }

  stopMaintaining(): void {
    this.keepWarm = false;
    for (const slot of this.slots) {
      if (slot.retryTimer) clearTimeout(slot.retryTimer);
      slot.retryTimer = null;
    }
  }

  checkRuntimeUpdate(): boolean {
    if (this.closed) return false;
    const rt = resolveDshRuntime(this.opts.repoRoot);
    if (!rt) return false;
    const outdated = this.slots.filter((slot) => this.isReady(slot) &&
      (slot.activeBin !== rt.bin || slot.activeVersion !== rt.version));
    if (!outdated.length) return false;

    if (this.keepWarm) {
      // Start one replacement at a time. If the new build cannot boot, retain
      // the other workers instead of taking the entire pool out of service.
      if (!this.slots.every((slot) => this.isReady(slot))) return false;
      const next = outdated.find((slot) => slot.inflight === 0) ?? outdated[0];
      // With no standby, defer the switch until idle rather than rejecting a
      // concurrent turn. The watchdog also checks when there is no traffic.
      if (this.slots.length === 1 && next.inflight > 0) return false;
      next.draining = true;
      this.maybeRotate(next);
    } else {
      // Standalone, on-demand pools have no background replenishment loop.
      for (const slot of outdated) {
        slot.draining = true;
        this.maybeRotate(slot);
      }
    }
    return true;
  }

  getRuntimeInfo(): DshRuntimeInfo | null {
    return resolveDshRuntime(this.opts.repoRoot);
  }

  getStats() {
    const rt = this.getRuntimeInfo();
    const now = Date.now();
    return {
      poolSize: this.poolSize,
      activeWorkers: this.slots.filter((s) => this.isReady(s)).length,
      startingWorkers: this.slots.filter((s) => s.startPromise && !s.ready).length,
      drainingWorkers: this.slots.filter((s) => s.draining).length,
      unhealthyWorkers: this.slots.filter((s) => s.unhealthyUntil > now).length,
      totalInflight: this.slots.reduce((acc, s) => acc + s.inflight, 0),
      totalHandledTasks: this.slots.reduce((acc, s) => acc + s.handledTasks, 0),
      totalWorkerRssMb: Math.round((this.slots.reduce((acc, s) => acc + s.lastRssBytes, 0) / (1024 * 1024)) * 10) / 10,
      dshVersion: rt?.version || null,
      dshSource: rt?.source || 'missing',
      zeroStdioMcp: true,
    };
  }

  setOnCompactionCommitted(cb: (ev: { conversationKey: string; conversationId: string; ownerKey: string; summary: string; taskId?: string }) => void): void {
    this.onCompactionCommitted = cb;
  }

  private buildDaemonPatch(slotId: number): string {
    const bridgeJs = path.join(this.opts.repoRoot, 'packages', 'l1_dsh_engine', 'bridges', 'dsh-daemon-bridge.js');
    const toolsJs = path.join(this.opts.repoRoot, 'packages', 'l1_dsh_engine', 'bridges', 'dsh-mio-tools-plugin.js');
    const inserts: Array<Record<string, unknown>> = [
      { id: 'muse-dsh-daemon', name: bridgeJs },
    ];
    if (fs.existsSync(toolsJs)) {
      inserts.push({ id: 'mio-inprocess-tools', name: toolsJs });
    }
    const compactThresholdRatio = Math.max(0.05, Math.min(0.9, Number(process.env.MIO_COMPACT_THRESHOLD_RATIO || 0.14) || 0.14));
    const compactRetainTokens = Math.max(2048, Number(process.env.MIO_COMPACT_RETAIN_TOKENS || 16384) || 16384);
    const patchDoc: Array<Record<string, unknown>> = [
      ...DISABLED_PLUGINS.map((id) => ({ id, disabled: true })),
      {
        id: 'system-prompt',
        config: {
          includeHarnessIdentity: true,
          includeRuntimeContext: true,
          personaPrefix: 'You are MioAgent, an AI agent powered by the {{model}} model.',
        },
      },
      { id: 'compaction-basic', config: { auto: true, thresholdRatio: compactThresholdRatio, retainTokens: compactRetainTokens } },
      { id: 'llm-deepseek', config: { baseURL: this.opts.llmBaseUrl } },
      { id: 'agent-default-model', config: { provider: 'deepseek-official', model: this.opts.defaultModel } },
      { insert: inserts },
    ];
    const tmpPath = path.join(os.tmpdir(), `mio-dsh-pool-${process.pid}-${slotId}-${crypto.randomBytes(4).toString('hex')}.yml`);
    writeMode0600(tmpPath, `${JSON.stringify(patchDoc, null, 2)}\n`);
    return tmpPath;
  }

  private pickSlot(convKey: string): PoolSlot {
    const now = Date.now();
    const preferred = this.slots[hashSlot(convKey, this.slots.length)];
    if (this.isReady(preferred)) return preferred;
    const ready = this.slots.filter((s) => this.isReady(s));
    const canStart = (s: PoolSlot) => !s.draining && s.unhealthyUntil <= now;
    if (!ready.length && canStart(preferred)) return preferred;
    const pool = ready.length ? ready : this.slots.filter(canStart);
    if (!pool.length) return preferred;
    let best = pool[0];
    for (const s of pool) {
      if (s.inflight < best.inflight) best = s;
    }
    return best;
  }

  private cleanupPatch(slot: PoolSlot): void {
    if (slot.patchPath) {
      try { fs.unlinkSync(slot.patchPath); } catch {}
      slot.patchPath = null;
    }
  }

  async ensureSlotReady(slot: PoolSlot): Promise<void> {
    if (this.closed) throw new Error('DSH_POOL_CLOSED');
    if (this.isReady(slot)) return;
    if (slot.startPromise) return slot.startPromise;
    if (slot.retiring) {
      // Concurrent requests share the same wait during a runtime switch.
      await slot.retiring;
      return this.ensureSlotReady(slot);
    }
    if (slot.proc || slot.draining || slot.unhealthyUntil > Date.now()) throw new Error('DSH_WORKER_UNAVAILABLE');
    if (slot.retryTimer) clearTimeout(slot.retryTimer);
    slot.retryTimer = null;
    const started = performance.now();

    slot.startPromise = (async () => {
      const rt = resolveDshRuntime(this.opts.repoRoot);
      if (!rt) throw new Error('DSH_RUNTIME_MISSING');
      const wsRoot = path.join(os.tmpdir(), `mio-dsh-ws-empty-${process.pid}`);
      fs.mkdirSync(wsRoot, { recursive: true });
      const poolDshHome = this.opts.dshHome
        ? path.resolve(this.opts.dshHome)
        : path.join(os.tmpdir(), `mio-dsh-home-${process.pid}`);
      const poolNpmCache = path.join(poolDshHome, 'npm-cache');
      fs.mkdirSync(path.join(poolDshHome, 'sessions'), { recursive: true });
      fs.mkdirSync(path.join(poolDshHome, 'tmp'), { recursive: true });
      fs.mkdirSync(path.join(poolDshHome, 'cache'), { recursive: true });
      fs.mkdirSync(poolNpmCache, { recursive: true });
      this.cleanupPatch(slot);
      const patchPath = this.buildDaemonPatch(slot.id);
      slot.patchPath = patchPath;
      slot.draining = false;

      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        HOME: poolDshHome,
        DSH_HOME: poolDshHome,
        DSH_TELEMETRY_MODE: 'DISABLED',
        npm_config_cache: poolNpmCache,
        DEEPSEEK_API_KEY: this.opts.llmApiKey || 'sk-placeholder-unused',
        DEEPSEEK_BASE_URL: this.opts.llmBaseUrl,
        OPENAI_API_KEY: this.opts.llmApiKey || 'sk-placeholder-unused',
        OPENAI_BASE_URL: this.opts.llmBaseUrl,
        DSH_MODEL: this.opts.defaultModel,
        MIO_L2_LOOPBACK_URL: this.opts.loopbackUrl,
        MIO_INTERNAL_SECRET: this.opts.internalSecret,
      };

      slot.activeBin = rt.bin;
      slot.activeVersion = rt.version;
      slot.intentionalStop = false;
      slot.consecutivePingMisses = 0;

      const spawnArgs = ['--patch', patchPath];
      if (this.extraPatchPath && fs.existsSync(this.extraPatchPath)) {
        spawnArgs.push('--patch', this.extraPatchPath);
      }
      spawnArgs.push('--profile', 'headless', '--json', '--add-dir', wsRoot, 'daemon');

      const child = spawn(
        rt.bin,
        spawnArgs,
        { cwd: wsRoot, env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      slot.proc = child;
      slot.ready = false;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill('SIGKILL'); } catch {}
          reject(new Error('DSH_POOL_START_TIMEOUT'));
        }, this.startupTimeoutMs);

        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          const s = line.trim();
          if (!s || !s.startsWith('{')) return;
          let ev: DshPoolEvent;
          try { ev = JSON.parse(s) as DshPoolEvent; } catch { return; }

          if (ev.type === 'ready' && !settled && !this.closed && !child.killed && !slot.intentionalStop) {
            settled = true;
            clearTimeout(timer);
            slot.ready = true;
            console.info(`[dsh-pool] worker=${slot.id} ready warmupMs=${Math.round(performance.now() - started)}`);
            resolve();
            return;
          }
          if (ev.type === 'fatal') {
            slot.ready = false;
            child.kill('SIGKILL');
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error('DSH_DAEMON_FATAL'));
            }
            return;
          }
          if ((ev.type === 'pong' || ev.type === 'stats' || ev.type === 'compact_result') && typeof (ev as any).id === 'string') {
            const w = slot.ctrlWaiters.get((ev as any).id);
            if (w) {
              clearTimeout(w.timer);
              slot.ctrlWaiters.delete((ev as any).id);
              if (ev.type === 'stats' && typeof (ev as any).rssBytes === 'number') {
                slot.lastRssBytes = (ev as any).rssBytes;
              }
              w.resolve(ev);
            }
            return;
          }
          if (ev.type === 'compaction_committed') {
            try {
              this.onCompactionCommitted?.({
                conversationKey: String((ev as any).conversationKey || ''),
                conversationId: String((ev as any).conversationId || ''),
                ownerKey: String((ev as any).ownerKey || ''),
                summary: String((ev as any).summary || ''),
                taskId: ev.taskId ? String(ev.taskId) : undefined,
              });
            } catch {}
            return;
          }
          if (ev.taskId) {
            const cb = slot.handlers.get(ev.taskId);
            if (cb) cb(ev);
          }
        });

        // Do not forward daemon diagnostics (potentially sensitive) to chat clients.
        child.stderr.resume();
        child.stdin.on('error', () => {
          if (slot.proc !== child) return;
          slot.ready = false;
          if (!child.killed) child.kill('SIGKILL');
        });
        child.on('error', () => {
          if (slot.proc !== child) return;
          slot.ready = false;
          if (!settled) { settled = true; clearTimeout(timer); reject(new Error('DSH_SPAWN_FAILED')); }
        });

        // 'close' also fires on spawn failures where 'exit' is never emitted.
        child.once('close', (code) => {
          if (slot.proc !== child) return;
          const wasIntentional = slot.intentionalStop;
          slot.retiring = null;
          slot.intentionalStop = false;
          slot.ready = false;
          slot.draining = false;
          slot.proc = null;
          slot.lastRssBytes = 0;
          slot.handledTasks = 0;
          slot.activeBin = null;
          slot.activeVersion = null;
          this.cleanupPatch(slot);
          for (const [tid, cb] of slot.handlers.entries()) {
            this.taskToSlot.delete(tid);
            cb({ type: 'final', taskId: tid, text: '', reason: { kind: 'error', error: { message: `DSH worker exited (code=${code})` } } });
          }
          slot.handlers.clear();
          slot.inflight = 0;
          for (const [id, w] of slot.ctrlWaiters.entries()) {
            clearTimeout(w.timer);
            w.resolve({ type: 'error', id, error: 'WORKER_EXITED' });
          }
          slot.ctrlWaiters.clear();
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`DSH_DAEMON_EXITED_${code}`));
          }
          this.scheduleRestart(slot, !wasIntentional);
        });
      });
    })().catch((err) => {
      if (!slot.proc && !slot.retryTimer && slot.unhealthyUntil <= Date.now()) {
        this.cleanupPatch(slot);
        this.scheduleRestart(slot, true);
      }
      throw err;
    }).finally(() => {
      slot.startPromise = null;
    });

    return slot.startPromise;
  }

  private sendCtrl(slot: PoolSlot, op: 'ping' | 'stats', timeoutMs = 5000): Promise<DshPoolEvent> {
    return new Promise((resolve, reject) => {
      if (!slot.proc || !slot.ready || slot.proc.killed) {
        return reject(new Error('WORKER_NOT_READY'));
      }
      const id = `ctl-${crypto.randomBytes(4).toString('hex')}`;
      const timer = setTimeout(() => {
        slot.ctrlWaiters.delete(id);
        reject(new Error(`${op.toUpperCase()}_TIMEOUT`));
      }, timeoutMs);
      slot.ctrlWaiters.set(id, { resolve, timer });
      slot.proc.stdin.write(`${JSON.stringify({ op, id })}\n`);
    });
  }

  async warmUpAll(): Promise<void> {
    if (this.closed) throw new Error('DSH_POOL_CLOSED');
    this.keepWarm = true;
    await Promise.all(this.slots.map((s) => this.ensureSlotReady(s)));
  }

  async pingSlot(slotIndex = 0): Promise<DshPoolEvent> {
    const slot = this.slots[slotIndex] || this.slots[0];
    await this.ensureSlotReady(slot);
    return this.sendCtrl(slot, 'ping');
  }

  async statsSlot(slotIndex = 0): Promise<DshPoolEvent> {
    const slot = this.slots[slotIndex] || this.slots[0];
    await this.ensureSlotReady(slot);
    return this.sendCtrl(slot, 'stats');
  }

  private maybeRotate(slot: PoolSlot): void {
    if (this.closed || slot.intentionalStop) return;
    if (slot.handledTasks >= this.maxTasksPerWorker || slot.lastRssBytes > this.maxRssBytes) {
      slot.draining = true;
    }
    if (slot.draining && slot.inflight === 0 && slot.proc) {
      const child = slot.proc;
      slot.intentionalStop = true;
      slot.ready = false;
      slot.retiring = new Promise<void>((resolve) => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
        timer.unref();
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
      try { child.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`); } catch { child.kill('SIGKILL'); }
    }
  }

  async runTask(
    req: DshPoolTaskRequest,
    onEvent: (ev: DshPoolEvent) => void,
    signal?: AbortSignal,
  ): Promise<{ text: string; reason?: { kind?: string; error?: { message?: string } }; usage?: Record<string, unknown> }> {
    const started = performance.now();
    this.checkRuntimeUpdate();
    const slot = this.pickSlot(req.conversationKey);
    await this.ensureSlotReady(slot);
    const worker = this.isReady(slot) ? slot.proc : null;
    if (!worker) throw new Error('DSH_WORKER_UNAVAILABLE');
    const first = slot.handledTasks === 0 && slot.inflight === 0;
    const waitMs = Math.round(performance.now() - started);
    if (signal?.aborted) {
      return { text: '', reason: { kind: 'cancelled' } };
    }

    slot.inflight += 1;
    this.taskToSlot.set(req.taskId, slot);

    let abortTimer: NodeJS.Timeout | null = null;
    let forceFinish: ((res: { text: string; reason?: { kind?: string; error?: { message?: string } }; usage?: Record<string, unknown> }) => void) | null = null;
    const onAbort = () => {
      this.cancelTask(req.taskId);
      // Guarantee task settles and releases tenant concurrency lock even if the worker hangs
      if (!abortTimer) {
        abortTimer = setTimeout(() => {
          slot.draining = true;
          forceFinish?.({ text: '', reason: { kind: 'cancelled' } });
        }, 1500);
        if (typeof abortTimer.unref === 'function') abortTimer.unref();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      return await new Promise((resolve) => {
        let accUsage: Record<string, unknown> | undefined;
        let resolved = false;
        const finish = (res: { text: string; reason?: { kind?: string; error?: { message?: string } }; usage?: Record<string, unknown> }) => {
          if (resolved) return;
          resolved = true;
          if (abortTimer) { clearTimeout(abortTimer); abortTimer = null; }
          slot.handlers.delete(req.taskId);
          this.taskToSlot.delete(req.taskId);
          resolve(res);
        };
        forceFinish = finish;

        slot.handlers.set(req.taskId, (ev) => {
          if (ev.type === 'status' && ev.usage) accUsage = ev.usage;
          onEvent(ev);
          if (ev.type === 'final') {
            finish({ text: String(ev.text || ''), reason: ev.reason, usage: accUsage });
          }
        });

        worker.stdin.write(`${JSON.stringify({
          op: 'run',
          taskId: req.taskId,
          conversationKey: req.conversationKey,
          conversationId: req.conversationId,
          tenantId: req.tenantId,
          userId: req.userId,
          ownerKey: req.ownerKey,
          capabilityToken: req.capabilityToken,
          depth: req.depth,
          scope: req.scope,
          model: req.model,
          reasoningEffort: req.reasoningEffort,
          generation: Math.max(1, Number(req.generation || 1)),
          isSubagent: Boolean(req.isSubagent),
          prompt: req.prompt,
          cwd: req.cwd,
          seedMessages: req.seedMessages,
          disposeAfterTurn: req.disposeAfterTurn ?? false,
        })}\n`);
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (first) console.info(`[dsh-pool] worker=${slot.id} firstTaskMs=${Math.round(performance.now() - started)} workerWaitMs=${waitMs}`);
      if (slot.proc === worker) {
        slot.inflight = Math.max(0, slot.inflight - 1);
        slot.handledTasks += 1;
        if (slot.handledTasks % 50 === 0 && this.isReady(slot)) {
          this.sendCtrl(slot, 'stats', 3000).then(() => {
            if (slot.proc === worker) this.maybeRotate(slot);
          }).catch(() => {});
        } else {
          this.maybeRotate(slot);
        }
      }
    }
  }

  cancelTask(taskId: string): boolean {
    const slot = this.taskToSlot.get(taskId);
    if (!slot || !slot.proc || slot.proc.killed) return false;
    try {
      slot.proc.stdin.write(`${JSON.stringify({ op: 'cancel', taskId })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  refreshAuth(conversationKey: string, taskId: string, capabilityToken: string): boolean {
    const slot = this.taskToSlot.get(taskId) || (this.slots.length ? this.pickSlot(conversationKey) : null);
    if (!slot || !slot.proc || !slot.ready || slot.proc.killed) return false;
    try {
      slot.proc.stdin.write(`${JSON.stringify({ op: 'refresh_auth', conversationKey, taskId, capabilityToken })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  steerTask(conversationKey: string, taskId: string, text: string): boolean {
    const slot = this.taskToSlot.get(taskId);
    if (!slot || !slot.proc || !slot.ready || slot.proc.killed) return false;
    try {
      slot.proc.stdin.write(`${JSON.stringify({ op: 'steer', conversationKey, taskId, text })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  injectNote(conversationKey: string, taskId: string, text: string): boolean {
    const slot = this.taskToSlot.get(taskId);
    if (!slot || !slot.proc || !slot.ready || slot.proc.killed) return false;
    try {
      slot.proc.stdin.write(`${JSON.stringify({ op: 'inject', conversationKey, taskId, text })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async compactSession(conversationKey: string, timeoutMs = 45_000): Promise<{ ok: boolean; summary?: string; error?: string }> {
    const slot = this.pickSlot(conversationKey);
    if (!slot || !slot.proc || !slot.ready || slot.proc.killed) {
      return { ok: false, error: 'NO_WARM_WORKER' };
    }
    try {
      const ev = await new Promise<DshPoolEvent>((resolve, reject) => {
        const id = `cmp-${crypto.randomBytes(4).toString('hex')}`;
        const timer = setTimeout(() => {
          slot.ctrlWaiters.delete(id);
          reject(new Error('COMPACT_TIMEOUT'));
        }, timeoutMs);
        slot.ctrlWaiters.set(id, { resolve, timer });
        slot.proc?.stdin.write(`${JSON.stringify({ op: 'compact', id, conversationKey })}\n`);
      });
      if (ev.ok === true && typeof ev.summary === 'string') {
        return { ok: true, summary: ev.summary };
      }
      return { ok: false, error: String(ev.error || 'COMPACT_FAILED') };
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  disposeSession(convKey: string): void {
    for (const slot of this.slots) {
      if (slot.proc && slot.ready && !slot.proc.killed) {
        try { slot.proc.stdin.write(`${JSON.stringify({ op: 'dispose_session', conversationKey: convKey })}\n`); } catch {}
      }
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.stopMaintaining();
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    await Promise.allSettled(this.slots.map((slot) => new Promise<void>((resolve) => {
      slot.intentionalStop = true;
      if (slot.retiring) return resolve(slot.retiring);
      if (!slot.proc) { this.cleanupPatch(slot); return resolve(); }
      const p = slot.proc;
      const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} this.cleanupPatch(slot); resolve(); }, 3000);
      p.once('close', () => { clearTimeout(timer); this.cleanupPatch(slot); resolve(); });
      try { p.stdin.write(`${JSON.stringify({ op: 'shutdown' })}\n`); } catch { try { p.kill('SIGTERM'); } catch {} }
    })));
  }
}
