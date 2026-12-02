import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BlackboardError } from '../lib/errors.js';
import { WebAssignSession, type WebAssignLaunch } from '../webassign/launch.js';
import { expand } from '../client/endpoints.js';
import { parseAssignmentPage, extractTutorialTokens, planTutorialStep, looksLikeWebAssignLogin, type WaPage, type WaPart, type WaQuestion } from '../webassign/page.js';
import { advanceTutorial, answerEntry, assertAttemptsAvailable, autosave, submitAnswer } from '../webassign/client.js';
import { assertWritesEnabled, getClient, guard, text, table, relativeDue } from './helpers.js';

interface AssignmentArgs {
  courseId: string;
  contentId: string;
}

interface LoadedAssignment {
  wa: WebAssignSession;
  launch: WebAssignLaunch;
  page: WaPage;
  html: string;
}

/**
 * Launches and reads one assignment. A single retry covers the common case of
 * a WebAssign session expiring between tool calls.
 */
async function loadAssignment(args: AssignmentArgs): Promise<LoadedAssignment> {
  const client = await getClient();
  const wa = WebAssignSession.forClient(client);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let launch: WebAssignLaunch;
    try {
      launch = await wa.open(args.contentId, args.courseId);
    } catch (err) {
      if (attempt === 0 && err instanceof BlackboardError && err.code === 'UPSTREAM') {
        // A stalled handoff is usually transient; re-launch once before failing.
        wa.invalidate(args.contentId, args.courseId);
        continue;
      }
      throw err;
    }
    let html: string;
    try {
      html = await wa.html(launch.assignmentUrl);
    } catch (err) {
      if (attempt === 0 && err instanceof BlackboardError && err.code === 'SESSION_EXPIRED') {
        wa.invalidate(args.contentId, args.courseId);
        continue;
      }
      throw err;
    }
    const page = parseAssignmentPage(html);
    if (page.questions.length > 0) return { wa, launch, page, html };
    if (page.questions.length === 0 && looksLikeWebAssignLogin(html)) {
      if (attempt === 0) {
        wa.invalidate(args.contentId, args.courseId);
        continue;
      }
      throw new BlackboardError('SESSION_EXPIRED', 'WebAssign returned a sign-in page instead of the assignment.', {
        hint: 'The WebAssign session lapsed and a re-launch did not fix it. Retry once; if it persists, run `blackboard-mcp auth login`.',
      });
    }
    if (attempt === 0) {
      wa.invalidate(args.contentId, args.courseId);
      continue;
    }
  }
  throw new BlackboardError('SESSION_EXPIRED', 'WebAssign did not return a readable assignment page.', {
    hint: 'Sign in to WebAssign in your browser, then run `blackboard-mcp auth login` and retry.',
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Re-reads the page until every listed box carries a mark.
 *
 * WebAssign grades asynchronously, so the HTML returned by a submit can still
 * show the previous state. Re-reading costs no attempt; submitting again would.
 */
async function waitForMarks(
  wa: WebAssignSession,
  launch: WebAssignLaunch,
  questionId: string,
  boxes: number[],
  opts: { tries?: number; delayMs?: number } = {},
): Promise<{ page: WaPage; html: string }> {
  const tries = opts.tries ?? 5;
  const delayMs = opts.delayMs ?? 700;

  let html = await wa.html(launch.assignmentUrl);
  let page = parseAssignmentPage(html);
  for (let i = 0; i < tries; i += 1) {
    const question = page.questions.find((q) => q.questionId === questionId);
    const missing = boxes.filter((box) => !question?.parts.find((p) => p.box === box)?.mark);
    if (missing.length === 0) return { page, html };
    await sleep(delayMs);
    html = await wa.html(launch.assignmentUrl);
    page = parseAssignmentPage(html);
  }
  return { page, html };
}

/**
 * Reads back a saved value with a short settle loop. WebAssign's page echo can
 * lag an autosave, so one read is not proof that the value was rejected.
 */
async function waitForSavedValue(
  wa: WebAssignSession,
  launch: WebAssignLaunch,
  questionId: string,
  box: number,
  expected: string,
  opts: { tries?: number; delayMs?: number } = {},
): Promise<string | undefined> {
  const tries = opts.tries ?? 3;
  const delayMs = opts.delayMs ?? 700;
  let last: string | undefined;
  for (let i = 0; i < tries; i += 1) {
    const page = parseAssignmentPage(await wa.html(launch.assignmentUrl));
    last = page.questions
      .find((q) => q.questionId === questionId)
      ?.parts.find((p) => p.box === box)?.savedAnswer;
    if (last !== undefined && last.trim() === expected.trim()) return last;
    await sleep(delayMs);
  }
  return last;
}

export function findQuestion(page: WaPage, codeOrId: string): WaQuestion {
  const wanted = codeOrId.trim();
  const found = page.questions.find(
    (q) => q.questionId === wanted || q.code === wanted || q.code?.endsWith(wanted),
  );
  if (found) return found;
  throw new BlackboardError('BAD_INPUT', `No question matches "${wanted}" in this assignment.`, {
    hint: `Available questions: ${page.questions.map((q) => q.code ?? q.questionId).join(', ')}`,
  });
}

/** Selects a part, requiring an explicit box when a question has several. */
export function findPart(page: WaPage, codeOrId: string, box?: number): { question: WaQuestion; part: WaPart } {
  const question = findQuestion(page, codeOrId);
  if (question.parts.length === 0) {
    throw new BlackboardError('BAD_INPUT', `Question ${question.questionId} has no answer boxes.`, {
      hint: 'This question type is not supported by the WebAssign tools.',
    });
  }
  if (box === undefined) {
    if (question.parts.length > 1) {
      throw new BlackboardError('BAD_INPUT', `Question ${question.questionId} has ${question.parts.length} parts.`, {
        hint: `Pass box as one of: ${question.parts.map((p) => p.box).join(', ')}.`,
      });
    }
    return { question, part: question.parts[0]! };
  }
  const part = question.parts.find((p) => p.box === box);
  if (!part) {
    throw new BlackboardError('BAD_INPUT', `Question ${question.questionId} has no box ${box}.`, {
      hint: `Available boxes: ${question.parts.map((p) => p.box).join(', ')}.`,
    });
  }
  return { question, part };
}

const attemptText = (used: number | null, max: number | null): string =>
  used === null || max === null ? '-' : `${used}/${max}`;

export function registerWebAssignTools(server: McpServer): void {
  server.registerTool(
    'wa_probe',
    {
      title: 'Check which WebAssign assignment an item opens',
      description:
        'Read-only sanity check: launches the item and reports its deployment, title, question codes and attempts. Use it before any write to confirm the item is the assignment you think it is. Consumes no attempt.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_probe', async (args) => {
      const { launch, page } = await loadAssignment(args);
      return text(
        [
          `# ${page.title || 'WebAssign assignment'}`,
          '',
          table([
            { field: 'deployment', value: launch.deploymentId },
            { field: 'section', value: launch.sectionId || undefined },
            { field: 'due', value: page.dueDate },
            { field: 'questions', value: page.questions.length },
            { field: 'hops', value: launch.hops.length },
          ]),
          '',
          table(
            page.questions.map((q) => ({
              code: q.code ?? q.questionId,
              attempts: `${q.attemptsUsed ?? '-'}/${q.attemptsMax ?? '-'}`,
              parts: q.parts.length,
            })),
          ),
          '',
          '_No attempt was consumed._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_launch',
    {
      title: 'Launch a WebAssign LTI assignment',
      description:
        'Opens a Blackboard blti-link through the Cengage LTI launch and returns the WebAssign deployment and session details. Reading an assignment this way does not consume an attempt.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_launch', async (args) => {
      const client = await getClient();
      const launch = await WebAssignSession.forClient(client).open(args.contentId, args.courseId);
      return text(
        [
          '# WebAssign launched',
          '',
          table([
            { field: 'deploymentId', value: launch.deploymentId },
            { field: 'sectionId', value: launch.sectionId || undefined },
            { field: 'userId', value: launch.userId || undefined },
            { field: 'assignmentUrl', value: launch.assignmentUrl },
            { field: 'hops', value: launch.hops.length },
          ]),
          '',
          '_No attempt was consumed._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_list_assignments',
    {
      title: 'List WebAssign assignments',
      description:
        'Lists assignments in the WebAssign course reached by a Blackboard blti-link. Shows names, due dates and scores. Read-only; no attempt is consumed.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Any blti-link item in the course, used to start the LTI session.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_list_assignments', async (args) => {
      const { wa, launch } = await loadAssignment(args);
      if (!launch.sectionId) {
        throw new BlackboardError('UNSUPPORTED', 'This WebAssign page does not expose a section id.', {
          hint: 'Open the item in a browser and re-run `blackboard-mcp auth login`.',
        });
      }
      const cookies = await wa.jar.getCookies('https://www.webassign.net/');
      const token = cookies.find((c) => c.key === 'XSRF-TOKEN')?.value;
      const headers: Record<string, string> = token ? { 'X-XSRF-TOKEN': token } : {};
      let data: {
        data?: {
          currentAssignments?: Array<Record<string, unknown>>;
          pastAssignments?: Array<Record<string, unknown>>;
        };
      };
      try {
        data = await wa.json(`/web/bff/section/${encodeURIComponent(launch.sectionId)}/assignments`, { headers });
      } catch (err) {
        throw new BlackboardError('UPSTREAM', 'WebAssign refused the assignment list request.', {
          hint: 'Call wa_launch again to refresh the session, then retry.',
          cause: err,
        });
      }
      const groups = [
        ['current', data.data?.currentAssignments],
        ['past', data.data?.pastAssignments],
      ] as const;
      const rows = groups.flatMap(([label, list]) =>
        (list ?? []).map((a) => {
          const score = a.score && typeof a.score === 'object' ? (a.score as Record<string, unknown>) : {};
          return {
            name: String(a.name ?? ''),
            dep: String(a.id ?? ''),
            due: String(a.due ?? ''),
            score: score.score === undefined ? '' : `${String(score.score)}/${String(score.total ?? '')}`,
            pct: score.percentage === undefined ? '' : `${String(score.percentage)}%`,
            where: label,
          };
        }),
      );
      return text(
        [
          `# WebAssign assignments (${rows.length})`,
          '',
          table(rows),
          '',
          '_No attempt was consumed._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_get_assignment',
    {
      title: 'Read a WebAssign assignment',
      description:
        'Reads a WebAssign assignment question by question: points, attempts used, saved answers and figure captions. Figures are described by WebAssign accessibility captions; the image URL is included only as a fallback. Reading does not consume an attempt.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
        maxChars: z.number().int().min(200).max(60000).optional().describe('Character budget per question. Default 8000.'),
        fromQuestion: z.number().int().min(1).optional().describe('First question to show. Default 1.'),
        maxQuestions: z.number().int().min(1).max(50).optional().describe('Questions per call. Default 10.'),
        lastStepOnly: z.boolean().optional().describe('Print only the last revealed tutorial step instead of the whole question text.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_get_assignment', async (args) => {
      const { page, html } = await loadAssignment(args);
      const budget = args.maxChars ?? 8_000;
      const from = args.fromQuestion ?? 1;
      const take = args.maxQuestions ?? 10;
      const visible = page.questions.slice(from - 1, from - 1 + take);
      const lines = [
        `# ${page.title || 'WebAssign assignment'}`,
        '',
        table([
          { field: 'deployment', value: page.deploymentId },
          { field: 'due', value: page.dueDate },
          { field: 'assignment total', value: 'use wa_list_assignments (authoritative)' },
          { field: 'attempts', value: `${page.questions.filter((q) => q.exhausted).length} of ${page.questions.length} questions exhausted` },
          {
            field: 'tutorial steps',
            value:
              page.questions
                .flatMap((q) =>
                  extractTutorialTokens(html, q.questionId).map(
                    (t) => `${q.code ?? q.questionId} → ${t.step} (${t.source})`,
                  ),
                )
                .join(', ') || undefined,
          },
        ]),
      ];
      for (const q of visible) {
        const baseText = args.lastStepOnly === true && q.lastStep ? q.lastStep.text : q.prompt;
        const promptText = baseText.length > budget ? `${baseText.slice(0, budget)}…` : baseText;
        const line = [
          '',
          `## ${q.title} — score ${q.points ?? '-'}/${q.possible ?? '-'} · attempts ${attemptText(q.attemptsUsed, q.attemptsMax)}${q.exhausted ? ' (EXHAUSTED)' : ''}`,
          '',
          promptText,
          ...(baseText.length > budget
            ? ['', `_Question text shortened to ${budget} characters. Call again with a larger maxChars to read the rest._`]
            : []),
          ...(q.awaitingStart
            ? ['', `_Not started: the page shows **${q.awaitingStart}**. Advance with wa_advance_tutorial or wa_tutorial_step (advanceOnly) to reveal step 1._`]
            : []),
          ...(q.lastStep
            ? ['', `### Last revealed step (${q.lastStep.index})`, '', q.lastStep.text.slice(0, budget)]
            : []),
          '',
          table(
            q.parts.map((p) => ({
              box: p.box,
              kind: p.kind,
              attempts: attemptText(p.attemptsUsed, p.attemptsMax),
              state: p.scoreState ?? '',
              mark: p.mark ?? '',
              enabled: p.enabled === false ? 'off' : '',
              saved: p.savedAnswer ? p.savedAnswer.slice(0, 120) : '',
              hint: p.hint ? p.hint.slice(0, 200) : '',
              figure: p.figure?.caption ? p.figure.caption.slice(0, 300) : p.figure?.imageUrl ?? '',
            })),
          ),
        ].join('\n');
        lines.push(line);
      }
      const last = from - 1 + visible.length;
      if (last < page.questions.length) {
        lines.push('', `_Showing questions ${from}-${last} of ${page.questions.length}. Call again with fromQuestion=${last + 1}._`);
      }
      lines.push('', '_Reading attempts does not consume an attempt._');
      return text(lines.join('\n'));
    }),
  );

  server.registerTool(
    'wa_attempts',
    {
      title: 'Check WebAssign attempts',
      description:
        'Shows attempts used and remaining for every question part before any answer is submitted. Part with 0 remaining cannot be submitted again. Reading attempts never consumes an attempt.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_attempts', async (args) => {
      const { page } = await loadAssignment(args);
      const rows = page.questions.flatMap((q) =>
        q.parts.map((p) => ({
          code: q.code ?? q.questionId,
          question: q.questionId,
          part: p.box,
          used: p.attemptsUsed === null ? '-' : p.attemptsUsed,
          max: p.attemptsMax === null ? '-' : p.attemptsMax,
          remaining: p.attemptsRemaining === null ? '-' : p.attemptsRemaining,
          exhausted: p.exhausted ? 'YES' : '',
          state: p.scoreState ?? '',
          mark: p.mark ?? '',
        })),
      );
      const exhausted = rows.filter((r) => r.exhausted).length;
      const last = rows.filter((r) => r.remaining === 1).length;
      const untouched = rows.filter((r) => r.used === 0).length;
      return text(
        [
          '# WebAssign attempts',
          '',
          table(rows),
          '',
          `**${exhausted}** part(s) exhausted, **${last}** with one attempt left, **${untouched}** untouched.`,
          `**${rows.filter((r) => r.remaining === 1).length}** box(es) at risk (one attempt left).`,
          '',
          '_Reading this tool does not consume an attempt._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_session_status',
    {
      title: 'Check the WebAssign session',
      description:
        'Reports how many seconds remain in the WebAssign session reached through a Blackboard blti-link. A value below 120 means the next call will re-launch automatically.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_session_status', async (args) => {
      const { wa, launch } = await loadAssignment(args);
      const seconds = await wa.secondsRemaining();
      const cached = wa.cachedLaunches;
      const rows = cached.map((c) => ({
        courseId: c.courseId,
        contentId: c.contentId,
        deployment: c.launch.deploymentId,
        section: c.launch.sectionId || '',
        requested: c.contentId === args.contentId ? 'yes' : '',
      }));
      const mismatch = cached.some(
        (c) => c.contentId === args.contentId && c.launch.deploymentId !== launch.deploymentId,
      );
      return text(
        [
          '# WebAssign session',
          '',
          table([
            { field: 'deployment', value: launch.deploymentId },
            { field: 'secondsRemaining', value: seconds },
            { field: 'minuteRemaining', value: (seconds / 60).toFixed(1) },
            { field: 'status', value: seconds < 120 ? 'expiring soon' : seconds === 0 ? 'expired' : 'live' },
          ]),
          '',
          relativeDue(new Date(Date.now() + seconds * 1000).toISOString()) ? `Expires ${relativeDue(new Date(Date.now() + seconds * 1000).toISOString())}.` : '',
          ...(rows.length > 1 ? ['', '## Cached launches', '', table(rows)] : []),
          ...(mismatch
            ? ['', '**Warning:** the cached deployment for this content differs from the one just opened. Call wa_launch again if the read looks wrong.']
            : []),
          '',
          '_No attempt was consumed._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_save_answer',
    {
      title: 'Save a WebAssign answer without grading it',
      description:
        'Saves an answer with WebAssign autosave. This does NOT consume an attempt and can be overwritten. Requires writes to be enabled. Prefer this over submitting while an answer is still being worked out.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
        questionCodeOrId: z.string().describe('Question code (e.g. "ZillDiffEQModAp12 2.5.015.EP.") or question id.'),
        box: z.number().int().optional().describe('Answer box number. Required when a question has several parts.'),
        answer: z.string().min(1).describe('The answer. Plain text or MathML.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_save_answer', async (args) => {
      const client = await getClient();
      assertWritesEnabled(client.config.allowWrites);
      const { wa, launch, page } = await loadAssignment(args);
      const { question, part } = findPart(page, args.questionCodeOrId, args.box);
      const result = await autosave(
        wa,
        launch,
        page.csrfToken,
        page.userId ?? '',
        answerEntry(question.questionId, part.position, part.box, args.answer),
      );
      const stored = await waitForSavedValue(wa, launch, question.questionId, part.box, args.answer);
      const echoed = stored !== undefined && stored.trim() === args.answer.trim();
      return text(
        [
          `# Answer saved (not submitted): ${question.code ?? question.questionId}`,
          '',
          table([
            { field: 'question', value: question.questionId },
            { field: 'part', value: part.box },
            { field: 'stored', value: result.ok ? 'yes' : 'unconfirmed' },
            { field: 'message', value: result.message },
            { field: 'stored value', value: stored === undefined ? 'page has not yet echoed the value' : stored },
            { field: 'echo matches', value: echoed ? 'yes' : 'not yet' },
            { field: 'attempts', value: attemptText(part.attemptsUsed, part.attemptsMax) },
          ]),
          '',
          '_Autosave does not consume an attempt and is not graded. A value that does not echo back has not necessarily been rejected; WebAssign can lag. Re-read with wa_get_assignment later to confirm._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_submit_answer',
    {
      title: 'Submit one WebAssign answer for grading',
      description:
        'SUBMITS one question part for grading and consumes one attempt. Cannot be undone. Requires writes enabled AND confirm: true. Refuses parts with no attempts left, and requires acknowledgeLastAttempt: true when only one remains. Always check wa_attempts and the user\'s intent first.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
        questionCodeOrId: z.string().describe('Question code or question id.'),
        box: z.number().int().optional().describe('Answer box number. Required when a question has several parts.'),
        answer: z.string().min(1).describe('The answer to submit.'),
        confirm: z.boolean().describe('Must be true. Set only when the user asked to submit this specific answer.'),
        acknowledgeLastAttempt: z.boolean().optional().describe('Must be true to spend the final remaining attempt.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard('wa_submit_answer', async (args) => {
      const client = await getClient();
      assertWritesEnabled(client.config.allowWrites);
      if (args.confirm !== true) {
        throw new BlackboardError('BAD_INPUT', 'Submission refused: confirm was not true.', {
          hint: 'Submitting consumes an attempt and is immediately graded. Show the user wa_attempts, get an explicit yes, then pass confirm: true.',
        });
      }

      const { wa, launch, page, html } = await loadAssignment(args);
      const { question, part } = findPart(page, args.questionCodeOrId, args.box);
      assertAttemptsAvailable(part, args.acknowledgeLastAttempt === true);

      // Codes end with a trailing dot ("…MI.SA."), so allow it. A question whose
      // page section carries tutorial controls is also a tutorial.
      const isTutorial =
        /\.SA\.?$/.test(question.code ?? '') ||
        extractTutorialTokens(html, question.questionId).length > 0;
      const returnedHtml = await submitAnswer(
        wa,
        launch,
        page.csrfToken,
        answerEntry(question.questionId, part.position, part.box, args.answer),
        page.stamp,
        isTutorial,
      );
      const after = parseAssignmentPage(returnedHtml);
      const afterQuestion = after.questions.find((q) => q.questionId === question.questionId);
      const afterPart = afterQuestion?.parts.find((p) => p.box === part.box);
      const changed =
        afterPart !== undefined &&
        afterPart.attemptsUsed !== null &&
        part.attemptsUsed !== null &&
        afterPart.attemptsUsed > part.attemptsUsed;

      return text(
        [
          `# ${changed ? 'Submitted' : 'Submission unconfirmed'}: ${question.code ?? question.questionId}`,
          '',
          table([
            { field: 'question', value: question.questionId },
            { field: 'part', value: part.box },
            { field: 'attempts', value: `${attemptText(part.attemptsUsed, part.attemptsMax)} → ${attemptText(afterPart?.attemptsUsed ?? null, afterPart?.attemptsMax ?? null)}` },
            { field: 'remaining', value: afterPart?.attemptsRemaining ?? 'unknown' },
            { field: 'score', value: afterPart?.score === undefined ? undefined : `${afterPart.score}/${afterPart.possible ?? '?'}` },
            { field: 'state', value: afterPart?.scoreState },
            { field: 'mark', value: afterPart?.mark },
            { field: 'hint', value: afterPart?.hint },
          ]),
          '',
          ...(afterPart?.mark === 'incorrect' || afterPart?.mark === 'partial'
            ? ['The grader marked this answer wrong. Read the hint above before retrying; a retry costs another attempt.', '']
            : []),
          changed
            ? '_The returned page shows the attempt was consumed. Check wa_attempts before any further submission._'
            : '_WebAssign did not show a changed attempt count. Treat this as unconfirmed and check wa_attempts before retrying; do not submit again blindly._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_advance_tutorial',
    {
      title: 'Advance a sequential WebAssign tutorial',
      description:
        'Advances a sequential (tutorial) question to its next step. Requires writes enabled AND confirm: true. Reading the page first with wa_get_assignment is recommended.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
        questionCodeOrId: z.string().describe('Question code or question id of the tutorial.'),
        nextStep: z
          .string()
          .optional()
          .describe('Tutorial step token, e.g. "5503089_0_0_5". Required when the page offers more than one candidate.'),
        dryRun: z.boolean().optional().describe('Report the token that would be posted, without writing anything.'),
        confirm: z.boolean().describe('Must be true for a real advance.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard('wa_advance_tutorial', async (args) => {
      const client = await getClient();
      assertWritesEnabled(client.config.allowWrites);
      if (args.dryRun !== true && args.confirm !== true) {
        throw new BlackboardError('BAD_INPUT', 'Tutorial advance refused: confirm was not true.', {
          hint: 'Pass dryRun: true to inspect the token, or confirm: true after the user asks to move to the next step.',
        });
      }

      const { wa, launch, page, html } = await loadAssignment(args);
      const question = findQuestion(page, args.questionCodeOrId);
      const candidates = extractTutorialTokens(html, question.questionId);

      let nextStep = args.nextStep;
      if (!nextStep) {
        if (candidates.length === 1) {
          nextStep = candidates[0]!.step;
        } else if (candidates.length === 0) {
          throw new BlackboardError('UNSUPPORTED', `No tutorial step was found for ${question.code ?? question.questionId}.`, {
            hint: 'Submitting an answer usually advances a tutorial by itself. Re-read with wa_get_assignment, then pass nextStep explicitly if a skip is still needed.',
          });
        } else {
          throw new BlackboardError('BAD_INPUT', `Question ${question.questionId} offers ${candidates.length} tutorial steps.`, {
            hint: `Pass nextStep as one of: ${candidates.map((c) => c.step).join(', ')}.`,
          });
        }
      }

      if (args.dryRun === true) {
        return text(
          [
            `# Advance plan: ${question.code ?? question.questionId}`,
            '',
            table([
              { field: 'token', value: nextStep },
              { field: 'awaiting start', value: question.awaitingStart },
              { field: 'rendered steps', value: question.steps.length },
              { field: 'candidates', value: candidates.map((c) => `${c.step} (${c.source})`).join(', ') },
              { field: 'stamp', value: page.stamp },
            ]),
            '',
            '_Nothing was written._',
          ].join('\n'),
        );
      }

      const beforeSteps = question.steps.length;
      const after = parseAssignmentPage(
        await advanceTutorial(wa, launch, page.csrfToken, nextStep, page.stamp),
      );
      let afterQuestion = after.questions.find((q) => q.questionId === question.questionId);
      let afterSteps = afterQuestion?.steps.length ?? 0;

      // The POST succeeding does not prove the step was revealed. Re-read once
      // with a plain GET before telling the caller it worked.
      if (afterSteps <= beforeSteps) {
        const reread = parseAssignmentPage(await wa.html(launch.assignmentUrl));
        const rereadQuestion = reread.questions.find((q) => q.questionId === question.questionId);
        if ((rereadQuestion?.steps.length ?? 0) > beforeSteps) {
          afterQuestion = rereadQuestion;
          afterSteps = rereadQuestion?.steps.length ?? 0;
        }
      }

      if (afterSteps <= beforeSteps) {
        return text(
          [
            `# Advance did not reveal a new step: ${question.code ?? question.questionId}`,
            '',
            table([
              { field: 'posted token', value: nextStep },
              { field: 'rendered steps before', value: beforeSteps },
              { field: 'rendered steps after', value: afterSteps },
              { field: 'awaiting start', value: question.awaitingStart },
              { field: 'tokens still offered', value: extractTutorialTokens(html, question.questionId).map((c) => c.step).join(', ') },
            ]),
            '',
            'WebAssign accepted the request but the page still shows no new step. Nothing was consumed, but the step was NOT advanced.',
            '',
            '_Do not retry blindly. Try nextStep with the next index, e.g. append _1 instead of _0, or read the page first with wa_get_assignment._',
          ].join('\n'),
        );
      }

      return text(
        [
          `# Tutorial advanced: ${question.code ?? question.questionId}`,
          '',
          table([
            { field: 'nextStep', value: nextStep },
            { field: 'steps', value: `${beforeSteps} → ${afterSteps}` },
            { field: 'newStamp', value: after.stamp },
            { field: 'questions', value: after.questions.length },
          ]),
          '',
          afterQuestion?.lastStep
            ? `Step ${afterQuestion.lastStep.index}: ${afterQuestion.lastStep.text.slice(0, 8000)}`
            : '_No step text in the returned page._',
          '',
          '_Call wa_get_assignment for the rest of the step text before answering._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_grade_sync_status',
    {
      title: 'Check WebAssign to Blackboard grade passback',
      description:
        'Compares the WebAssign score with the matching Blackboard gradebook column. Read-only. Useful when WebAssign shows full credit but Blackboard still reports no submission: that usually means LTI passback has not arrived yet.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_grade_sync_status', async (args) => {
      const client = await getClient();
      const { page } = await loadAssignment(args);
      const item = await client.http.json<{
        contentDetail?: Record<string, Record<string, unknown>>;
      }>({
        path: expand('content', { courseId: args.courseId, contentId: args.contentId }),
      });
      const detail = item.contentDetail?.['resource/x-bb-blti-link'];
      const column = detail?.gradingColumn && typeof detail.gradingColumn === 'object'
        ? (detail.gradingColumn as { id?: string; possible?: number })
        : undefined;
      const columnId = column?.id;

      let bbScore: number | undefined;
      let status = 'no submission';
      let lookup = 'column not found in the LTI item';
      if (columnId) {
        lookup = columnId;
        const grades = await client.getColumnGrades(args.courseId, columnId);
        const grade = grades[0];
        if (grade) {
          status = grade.status ?? 'unknown';
          bbScore = grade.effectiveScore ?? grade.manualScore ?? grade.displayGrade?.score;
        }
      }

      const waScore = page.firstQuestionScore;
      let verdict = 'awaiting passback';
      if (!columnId) verdict = 'no grade column linked to this item';
      else if (bbScore === undefined) verdict = 'WebAssign has a score; Blackboard has no grade row yet';
      else if (waScore !== undefined && Math.abs(bbScore - waScore) < 0.01) verdict = 'synced';
      else if (bbScore === 0) verdict = 'Blackboard has a zero; passback has not landed yet';
      else verdict = 'mismatch';

      return text(
        [
          '# WebAssign grade passback',
          '',
          table([
            { field: 'courseId', value: args.courseId },
            { field: 'contentId', value: args.contentId },
            { field: 'blackboard column', value: lookup },
            { field: 'blackboard status', value: status },
            { field: 'blackboard score', value: bbScore },
            { field: 'webassign visible score', value: waScore },
            { field: 'verdict', value: verdict },
          ]),
          '',
          'The WebAssign score here is taken from the first question displayed, not the assignment total. `wa_list_assignments` reports the assignment score. Blackboard LTI passback can lag well beyond a minute, so a missing grade row is not proof the work was not graded.',
          '',
          '_No attempt was consumed._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_tutorial_status',
    {
      title: 'Check one WebAssign tutorial step',
      description:
        'Read-only view of a single tutorial: whether it has started, the last revealed step text, the active and ungraded boxes, and the step tokens. Reading this tool never consumes an attempt.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
        questionCodeOrId: z.string().describe('Question code or question id of the tutorial.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_tutorial_status', async (args) => {
      const { page, html } = await loadAssignment(args);
      const question = findQuestion(page, args.questionCodeOrId);
      const tokens = extractTutorialTokens(html, question.questionId);
      const plan = planTutorialStep(question, [], tokens);
      const active = question.parts.filter((p) => p.enabled !== false);
      const ungraded = active.filter((p) => !p.mark);
      return text(
        [
          `# ${question.code ?? question.questionId}`,
          '',
          table([
            { field: 'not_started', value: plan.notStarted ? 'true' : undefined },
            { field: 'awaiting_start', value: question.awaitingStart },
            { field: 'rendered_steps', value: question.steps.length },
            { field: 'last_step', value: question.lastStep?.index },
            { field: 'active_boxes', value: active.map((p) => p.box).join(', ') || '(none)' },
            { field: 'ungraded_boxes', value: ungraded.map((p) => p.box).join(', ') || '(none)' },
            { field: 'next_tokens', value: tokens.map((t) => t.step).join(', ') || '(none)' },
            {
              field: 'tutorial_complete',
              value: active.length > 0 && ungraded.length === 0 ? 'true' : undefined,
            },
          ]),
          '',
          question.lastStep ? `Step ${question.lastStep.index}: ${question.lastStep.text}` : '_No step rendered yet._',
          '',
          '_Reading this tool does not consume an attempt._',
        ].join('\n'),
      );
    }),
  );

  server.registerTool(
    'wa_tutorial_step',
    {
      title: 'Answer and advance one WebAssign tutorial step',
      description:
        'SUBMITS the supplied answers for the active tutorial boxes, waits for WebAssign\'s asynchronous grading, verifies each was graded, then advances to the next step. Each submitted box consumes one attempt and cannot be undone. Refuses to advance while an enabled box is ungraded, because WebAssign forfeits ungraded parts on advance. Requires writes enabled AND confirm: true. Call with dryRun: true first to see exactly what it would do.',
      inputSchema: {
        courseId: z.string().describe('Blackboard course id, e.g. "_12345_1".'),
        contentId: z.string().describe('Blackboard content id of the blti-link item.'),
        questionCodeOrId: z.string().describe('Question code or question id of the tutorial.'),
        answers: z
          .array(z.object({ box: z.number().int(), answer: z.string().min(1) }))
          .optional()
          .describe('Answers to submit, one per active box.'),
        nextStep: z.string().optional().describe('Tutorial step token. Required when more than one candidate exists.'),
        dryRun: z.boolean().optional().describe('Report the plan without writing anything.'),
        advanceOnly: z.boolean().optional().describe('Advance without submitting. Only valid when no enabled box is ungraded.'),
        acknowledgeForfeit: z.boolean().optional().describe('Allow advancing over an ungraded box, losing its credit.'),
        acknowledgeLastAttempt: z.boolean().optional().describe('Must be true to spend the final attempt on any box.'),
        confirm: z.boolean().describe('Must be true for a real run.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    guard('wa_tutorial_step', async (args) => {
      const client = await getClient();
      assertWritesEnabled(client.config.allowWrites);
      if (args.dryRun !== true && args.confirm !== true) {
        throw new BlackboardError('BAD_INPUT', 'Tutorial step refused: confirm was not true.', {
          hint: 'Run with dryRun: true to inspect the plan, then pass confirm: true when the user agrees to spend an attempt per box.',
        });
      }
      if (args.acknowledgeLastAttempt !== undefined && args.acknowledgeLastAttempt !== true) {
        throw new BlackboardError('BAD_INPUT', 'acknowledgeLastAttempt must be true when supplied.', {
          hint: 'Either omit it, or pass true after telling the user this spends their final attempt.',
        });
      }
      if (args.advanceOnly === true && (args.answers?.length ?? 0) > 0) {
        throw new BlackboardError('BAD_INPUT', 'advanceOnly cannot be combined with answers.', {
          hint: 'Either submit answers, or advanceOnly, not both.',
        });
      }

      const { wa, launch, page, html } = await loadAssignment(args);
      const question = findQuestion(page, args.questionCodeOrId);
      const answers = args.answers ?? [];
      let currentHtml = html;
      let currentPage = page;
      const plan = planTutorialStep(question, answers, extractTutorialTokens(currentHtml, question.questionId));

      if (args.dryRun === true) {
        return text(
          [
            `# Tutorial step plan (dry run): ${question.code ?? question.questionId}`,
            '',
            table(
              plan.active.map((p) => ({
                box: p.box,
                kind: p.kind,
                attempts: p.attempts,
                mark: p.mark ?? '',
                action: plan.submits.includes(p.box)
                  ? 'submit'
                  : plan.blocked.includes(p.box)
                    ? 'BLOCKED'
                    : 'already graded',
                hint: p.hint ?? '',
              })),
            ),
            '',
            `Would submit boxes: ${plan.submits.join(', ') || '(none)'}`,
            `Blocked boxes: ${plan.blocked.join(', ') || '(none)'}`,
            `Step tokens: ${plan.nextSteps.join(', ') || '(none)'}`,
            ...(plan.notStarted
              ? [`Tutorial not started (${question.awaitingStart ?? 'no begin button found'}). Advancing now forfeits nothing.`]
              : []),
            '',
            '_Nothing was written._',
          ].join('\n'),
        );
      }

      // No rendered step means the tutorial has not started: advancing loses
      // nothing, and it is the only way to reveal the first step's text.
      const advancingIntro = plan.notStarted || plan.active.length === 0;
      if (!advancingIntro && plan.blocked.length > 0 && args.acknowledgeForfeit !== true) {
        throw new BlackboardError('FORBIDDEN', `Box(es) ${plan.blocked.join(', ')} are ungraded.`, {
          hint: 'Advancing now forfeits them permanently. Supply answers for those boxes, or pass acknowledgeForfeit: true to accept the loss.',
        });
      }

      const results: Array<{ box: number; mark?: string; hint?: string; attempts: string }> = [];
      for (const submitted of args.advanceOnly === true ? [] : answers) {
        const part = question.parts.find((p) => p.box === submitted.box);
        if (!part) {
          throw new BlackboardError('BAD_INPUT', `Question ${question.questionId} has no box ${submitted.box}.`, {
            hint: `Available boxes: ${question.parts.map((p) => p.box).join(', ')}.`,
          });
        }
        assertAttemptsAvailable(part, args.acknowledgeLastAttempt === true);
        const returned = await submitAnswer(
          wa,
          launch,
          currentPage.csrfToken,
          answerEntry(question.questionId, part.position, part.box, submitted.answer),
          currentPage.stamp,
          true,
        );
        currentHtml = returned;
        currentPage = parseAssignmentPage(returned);
        const after = currentPage.questions
          .find((q) => q.questionId === question.questionId)
          ?.parts.find((p) => p.box === part.box);
        results.push({
          box: part.box,
          mark: after?.mark,
          hint: after?.hint,
          attempts: `${after?.attemptsUsed ?? '-'}/${after?.attemptsMax ?? '-'}`,
        });
      }

      if (results.length > 0) {
        const settled = await waitForMarks(
          wa,
          launch,
          question.questionId,
          results.map((r) => r.box),
        );
        currentHtml = settled.html;
        currentPage = settled.page;
        for (const result of results) {
          const part = currentPage.questions
            .find((q) => q.questionId === question.questionId)
            ?.parts.find((p) => p.box === result.box);
          if (part) {
            result.mark = part.mark;
            result.hint = part.hint;
            result.attempts = `${part.attemptsUsed ?? '-'}/${part.attemptsMax ?? '-'}`;
          }
        }
      }

      // Verify before advancing. A submit that did not grade must stop the tool,
      // because advancing would forfeit the part.
      const refreshed = currentPage.questions.find((q) => q.questionId === question.questionId);
      const activeParts = (refreshed?.parts ?? []).filter((p) => p.enabled !== false);
      const stillUngraded = activeParts.filter((p) => !p.mark).map((p) => p.box);
      const stillNotStarted = (refreshed?.steps.length ?? 0) === 0;
      if (
        !stillNotStarted &&
        activeParts.length > 0 &&
        stillUngraded.length > 0 &&
        args.acknowledgeForfeit !== true
      ) {
        return text(
          [
            `# Stopped before advancing: ${question.code ?? question.questionId}`,
            '',
            table(results.map((r) => ({ box: r.box, mark: r.mark ?? 'no mark', hint: r.hint ?? '', attempts: r.attempts }))),
            '',
            `Ungraded after submitting: ${stillUngraded.join(', ')}. The step was NOT advanced.`,
            '',
            refreshed?.lastStep
              ? `Step ${refreshed.lastStep.index}: ${refreshed.lastStep.text.slice(0, 8000)}`
              : '',
            '',
            '_Read the hints above, then retry those boxes. Re-run with acknowledgeForfeit: true only if the user accepts losing them._',
          ].join('\n'),
        );
      }

      const tokens = extractTutorialTokens(currentHtml, question.questionId);
      let nextStep = args.nextStep;
      if (!nextStep) {
        if (tokens.length === 1) {
          nextStep = tokens[0]!.step;
        } else if (tokens.length === 0) {
          const graded = activeParts.filter((p) => p.mark);
          const allGraded = activeParts.length > 0 && graded.length === activeParts.length;
          if (allGraded) {
            return text(
              [
                `# Tutorial complete: ${question.code ?? question.questionId}`,
                '',
                table([
                  { field: 'tutorial_complete', value: 'true' },
                  { field: 'boxes graded', value: `${graded.length}/${activeParts.length}` },
                  { field: 'last step', value: refreshed?.lastStep?.index },
                  { field: 'score', value: refreshed?.points === undefined ? undefined : `${refreshed.points}/${refreshed.possible ?? '?'}` },
                ]),
                '',
                '_All visible boxes carry a mark. Nothing further to advance; this is the final step._',
              ].join('\n'),
            );
          }
          throw new BlackboardError('UNSUPPORTED', `No tutorial step to advance to for ${question.code ?? question.questionId}.`, {
            hint: 'Some visible boxes are still ungraded. Re-read with wa_tutorial_status.',
          });
        } else {
          throw new BlackboardError('BAD_INPUT', `Question ${question.questionId} offers ${tokens.length} steps.`, {
            hint: `Pass nextStep as one of: ${tokens.map((t) => t.step).join(', ')}.`,
          });
        }
      }

      const advancedHtml = await advanceTutorial(wa, launch, currentPage.csrfToken, nextStep, currentPage.stamp);
      const advancedPage = parseAssignmentPage(advancedHtml);
      const nextQuestion = advancedPage.questions.find((q) => q.questionId === question.questionId);

      return text(
        [
          `# Tutorial advanced: ${question.code ?? question.questionId}`,
          '',
          '## Submitted',
          table(results.map((r) => ({ box: r.box, mark: r.mark ?? 'unconfirmed', hint: r.hint ?? '', attempts: r.attempts }))),
          '',
          '## Next step',
          table([
            { field: 'token', value: nextStep },
            { field: 'active boxes', value: (nextQuestion?.parts ?? []).filter((p) => p.enabled !== false).map((p) => p.box).join(', ') || undefined },
            { field: 'new stamp', value: advancedPage.stamp },
          ]),
          '',
          nextQuestion?.lastStep
            ? `Step ${nextQuestion.lastStep.index}: ${nextQuestion.lastStep.text.slice(0, 8000)}`
            : '_No step text in the returned page._',
          '',
          '_Call wa_get_assignment for the rest of the step text before answering._',
        ].join('\n'),
      );
    }),
  );
}
