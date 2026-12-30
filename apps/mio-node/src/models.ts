import fs from 'node:fs';
import path from 'node:path';

export interface ModelSpec {
  id: string;
  name: string;
  label: string;
  provider: string;
  upstreamModel: string;
  vision: boolean;
  thinkingCapability: {
    mode: 'always_on' | 'toggleable' | 'effort' | 'none';
    defaultEnabled: boolean;
    levels?: string[];
    defaultEffort?: string;
  };
  tags: string[];
}

export const DEFAULT_MODELS: ModelSpec[] = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    label: 'DeepSeek-V4.1-Flash',
    provider: 'deepseek-official',
    upstreamModel: 'deepseek-v4.1-flash',
    vision: true,
    thinkingCapability: { mode: 'always_on', defaultEnabled: true },
    tags: ['fast', 'vision', 'reasoning'],
  },
  {
    id: 'kimi-k3.2-flash',
    name: 'Kimi-K3.2-Flash',
    label: 'Kimi-K3.2-Flash',
    provider: 'kimi',
    upstreamModel: 'kimi-k3.2-flash',
    vision: true,
    thinkingCapability: { mode: 'always_on', defaultEnabled: true },
    tags: ['fast', 'reasoning'],
  },
  {
    id: 'minimax-m4',
    name: 'MiniMax-M4',
    label: 'MiniMax-M4',
    provider: 'minimax',
    upstreamModel: 'minimax-m4',
    vision: true,
    thinkingCapability: { mode: 'always_on', defaultEnabled: true },
    tags: ['reasoning'],
  },
];

export interface LlmConfig {
  apiKey: string;
  baseUrl: string;
  defaultModel: string;
}

export function loadLlmConfig(repoRoot: string): LlmConfig {
  const envMap: Record<string, string> = {};
  const envFile = process.env.MIRROR_MODEL_ENV || path.join(repoRoot, 'dsh-standalone', 'config', 'model.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const idx = s.indexOf('=');
      if (idx > 0) {
        const k = s.slice(0, idx).trim();
        let v = s.slice(idx + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        envMap[k] = v;
      }
    }
  }
  return {
    apiKey: process.env.DEEPSEEK_API_KEY || envMap.DEEPSEEK_API_KEY || '',
    baseUrl: (process.env.DEEPSEEK_BASE_URL || envMap.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, ''),
    defaultModel: process.env.MIRROR_DEFAULT_MODEL || envMap.MIRROR_DEFAULT_MODEL || DEFAULT_MODELS[0].id,
  };
}
