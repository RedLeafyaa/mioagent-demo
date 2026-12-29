import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import type { ControlWsHub } from './ws-hub.ts';

export type ScriptLanguage = 'bash' | 'node' | 'python';

export interface ScriptRunChunk {
  stream: 'stdout' | 'stderr';
  text: string;
  ts: number;
}

export interface ScriptRunRecord {
  id: string;
  ownerKey: string;
  sessionId: string;
  language: ScriptLanguage;
  cmd: string;
  chunks: ScriptRunChunk[];
  output: string;
  status: 'running' | 'done' | 'error' | 'stopped';
  ok?: boolean;
  exitCode?: number;
  elapsedMs?: number;
  timedOut?: boolean;
  stopped?: boolean;
  ts: number;
}

const DEFAULT_DOCKER_IMAGE = process.env.MIO_SCRIPT_SANDBOX_IMAGE || 'dockerdemo/mio-script-sandbox:latest';
const MAX_OUTPUT_CHARS = 32_000;
const MAX_RUNS_PER_OWNER = 20;

function normalizeLanguage(raw: string | undefined): ScriptLanguage {
  const s = String(raw || 'bash').toLowerCase().trim();
  if (s === 'python' || s === 'python3' || s === 'py') return 'python';
  if (s === 'node' || s === 'js' || s === 'javascript') return 'node';
  return 'bash';
}

function forceRemoveContainer(containerName: string): void {
  try {
    const rm = spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
    rm.unref?.();
  } catch {}
}

export class ScriptSandboxRunner {
  private readonly wsHub: ControlWsHub;
  private readonly runsByOwner = new Map<string, ScriptRunRecord[]>();
  private readonly activeProcs = new Map<string, { ownerKey: string; containerName: string; proc: ChildProcessWithoutNullStreams; rec: ScriptRunRecord; stopRequested: boolean; timer: NodeJS.Timeout | null }>();

  constructor(wsHub: ControlWsHub) {
    this.wsHub = wsHub;
  }

  listRuns(ownerKey: string, sessionId = ''): { runs: ScriptRunRecord[]; live: ScriptRunRecord[] } {
    const all = this.runsByOwner.get(ownerKey) || [];
    const filtered = sessionId ? all.filter((r) => !r.sessionId || r.sessionId === sessionId) : all;
    return {
      runs: filtered,
      live: filtered.filter((r) => r.status === 'running'),
    };
  }

  stopRun(ownerKey: string, runId: string): boolean {
    const active = this.activeProcs.get(runId);
    if (!active || active.ownerKey !== ownerKey) return false;
    active.stopRequested = true;
    active.rec.stopped = true;
    active.rec.status = 'stopped';
    forceRemoveContainer(active.containerName);
    try { active.proc.kill('SIGKILL'); } catch {}
    if (active.timer) { clearTimeout(active.timer); active.timer = null; }
    return true;
  }

  async run(
    ownerKey: string,
    sessionId: string,
    opts: { language?: string; code: string; timeoutMs?: number },
  ): Promise<{ ok: boolean; runId: string; status: string; exitCode: number; output: string; timedOut: boolean; stopped: boolean; elapsedMs: number; language: ScriptLanguage }> {
    const language = normalizeLanguage(opts.language);
    const code = String(opts.code || '');
    if (!code.trim()) {
      return { ok: false, runId: '', status: 'error', exitCode: 1, output: 'Empty script code.', timedOut: false, stopped: false, elapsedMs: 0, language };
    }
    const timeoutMs = Math.max(1000, Math.min(60_000, Number(opts.timeoutMs ?? 25_000) || 25_000));
    const runId = `run-${crypto.randomBytes(4).toString('hex')}`;
    const containerName = `mio-script-${runId}`;
    const startedAt = Date.now();
    const rec: ScriptRunRecord = {
      id: runId,
      ownerKey,
      sessionId,
      language,
      cmd: code.trim().slice(0, 1000),
      chunks: [],
      output: '',
      status: 'running',
      ts: startedAt,
    };

    const ownerList = this.runsByOwner.get(ownerKey) || [];
    ownerList.push(rec);
    if (ownerList.length > MAX_RUNS_PER_OWNER) ownerList.splice(0, ownerList.length - MAX_RUNS_PER_OWNER);
    this.runsByOwner.set(ownerKey, ownerList);

    this.wsHub.broadcastOwner(ownerKey, {
      type: 'terminal.start',
      runId,
      sessionId,
      conversationId: sessionId,
      language,
      cmd: rec.cmd,
      ts: startedAt,
    });

    const containerCmd = language === 'python'
      ? ['python3', '-u', '-c', code]
      : language === 'node'
        ? ['node', '-e', code]
        : ['bash', '-lc', code];
    const dockerArgs = [
      'run', '--rm', '--name', containerName, '--network=none', '--memory=256m', '--cpus=0.5',
      '--pids-limit=64', '--entrypoint', containerCmd[0],
      DEFAULT_DOCKER_IMAGE, ...containerCmd.slice(1),
    ];

    return await new Promise((resolve) => {
      let chunkSeq = 0;
      let timedOut = false;
      let settled = false;

      const proc = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      const activeEntry = { ownerKey, containerName, proc, rec, stopRequested: false, timer: null as NodeJS.Timeout | null };
      this.activeProcs.set(runId, activeEntry);

      const pushChunk = (stream: 'stdout' | 'stderr', buf: Buffer) => {
        const text = buf.toString('utf8');
        if (!text) return;
        chunkSeq += 1;
        if (rec.output.length < MAX_OUTPUT_CHARS) {
          rec.output += text.slice(0, MAX_OUTPUT_CHARS - rec.output.length);
        }
        rec.chunks.push({ stream, text, ts: Date.now() });
        if (rec.chunks.length > 400) rec.chunks.splice(0, rec.chunks.length - 400);
        this.wsHub.broadcastOwner(ownerKey, {
          type: 'terminal.chunk',
          runId,
          sessionId,
          conversationId: sessionId,
          stream,
          chunk: text,
          chunkSeq,
          ts: Date.now(),
        });
      };

      proc.stdout.on('data', (d) => pushChunk('stdout', d));
      proc.stderr.on('data', (d) => pushChunk('stderr', d));

      activeEntry.timer = setTimeout(() => {
        timedOut = true;
        forceRemoveContainer(containerName);
        try { proc.kill('SIGKILL'); } catch {}
      }, timeoutMs);
      if (typeof activeEntry.timer.unref === 'function') activeEntry.timer.unref();

      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        if (activeEntry.timer) { clearTimeout(activeEntry.timer); activeEntry.timer = null; }
        this.activeProcs.delete(runId);
        const elapsedMs = Date.now() - startedAt;
        const stopped = activeEntry.stopRequested;
        const ok = !stopped && !timedOut && exitCode === 0;
        rec.status = stopped ? 'stopped' : (ok ? 'done' : 'error');
        rec.ok = ok;
        rec.exitCode = exitCode;
        rec.elapsedMs = elapsedMs;
        rec.timedOut = timedOut;
        rec.stopped = stopped;
        this.wsHub.broadcastOwner(ownerKey, {
          type: 'terminal.done',
          runId,
          sessionId,
          conversationId: sessionId,
          ok,
          exitCode,
          elapsedMs,
          timedOut,
          stopped,
          ts: Date.now(),
        });
        resolve({ ok, runId, status: rec.status, exitCode, output: rec.output, timedOut, stopped, elapsedMs, language });
      };

      proc.on('error', (err) => {
        pushChunk('stderr', Buffer.from(`Sandbox launch error: ${err.message}\n`));
        finish(-1);
      });
      proc.on('close', (code) => finish(typeof code === 'number' ? code : -1));
    });
  }
}
