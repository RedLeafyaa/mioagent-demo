/**
 * mirror-gateway/artifacts/store.js
 *
 * v3.7 — Artifacts (交付物): files the agent produced inside the conversation's
 * tenant-scoped stable workspace. This store is a *view* over the filesystem:
 * it scans stableWorkspace(tenantId, userId, conversationId) directly and
 * never keeps its own index file, so files created by the agent appear immediately.
 *
 * Zero third-party dependencies. Node 24 ESM.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stableWorkspace } from '../agent-core/agent-runner.js';

const MAX_ITEMS = 100;

// Directories that must never be surfaced as artifacts.
const EXCLUDED_DIRS = new Set(['uploads', 'node_modules']);

// Defense in depth: never list or read sensitive project/config names even if
// one somehow appears inside a workspace (dotfiles are also excluded).
const SENSITIVE_NAME_RE = /(^|[._-])env([._-]|$)|secret|credential|token|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|^id_(rsa|ed25519|ecdsa|dsa)|\.pem$|\.key$|\.p12$|\.pfx$/i;

function isSensitivePart(part) {
  return part === '.' || part === '..' || part.startsWith('.') || SENSITIVE_NAME_RE.test(part);
}

const KIND_BY_EXT = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image',
  md: 'document', txt: 'document', docx: 'document', pdf: 'document',
  csv: 'data', json: 'data', xlsx: 'data',
  js: 'code', ts: 'code', py: 'code', html: 'code', css: 'code',
};

const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  js: 'text/javascript; charset=utf-8',
  ts: 'text/plain; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
};

function extOf(name) {
  const dot = String(name || '').lastIndexOf('.');
  return dot > 0 ? String(name).slice(dot + 1).toLowerCase() : '';
}

function kindOf(name) {
  return KIND_BY_EXT[extOf(name)] || 'other';
}

function mimeOf(name) {
  return MIME_BY_EXT[extOf(name)] || 'application/octet-stream';
}

/** Stable, collision-resistant display id derived from the relative path. */
function idOf(relPath) {
  return crypto.createHash('sha1').update(relPath).digest('hex').slice(0, 12);
}

function workspaceOf(ctx) {
  const tenantId = ctx && typeof ctx.tenantId === 'string' && ctx.tenantId ? ctx.tenantId : 'default';
  const userId = ctx && typeof ctx.userId === 'string' && ctx.userId ? ctx.userId : 'default';
  const conversationId =
    ctx && typeof ctx.conversationId === 'string' && ctx.conversationId
      ? ctx.conversationId
      : 'default';
  try {
    return stableWorkspace(tenantId, userId, conversationId);
  } catch {
    // Invalid identity/path (e.g. `.`/`..`) is treated as an empty workspace,
    // never as a path outside the fixed workspace root.
    return null;
  }
}

/** POSIX-style relative path (safe inside URLs / query strings). */
function toRelPath(workspace, absolute) {
  return path.relative(workspace, absolute).split(path.sep).join('/');
}

/**
 * Walk a directory tree, skipping excluded dirs, hidden entries and symlinks.
 */
function collectFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = entry.name;
      // Hidden files / dirs, sensitive names, excluded dirs and symlinks are
      // never artifacts.
      if (name.startsWith('.') || SENSITIVE_NAME_RE.test(name)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(name.toLowerCase())) continue;
        stack.push(path.join(dir, name));
        continue;
      }
      if (!entry.isFile()) continue;
      const absolute = path.join(dir, name);
      let stat;
      try {
        stat = fs.statSync(absolute);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      out.push({ absolute, stat });
    }
  }
  return out;
}

export class ArtifactStore {
  /**
   * List artifact files in the conversation workspace.
   *
   * @param {{userId?:string,conversationId?:string,tenantId?:string}} ctx
   * @returns {Array<{id:string,name:string,relPath:string,size:number,mtime:number,kind:string}>}
   */
  list(ctx) {
    const workspace = workspaceOf(ctx);
    if (!workspace) return [];
    const files = collectFiles(workspace);
    const items = files.map(({ absolute, stat }) => {
      const relPath = toRelPath(workspace, absolute);
      const name = path.basename(absolute);
      return {
        id: idOf(relPath),
        name,
        relPath,
        // v68 (DATA P2-5): do not expose the host absolute path in the API
        // response. Callers use relPath for download/delete.
        size: Number.isFinite(stat.size) ? stat.size : 0,
        mtime: Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : 0,
        kind: kindOf(name),
      };
    });
    items.sort((a, b) => b.mtime - a.mtime);
    return items.slice(0, MAX_ITEMS);
  }

  /**
   * Read an artifact file for download.
   *
   * @param {{userId?:string,conversationId?:string,tenantId?:string}} ctx
   * @param {string} relPath
   * @returns {{ok:true,buffer:Buffer,name:string,mime:string}|{ok:false,error:string,message:string}}
   */
  read(ctx, relPath) {
    const resolved = resolveWithContext(ctx, relPath);
    if (!resolved) {
      return { ok: false, error: 'INVALID_PATH', message: '无效的交付物路径' };
    }
    const check = statInsideWorkspace(resolved);
    if (!check.ok) return check;
    try {
      const buffer = fs.readFileSync(check.target);
      return {
        ok: true,
        buffer,
        name: path.basename(check.target),
        mime: mimeOf(check.target),
      };
    } catch {
      return { ok: false, error: 'READ_FAILED', message: '读取交付物失败' };
    }
  }

  /**
   * Delete an artifact file.
   *
   * @param {{userId?:string,conversationId?:string,tenantId?:string}} ctx
   * @param {string} relPath
   * @returns {{ok:true,relPath:string}|{ok:false,error:string,message:string}}
   */
  remove(ctx, relPath) {
    const resolved = resolveWithContext(ctx, relPath);
    if (!resolved) {
      return { ok: false, error: 'INVALID_PATH', message: '无效的交付物路径' };
    }
    const check = statInsideWorkspace(resolved);
    if (!check.ok) return check;
    try {
      fs.unlinkSync(check.target);
      return { ok: true, relPath: resolved.relPath };
    } catch {
      return { ok: false, error: 'DELETE_FAILED', message: '删除交付物失败' };
    }
  }
}

/**
 * Validate relPath against the ctx-derived workspace and return the resolved
 * absolute file path. Shared by read() and remove().
 */
function resolveWithContext(ctx, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  const clean = relPath.trim();
  if (path.isAbsolute(clean)) return null;
  if (/^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith('\\\\')) return null;
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return null;
  if (parts.some((part) => isSensitivePart(part))) return null;
  const workspace = workspaceOf(ctx);
  if (!workspace) return null;
  return { relPath: clean, workspace };
}

/** Confirm target is a regular file whose real path stays inside the workspace. */
function statInsideWorkspace({ relPath, workspace }) {
  const target = path.resolve(workspace, relPath);
  const prefix = workspace.endsWith(path.sep) ? workspace : `${workspace}${path.sep}`;
  if (target !== workspace && !target.startsWith(prefix)) {
    return { ok: false, error: 'FORBIDDEN', message: '路径越界' };
  }
  let realRoot;
  let realTarget;
  try {
    realRoot = fs.realpathSync(workspace);
    realTarget = fs.realpathSync(target);
  } catch {
    return { ok: false, error: 'NOT_FOUND', message: '交付物不存在' };
  }
  const realPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (realTarget !== realRoot && !realTarget.startsWith(realPrefix)) {
    return { ok: false, error: 'FORBIDDEN', message: '路径越界' };
  }
  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return { ok: false, error: 'NOT_FOUND', message: '交付物不存在' };
  }
  if (!stat.isFile()) {
    return { ok: false, error: 'NOT_A_FILE', message: '不是文件' };
  }
  return { ok: true, target: realTarget };
}

export default ArtifactStore;
