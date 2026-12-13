import type { BlackboardClient } from '../client/index.js';
import { BlackboardError, toBlackboardError } from '../lib/errors.js';
import { decodeEntities } from '../lib/extract.js';
import { log } from '../lib/logger.js';
import { signOAuth1 } from './oauth1.js';

/**
 * The Anthology "consulting-central" Student Dashboard, called without a
 * browser.
 *
 * On tenants that install it (Mapua does), the Ultra navigation carries an
 * LTI placement whose launch lands on a Blackboard-hosted data-visualisation
 * app. That app is fed by two Blackboard services rather than the Ultra API:
 *
 *   1. **CCSC** (`api.cloudbb.blackboard.com/v1/ccsc/api`) — dashboard and
 *      visualisation *definitions*, keyed by tenant/site UUID. A dashboard
 *      lists visualisation ids; each visualisation names a query UUID and a
 *      `queryString` template (`batch_uid=@X@user_id@X@&course_id=course_id`).
 *   2. **consulting-central queries**
 *      (`{instance}/webapps/consulting-central/webservice/query/json/{uuid}`)
 *      — the data itself: pre-registered SQL-backed queries returning
 *      `{results: [...]}`. Requests are OAuth 1.0 HMAC-SHA1 signed with a
 *      shared secret the launch POST embeds in the page (`serverInfo`).
 *
 * This client replays that launch with the stored session — GET the placement
 * to harvest the signed LTI launch form, POST it to CloudBB, parse
 * `serverInfo` — then signs queries exactly as the browser app does
 * (see `./oauth1.ts`). The launch POST only establishes a dashboard session;
 * it changes no coursework, so it is allowed internally despite being a POST,
 * like the batch endpoint. The shared secret is kept in memory only: never
 * persisted, never logged.
 *
 * If a tenant has no such placement, the launch fails with guidance; every
 * other tool in this server uses the Ultra API and is unaffected.
 */

/** Mapua's Student Dashboard placement. Tenants differ: pass `placementId`. */
export const DEFAULT_DASHBOARD_PLACEMENT_ID = '_323_1';

export interface DashboardAppProfile {
  ccscUrl: string;
  dataUrl: string;
  queryServiceUrl: string;
  restTargetUrl: string;
  oauthConsumerKey: string;
  oauthSharedSecretKey: string;
}

export interface DashboardLaunch {
  placementId: string;
  /** Epoch ms after which the launch credentials should be renewed. */
  expiresAt: number;
  appProfile: DashboardAppProfile;
  xBlackboard: { ltiLaunchId: string; signature: string; site: string };
  /** The `batch_uid` every query is scoped to (the launch's sourced id). */
  batchUid: string;
  dashboardId?: string;
}

export interface DashboardSection {
  title: string;
  /** Presentation kind classified once from the visualisation title. */
  kind: SectionKind;
  type: string;
  queryUuid: string;
  rows: Array<Record<string, unknown>>;
}

export interface DashboardData {
  dashboardTitle: string;
  dashboardId: string;
  placementId: string;
  sections: DashboardSection[];
}

export type SectionKind =
  | 'dueToday'
  | 'dueTomorrow'
  | 'next7Days'
  | 'progressByCourse'
  | 'progressSummary'
  | 'courseTitle'
  | 'title'
  | 'late'
  | 'completed'
  | 'uncompleted'
  | 'unknown';

/**
 * Classifies a visualisation by its (tenant-editable) title. Titles in the
 * capture look like `SL Assignments Due Today`, `SL Course Late Assignments`.
 * Keyword matching is deliberately tolerant: unknown titles still render.
 */
export function classifySection(title: string): SectionKind {
  const t = title.toLowerCase();
  if (t.includes('uncompleted')) return 'uncompleted';
  if (t.includes('completed')) return 'completed';
  if (t.includes('late')) return 'late';
  if (t.includes('due tomorrow')) return 'dueTomorrow';
  if (t.includes('due today')) return 'dueToday';
  if (t.includes('next 7 days')) return 'next7Days';
  if (t.includes('assignment status summary')) return 'progressByCourse';
  if (t.includes('progress summary')) return 'progressSummary';
  if (t.includes('course dashboard title')) return 'courseTitle';
  if (t.includes('dashboard title') || t.trim().endsWith('title')) return 'title';
  return 'unknown';
}

/**
 * Resolves a visualisation's `queryString` template into concrete parameters:
 * `@X@user_id@X@` is the signed-in user, a literal `course_id` value is the
 * course placeholder. Unknown `@X@...@X@` tokens are dropped rather than sent
 * as placeholders the query would choke on.
 */
export function resolveQueryStringParams(
  queryString: string,
  substitution: { userId: string; courseId?: string },
): Record<string, string> {
  const params: Record<string, string> = {};
  for (const pair of queryString.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    const raw = eq === -1 ? '' : pair.slice(eq + 1);
    const token = /^@X@(.+)@X@$/.exec(raw);
    if (token) {
      if (token[1]!.includes('user')) params[key] = substitution.userId;
      continue;
    }
    if (key === 'course_id' && raw === 'course_id') {
      if (substitution.courseId) params[key] = substitution.courseId;
      continue;
    }
    params[key] = raw;
  }
  return params;
}

interface LaunchForm {
  action: string;
  fields: Map<string, string>;
}

/**
 * Finds the LTI launch form (`bltiLaunchForm`) in a launchPlacement page: the
 * form carrying `oauth_consumer_key` + `oauth_signature` hidden fields, posted
 * to the tool provider by the browser.
 */
export function parseDashboardLaunchForm(html: string, baseUrl: string): LaunchForm | null {
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let match: RegExpExecArray | null;
  while ((match = formRe.exec(html)) !== null) {
    const inner = match[2] ?? '';
    const fields = new Map<string, string>();
    let input: RegExpExecArray | null;
    const inputRe = /<input\b[^>]*>/gi;
    while ((input = inputRe.exec(inner)) !== null) {
      const tag = input[0];
      const name = /\bname\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
      if (!name) continue;
      fields.set(name, decodeEntities(/\bvalue\s*=\s*["']([\s\S]*?)["']/i.exec(tag)?.[1] ?? ''));
    }
    if (!fields.has('oauth_consumer_key') || !fields.has('oauth_signature')) continue;
    const action = /\baction\s*=\s*["']([^"']*)["']/i.exec(match[1] ?? '')?.[1];
    if (!action) continue;
    return { action: new URL(decodeEntities(action), baseUrl).toString(), fields };
  }
  return null;
}

/**
 * Extracts the `serverInfo` JSON the launch POST embeds in an `ng-init`
 * attribute. The attribute value is HTML-entity-encoded; decode first, then
 * take the balanced `{...}` object following `serverInfo=`.
 */
export function parseServerInfo(html: string): {
  appProfile: DashboardAppProfile;
  xBlackboard: DashboardLaunch['xBlackboard'];
  ltiLaunchData: Record<string, string>;
  authTokenExpiresIn?: number;
} {
  const at = html.indexOf('serverInfo=');
  if (at === -1) throw new Error('no serverInfo in launch response');
  const decoded = decodeEntities(html.slice(at));
  const start = decoded.indexOf('{');
  if (start === -1) throw new Error('serverInfo is not a JSON object');

  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < decoded.length; i += 1) {
    const ch = decoded[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === -1) throw new Error('serverInfo JSON is unbalanced');

  const parsed = JSON.parse(decoded.slice(start, end)) as Record<string, unknown>;
  const appProfile = parsed['appProfile'] as DashboardAppProfile | undefined;
  const xBlackboard = parsed['xBlackboard'] as DashboardLaunch['xBlackboard'] | undefined;
  if (!appProfile?.oauthSharedSecretKey || !appProfile.dataUrl || !appProfile.ccscUrl) {
    throw new Error('launch response has no usable appProfile');
  }
  if (!xBlackboard?.site || !xBlackboard.ltiLaunchId || !xBlackboard.signature) {
    throw new Error('launch response has no usable xBlackboard block');
  }
  const authToken = parsed['authToken'] as { expires_in?: number } | undefined;
  return {
    appProfile,
    xBlackboard,
    ltiLaunchData: (parsed['ltiLaunchData'] as Record<string, string> | undefined) ?? {},
    authTokenExpiresIn: authToken?.expires_in,
  };
}

/** One Student Dashboard session per Blackboard client (shared cookie jar). */
export class StudentDashboardSession {
  private launches = new Map<string, DashboardLaunch>();
  private launching = new Map<string, Promise<DashboardLaunch>>();

  constructor(readonly client: BlackboardClient) {}

  static forClient(client: BlackboardClient): StudentDashboardSession {
    let session = sessions.get(client);
    if (!session) {
      session = new StudentDashboardSession(client);
      sessions.set(client, session);
    }
    return session;
  }

  /** Discards cached launches; next use re-launches. */
  invalidate(placementId?: string): void {
    if (placementId) this.launches.delete(placementId);
    else this.launches.clear();
  }

  /**
   * Replays the browser's LTI launch for a placement and returns the parsed
   * `serverInfo`. Cached until the launch token nears expiry. An omitted
   * placementId always means the documented default — one caller's foreign
   * placement never silently becomes everyone else's default.
   */
  async launch(placementId?: string): Promise<DashboardLaunch> {
    const id = placementId ?? DEFAULT_DASHBOARD_PLACEMENT_ID;
    const cached = this.launches.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached;

    const inFlight = this.launching.get(id);
    if (inFlight) return inFlight;

    const pending = this.doLaunch(id)
      .then((launch) => {
        this.launches.set(id, launch);
        return launch;
      })
      .finally(() => {
        this.launching.delete(id);
      });
    this.launching.set(id, pending);
    return pending;
  }

  private async doLaunch(placementId: string): Promise<DashboardLaunch> {
    const http = this.client.http;
    const launchPath =
      `/webapps/blackboard/execute/blti/launchPlacement?blti_placement_id=${encodeURIComponent(placementId)}` +
      `&wrapped=true&from_ultra=true`;

    const html = await http.text({
      path: launchPath,
      headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    });
    const form = parseDashboardLaunchForm(html, this.client.config.baseUrl);
    if (!form) {
      throw new BlackboardError(
        'UPSTREAM',
        `No dashboard launch form for placement ${placementId}.`,
        {
          hint:
            'This tenant may not have a consulting-central Student Dashboard placement, ' +
            'or the placement id is wrong. Find yours in the browser: open the dashboard, ' +
            'then check the Network tab for a `launchPlacement?blti_placement_id=...` request ' +
            '(or import a HAR containing it), and pass that id as placementId.',
        },
      );
    }

    // The launch form posts the signed LTI request to the tool provider. Only
    // ever follow it to a Blackboard cloud host — never let a tenant page talk
    // us into sending the session somewhere else.
    const actionUrl = new URL(form.action);
    if (!actionUrl.hostname.endsWith('.blackboard.com')) {
      throw new BlackboardError('FORBIDDEN', `Refusing to launch to ${actionUrl.hostname}.`, {
        hint: 'The dashboard launch must go to a *.blackboard.com host.',
      });
    }

    // This POST is the LTI handshake itself: it establishes the dashboard
    // session and changes no coursework. forceAllowWrite marks it as the
    // internal protocol step it is, like the batch fan-out.
    const res = await http.request({
      method: 'POST',
      path: form.action,
      body: new URLSearchParams(form.fields),
      forceAllowWrite: true,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: actionUrl.origin,
        Referer: new URL(launchPath, this.client.config.baseUrl).toString(),
      },
    });
    const postHtml = await res.body.text();

    let info: ReturnType<typeof parseServerInfo>;
    try {
      info = parseServerInfo(postHtml);
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new BlackboardError('UPSTREAM', 'Could not parse the dashboard launch response.', {
          cause: err,
        });
      }
      throw new BlackboardError('UPSTREAM', `Dashboard launch failed: ${(err as Error).message}`, {
        hint: 'The placement exists but did not return a dashboard profile. It may not be a data-visualisation placement.',
      });
    }

    const { appProfile } = info;
    const instanceHost = new URL(this.client.config.baseUrl).hostname;
    const dataHost = new URL(appProfile.dataUrl).hostname;
    if (dataHost !== instanceHost) {
      throw new BlackboardError('FORBIDDEN', `Refusing dashboard data URL on ${dataHost}.`, {
        hint: `Consulting-central queries must stay on the instance host (${instanceHost}).`,
      });
    }
    const ccscHost = new URL(appProfile.ccscUrl).hostname;
    if (!ccscHost.endsWith('.blackboard.com')) {
      throw new BlackboardError('FORBIDDEN', `Refusing dashboard config URL on ${ccscHost}.`, {
        hint: 'CCSC config must stay on a *.blackboard.com host.',
      });
    }

    const ttlMs = Math.max(((info.authTokenExpiresIn ?? 3000) - 180) * 1000, 60_000);
    log.info('Student Dashboard LTI launch completed', {
      placementId,
      dashboardId: info.ltiLaunchData['custom_dashboardid'],
    });

    return {
      placementId,
      expiresAt: Date.now() + ttlMs,
      appProfile,
      xBlackboard: info.xBlackboard,
      batchUid:
        info.ltiLaunchData['lis_person_sourcedid'] ??
        info.ltiLaunchData['lis_person_contact_email_primary'] ??
        info.ltiLaunchData['user_id'] ??
        '',
      dashboardId: info.ltiLaunchData['custom_dashboardid'],
    };
  }

  /**
   * Runs `fn` against a launch, re-launching once if the launch credentials
   * went stale. Stale dashboard credentials surface as SESSION_EXPIRED (401,
   * or a 403 whose body says the session died); the HttpClient has already
   * had its chance to refresh the underlying Blackboard session by then.
   * A genuine FORBIDDEN (403 permission denial) is not retried: re-launching
   * and replaying the identical request would fail identically.
   */
  private async withLaunch<T>(
    placementId: string | undefined,
    fn: (launch: DashboardLaunch) => Promise<T>,
  ): Promise<T> {
    try {
      return await fn(await this.launch(placementId));
    } catch (err) {
      const be = toBlackboardError(err);
      if (be.code === 'SESSION_EXPIRED') {
        this.invalidate(placementId ?? DEFAULT_DASHBOARD_PLACEMENT_ID);
        return fn(await this.launch(placementId));
      }
      throw be;
    }
  }

  /**
   * Executes one consulting-central query by UUID, OAuth1-signed, and returns
   * its `results` rows. `batch_uid` defaults to the launched user's sourced
   * id; pass params to add e.g. `course_id` (the human course code).
   */
  async query(
    queryUuid: string,
    params: Record<string, string> = {},
    placementId?: string,
  ): Promise<Array<Record<string, unknown>>> {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(queryUuid)) {
      throw new BlackboardError('BAD_INPUT', `Invalid dashboard query id: ${queryUuid}`, {
        hint: 'Query ids are UUIDs from a visualisation definition (see bb_student_dashboard).',
      });
    }
    return this.withLaunch(placementId, async (launch) => {
      const url = `${launch.appProfile.dataUrl.replace(/\/$/, '')}/${queryUuid}`;
      const signed = signOAuth1({
        method: 'GET',
        url,
        params: { batch_uid: launch.batchUid, ...params },
        consumerKey: launch.appProfile.oauthConsumerKey,
        secret: launch.appProfile.oauthSharedSecretKey,
      });
      const body = await this.client.http.json<{ results?: Array<Record<string, unknown>> }>({
        path: url,
        query: signed,
      });
      return body.results ?? [];
    });
  }

  /** CCSC registration read (dashboard/visualisation definitions). */
  private async ccsc<T>(callerId: string, refId: string | undefined, placementId?: string): Promise<T> {
    return this.withLaunch(placementId, async (launch) => {
      const base = `${launch.appProfile.ccscUrl.replace(/\/$/, '')}/registrations/${launch.xBlackboard.site}/${callerId}`;
      return this.client.http.json<T>({
        path: refId ? `${base}/${refId}` : base,
        headers: {
          'X-Blackboard-CSRF': launch.xBlackboard.signature,
          'X-Blackboard-CSRF-Token': launch.xBlackboard.signature,
          'X-Blackboard-LtiLaunchId': launch.xBlackboard.ltiLaunchId,
          'X-Blackboard-Site': launch.xBlackboard.site,
        },
      });
    });
  }

  /**
   * Fetches a dashboard and every visualisation it references, executes each
   * visualisation's query, and returns the sections with their rows. Without
   * `refId`, the tenant's dashboards are listed and the student dashboard is
   * selected (the course dashboard when `courseId` is given).
   */
  async dashboardSections(opts: {
    placementId?: string;
    /** Human course code for course dashboards, e.g. "MEC31-3_A3_2Q2627". */
    courseId?: string;
    dashboardId?: string;
  } = {}): Promise<DashboardData> {
    const launch = await this.launch(opts.placementId);
    const caller = 'data-visualization-dashboard';

    let dashboardInfo: CcscInfo;
    // The launch names the overview dashboard directly. A course dashboard is
    // a different registration, so course mode must list and pick — using the
    // launch id there would silently return the overview.
    const directId = opts.dashboardId ?? (opts.courseId ? undefined : launch.dashboardId);
    if (directId) {
      const registration = await this.ccsc<CcscRegistration>(caller, directId, opts.placementId);
      dashboardInfo = registration.info ?? {};
    } else {
      const all = await this.ccsc<Array<CcscRegistration>>(caller, undefined, opts.placementId);
      dashboardInfo = pickDashboard((all ?? []).map((r) => r.info ?? {}), Boolean(opts.courseId));
    }

    const vizIds = dashboardInfo.visualizations ?? [];
    const vizInfos = await Promise.all(
      vizIds.map(async (vizId) => {
        const registration = await this.ccsc<CcscRegistration>('data-visualization', vizId, opts.placementId);
        return registration.info ?? {};
      }),
    );

    // Queries run in parallel (HttpClient already caps concurrency); the map
    // index keeps each fallback title aligned with its own visualisation id,
    // even when an earlier visualisation has no query and is skipped.
    const sections = (
      await Promise.all(
        vizInfos.map(async (viz, i): Promise<DashboardSection | null> => {
          const queryUuid = viz.dataQuery;
          if (!queryUuid) return null;
          const params = resolveQueryStringParams(viz.queryString ?? '', {
            userId: launch.batchUid,
            courseId: opts.courseId,
          });
          const rows = await this.query(queryUuid, params, opts.placementId);
          const title = viz.title ?? vizIds[i] ?? 'Visualization';
          return {
            title,
            kind: classifySection(title),
            type: viz.type ?? 'unknown',
            queryUuid,
            rows,
          };
        }),
      )
    ).filter((s): s is DashboardSection => s !== null);

    return {
      dashboardTitle: dashboardInfo.title ?? 'Student Dashboard',
      dashboardId: dashboardInfo.id ?? opts.dashboardId ?? launch.dashboardId ?? '',
      placementId: launch.placementId,
      sections,
    };
  }
}

interface CcscInfo {
  id?: string;
  title?: string;
  type?: string;
  dataQuery?: string;
  queryString?: string;
  visualizations?: string[];
  available?: boolean;
  [key: string]: unknown;
}

interface CcscRegistration {
  id?: string;
  referenceId?: string;
  info?: CcscInfo;
}

/** Picks the student dashboard (or per-course student dashboard) from CCSC's list. */
function pickDashboard(infos: CcscInfo[], courseMode: boolean): CcscInfo {
  const titled = infos.filter((i) => typeof i.title === 'string');
  const byTitle = (re: RegExp) => titled.find((i) => re.test(i.title!));
  const picked = courseMode
    ? byTitle(/student course dashboard/i) ?? byTitle(/course dashboard/i)
    : byTitle(/^student dashboard$/i) ??
      titled.find((i) => /student dashboard/i.test(i.title!) && !/course/i.test(i.title!));
  const chosen = picked ?? titled.find((i) => i.available !== false) ?? titled[0];
  if (!chosen) {
    throw new BlackboardError('UPSTREAM', 'CCSC returned no dashboards for this site.', {
      hint: 'The placement launched, but no dashboard definitions are registered for this tenant.',
    });
  }
  return chosen;
}

const sessions = new WeakMap<BlackboardClient, StudentDashboardSession>();
