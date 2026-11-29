import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BlackboardError } from '../lib/errors.js';
import { WebAssignSession } from '../webassign/launch.js';
import { parseAssignmentPage, type WaPage, type WaPart, type WaQuestion } from '../webassign/page.js';
import { getClient, guard, text, table, relativeDue } from './helpers.js';

interface AssignmentArgs {
  courseId: string;
  contentId: string;
}

interface LoadedAssignment {
  wa: WebAssignSession;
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
    const launch = await wa.open(args.contentId, args.courseId);
    const html = await wa.html(launch.assignmentUrl);
    const page = parseAssignmentPage(html);
    if (page.questions.length > 0) return { wa, page, html };
    if (attempt === 0) wa.invalidate();
  }
  throw new BlackboardError('SESSION_EXPIRED', 'WebAssign did not return a readable assignment page.', {
    hint: 'Sign in to WebAssign in your browser, then run `blackboard-mcp auth login` and retry.',
  });
}

function findQuestion(page: WaPage, codeOrId: string): WaQuestion {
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
      const { wa } = await loadAssignment(args);
      const launch = wa.launch!;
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
        maxChars: z.number().int().min(200).max(40000).optional().describe('Character budget for question text. Default 12000.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guard('wa_get_assignment', async (args) => {
      const { page } = await loadAssignment(args);
      const budget = args.maxChars ?? 12_000;
      const lines = [
        `# ${page.title || 'WebAssign assignment'}`,
        '',
        table([
          { field: 'deployment', value: page.deploymentId },
          { field: 'due', value: page.dueDate },
          { field: 'score', value: page.totalScore === undefined ? undefined : `${page.totalScore}/${page.totalPossible ?? '?'}` },
          { field: 'attempts', value: `${page.questions.filter((q) => q.exhausted).length} of ${page.questions.length} questions exhausted` },
        ]),
      ];
      let used = 0;
      for (const q of page.questions) {
        const line = [
          '',
          `## ${q.title} — attempts ${attemptText(q.attemptsUsed, q.attemptsMax)}${q.exhausted ? ' (EXHAUSTED)' : ''}`,
          '',
          q.prompt,
          '',
          table(
            q.parts.map((p) => ({
              box: p.box,
              kind: p.kind,
              attempts: attemptText(p.attemptsUsed, p.attemptsMax),
              state: p.scoreState ?? '',
              saved: p.savedAnswer ? p.savedAnswer.slice(0, 120) : '',
              figure: p.figure?.caption ? p.figure.caption.slice(0, 300) : p.figure?.imageUrl ?? '',
            })),
          ),
        ].join('\n');
        if (used + line.length > budget) {
          lines.push('', '_Question text truncated. Raise maxChars to see more._');
          break;
        }
        lines.push(line);
        used += line.length;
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
      const { wa } = await loadAssignment(args);
      const seconds = await wa.secondsRemaining();
      return text(
        [
          '# WebAssign session',
          '',
          table([
            { field: 'deployment', value: wa.launch?.deploymentId },
            { field: 'secondsRemaining', value: seconds },
            { field: 'minuteRemaining', value: (seconds / 60).toFixed(1) },
            { field: 'status', value: seconds < 120 ? 'expiring soon' : seconds === 0 ? 'expired' : 'live' },
          ]),
          '',
          relativeDue(new Date(Date.now() + seconds * 1000).toISOString()) ? `Expires ${relativeDue(new Date(Date.now() + seconds * 1000).toISOString())}.` : '',
          '',
          '_No attempt was consumed._',
        ].join('\n'),
      );
    }),
  );
}
