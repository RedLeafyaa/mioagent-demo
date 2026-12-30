import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

interface StreamCfg {
  containerName: string; width: number; height: number; fps: number; qscale: number; offsetX: number;
}

export class X11DesktopStreamer {
  private proc: ChildProcess | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private cfg: StreamCfg | null = null;
  private stopping = false;

  isRunningWith(containerName: string, o: { width: number; height: number; fps: number; qscale: number; offsetX?: number }): boolean {
    if (!this.proc || this.proc.killed || this.proc.exitCode !== null || !this.cfg) return false;
    const ox = Math.max(0, Math.round(o.offsetX ?? 0));
    return this.cfg.containerName === containerName && this.cfg.width === o.width &&
      this.cfg.height === o.height && this.cfg.fps === o.fps && this.cfg.qscale === o.qscale &&
      this.cfg.offsetX === ox;
  }

  start(
    containerName: string,
    opts: { width: number; height: number; fps: number; qscale: number; offsetX?: number },
    onFrame: (jpeg: Buffer) => void,
    onExit?: () => void
  ): void {
    const offsetX = Math.max(0, Math.round(opts.offsetX ?? 0));
    if (this.isRunningWith(containerName, { ...opts, offsetX })) return;
    this.stop();
    this.stopping = false;
    const ffCmd = `exec 3<&0; ffmpeg -loglevel error -threads 1 -filter_threads 1 -filter_complex_threads 1 -f x11grab -framerate ${opts.fps} -video_size ${opts.width}x${opts.height} -i :99.0+${offsetX},0 -pix_fmt yuvj420p -threads 1 -f mjpeg -q:v ${opts.qscale} pipe:1 </dev/null & P=$!; (cat <&3 >/dev/null 2>&1; kill -TERM $P 2>/dev/null) & W=$!; wait $P; kill $W 2>/dev/null`;
    const args = ['exec', '-i', containerName, 'bash', '-c', ffCmd];
    const p = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    this.cfg = { containerName, ...opts, offsetX };
    this.buf = Buffer.alloc(0);
    p.on('exit', () => { if (this.proc === p) { this.proc = null; this.cfg = null; if (!this.stopping) onExit?.(); } });
    const resetStreamer = () => {
      if (this.proc === p) {
        this.proc = null;
        this.cfg = null;
        this.buf = Buffer.alloc(0);
        if (!this.stopping) onExit?.();
      }
    };
    p.on('error', resetStreamer);
    p.stdin?.on('error', resetStreamer);
    p.stdout?.on('error', resetStreamer);
    p.stdout?.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      while (true) {
        const start = this.buf.indexOf(Buffer.from([0xff, 0xd8]));
        if (start === -1) { this.buf = Buffer.alloc(0); break; }
        const end = this.buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
        if (end === -1) { if (start > 0) this.buf = this.buf.subarray(start); break; }
        const frame = Buffer.from(this.buf.subarray(start, end + 2));
        this.buf = this.buf.subarray(end + 2);
        onFrame(frame);
      }
    });
  }

  stop(): void {
    this.stopping = true;
    if (this.proc) { try { this.proc.stdin?.end(); } catch {} try { this.proc.kill('SIGTERM'); } catch {} this.proc = null; }
    this.cfg = null;
    this.buf = Buffer.alloc(0);
  }
}

export async function captureX11DesktopFrame(containerName: string, width: number, height: number, offsetX = 0): Promise<Buffer> {
  const ox = Math.max(0, Math.round(offsetX));
  const { stdout } = await execFileAsync(
    'docker',
    [
      'exec', containerName,
      'ffmpeg', '-loglevel', 'error', '-threads', '1', '-filter_threads', '1', '-filter_complex_threads', '1',
      '-f', 'x11grab', '-video_size', `${width}x${height}`, '-i', `:99.0+${ox},0`,
      '-vframes', '1', '-pix_fmt', 'yuvj420p', '-threads', '1', '-f', 'mjpeg', '-q:v', '4', 'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 10_000 }
  );
  return stdout as unknown as Buffer;
}

const KEY_MAP: Record<string, string> = {
  Enter: 'Return', Backspace: 'BackSpace', Delete: 'Delete', Escape: 'Escape', Tab: 'Tab',
  ' ': 'space', Spacebar: 'space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Home: 'Home', End: 'End', PageUp: 'Page_Up', PageDown: 'Page_Down', Insert: 'Insert',
  F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4', F5: 'F5', F6: 'F6', F7: 'F7', F8: 'F8', F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',
};
const SKIP_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'Process', 'Dead', 'Unidentified']);

const WORKER_SH = [
  'while IFS= read -r line; do',
  '  op="${line%% *}"',
  '  rest="${line#* }"',
  '  case "$op" in',
  '    MD) read -r x y b <<< "$rest"; timeout -k 0.5 1.5 xdotool mousemove "$x" "$y" mousedown "$b" >/dev/null 2>&1 || true ;;',
  '    MU) read -r x y b <<< "$rest"; timeout -k 0.5 1.5 xdotool mousemove "$x" "$y" mouseup "$b" >/dev/null 2>&1 || true ;;',
  '    MM) read -r x y <<< "$rest"; timeout -k 0.5 1.5 xdotool mousemove "$x" "$y" >/dev/null 2>&1 || true ;;',
  '    RA) timeout -k 0.5 1 xdotool mouseup 1 mouseup 2 mouseup 3 >/dev/null 2>&1 || true ;;',
  '    WH) read -r x y b c <<< "$rest"; timeout -k 0.5 1.5 xdotool mousemove "$x" "$y" click --repeat "$c" --delay 15 "$b" >/dev/null 2>&1 || true ;;',
  '    KY) timeout -k 0.5 1.5 xdotool key --clearmodifiers "$rest" >/dev/null 2>&1 || true ;;',
  '    TX) txt="$(printf "%s" "$rest" | base64 -d)"; timeout -k 0.5 1.5 xdotool type --clearmodifiers --delay 1 -- "$txt" >/dev/null 2>&1 || true ;;',
  '    PA) printf "%s" "$rest" | base64 -d | timeout -k 0.5 1.5 xclip -selection clipboard -i >/dev/null 2>&1 || true; sleep 0.05; timeout -k 0.5 1.5 xdotool key --clearmodifiers ctrl+v >/dev/null 2>&1 || true ;;',
  '  esac',
  '  printf "OK\\n"',
  'done',
].join('\n');

interface WorkerState {
  proc: ChildProcess | null;
  stdoutBuf: string;
  queue: string[];
  pendingMove: { x: number; y: number } | null;
  inFlight: boolean;
  watchdog: NodeJS.Timeout | null;
  pressedButtons: Set<string>;
  pressedInTabBar: boolean;
}

const workers = new Map<string, WorkerState>();

function clearWatchdog(w: WorkerState): void {
  if (w.watchdog) {
    clearTimeout(w.watchdog);
    w.watchdog = null;
  }
}

function getOrCreateState(containerName: string): WorkerState {
  let w = workers.get(containerName);
  if (!w) {
    w = {
      proc: null,
      stdoutBuf: '',
      queue: [],
      pendingMove: null,
      inFlight: false,
      watchdog: null,
      pressedButtons: new Set(),
      pressedInTabBar: false,
    };
    workers.set(containerName, w);
  }
  return w;
}

function spawnWorker(containerName: string, w: WorkerState): ChildProcess {
  const p = spawn('docker', ['exec', '-i', '-e', 'DISPLAY=:99', containerName, 'bash', '-c', WORKER_SH], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  w.proc = p;
  w.stdoutBuf = '';
  w.inFlight = false;
  clearWatchdog(w);

  p.on('error', () => {
    if (w.proc === p) {
      clearWatchdog(w);
      w.proc = null;
      w.inFlight = false;
      w.stdoutBuf = '';
    }
  });

  p.stdin?.on('error', () => {
    if (w.proc === p) {
      clearWatchdog(w);
      w.proc = null;
      w.inFlight = false;
      w.stdoutBuf = '';
    }
  });

  p.stdout?.on('error', () => {
    if (w.proc === p) {
      clearWatchdog(w);
      w.proc = null;
      w.inFlight = false;
      w.stdoutBuf = '';
    }
  });

  p.stdout?.on('data', (chunk: Buffer) => {
    if (w.proc !== p) return;
    w.stdoutBuf += chunk.toString('utf8');
    let nlIdx: number;
    while ((nlIdx = w.stdoutBuf.indexOf('\n')) !== -1) {
      const line = w.stdoutBuf.slice(0, nlIdx).trim();
      w.stdoutBuf = w.stdoutBuf.slice(nlIdx + 1);
      if (line === 'OK') {
        clearWatchdog(w);
        w.inFlight = false;
        pumpWorker(containerName, w);
      }
    }
  });

  p.on('exit', () => {
    if (w.proc === p) {
      clearWatchdog(w);
      w.proc = null;
      w.inFlight = false;
      w.stdoutBuf = '';
    }
  });

  return p;
}

function ensureWorker(containerName: string, w: WorkerState): ChildProcess | null {
  if (!w.proc || w.proc.killed || w.proc.exitCode !== null || !w.proc.stdin?.writable || w.proc.stdin?.destroyed) {
    spawnWorker(containerName, w);
  }
  return w.proc;
}

function pumpWorker(containerName: string, w: WorkerState): void {
  if (w.inFlight) return;
  let cmd: string | null = null;
  if (w.queue.length > 0) {
    cmd = w.queue.shift()!;
  } else if (w.pendingMove) {
    const mv = w.pendingMove;
    w.pendingMove = null;
    cmd = `MM ${mv.x} ${mv.y}`;
  }
  if (!cmd) return;

  const p = ensureWorker(containerName, w);
  const stdin = p?.stdin;
  if (!p || !stdin || !stdin.writable || stdin.destroyed) return;

  w.inFlight = true;
  clearWatchdog(w);
  w.watchdog = setTimeout(() => {
    if (w.proc !== p) return;
    w.watchdog = null;
    try { p.kill('SIGKILL'); } catch {}
    w.proc = null;
    w.inFlight = false;
    w.stdoutBuf = '';
    w.pendingMove = null;
    w.pressedButtons.clear();
    // Prepend release-all so any stuck X11 mouse grab is cleared on the fresh worker.
    w.queue.unshift('RA');
    if (w.queue.length > 32) w.queue.length = 32;
    pumpWorker(containerName, w);
  }, 2500);
  if (typeof w.watchdog.unref === 'function') w.watchdog.unref();

  try {
    stdin.write(`${cmd}\n`);
  } catch {
    clearWatchdog(w);
    w.inFlight = false;
    try { p.kill('SIGKILL'); } catch {}
    if (w.proc === p) w.proc = null;
  }
}

function enqueueCmd(containerName: string, w: WorkerState, cmd: string): void {
  if (w.queue.length >= 32) {
    // Drop oldest non-release command if saturated so mouseup/RA never get dropped.
    const dropIdx = w.queue.findIndex((c) => !c.startsWith('MU ') && c !== 'RA');
    if (dropIdx >= 0) w.queue.splice(dropIdx, 1);
    else w.queue.shift();
  }
  w.queue.push(cmd);
  pumpWorker(containerName, w);
}

export function releaseX11Buttons(containerName: string): void {
  const w = workers.get(containerName);
  if (!w) return;
  w.pendingMove = null;
  w.pressedButtons.clear();
  w.pressedInTabBar = false;
  enqueueCmd(containerName, w, 'RA');
}

export function clearX11InputQueue(containerName: string): void {
  const w = workers.get(containerName);
  if (w) {
    clearWatchdog(w);
    w.queue.length = 0;
    w.pendingMove = null;
    w.pressedButtons.clear();
    w.pressedInTabBar = false;
    if (w.proc) { try { w.proc.kill('SIGKILL'); } catch {} w.proc = null; }
  }
  workers.delete(containerName);
}

export async function forwardX11Input(
  containerName: string,
  ev: Record<string, unknown>,
  bounds?: { width: number; height: number; offsetX: number },
): Promise<void> {
  const w = getOrCreateState(containerName);
  const kind = String(ev.kind ?? '');
  const maxW = Math.max(1, Math.round(bounds?.width ?? 1280));
  const maxH = Math.max(1, Math.round(bounds?.height ?? 800));
  const offsetX = Math.max(0, Math.round(bounds?.offsetX ?? 0));
  const localX = Math.max(0, Math.min(maxW - 1, Math.round(Number(ev.x ?? 0))));
  const localY = Math.max(0, Math.min(maxH - 1, Math.round(Number(ev.y ?? 0))));
  const x = offsetX + localX;
  const y = localY;

  if (kind === 'mouse') {
    const t = String(ev.type ?? 'mousePressed');
    const btn = ev.button === 'right' ? '3' : ev.button === 'middle' ? '2' : '1';
    if (t === 'mousePressed') {
      w.pressedButtons.add(btn);
      if (localY < 40) w.pressedInTabBar = true;
      enqueueCmd(containerName, w, `MD ${x} ${y} ${btn}`);
    } else if (t === 'mouseReleased') {
      w.pressedButtons.delete(btn);
      if (w.pressedButtons.size === 0) w.pressedInTabBar = false;
      w.pendingMove = null;
      enqueueCmd(containerName, w, `MU ${x} ${y} ${btn}`);
    } else {
      // Block tab-bar drag motion to prevent detaching tabs or moving windows across slots.
      if (w.pressedInTabBar) return;
      // Latest-wins coalescing prevents drag mousemove flooding from freezing X11.
      w.pendingMove = { x, y };
      pumpWorker(containerName, w);
    }
  } else if (kind === 'wheel') {
    const dy = Number(ev.deltaY ?? 0), dx = Number(ev.deltaX ?? 0);
    const horiz = Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0;
    const delta = horiz ? dx : dy;
    if (delta === 0) return;
    const btn = horiz ? (dx > 0 ? '7' : '6') : (dy > 0 ? '5' : '4');
    const clicks = Math.max(1, Math.min(3, Math.round(Math.abs(delta) / 100)));
    enqueueCmd(containerName, w, `WH ${x} ${y} ${btn} ${clicks}`);
  } else if (kind === 'key') {
    const text = typeof ev.text === 'string' ? ev.text : '';
    const key = String(ev.key ?? '');
    const ctrl = Boolean(ev.ctrlKey), alt = Boolean(ev.altKey), shift = Boolean(ev.shiftKey), meta = Boolean(ev.metaKey);
    if (text && ev.type === 'insertText' && !ctrl && !alt && !meta) {
      const op = (/[^\x00-\x7f]/.test(text) || text.includes('\n')) ? 'PA' : 'TX';
      enqueueCmd(containerName, w, `${op} ${Buffer.from(text, 'utf8').toString('base64')}`);
      return;
    }
    if (!key || SKIP_KEYS.has(key)) return;
    const mapped = KEY_MAP[key] ?? (key.length === 1 ? key.toLowerCase() : '');
    if (!mapped) return;
    const parts: string[] = [];
    if (ctrl || meta) parts.push('ctrl');
    if (alt) parts.push('alt');
    if (shift && (ctrl || alt || meta || key in KEY_MAP)) parts.push('shift');
    parts.push(mapped);
    enqueueCmd(containerName, w, `KY ${parts.join('+')}`);
  }
}