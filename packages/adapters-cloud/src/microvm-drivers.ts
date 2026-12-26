import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type {
  SandboxCreateOptions,
  SandboxExecResult,
  SandboxProvider,
  SandboxRuntimeDriver,
  SandboxRuntimeType,
  TenantContext,
} from '../../shared-protocol/src/index.ts';

const execFileAsync = promisify(execFile);

/**
 * Unified Kata/containerd MicroVM Driver supporting BOTH Firecracker (`io.containerd.kata-fc.v2`)
 * and Cloud Hypervisor (`io.containerd.kata-clh.v2`) with the exact same OCI Python sandbox image.
 */
export class KataMicroVmDriver implements SandboxRuntimeDriver {
  readonly type: SandboxRuntimeType;
  readonly kataRuntime: string;

  constructor(type: 'firecracker' | 'cloud-hypervisor') {
    this.type = type;
    this.kataRuntime = type === 'firecracker' ? 'io.containerd.kata-fc.v2' : 'io.containerd.kata-clh.v2';
  }

  buildCreateArgs(sessionId: string, opts: SandboxCreateOptions): { containerId: string; args: string[] } {
    const containerId = `mio-${this.type === 'firecracker' ? 'fc' : 'chv'}-${sessionId.replace(/[^A-Za-z0-9_-]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
    const args = [
      '-n', 'mioagent',
      'run', '-d',
      '--runtime', this.kataRuntime,
      '--memory-limit', String(opts.memoryMb * 1024 * 1024),
    ];
    if (!opts.networkEnabled) {
      args.push('--net-host=false');
    }
    if (opts.workDir && this.type === 'cloud-hypervisor') {
      args.push('--mount', `type=bind,src=${opts.workDir},dst=/workspace,options=rbind:rw`);
    }
    args.push(opts.image, containerId, 'sleep', '600');
    return { containerId, args };
  }

  async create(sessionId: string, opts: SandboxCreateOptions): Promise<string> {
    const { containerId, args } = this.buildCreateArgs(sessionId, opts);
    await execFileAsync('ctr', args, { timeout: 20_000 });
    return containerId;
  }

  async exec(sandboxId: string, cmd: string[], timeoutMs: number): Promise<SandboxExecResult> {
    const t0 = Date.now();
    const execId = `exec-${crypto.randomBytes(3).toString('hex')}`;
    try {
      const { stdout, stderr } = await execFileAsync(
        'ctr',
        ['-n', 'mioagent', 'tasks', 'exec', '--exec-id', execId, sandboxId, ...cmd],
        { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }
      );
      return { stdout, stderr, exitCode: 0, durationMs: Date.now() - t0 };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return { stdout: e.stdout ?? '', stderr: e.stderr ?? String(err), exitCode: typeof e.code === 'number' ? e.code : 1, durationMs: Date.now() - t0 };
    }
  }

  async destroy(sandboxId: string): Promise<void> {
    try { await execFileAsync('ctr', ['-n', 'mioagent', 'tasks', 'kill', '-s', 'SIGKILL', sandboxId], { timeout: 5_000 }); } catch { /* noop */ }
    try { await execFileAsync('ctr', ['-n', 'mioagent', 'tasks', 'rm', '-f', sandboxId], { timeout: 5_000 }); } catch { /* noop */ }
    try { await execFileAsync('ctr', ['-n', 'mioagent', 'containers', 'rm', sandboxId], { timeout: 5_000 }); } catch { /* noop */ }
  }
}

export class RemoteSandboxProvider implements SandboxProvider {
  readonly mode = 'remote' as const;
  readonly driverType: SandboxRuntimeType;
  private gatewayUrl: string;

  constructor(gatewayUrl: string, driverType: SandboxRuntimeType) {
    this.gatewayUrl = gatewayUrl.replace(/\/+$/, '');
    this.driverType = driverType;
  }

  async runScript(
    ctx: TenantContext,
    convId: string,
    cmd: string[],
    opts?: { image?: string; memoryMb?: number; timeoutMs?: number }
  ): Promise<SandboxExecResult> {
    const resp = await fetch(`${this.gatewayUrl}/v1/sandboxes/run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-mio-tenant-id': ctx.tenantId,
        'x-mio-owner-key': ctx.ownerKey,
      },
      body: JSON.stringify({
        convId,
        cmd,
        driver: this.driverType,
        image: opts?.image ?? 'mio-py-sandbox:latest',
        memoryMb: opts?.memoryMb ?? 256,
        timeoutMs: opts?.timeoutMs ?? 30_000,
      }),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`REMOTE_SANDBOX_ERROR (${resp.status}): ${text}`);
    }
    return (await resp.json()) as SandboxExecResult;
  }
}