import crypto from 'node:crypto';
import type { SqliteKvStore } from '../storage.ts';
import type { ControlWsHub } from '../ws-hub.ts';

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface QuestionItem {
  id: string;
  header?: string;
  question: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

export interface QuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
  skipped?: boolean;
}

export interface QuestionCardRecord {
  id: string;
  ownerKey: string;
  conversationId: string;
  taskId?: string;
  questions: QuestionItem[];
  status: 'pending' | 'answered' | 'skipped' | 'dismissed';
  answers?: QuestionAnswerItem[];
  createdAt: number;
  answeredAt?: number;
}

const MAX_QUESTIONS_PER_CARD = 6;
const MAX_OPTIONS_PER_QUESTION = 8;
const MAX_CARDS_PER_OWNER = 100;

function normalizeOptions(rawOptions: unknown): QuestionOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const out: QuestionOption[] = [];
  for (const raw of rawOptions) {
    if (out.length >= MAX_OPTIONS_PER_QUESTION) break;
    if (typeof raw === 'string') {
      const label = raw.trim().slice(0, 120);
      if (label) out.push({ label });
    } else if (raw && typeof raw === 'object') {
      const obj = raw as Record<string, any>;
      const label = String(obj.label ?? obj.text ?? obj.title ?? obj.value ?? '').trim().slice(0, 120);
      if (!label) continue;
      const desc = String(obj.description ?? obj.desc ?? obj.detail ?? '').trim().slice(0, 240);
      out.push(desc ? { label, description: desc } : { label });
    }
  }
  return out;
}

export function normalizeQuestions(rawInput: Record<string, any> | null | undefined): QuestionItem[] {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const rawList = Array.isArray(input.questions) && input.questions.length
    ? input.questions
    : (input.question ? [input] : []);
  const out: QuestionItem[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < rawList.length && out.length < MAX_QUESTIONS_PER_CARD; i += 1) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object') continue;
    const obj = raw as Record<string, any>;
    const question = String(obj.question ?? obj.prompt ?? obj.title ?? '').trim().slice(0, 400);
    if (!question) continue;
    let id = String(obj.id || `q${i + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || `q${i + 1}`;
    while (usedIds.has(id)) id = `${id}_${i + 1}`;
    usedIds.add(id);
    const header = String(obj.header ?? '').trim().slice(0, 60);
    const options = normalizeOptions(obj.options);
    const multiSelect = Boolean(obj.multi_select ?? obj.multiSelect);
    out.push({
      id,
      ...(header ? { header } : {}),
      question,
      options,
      ...(multiSelect ? { multiSelect: true } : {}),
    });
  }
  return out;
}

function formatAnswerLabel(q: QuestionItem, selectedLabel: string): string {
  const match = q.options.find((o) => o.label === selectedLabel);
  if (match && match.description && match.description.trim() && match.description.trim() !== match.label.trim()) {
    return `${match.label}（${match.description.trim()}）`;
  }
  return selectedLabel;
}

function buildFormattedPrompt(
  questions: QuestionItem[],
  answers: QuestionAnswerItem[],
  skipped: boolean,
  lang: 'en' | 'zh-CN',
): string {
  if (skipped) {
    return lang === 'en'
      ? 'Skipped the options above — please proceed with your recommended default.'
      : '跳过以上选项，请按你认为最合适的方式继续。';
  }
  const byId = new Map(answers.map((a) => [a.id, a]));
  if (questions.length === 1) {
    const q = questions[0];
    const ans = byId.get(q.id);
    const sel = (ans?.selected || []).map((l) => formatAnswerLabel(q, l)).filter(Boolean);
    const custom = String(ans?.custom || '').trim();
    if (!sel.length && !custom) {
      return lang === 'en'
        ? 'Skipped the options above — please proceed with your recommended default.'
        : '跳过以上选项，请按你认为最合适的方式继续。';
    }
    if (sel.length && custom) {
      return lang === 'en'
        ? `My choice: ${sel.join(', ')} (note: ${custom})`
        : `我选择：${sel.join('、')}（补充：${custom}）`;
    }
    if (sel.length) {
      return lang === 'en' ? `My choice: ${sel.join(', ')}` : `我选择：${sel.join('、')}`;
    }
    return lang === 'en' ? `My answer: ${custom}` : `我的回答：${custom}`;
  }
  const lines: string[] = [];
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const ans = byId.get(q.id);
    const sel = (ans?.selected || []).map((l) => formatAnswerLabel(q, l)).filter(Boolean);
    const custom = String(ans?.custom || '').trim();
    const parts: string[] = [];
    if (sel.length) parts.push(sel.join(lang === 'en' ? ', ' : '、'));
    if (custom) parts.push(custom);
    const label = q.header || q.question;
    lines.push(
      lang === 'en'
        ? `${i + 1}. ${label}: ${parts.length ? parts.join(' / ') : 'Skipped'}`
        : `${i + 1}. ${label}：${parts.length ? parts.join(' / ') : '跳过'}`,
    );
  }
  return lines.join('\n');
}

export class QuestionsPlugin {
  private readonly storage: SqliteKvStore;
  private readonly wsHub: ControlWsHub;

  constructor(storage: SqliteKvStore, wsHub: ControlWsHub) {
    this.storage = storage;
    this.wsHub = wsHub;
  }

  private loadAll(ownerKey: string): QuestionCardRecord[] {
    const raw = this.storage.get<QuestionCardRecord[]>('user_questions', ownerKey, []);
    return Array.isArray(raw) ? raw : [];
  }

  private saveAll(ownerKey: string, list: QuestionCardRecord[]): void {
    this.storage.set('user_questions', ownerKey, list.slice(0, MAX_CARDS_PER_OWNER));
  }

  create(ownerKey: string, conversationId: string, taskId: string, rawInput: Record<string, any>) {
    const questions = normalizeQuestions(rawInput);
    if (!questions.length) {
      return { ok: false, error: 'INVALID_QUESTIONS', message: 'At least one question with non-empty text is required.' };
    }
    const list = this.loadAll(ownerKey);
    const now = Date.now();
    for (const prev of list) {
      if (prev.conversationId === conversationId && prev.status === 'pending') {
        prev.status = 'dismissed';
        prev.answeredAt = now;
        this.wsHub.broadcastOwner(ownerKey, {
          type: 'question.resolved',
          conversationId,
          questionId: prev.id,
          status: 'dismissed',
          ts: now,
        });
      }
    }
    const card: QuestionCardRecord = {
      id: `qcard-${crypto.randomBytes(5).toString('hex')}`,
      ownerKey,
      conversationId,
      ...(taskId ? { taskId } : {}),
      questions,
      status: 'pending',
      createdAt: now,
    };
    list.unshift(card);
    this.saveAll(ownerKey, list);
    this.wsHub.broadcastOwner(ownerKey, {
      type: 'question.created',
      conversationId,
      taskId,
      question: card,
      ts: now,
    });
    return {
      ok: true,
      pending: true,
      questionId: card.id,
      card,
      message: 'Interactive choice card has been saved and displayed to the user. Stop calling further tools this turn and write at most one brief sentence inviting the user to choose from the card below.',
    };
  }

  getPending(ownerKey: string, conversationId: string): QuestionCardRecord | null {
    const list = this.loadAll(ownerKey);
    return list.find((c) => c && c.conversationId === conversationId && c.status === 'pending') || null;
  }

  list(ownerKey: string, conversationId?: string): QuestionCardRecord[] {
    const list = this.loadAll(ownerKey);
    return conversationId ? list.filter((c) => c && c.conversationId === conversationId) : list;
  }

  answer(
    ownerKey: string,
    questionId: string,
    rawAnswers: unknown,
    skipped = false,
    lang: 'en' | 'zh-CN' = 'zh-CN',
  ): { status: number; body: Record<string, any> } {
    const list = this.loadAll(ownerKey);
    const card = list.find((c) => c && c.id === questionId);
    if (!card) {
      return { status: 404, body: { ok: false, error: 'QUESTION_NOT_FOUND' } };
    }
    if (card.status !== 'pending') {
      return { status: 409, body: { ok: false, error: 'QUESTION_ALREADY_RESOLVED', card } };
    }
    const ansList = Array.isArray(rawAnswers) ? rawAnswers : [];
    const byId = new Map<string, any>();
    for (const a of ansList) {
      if (a && typeof a === 'object' && a.id) byId.set(String(a.id), a);
    }
    const normalized: QuestionAnswerItem[] = card.questions.map((q) => {
      const a = byId.get(q.id);
      const selected = Array.isArray(a?.selected)
        ? a.selected.map((s: any) => String(s || '').trim()).filter(Boolean).slice(0, MAX_OPTIONS_PER_QUESTION)
        : [];
      const custom = typeof a?.custom === 'string' ? a.custom.trim().slice(0, 500) : '';
      const qSkipped = skipped || (!selected.length && !custom);
      return {
        id: q.id,
        selected: skipped ? [] : selected,
        ...(custom && !skipped ? { custom } : {}),
        ...(qSkipped ? { skipped: true } : {}),
      };
    });
    const now = Date.now();
    card.status = skipped ? 'skipped' : 'answered';
    card.answers = normalized;
    card.answeredAt = now;
    this.saveAll(ownerKey, list);
    const prompt = buildFormattedPrompt(card.questions, normalized, skipped, lang);
    this.wsHub.broadcastOwner(ownerKey, {
      type: 'question.resolved',
      conversationId: card.conversationId,
      questionId: card.id,
      status: card.status,
      answers: card.answers,
      ts: now,
    });
    return { status: 200, body: { ok: true, card, prompt } };
  }

  dismiss(ownerKey: string, questionId: string): { status: number; body: Record<string, any> } {
    const list = this.loadAll(ownerKey);
    const card = list.find((c) => c && c.id === questionId);
    if (!card) {
      return { status: 404, body: { ok: false, error: 'QUESTION_NOT_FOUND' } };
    }
    if (card.status === 'pending') {
      const now = Date.now();
      card.status = 'dismissed';
      card.answeredAt = now;
      this.saveAll(ownerKey, list);
      this.wsHub.broadcastOwner(ownerKey, {
        type: 'question.resolved',
        conversationId: card.conversationId,
        questionId: card.id,
        status: 'dismissed',
        ts: now,
      });
    }
    return { status: 200, body: { ok: true, card } };
  }

  dismissPendingForConversation(ownerKey: string, conversationId: string): number {
    const list = this.loadAll(ownerKey);
    const now = Date.now();
    let count = 0;
    for (const card of list) {
      if (card && card.conversationId === conversationId && card.status === 'pending') {
        card.status = 'dismissed';
        card.answeredAt = now;
        count += 1;
        this.wsHub.broadcastOwner(ownerKey, {
          type: 'question.resolved',
          conversationId,
          questionId: card.id,
          status: 'dismissed',
          ts: now,
        });
      }
    }
    if (count > 0) this.saveAll(ownerKey, list);
    return count;
  }
}
