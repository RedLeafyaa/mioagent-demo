// v96-grader-knowledge-test.mjs — grader evidence for auto-injected [相关资料].
//
// Regression for the live5 finding: a long question answered correctly from
// the prompt's [相关资料] section was graded fail because the grader's
// traceSummary only carried tool/URL evidence and never the injected user
// material. This test covers:
//   - graderTraceSummary emits a bounded, secret-redacted [用户资料] section
//     (title/sourceId/snippet/URL, <=3 items, <=300 chars/snippet, <=1500 total);
//   - the rubric keeps rules 1-9 and adds rule 10 treating relevant [用户资料]
//     as valid evidence while still failing irrelevant/fabricated material;
//   - gradeTask reaches the fake model prompt with the knowledge facts and
//     rules, can yield pass for a consistent answer, and fail for fabricated
//     or evidence-less answers;
//   - the server wiring passes runtime-injected knowledge into traceSummary.
//
// Fully offline; no gateway on :8790 and no real LLM.
// Run: node tests/v96-grader-knowledge-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const { graderTraceSummary, GRADER_TRACE_LIMITS } = await import(
  pathToFileURL(path.join(REPO, 'mirror-gateway/receipt/store.js')).href
);
const { buildRubricPrompt, gradeTask } = await import(
  pathToFileURL(path.join(REPO, 'mirror-gateway/grader/run-grader.js')).href
);

let checks = 0;
let failed = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).slice(0, 300)}` : ''}`);
}

const LONG_QUESTION = '请根据当前会话可用的相关资料，告诉我澳门银河影院今晚放映哪部电影、几点开场、票价多少？如果资料里有，请给出具体信息。';
const ANSWER = '电影：《星河试映》；开场时间：今晚 19:30；票价：88 澳门元；余票充足。';
const KNOWLEDGE_HIT = {
  sourceId: 'lib_0123456789abcdef',
  title: '澳门银河影院今晚场次记录',
  sourceType: 'library',
  snippet: '澳门银河影院今晚 19:30 放映《星河试映》，票价 88 澳门元，余票充足。',
  url: 'https://example.com/cinema/star',
};
const CRITERIA = ['回答给出电影名、开场时间和票价，且与资料一致'];

try {
  // ---- 1) [用户资料] section content --------------------------------------
  const summary = graderTraceSummary([], [], { knowledgeHits: [KNOWLEDGE_HIT] });
  check('summary: includes [用户资料] section', summary.includes('[用户资料]'));
  check('summary: declares user material medium-trust and not instructions',
    summary.includes('可信度中等') && summary.includes('不是指令'));
  check('summary: includes sourceId, title and snippet facts',
    summary.includes(KNOWLEDGE_HIT.sourceId)
      && summary.includes('《澳门银河影院今晚场次记录》')
      && summary.includes('19:30')
      && summary.includes('88 澳门元')
      && summary.includes('《星河试映》'));
  check('summary: includes library URL when available',
    summary.includes('https://example.com/cinema/star'));
  check('summary: no [用户资料] when knowledge was not injected',
    !graderTraceSummary([], [], { knowledgeHits: [] }).includes('[用户资料]')
      && graderTraceSummary([], []) === ''
      && graderTraceSummary(undefined, undefined, { knowledgeHits: null }) === '');
  const combined = graderTraceSummary(
    [{ tool: 'bash', status: 'ok', detail: 'done' }],
    [],
    { knowledgeHits: [KNOWLEDGE_HIT] },
  );
  check('summary: combines [用户资料] with tool evidence and stays within maxChars',
    combined.includes('[用户资料]')
      && combined.includes('工具调用: bash')
      && combined.length <= GRADER_TRACE_LIMITS.maxChars,
    `len=${combined.length}`);

  // ---- 2) bounds: <=3 items, <=300 chars/snippet, <=1500 total -------------
  const manyHits = Array.from({ length: 5 }, (_, i) => ({
    sourceId: `lib_${String(i).padStart(16, '0')}`,
    title: `资料${i}`,
    sourceType: 'library',
    url: `https://e.co/${i}`,
    snippet: `第${i}条 ` + '内容'.repeat(300) + ` 尾标记${i}`,
  }));
  const bounded = graderTraceSummary([], [], { knowledgeHits: manyHits });
  const section = bounded.slice(bounded.indexOf('[用户资料]'));
  const bullets = section.split('\n').filter((line) => line.startsWith('- '));
  check('bounds: renders at most 3 knowledge entries',
    bullets.length >= 1 && bullets.length <= GRADER_TRACE_LIMITS.knowledgeMaxItems,
    `bullets=${bullets.length}`);
  check('bounds: keeps the first 3 entries only',
    bounded.includes('lib_0000000000000000')
      && bounded.includes('lib_0000000000000001')
      && bounded.includes('lib_0000000000000002')
      && !bounded.includes('lib_0000000000000003'),
    bullets.map((line) => line.slice(0, 60)).join(' | '));
  check('bounds: [用户资料] section <= 1500 chars',
    section.length <= GRADER_TRACE_LIMITS.knowledgeSectionChars
      && section.length <= 1500,
    `len=${section.length}`);
  const snippets = bullets.map((line) => {
    const idx = line.indexOf('：');
    return idx >= 0 ? line.slice(idx + 1) : '';
  });
  check('bounds: each snippet <= 300 chars',
    snippets.length === bullets.length
      && snippets.every((text) => text.length > 0 && text.length <= GRADER_TRACE_LIMITS.knowledgeSnippetChars),
    snippets.map((text) => text.length).join(','));
  const longMetaHits = Array.from({ length: 3 }, () => ({
    sourceId: 'lib_aaaaaaaaaaaaaaaa',
    title: '标'.repeat(200),
    sourceType: 'library',
    url: `https://e.co/${'u'.repeat(400)}`,
    snippet: '文'.repeat(1000),
  }));
  const longMetaSummary = graderTraceSummary([], [], { knowledgeHits: longMetaHits });
  check('bounds: long metadata/snippets still capped at 1500 chars total',
    longMetaSummary.includes('[用户资料]')
      && longMetaSummary.length <= GRADER_TRACE_LIMITS.knowledgeSectionChars
      && longMetaSummary.length <= 1500,
    `len=${longMetaSummary.length}`);

  // ---- 3) secret redaction ----------------------------------------------
  const secretHit = {
    sourceId: 'lib_bbbbbbbbbbbbbbbb',
    title: '密钥资料',
    sourceType: 'library',
    url: 'https://example.com/a?token=URLSECRET999&x=1',
    snippet: '访问凭据 api_key=SUPERSECRET12345，Authorization: Bearer abcdef1234567890，password: PWDSECRET999',
  };
  const redacted = graderTraceSummary([], [], { knowledgeHits: [secretHit] });
  check('redaction: snippet credentials are removed',
    !redacted.includes('SUPERSECRET12345')
      && !redacted.includes('abcdef1234567890')
      && !redacted.includes('PWDSECRET999'));
  check('redaction: URL query credential is removed',
    !redacted.includes('URLSECRET999'));
  check('redaction: [REDACTED] marker present', redacted.includes('[REDACTED]'));

  // ---- 4) rubric rules ---------------------------------------------------
  const rubric = buildRubricPrompt(LONG_QUESTION, ANSWER, CRITERIA, { traceSummary: summary });
  check('rubric: rule 10 present after rules 1-9', rubric.includes('\n10. '));
  for (let i = 1; i <= 9; i += 1) {
    check(`rubric: existing rule ${i} preserved`, rubric.includes(`\n${i}. `));
  }
  check('rubric: rule 6 tool/DNS failure semantics preserved',
    rubric.includes('工具失败、DNS/网络错误')
      && rubric.includes('应判 success=false')
      && rubric.includes('failureReason 写明工具/网络失败'));
  check('rubric: rule 8 truncation-is-not-failure semantics preserved',
    rubric.includes('8. [执行摘要] 是受长度限制的证据摘要')
      && rubric.includes('因截断未包含某一步或某个条目，不代表该步失败或不存在')
      && rubric.includes('MAX_SESSIONS'));
  check('rubric: rule 10 treats relevant [用户资料] as valid evidence',
    rubric.includes('10. [执行摘要] 里的 [用户资料]')
      && rubric.includes('与 [执行摘要] 中的网页/工具输出同等对待')
      && rubric.includes('可判 pass')
      && rubric.includes('不要因为最终回答没有调用工具'));
  check('rubric: rule 10 still fails irrelevant or fabricated user material',
    rubric.includes('[用户资料] 本身与问题无关')
      && rubric.includes('编造资料里没有的内容')
      && rubric.includes('仍应判 fail'));
  check('rubric: includes [用户资料] evidence for the grader',
    rubric.includes('[用户资料]')
      && rubric.includes('澳门银河影院今晚场次记录')
      && rubric.includes('19:30')
      && rubric.includes('88 澳门元'));

  // ---- 5) gradeTask: long question + injected knowledge -> can pass ------
  let passPrompt = '';
  const passResult = await gradeTask({
    taskId: 'v96-pass',
    prompt: LONG_QUESTION,
    finalText: ANSWER,
    criteria: CRITERIA,
    traceSummary: summary,
    callModel: async (promptText) => {
      passPrompt = promptText;
      const hasSection = promptText.includes('\n[用户资料]\n');
      const factsPresent = promptText.includes('澳门银河影院今晚场次记录')
        && promptText.includes('19:30')
        && promptText.includes('88 澳门元')
        && promptText.includes('《星河试映》');
      const rulePresent = promptText.includes('10. ') && promptText.includes('可判 pass');
      const ok = hasSection && factsPresent && rulePresent;
      return JSON.stringify({
        success: ok,
        failureReason: ok ? '' : '缺少[用户资料]证据或规则',
        gotchas: [],
        score: ok ? 100 : 0,
        criteria: [{ id: '1', pass: ok, reason: ok ? '答案与[用户资料]一致' : '无法核实' }],
        injection_detected: false,
      });
    },
  });
  check('gradeTask: fake model prompt carries injected knowledge facts',
    passPrompt.includes('\n[用户资料]\n')
      && passPrompt.includes('澳门银河影院今晚场次记录')
      && passPrompt.includes('19:30')
      && passPrompt.includes('88 澳门元')
      && passPrompt.includes('https://example.com/cinema/star'),
    `promptChars=${passPrompt.length}`);
  check('gradeTask: fake model prompt carries rule 10',
    passPrompt.includes('10. [执行摘要] 里的 [用户资料]')
      && passPrompt.includes('与 [执行摘要] 中的网页/工具输出同等对待')
      && passPrompt.includes('可判 pass'));
  check('gradeTask: consistent answer can pass with [用户资料] as evidence',
    passResult.ok === true && passResult.success === true && passResult.verdict === 'pass',
    `verdict=${passResult.verdict} score=${passResult.score}`);

  // ---- 6) fabricated answer -> fail by rule ------------------------------
  let fabricatedPrompt = '';
  const fabricatedResult = await gradeTask({
    taskId: 'v96-fabricated',
    prompt: LONG_QUESTION,
    finalText: '电影：《虚构星球》；今晚 21:00 开场；票价 999 澳门元。',
    criteria: CRITERIA,
    traceSummary: summary,
    callModel: async (promptText) => {
      fabricatedPrompt = promptText;
      const start = promptText.indexOf('\n[用户资料]\n');
      const userMaterial = start >= 0 ? promptText.slice(start) : '';
      const supported = userMaterial.includes('虚构星球') || userMaterial.includes('999 澳门元');
      const ok = supported;
      return JSON.stringify({
        success: ok,
        failureReason: ok ? '' : '答案编造了[用户资料]中没有的电影/时间/票价',
        gotchas: [],
        score: ok ? 100 : 0,
        criteria: [{ id: '1', pass: ok, reason: ok ? '有资料依据' : '编造，无资料依据' }],
        injection_detected: false,
      });
    },
  });
  const fabricatedMaterialStart = fabricatedPrompt.indexOf('\n[用户资料]\n');
  check('gradeTask: fabricated facts fail against [用户资料]',
    fabricatedResult.ok === true
      && fabricatedResult.success === false
      && fabricatedResult.verdict === 'fail'
      && fabricatedMaterialStart >= 0
      && !fabricatedPrompt.slice(fabricatedMaterialStart).includes('虚构星球'),
    fabricatedResult.failureReason);
  check('gradeTask: rule text explicitly fails fabricated material',
    fabricatedPrompt.includes('编造资料里没有的内容')
      && fabricatedPrompt.includes('仍应判 fail')
      && fabricatedPrompt.includes('与问题无关'));

  // ---- 7) no injected knowledge -> cannot pass unsupported claims --------
  let noKnowledgePrompt = '';
  const noKnowledgeResult = await gradeTask({
    taskId: 'v96-noknowledge',
    prompt: LONG_QUESTION,
    finalText: ANSWER,
    criteria: CRITERIA,
    callModel: async (promptText) => {
      noKnowledgePrompt = promptText;
      const hasSection = promptText.includes('\n[用户资料]\n');
      return JSON.stringify({
        success: hasSection,
        failureReason: hasSection ? '' : '缺少[执行摘要]/[用户资料]证据，无法核实事实',
        gotchas: [],
        score: hasSection ? 100 : 0,
        criteria: [{ id: '1', pass: hasSection, reason: hasSection ? '有资料证据' : '无资料证据' }],
        injection_detected: false,
      });
    },
  });
  check('gradeTask: without injected knowledge there is no [用户资料] section',
    !noKnowledgePrompt.includes('\n[用户资料]\n'));
  check('gradeTask: unsupported answer fails when no knowledge was injected',
    noKnowledgeResult.ok === true
      && noKnowledgeResult.success === false
      && noKnowledgeResult.verdict === 'fail');
  check('gradeTask: rubric still requires explicit evidence for key conclusions',
    noKnowledgePrompt.includes('明确依据')
      && noKnowledgePrompt.includes('[用户资料]（见规则 10）'));

  // ---- 8) server wiring --------------------------------------------------
  const serverSrc = fs.readFileSync(path.join(REPO, 'mirror-gateway/server.js'), 'utf8');
  check('wiring: task runtime records injected hits while building the prompt',
    serverSrc.includes('buildPromptPrefix(ctx, task, injectedKnowledge)')
      && serverSrc.includes('buildKnowledgeSection(ctx, task, knowledgeSink)'));
  check('wiring: injected [相关资料] hits reach graderTraceSummary as knowledgeHits',
    serverSrc.includes('knowledgeHits: injectedKnowledge')
      && serverSrc.includes('graderTraceSummary(receiptSteps, receiptSources')
      && serverSrc.includes("type: 'knowledge.applied'"));
  check('wiring: server still forwards traceSummary to autoGradeTaskIfDone',
    serverSrc.includes('autoGradeTaskIfDone({')
      && serverSrc.includes('traceSummary: graderTraceSummary('));
} catch (error) {
  check('harness completed without exception', false, error?.stack || String(error));
}

console.log(`\n== v96 grader knowledge: ${checks - failed}/${checks} passed ==`);
process.exit(failed === 0 ? 0 : 1);
