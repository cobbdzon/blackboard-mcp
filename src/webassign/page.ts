import { decodeEntities, htmlToText } from '../lib/extract.js';

/**
 * Safety valve, not a display limit. Real tutorial prompts run past 10k once
 * math noise is stripped; the display budget belongs to the tool, not the parser.
 */
const MAX_PROMPT_CHARS = 60_000;

/**
 * Extracts structure from a WebAssign assignment page.
 *
 * WebAssign renders questions server-side, so there is no API to call. The
 * useful state lives in `data-*` JSON attributes and in answer box names.
 * Everything here is deliberately total: a missing attribute yields null or
 * an empty array rather than an exception, so a tenant change degrades a tool
 * result instead of breaking the MCP server.
 */

/** True when a 200 response is actually a sign-in or interstitial page. */
export function looksLikeWebAssignLogin(html: string): boolean {
  if (html.length > 200_000) return false;
  return (
    /wa-auth|setLoginContext|oauth2\/login/i.test(html) ||
    /<input\b[^>]*type\s*=\s*["']password["']/i.test(html)
  );
}

export interface WaStep {
  index: number;
  text: string;
}

/**
 * The "Click here to begin!" button a tutorial shows before its first step is
 * rendered. Its presence is the clearest signal that nothing can be forfeited.
 */
export function tutorialStartButton(html: string, questionId: string): string | undefined {
  const escaped = questionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(
    `<input\\b[^>]*\\bname\\s*=\\s*["']step_button_${escaped}_[^"']*["'][^>]*>`,
    'i',
  );
  const tag = re.exec(html)?.[0];
  return tag ? firstAttr(tag, 'value') : undefined;
}

/**
 * Splits a tutorial prompt on its `Step N` headings.
 *
 * WebAssign only renders steps it has already revealed, so the highest index
 * here is the most recently revealed step, not necessarily the active one.
 */
export function splitSteps(prompt: string): WaStep[] {
  const heads: Array<{ index: number; at: number }> = [];
  const re = /\bStep\s+(\d+)\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(prompt)) !== null) {
    heads.push({ index: Number(match[1]), at: match.index });
  }
  return heads.map((head, i) => {
    const end = i + 1 < heads.length ? heads[i + 1]!.at : prompt.length;
    return { index: head.index, text: prompt.slice(head.at, end).trim() };
  });
}

export interface WaFigure {
  caption?: string;
  imageUrl?: string;
}

export interface WaPart {
  questionId: string;
  position: number;
  box: number;
  answerBoxId: string;
  kind: 'response' | 'choice' | 'numeric';
  attemptsUsed: number | null;
  attemptsMax: number | null;
  attemptsRemaining: number | null;
  exhausted: boolean;
  scoreState?: string;
  score?: number;
  possible?: number;
  savedAnswer?: string;
  /** How WebAssign marked the last submission on this box. */
  mark?: 'correct' | 'incorrect' | 'partial' | 'calculation' | 'feedback' | 'unknown';
  /** Grader feedback shown under the box, e.g. "Check which variable(s)...". */
  hint?: string;
  /** False when the box is present but not accepting input. */
  enabled?: boolean;
  figure?: WaFigure;
}

export interface WaQuestion {
  questionId: string;
  position: number;
  code?: string;
  points?: number;
  possible?: number;
  attemptsUsed: number | null;
  attemptsMax: number | null;
  exhausted: boolean;
  title: string;
  prompt: string;
  /** Tutorial steps present in the page, in order. */
  steps: WaStep[];
  /** Highest revealed step, or undefined for a non-tutorial question. */
  lastStep?: WaStep;
  /** Label of the "begin" button while a tutorial has not been started. */
  awaitingStart?: string;
  parts: WaPart[];
}

export interface WaPage {
  title: string;
  deploymentId?: string;
  sectionId?: string;
  userId?: string;
  csrfToken?: string;
  stamp?: string;
  dueDate?: string;
  /**
   * These come from the first question's summary when the page has no
   * assignment-level display block. They are NOT the assignment total.
   */
  firstQuestionScore?: number;
  firstQuestionPossible?: number;
  questions: WaQuestion[];
}

interface AttemptCounts {
  used: number | null;
  max: number | null;
}

function firstAttr(tag: string, name: string): string | undefined {
  const value = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag)?.[1];
  return value === undefined ? undefined : decodeEntities(value);
}

function parseFraction(value: unknown): AttemptCounts {
  if (typeof value !== 'string') return { used: null, max: null };
  const match = /^(\d+)\s*\/\s*(\d+)$/.exec(value.trim());
  if (!match) return { used: null, max: null };
  return { used: Number(match[1]), max: Number(match[2]) };
}

function countsOf(used: number | null, max: number | null): Pick<WaPart, 'attemptsUsed' | 'attemptsMax' | 'attemptsRemaining' | 'exhausted'> {
  return {
    attemptsUsed: used,
    attemptsMax: max,
    attemptsRemaining: used === null || max === null ? null : Math.max(0, max - used),
    exhausted: used !== null && max !== null && used >= max,
  };
}

/** Decodes an escaped JSON blob from a `data-*` attribute. */
function jsonAttr(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(decodeEntities(raw));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function attrBothQuotes(name: string): RegExp {
  return new RegExp(`\\b${name}\\s*=\\s*(['"])([\\s\\S]*?)\\1`, 'i');
}

function dataAttr(name: string, html: string): string | undefined {
  return attrBothQuotes(name).exec(html)?.[2];
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
      ? Number(value)
      : undefined;
}

/**
 * Turns WebAssign's layout tables and script tags into linear math.
 *
 * WebAssign renders fractions as a two-row table, parentheses as one-cell
 * tables holding a GIF, and exponents as <sup>. `htmlToText` flattens all of
 * them, which turned `1/(2+e^x)` into `1 2 + ex` and caused wrong work.
 *
 * Innermost tables are expanded first, because a fraction's cells can hold
 * parenthesis tables of their own. Exponents WebAssign emits as styled spans
 * and `watexarray` matrices are not reconstructed.
 */
export function renderWaMath(html: string): string {
  let out = html;

  for (let pass = 0; pass < 12; pass += 1) {
    const before = out;
    out = out.replace(
      /<table\b[^>]*class\s*=\s*["'](watexparenleft|watexparenright|watexfraction)["'][^>]*>((?:(?!<table\b)[\s\S])*?)<\/table>/gi,
      (_match, kind: string, inner: string) => {
        if (kind === 'watexparenleft') return '(';
        if (kind === 'watexparenright') return ')';
        const numerator =
          /<td\b[^>]*class\s*=\s*["'][^"']*watexnumerator[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(inner)?.[1] ?? '';
        const denominator =
          /<td\b[^>]*class\s*=\s*["'][^"']*watexdenominator[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(inner)?.[1] ?? '';
        const top = numerator.trim() || '?';
        const bottom = denominator.trim() || '?';
        return `((${top}))/((${bottom}))`;
      },
    );
    if (out === before) break;
  }

  out = out.replace(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi, (_m, inner: string) => `^(${inner.trim()})`);
  out = out.replace(/<sub\b[^>]*>([\s\S]*?)<\/sub>/gi, (_m, inner: string) => `_(${inner.trim()})`);
  return out;
}

/** All saved answers, keyed by question/position/box. */
function savedAnswers(html: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /<input\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const name = firstAttr(match[0], 'name');
    if (!name) continue;
    // RN_ boxes are plain text inputs and carry their saved value too.
    const field = /^(R[A-Z])_(\d+)_(\d+)_(\d+)_(\d+)$/.exec(name);
    if (!field) continue;
    const value = firstAttr(match[0], 'value') ?? '';
    if (value) out.set(`${field[2]}_${field[3]}_${field[4]}`, value);
  }
  return out;
}

function figuresOf(html: string): WaFigure[] {
  const out: WaFigure[] = [];
  const re = /<figure\b([^>]*)>([\s\S]*?)<\/figure>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const id = /\baria-describedby\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    const imageUrl = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(inner)?.[1];
    let caption: string | undefined;
    if (id) {
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const capRe = new RegExp(
        `<figcaption\\b[^>]*\\bid\\s*=\\s*["']${escaped}["'][\\s\\S]*?<div\\s+class\\s*=\\s*["'][^"']*desc[^"']*["'][\\s\\S]*?>([\\s\\S]*?)<\\/div>`,
        'i',
      );
      const text = capRe.exec(inner)?.[1];
      if (text) caption = htmlToText(text).replace(/\s+/g, ' ').trim() || undefined;
    }
    if (caption || imageUrl) out.push({ caption, imageUrl });
  }
  return out;
}

type WaMark = WaPart['mark'];

const MARK_CLASSES: Array<[string, WaMark]> = [
  ['mCorrect', 'correct'],
  ['mIncorrect', 'incorrect'],
  ['mPartial', 'partial'],
  ['mCalculation', 'calculation'],
  ['mFeedback', 'feedback'],
];

function markOf(className: string): WaMark {
  for (const [needle, value] of MARK_CLASSES) {
    if (className.includes(needle)) return value;
  }
  return className.includes('waMark') ? 'unknown' : undefined;
}

interface BoxMark {
  mark?: WaMark;
  hint?: string;
}

/**
 * Per-box mark and hint. The mark span's id carries the full field name, so
 * attribution is exact; the hint is read from the window between this mark and
 * the next one, which is where WebAssign renders it.
 */
function boxMarks(block: string): Map<string, BoxMark> {
  const out = new Map<string, BoxMark>();
  const spanRe = /<span\b[^>]*\bid\s*=\s*["'](R[A-Z]_\d+_\d+_\d+_\d+)_mark["'][^>]*>/gi;
  const spans: Array<{ field: string; index: number; className: string }> = [];

  let match: RegExpExecArray | null;
  while ((match = spanRe.exec(block)) !== null) {
    spans.push({
      field: match[1]!,
      index: match.index ?? 0,
      className: /\bclass\s*=\s*["']([^"']*)["']/i.exec(match[0])?.[1] ?? '',
    });
  }

  spans.forEach((span, i) => {
    const end = i + 1 < spans.length ? spans[i + 1]!.index : block.length;
    const window = block.slice(span.index, end);
    const hintRaw =
      /<div\b[^>]*class\s*=\s*["'][^"']*contenthint-text[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(window)?.[1];
    const hint = hintRaw ? htmlToText(hintRaw).replace(/\s+/g, ' ').trim() || undefined : undefined;
    out.set(span.field, { mark: markOf(span.className), hint });
  });

  return out;
}

/** Per-box enabled flag, from the `enabled_<field>` hidden inputs. */
function enabledBoxes(block: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const re = /<input\b[^>]*\bname\s*=\s*["']enabled_(R[A-Z]_\d+_\d+_\d+_\d+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    out.set(match[1]!, (firstAttr(match[0], 'value') ?? '1') !== '0');
  }
  return out;
}

interface PartTableState {
  used: number | null;
  max: number | null;
  score?: number;
  possible?: number;
}

/**
 * Reads the per-box attempts and score from the question's detail table.
 *
 * The table is the only per-box source that survives a partial page: its cell
 * ids embed the box number, so nothing has to be inferred from position.
 */
function partTable(block: string, questionId: string): Map<number, PartTableState> {
  const out = new Map<number, PartTableState>();
  const boxes: number[] = [];

  const cellRe = new RegExp(
    `<td\\b[^>]*\\bid\\s*=\\s*["']dashboard_box_(\\d+)${questionId}["'][^>]*>([\\s\\S]*?)<\\/td>`,
    'gi',
  );
  let match: RegExpExecArray | null;
  while ((match = cellRe.exec(block)) !== null) {
    const box = Number(match[1]);
    const inner = match[2] ?? '';
    const flat = decodeEntities(inner.replace(/<[^>]+>/g, ' ')).trim();
    const possibleText = /([0-9]+(?:\.[0-9]+)?)\s*$/.exec(flat)?.[1];
    const scoreText = /<span\b[^>]*class\s*=\s*["'][^"']*score[^"']*["'][^>]*>([\s\S]*?)<\/span>/i
      .exec(inner)?.[1];
    const scoreDigits = scoreText ? decodeEntities(scoreText).replace(/[^0-9.]/g, '') : '';
    out.set(box, {
      used: null,
      max: null,
      score: scoreDigits ? Number(scoreDigits) : undefined,
      possible: possibleText ? Number(possibleText) : undefined,
    });
    boxes.push(box);
  }

  const subsRe = /<td\b[^>]*class\s*=\s*["'][^"']*submissions[^"']*["'][^>]*>([^<]*)<\/td>/gi;
  const subs: Array<{ used: number | null; max: number | null }> = [];
  while ((match = subsRe.exec(block)) !== null) {
    subs.push(parseFraction(match[1]?.trim()));
  }

  if (boxes.length > 0 && boxes.length === subs.length) {
    boxes.forEach((box, index) => {
      const state = out.get(box)!;
      state.used = subs[index]!.used;
      state.max = subs[index]!.max;
    });
  }
  return out;
}

/** Reads the per-question, per-part attempt counters. */
export function parseAttempts(html: string): Array<{
  questionId: string;
  position: number;
  used: number | null;
  max: number | null;
  exhausted: boolean;
  parts: Array<{ box: number; used: number | null; max: number | null; exhausted: boolean; state?: string }>;
}> {
  return parseAssignmentPage(html).questions.map((q) => ({
    questionId: q.questionId,
    position: q.position,
    used: q.attemptsUsed,
    max: q.attemptsMax,
    exhausted: q.exhausted,
    parts: q.parts.map((p) => ({
      box: p.box,
      used: p.attemptsUsed,
      max: p.attemptsMax,
      exhausted: p.exhausted,
      state: p.scoreState,
    })),
  }));
}

export interface TutorialToken {
  questionId: string;
  /** Value to send as `next_step`, e.g. "5503089_0_0_5". */
  step: string;
  source: 'start' | 'skip';
}

/**
 * Every tutorial token that belongs to a question.
 *
 * Pages expose both `tutorialStart('qid_0','qid_0_0_N')` and
 * `tutorialSkipStep('qid_0_0_N')`, and a page with two tutorials mixes them.
 * Returning all of them lets the caller refuse to guess.
 */
export function extractTutorialTokens(html: string, questionId?: string): TutorialToken[] {
  const found: TutorialToken[] = [];
  const startRe = /tutorialStart\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/g;
  const skipRe = /tutorialSkipStep\(\s*['"]([^'"]+)['"]\s*\)/g;

  let match: RegExpExecArray | null;
  while ((match = startRe.exec(html)) !== null) {
    const step = match[2]!;
    found.push({ questionId: step.split('_')[0] ?? '', step, source: 'start' });
  }
  while ((match = skipRe.exec(html)) !== null) {
    const step = match[1]!;
    found.push({ questionId: step.split('_')[0] ?? '', step, source: 'skip' });
  }

  const unique = new Map<string, TutorialToken>();
  for (const token of found) {
    if (questionId && token.questionId !== questionId) continue;
    unique.set(token.step, token);
  }
  return [...unique.values()];
}

/**
 * The next tutorial step, or undefined when it is not unambiguous.
 *
 * Never picks between competing tokens: skipping the wrong step is worse than
 * telling the caller to choose.
 */
export function extractNextStep(html: string, questionId?: string): string | undefined {
  const tokens = extractTutorialTokens(html, questionId);
  return tokens.length === 1 ? tokens[0]!.step : undefined;
}

export interface TutorialStepPlan {
  /** Boxes currently accepting input. */
  active: Array<{ box: number; kind: string; attempts: string; mark?: string; hint?: string }>;
  /** Boxes that will be submitted, taken from the supplied answers. */
  submits: number[];
  /** Active, ungraded boxes with no answer. Advancing past these forfeits credit. */
  blocked: number[];
  /** Tutorial tokens available for this question. */
  nextSteps: string[];
  /**
   * True when no step has been rendered yet, so nothing can be forfeited by
   * advancing. WebAssign emits a "Click here to begin!" button in this state.
   */
  notStarted: boolean;
}

/**
 * Pure plan for one tutorial step. Kept out of the tool so the forfeit guard can
 * be tested without a live WebAssign session.
 */
export function planTutorialStep(
  question: WaQuestion,
  answers: Array<{ box: number; answer: string }>,
  tokens: TutorialToken[],
): TutorialStepPlan {
  const activeParts = question.parts.filter((p) => p.enabled !== false);
  const answerBoxes = new Set(answers.map((a) => a.box));
  // No rendered step means the tutorial has not been started. Every box is still
  // present in the markup with `enabled` unset, so counting enabled flags would
  // wrongly report them all as live and block the only way to begin.
  const notStarted = question.steps.length === 0;

  return {
    active: activeParts.map((p) => ({
      box: p.box,
      kind: p.kind,
      attempts: `${p.attemptsUsed ?? '-'}/${p.attemptsMax ?? '-'}`,
      mark: p.mark,
      hint: p.hint,
    })),
    submits: activeParts.filter((p) => answerBoxes.has(p.box)).map((p) => p.box),
    // A box is done once the grader marked it. Anything else is forfeited by
    // advancing, but only once a step exists to lose.
    blocked: notStarted
      ? []
      : activeParts.filter((p) => !p.mark && !answerBoxes.has(p.box)).map((p) => p.box),
    nextSteps: tokens.map((t) => t.step),
    notStarted,
  };
}

/** Parses the whole assignment page into a structured, bounded result. */
export function parseAssignmentPage(html: string): WaPage {
  const empty: WaPage = { title: '', questions: [] };
  if (typeof html !== 'string' || html.length === 0) return empty;

  const title = decodeEntities(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
    .replace(/\s+/g, ' ')
    .trim();

  const ayt = jsonAttr(dataAttr('data-ayt', html));
  const deploymentFromBody = /name=['"]deployment['"][^>]*value=['"](\d+)['"]/.exec(html)?.[1];
  const userFromBody = /name=['"]user['"][^>]*value=['"](\d+)['"]/.exec(html)?.[1];

  const csrfFromInput =
    /<input\b[^>]*\bname\s*=\s*["']CSRFToken["'][^>]*\bvalue\s*=\s*["']([^"']*)["']/i.exec(html)?.[1] ??
    /<input\b[^>]*\bvalue\s*=\s*["']([^"']*)["'][^>]*\bname\s*=\s*["']CSRFToken["']/i.exec(html)?.[1];
  const csrfFromMeta =
    /<meta\b[^>]*\bname\s*=\s*["']X-CSRF-TOKEN["'][^>]*\bcontent\s*=\s*["']([^"']*)["']/i.exec(html)?.[1] ??
    /<meta\b[^>]*\bhttp-equiv\s*=\s*["']X-CSRF-TOKEN["'][^>]*\bcontent\s*=\s*["']([^"']*)["']/i.exec(html)?.[1];

  const page: WaPage = {
    title,
    deploymentId:
      (typeof ayt?.deploymentId === 'string' ? ayt.deploymentId : undefined) ?? deploymentFromBody,
    sectionId:
      ayt?.sectionId === undefined ? undefined : String(ayt.sectionId),
    userId:
      (typeof ayt?.studentId === 'string' ? ayt.studentId : undefined) ?? userFromBody,
    csrfToken: csrfFromInput ? decodeEntities(csrfFromInput) : csrfFromMeta ? decodeEntities(csrfFromMeta) : undefined,
    stamp: /<input\b[^>]*\bid\s*=\s*["']stamp["'][^>]*\bvalue\s*=\s*["']([^"']*)["']/i.exec(html)?.[1],
    questions: [],
  };

  const answers = savedAnswers(html);
  const questionRe = /<div\b[^>]*id\s*=\s*['"]question(\d+)_(\d+)['"][^>]*>/gi;
  const starts: Array<{ questionId: string; position: number; start: number }> = [];
  let startMatch: RegExpExecArray | null;
  while ((startMatch = questionRe.exec(html)) !== null) {
    starts.push({
      questionId: startMatch[1]!,
      position: Number(startMatch[2]!),
      start: startMatch.index ?? 0,
    });
  }

  for (let i = 0; i < starts.length; i += 1) {
    const { questionId, position, start } = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]!.start : html.length;
    const block = html.slice(start, end);
    const display = jsonAttr(dataAttr('data-question-Display', block));
    const summary = display?.summary && typeof display.summary === 'object'
      ? (display.summary as Record<string, unknown>)
      : undefined;
    const summaryParts = Array.isArray(summary?.parts) ? (summary.parts as Record<string, unknown>[]) : [];
    const overall = parseFraction(display?.submissions);

    // Answer boxes come from two places. Math and choice answers have a named
    // input; numeric boxes have no named input at all and exist only as
    // `wa_question_box` metadata. Reading both is what makes tutorial steps
    // visible to the tools.
    const declared = new Map<number, { position: number; answerBoxId: string; prefix: string }>();

    const nameRe = /<(?:input|select|textarea)\b[^>]*\bname\s*=\s*["'](R[A-Z])_(\d+)_(\d+)_(\d+)_(\d+)["']/gi;
    let fieldMatch: RegExpExecArray | null;
    while ((fieldMatch = nameRe.exec(block)) !== null) {
      const prefix = fieldMatch[1]!;
      const qid = fieldMatch[2]!;
      const pos = Number(fieldMatch[3]!);
      const box = Number(fieldMatch[4]!);
      const answerBoxId = fieldMatch[5]!;
      if (qid !== questionId) continue;
      declared.set(box, { position: pos, answerBoxId, prefix });
    }

    const boxTagRe = /<input\b[^>]*\bclass\s*=\s*["'][^"']*wa_question_box[^"']*["'][^>]*>/gi;
    while ((fieldMatch = boxTagRe.exec(block)) !== null) {
      const value = firstAttr(fieldMatch[0], 'value');
      const parsed = value ? /^(R[A-Z])_(\d+)_(\d+)_(\d+)_(\d+)$/.exec(value) : null;
      if (!parsed) continue;
      const prefix = parsed[1]!;
      const qid = parsed[2]!;
      const pos = Number(parsed[3]!);
      const box = Number(parsed[4]!);
      const answerBoxId = parsed[5]!;
      if (qid !== questionId) continue;
      if (!declared.has(box)) declared.set(box, { position: pos, answerBoxId, prefix });
    }

    const boxes = [...declared.keys()].sort((a, b) => a - b);
    const table = partTable(block, questionId);
    const marks = boxMarks(block);
    const enabled = enabledBoxes(block);
    const figures = figuresOf(block);

    const parts: WaPart[] = boxes.map((box, index) => {
      const info = declared.get(box)!;
      const fieldName = `${info.prefix}_${questionId}_${info.position}_${box}_${info.answerBoxId}`;
      const markInfo = marks.get(fieldName);
      // summary.parts is one entry per box, in box order, so look it up by the
      // box's position in the sorted box list rather than by discovery order.
      const summaryPart = summaryParts.length === boxes.length ? summaryParts[index] : undefined;
      const fromTable = table.get(box);
      const used = fromTable?.used ?? numberOrUndefined(summaryPart?.submissions) ?? null;
      const max = fromTable?.max ?? numberOrUndefined(summaryPart?.totalSubmissions) ?? overall.max;
      const kind: WaPart['kind'] =
        info.prefix === 'RC' ? 'choice' : info.prefix === 'RN' ? 'numeric' : 'response';
      return {
        questionId,
        position: info.position,
        box,
        answerBoxId: info.answerBoxId,
        kind,
        ...countsOf(used, max),
        scoreState: typeof summaryPart?.scoreState === 'string' ? summaryPart.scoreState : undefined,
        score: fromTable?.score ?? numberOrUndefined(summaryPart?.score),
        possible: fromTable?.possible ?? numberOrUndefined(summaryPart?.total),
        savedAnswer: answers.get(`${questionId}_${info.position}_${box}`),
        mark: markInfo?.mark,
        hint: markInfo?.hint,
        enabled: enabled.get(fieldName),
        figure: figures[index],
      };
    });

    // A question sometimes exposes attempts but no answer boxes (finished or
    // hidden questions). Keep the counters rather than dropping the question.
    if (parts.length === 0 && summaryParts.length > 0) {
      summaryParts.forEach((summaryPart, box) => {
        const used = numberOrUndefined(summaryPart.submissions) ?? null;
        const max = numberOrUndefined(summaryPart.totalSubmissions) ?? overall.max;
        parts.push({
          questionId,
          position,
          box,
          answerBoxId: '',
          kind: 'response',
          ...countsOf(used, max),
          scoreState: typeof summaryPart.scoreState === 'string' ? summaryPart.scoreState : undefined,
          score: numberOrUndefined(summaryPart.score),
          possible: numberOrUndefined(summaryPart.total),
        });
      });
    }

    // Strip on the whole block, then truncate the text. Slicing raw HTML first
    // cut <script> tags open, which is why MathJax config leaked into prompts.
    const contentAt = block.indexOf('studentQuestionContent');
    const contentStart = contentAt >= 0 ? block.indexOf('>', contentAt) + 1 : -1;
    // WebAssign renders math as tiny images, and htmlToText turns each into an
    // [embedded: url] marker. That noise was 41% of a real Step 4 prompt and is
    // useless to a reader: the linear math text is already there.
    const promptText = htmlToText(
      renderWaMath(contentStart > 0 ? block.slice(contentStart) : block),
    )
      .replace(/\[embedded:[^\]]*\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const prompt = promptText.slice(0, MAX_PROMPT_CHARS);
    const steps = splitSteps(prompt);
    const awaitingStart = tutorialStartButton(block, questionId);

    page.questions.push({
      questionId,
      position,
      code: typeof display?.code === 'string' ? display.code : undefined,
      points: numberOrUndefined(display?.score),
      possible: numberOrUndefined(display?.total),
      ...countsOf(overall.used, overall.max),
      title: `Question ${position + 1}${typeof display?.code === 'string' ? ` · ${display.code}` : ''}`,
      prompt,
      steps,
      lastStep: steps.length > 0 ? steps[steps.length - 1] : undefined,
      awaitingStart,
      parts,
    });
  }

  const totals = jsonAttr(dataAttr('data-assignment-Display', html));
  page.firstQuestionScore = numberOrUndefined(totals?.score) ?? numberOrUndefined(summaryOf(html)?.score);
  page.firstQuestionPossible = numberOrUndefined(totals?.total) ?? numberOrUndefined(summaryOf(html)?.total);
  page.dueDate =
    (typeof ayt?.due_date === 'string' ? ayt.due_date : undefined) ??
    /name=['"]due_date['"][^>]*value=['"]([^'"]+)['"]/.exec(html)?.[1];

  return page;
}

/** Last-resort totals from the first question's summary. */
function summaryOf(html: string): Record<string, unknown> | undefined {
  const display = jsonAttr(dataAttr('data-question-Display', html));
  const summary = display?.summary;
  if (!summary || typeof summary !== 'object') return undefined;
  const total = (summary as Record<string, unknown>).total;
  return total && typeof total === 'object' ? (total as Record<string, unknown>) : undefined;
}
