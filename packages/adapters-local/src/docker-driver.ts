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

export class NoopRuntimeDriver implements SandboxRuntimeDriver {
  readonly type: SandboxRuntimeType = 'none';
  async create(): Promise<string> {
    throw new Error('SANDBOX_DISABLED: script sandbox is disabled in current profile (MIO_PROFILE=slim)');
  }
  async exec(): Promise<SandboxExecResult> {
    throw new Error('SANDBOX_DISABLED');
  }
  async destroy(): Promise<void> {}
}

export class DockerRuntimeDriver implements SandboxRuntimeDriver {
  readonly type: SandboxRuntimeType = 'docker';

  async create(sessionId: string, opts: SandboxCreateOptions): Promise<string> {
    const name = `mio-sbx-${sessionId.replace(/[^A-Za-z0-9_-]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
    const args = [
      'run', '-d', '--rm', '--init',
      '--name', name,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges:true',
      '--read-only',
      `--memory=${opts.memoryMb}m`,
      `--cpus=${opts.vcpu}`,
      '--pids-limit=64',
      '--tmpfs', '/tmp:size=64m',
      '--tmpfs', '/workspace:size=128m',
    ];
    if (!opts.networkEnabled) {
      args.push('--network=none');
    }
    args.push(opts.image, 'sleep', '600');
    await execFileAsync('docker', args, { timeout: 20_000 });
    return name;
  }

  async exec(sandboxId: string, cmd: string[], timeoutMs: number): Promise<SandboxExecResult> {
    const t0 = Date.now();
    try {
      const { stdout, stderr } = await execFileAsync('docker', ['exec', sandboxId, ...cmd], {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      });
      return { stdout, stderr, exitCode: 0, durationMs: Date.now() - t0 };
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return {
        stdout: e.stdout ?? '',
        stderr: e.stderr ?? String(err),
        exitCode: typeof e.code === 'number' ? e.code : 1,
        durationMs: Date.now() - t0,
      };
    }
  }

  async destroy(sandboxId: string): Promise<void> {
    try {
      await execFileAsync('docker', ['rm', '-f', sandboxId], { timeout: 10_000 });
    } catch { /* already gone */ }
  }
}

export class LocalSandboxProvider implements SandboxProvider {
  readonly mode: 'local' | 'disabled';
  readonly driverType: SandboxRuntimeType;
  private driver: SandboxRuntimeDriver;

  constructor(driver: SandboxRuntimeDriver) {
    this.driver = driver;
    this.driverType = driver.type;
    this.mode = driver.type === 'none' ? 'disabled' : 'local';
  }

  async runScript(
    ctx: TenantContext,
    convId: string,
    cmd: string[],
    opts?: { image?: string; memoryMb?: number; timeoutMs?: number }
  ): Promise<SandboxExecResult> {
    if (this.driver.type === 'none') {
      throw new Error('SANDBOX_DISABLED: script sandbox is disabled');
    }
    const sandboxId = await this.driver.create(`${ctx.tenantId}-${convId}`, {
      image: opts?.image ?? 'mio-py-sandbox:latest',
      memoryMb: opts?.memoryMb ?? 256,
      vcpu: 0.5,
      networkEnabled: false,
      tenantId: ctx.tenantId,
      ownerKey: ctx.ownerKey,
    });
    try {
      return await this.driver.exec(sandboxId, cmd, opts?.timeoutMs ?? 30_000);
    } finally {
      await this.driver.destroy(sandboxId);
    }
  }
}