import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getClient, guard, text, table, clip } from './helpers.js';
import {
  StudentDashboardSession,
  DEFAULT_DASHBOARD_PLACEMENT_ID,
  type DashboardData,
  type DashboardSection,
  type SectionKind,
} from '../dashboard/client.js';
import { BlackboardError } from '../lib/errors.js';
import { decodeEntities } from '../lib/extract.js';

/**
 * Tools for the consulting-central "Student Dashboard" LTI app — the
 * alternative data path documented in `src/dashboard/client.ts`. Where the
 * Ultra tools assemble progress from gradebook endpoints course by course,
 * the dashboard's registered queries return whole-tenant aggregates (every
 * course's assignment progress, due-today/tomorrow counts, per-course
 * late/completed/uncompleted lists) in one signed call each.
 */

/** Strips the HTML the dashboard widgets embed in cells (links, icons). */
function plain(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = typeof value === 'string' ? value : String(value);
  return decodeEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function num(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function genericRows(rows: Array<Record<string, unknown>>, limit: number) {
  return rows.slice(0, limit).map((row) => {
    const out: Record<string, string | number | undefined> = {};
    for (const key of Object.keys(row).slice(0, 8)) {
      const v = plain(row[key]);
      if (v) out[key] = clip(v, 80);
    }
    return out;
  });
}

const ASSIGNMENT_LISTS: Partial<Record<SectionKind, { heading: string; withGrade: boolean }>> = {
  late: { heading: 'Late assignments', withGrade: false },
  completed: { heading: 'Completed assignments', withGrade: true },
  uncompleted: { heading: 'Uncompleted assignments', withGrade: false },
};

/**
 * Renders a fetched dashboard to markdown. Pure (no client, no network) so
 * the section dispatch can be unit-tested. Sections arrive with their kind
 * already classified by the dashboard client; the first section of each
 * header kind feeds the header facts, the body kinds render in a fixed
 * order, and anything left over — tenant-renamed widgets, or extra sections
 * sharing a kind — renders generically rather than disappearing. Decorative
 * `title` widgets (student-name banners) are the only kind skipped.
 */
export function renderDashboard(
  data: DashboardData,
  opts: { humanCourseId?: string; courseLabelText?: string; limit: number; placementId: string },
): string {
  const { limit } = opts;
  const firstByKind = new Map<SectionKind, DashboardSection>();
  for (const s of data.sections) {
    if (!firstByKind.has(s.kind)) firstByKind.set(s.kind, s);
  }
  const rendered = new Set<DashboardSection>();
  const take = (kind: SectionKind): DashboardSection | undefined => {
    const s = firstByKind.get(kind);
    if (s) rendered.add(s);
    return s;
  };

  const lines: string[] = [
    opts.humanCourseId
      ? `# Student dashboard — ${opts.courseLabelText ? `${opts.courseLabelText} ` : ''}(${opts.humanCourseId})`
      : '# Student dashboard',
    '',
  ];

  // Due counts (overview) live in a single row.
  const counts = take('dueToday')?.rows[0] ?? take('dueTomorrow')?.rows[0];
  if (counts) {
    const today = num(counts['cnt_today'] ?? counts['today']);
    const tomorrow = num(counts['cnt_tomorrow'] ?? counts['tomorrow']);
    if (today !== undefined || tomorrow !== undefined) {
      lines.push(`Due today: **${today ?? '?'}** · Due tomorrow: **${tomorrow ?? '?'}**`, '');
    }
  }

  const courseTitle = take('courseTitle')?.rows[0];
  if (courseTitle) {
    const facts: Array<Record<string, string | number | undefined>> = [];
    const push = (field: string, value: unknown) => {
      const v = plain(value);
      if (v) facts.push({ field, value: clip(v, 120) });
    };
    push('student', courseTitle['student_name']);
    push('course', courseTitle['course_name']);
    push('grade', courseTitle['grade']);
    push('calculated grade', courseTitle['calculated grade']);
    if (!plain(courseTitle['grade'])) push('note', courseTitle['title']);
    if (facts.length) lines.push(table(facts), '');
  }

  const progressSummary = take('progressSummary')?.rows[0];
  if (progressSummary) {
    const summary = clip(
      [plain(progressSummary['header']), plain(progressSummary['legend'])].filter(Boolean).join(' — '),
      300,
    );
    if (summary) lines.push(summary, '');
  }

  const progressByCourse = take('progressByCourse');
  if (progressByCourse) {
    const rows = [...progressByCourse.rows].sort(
      (a, b) => (num(a['percent']) ?? 101) - (num(b['percent']) ?? 101),
    );
    lines.push(
      `## Assignment progress by course (${rows.length})`,
      '',
      table(
        rows.slice(0, limit).map((r) => ({
          course: clip(plain(r['course_name']), 45),
          code: clip(plain(r['course_id']), 30),
          percent: num(r['percent']),
          done: r['total'] !== undefined ? `${plain(r['complete'])}/${plain(r['total'])}` : plain(r['complete']),
          late: num(r['late']),
          upcoming: num(r['upcoming']),
          remaining: num(r['remaining']),
        })),
      ),
      rows.length > limit ? `\n_Showing ${limit} of ${rows.length}; raise limit._` : '',
      '',
    );
  }

  const next7 = take('next7Days');
  if (next7) {
    lines.push(
      `## Due in the next 7 days (${next7.rows.length})`,
      '',
      next7.rows.length
        ? table(
            next7.rows.slice(0, limit).map((r) => ({
              title: clip(plain(r['title']), 45),
              course: clip(plain(r['course_name']) || plain(r['course_id']), 35),
              due: plain(r['due_date']),
              points: num(r['possible']),
            })),
          )
        : '_Nothing due in the next 7 days._',
      '',
    );
  }

  for (const kind of ['late', 'completed', 'uncompleted'] as SectionKind[]) {
    const s = take(kind);
    const spec = ASSIGNMENT_LISTS[kind];
    if (!s || !spec) continue;
    lines.push(
      `## ${spec.heading} (${s.rows.length})`,
      '',
      s.rows.length
        ? table(
            s.rows.slice(0, limit).map((r) => ({
              title: clip(plain(r['title']), 50),
              ...(spec.withGrade ? { grade: r['grade'] === null || r['grade'] === undefined ? undefined : plain(r['grade']) } : {}),
              due: plain(r['due_date']),
              points: num(r['possible']),
            })),
          )
        : '_None._',
      '',
    );
  }

  // Anything not dispatched above — tenant-renamed widgets and extra
  // sections sharing a handled kind — lands here rather than disappearing.
  for (const s of data.sections) {
    if (rendered.has(s)) continue;
    if (s.kind === 'title') continue; // decorative heading widgets (student name banners)
    lines.push(`## ${s.title} (${s.rows.length})`, '', table(genericRows(s.rows, limit)), '');
  }

  lines.push(
    `_Source: "${data.dashboardTitle}" dashboard via consulting-central queries (LTI placement ${opts.placementId})._`,
  );
  return lines.join('\n');
}

export function registerDashboardTools(server: McpServer): void {
  server.registerTool(
    'bb_student_dashboard',
    {
      title: 'Student Dashboard (consulting-central)',
      description:
        'Reads the Anthology consulting-central Student Dashboard LTI app: due-today/tomorrow counts, assignments due in the next 7 days, and per-course assignment progress (complete/late/remaining/percent) across every course in one call each — aggregates the gradebook endpoints only expose course by course. With a courseId it switches to that course\'s dashboard: calculated/final grade line, late, completed and uncompleted assignment lists. Works only on tenants that install the dashboard placement (Mapua does, placement _323_1); pass placementId found in a browser HAR if yours differs. This is a read-only LTI launch plus signed dashboard queries under your own session.',
      inputSchema: {
        courseId: z
          .string()
          .optional()
          .describe('Internal id ("_12345_1") or human course code ("MEC31-3_A3_2Q2627"). Omit for the all-courses overview.'),
        placementId: z
          .string()
          .optional()
          .describe(`Dashboard LTI placement id. Default "${DEFAULT_DASHBOARD_PLACEMENT_ID}".`),
        limit: z
          .number()
          .int()
          .min(1)
          .max(400)
          .optional()
          .describe('Max rows per table. Default 50.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard('bb_student_dashboard', async (args) => {
      const client = await getClient();
      const session = StudentDashboardSession.forClient(client);
      const limit = args.limit ?? 50;

      // Dashboard queries are scoped by the human course code, not the
      // internal _id the rest of this server uses. Resolve when given one.
      let humanCourseId: string | undefined;
      let courseLabelText: string | undefined;
      if (args.courseId) {
        if (/_\d+_\d+$/.test(args.courseId)) {
          const course = await client.getCourse(args.courseId);
          humanCourseId = course.courseId;
          courseLabelText = course.displayName ?? course.name;
          if (!humanCourseId) {
            throw new BlackboardError('BAD_INPUT', `Course ${args.courseId} has no human course code.`, {
              hint: 'Pass the human course code (e.g. "MEC31-3_A3_2Q2627") as courseId instead.',
            });
          }
        } else {
          if (!/^[A-Za-z0-9._-]+$/.test(args.courseId)) {
            throw new BlackboardError('BAD_INPUT', `Invalid courseId: ${args.courseId}`);
          }
          humanCourseId = args.courseId;
          const resolved = await client.courseName(args.courseId).catch(() => undefined);
          // courseName falls back to echoing the id on failure; avoid "CODE (CODE)".
          courseLabelText = resolved && resolved !== args.courseId ? resolved : undefined;
        }
      }

      const launch = await session.launch(args.placementId);
      const data = await session.dashboardSections({
        placementId: launch.placementId,
        courseId: humanCourseId,
      });

      return text(
        renderDashboard(data, {
          humanCourseId,
          courseLabelText,
          limit,
          placementId: launch.placementId,
        }),
      );
    }),
  );

  server.registerTool(
    'bb_consulting_query',
    {
      title: 'Run a consulting-central dashboard query',
      description:
        'Escape hatch for the Student Dashboard data path: executes one registered consulting-central query (by UUID) with OAuth1 signing under your session, and returns its raw JSON rows. Use bb_student_dashboard for the composed dashboard; use this when you need a query it does not surface, e.g. one whose UUID you found in a visualisation definition or a browser HAR (filter Network for consulting-central/webservice/query/json). `batch_uid` is filled in automatically; per-course queries also take `course_id` as the human course code, e.g. "MEC31-3_A3_2Q2627".',
      inputSchema: {
        queryUuid: z
          .string()
          .describe('Registered query UUID from a dashboard visualisation definition.'),
        params: z
          .record(z.string(), z.string())
          .optional()
          .describe('Extra query parameters, e.g. {"course_id": "MEC31-3_A3_2Q2627"}.'),
        placementId: z.string().optional().describe(`Dashboard LTI placement id. Default "${DEFAULT_DASHBOARD_PLACEMENT_ID}".`),
        maxChars: z.number().int().min(200).max(120_000).optional().describe('Truncate output. Default 15000.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard('bb_consulting_query', async (args) => {
      const client = await getClient();
      const session = StudentDashboardSession.forClient(client);
      const rows = await session.query(args.queryUuid, args.params ?? {}, args.placementId);
      const rendered = JSON.stringify(rows, null, 1);
      const max = args.maxChars ?? 15_000;
      const truncated = rendered.length > max;
      return text(
        [
          `\`consulting-central query ${args.queryUuid}\` -> ${rows.length} row(s)`,
          '',
          '```json',
          truncated ? rendered.slice(0, max) : rendered,
          '```',
          truncated ? `\n_Truncated at ${max} of ${rendered.length} characters. Raise maxChars._` : '',
        ].join('\n'),
      );
    }),
  );
}
