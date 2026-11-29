import type { CookieJar } from 'tough-cookie';
import type { BlackboardClient } from '../client/index.js';
import type { BbContent } from '../client/types.js';
import { expand } from '../client/endpoints.js';
import { BlackboardError } from '../lib/errors.js';
import { decodeEntities } from '../lib/extract.js';
import { log } from '../lib/logger.js';
import { isLaunchHost, isWebAssignHost, WEBASSIGN_ORIGIN } from './hosts.js';

const MAX_HOPS = 25;

/** `BodyInit` is not in scope without lib.dom, so derive it from `fetch`. */
type FetchBody = NonNullable<Parameters<typeof fetch>[1]>['body'];

export interface LaunchHop {
  method: string;
  url: string;
  status: number;
}

export interface WebAssignLaunch {
  /** WebAssign's `dep` id, e.g. "41113051". */
  deploymentId: string;
  /** Absolute URL of the landed assignment page. */
  assignmentUrl: string;
  sectionId: string;
  userId: string;
  hops: LaunchHop[];
}

interface LaunchForm {
  action: string;
  method: 'POST' | 'GET';
  fields: Map<string, string>;
}

function decodeAttr(value: string): string {
  return decodeEntities(value).replace(/&apos;/g, "'");
}

/**
 * Finds a form the Cengage pages submit by themselves.
 *
 * `parseAutoSubmitForm` in the Blackboard SSO code is deliberately strict about
 * which SSO fields it accepts. Cengage uses two more shapes: a signed LTI
 * `contentForm` posted with `fetch()`, and a SAML form that carries only
 * `RelayState` in the visible markup. Both are recognised here.
 */
export function parseLaunchForm(html: string, baseUrl: string): LaunchForm | null {
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let match: RegExpExecArray | null;
  while ((match = formRe.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const fields = new Map<string, string>();
    const inputRe = /<input\b[^>]*>/gi;
    let input: RegExpExecArray | null;
    while ((input = inputRe.exec(inner)) !== null) {
      const tag = input[0];
      const name = /\bname\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
      if (!name) continue;
      fields.set(name, decodeAttr(/\bvalue\s*=\s*["']([\s\S]*?)["']/i.exec(tag)?.[1] ?? ''));
    }
    if (fields.size === 0) continue;

    let action = /\baction\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1];
    if (!action) {
      // The gateway posts its signed LTI form with fetch() from inline JS.
      action = /fetch\(\s*['"]([^'"]+)['"]/.exec(html)?.[1];
    }
    if (!action) continue;

    const method = (/\bmethod\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? 'POST').toUpperCase();
    const recognised =
      ['signature', 'SAMLResponse', 'id_token', 'code', 'RelayState'].some((f) => fields.has(f)) ||
      /launchBasicLTI|saml2/.test(action);
    if (!recognised) continue;

    // Cengage emits some handoffs as `//launchBasicLTI/...`, which a plain
    // URL parse reads as a host named "launchbasiclti". It is a same-origin
    // path, so normalise it before the allowlist check.
    // Inline JS escapes the path as `\/launchBasicLTI/...`; a plain URL parse
    // would read "launchbasiclti" as the host. Normalise it to a same-origin path.
    const rawAction = decodeAttr(action).replace(/^\\+/, '');
    const resolved = new URL(rawAction.startsWith('//') ? rawAction.slice(1) : rawAction, baseUrl);
    return {
      action: resolved.toString(),
      method: method === 'GET' ? 'GET' : 'POST',
      fields,
    };
  }
  return null;
}

/** A bare URL body is how the gateway hands off to `lmsbridge.gwy`. */
function urlFromBody(text: string): string | null {
  const body = text.trim();
  if (!/^(https?:\/\/|\/)[^\s<>"']+$/.test(body)) return null;
  return body;
}

function hopError(hops: LaunchHop[], message: string, detail?: string): BlackboardError {
  const chain = hops.map((h) => `${h.method} ${h.url} -> ${h.status}`).join('\n');
  return new BlackboardError('UPSTREAM', message, {
    detail: detail ? `${detail}\n\nchain:\n${chain}` : `chain:\n${chain}`,
    hint: 'Run `blackboard-mcp auth login` after signing in to Blackboard and Cengage in your browser, then retry. If this persists, run `blackboard-mcp webassign probe <courseId> <contentId>` and include the chain.',
  });
}

/**
 * WebAssign bounces an expired session to one of these paths. Because requests
 * use `redirect: 'manual'`, that arrives as a 3xx rather than a sign-in page.
 */
export function isWebAssignLoginRedirect(location: string): boolean {
  return /\/wa-auth\/|\/oauth2\/login|\/setLoginContext|\/login\?/i.test(location);
}

/**
 * One WebAssign session per Blackboard client. It shares the client's cookie
 * jar, so cookies captured on each hop are persisted with the Blackboard
 * session and survive a server restart.
 */
export class WebAssignSession {
  /** Launches cached per assignment. Switching assignments must re-launch. */
  private launches = new Map<string, WebAssignLaunch>();
  private launching = new Map<string, Promise<WebAssignLaunch>>();
  /** Most recently opened launch, for code that reads it after open(). */
  private lastLaunch: WebAssignLaunch | undefined;
  /** Serialises requests: WebAssign rotates CSRF tokens per write. */
  private queue: Promise<unknown> = Promise.resolve();

  private static key(contentId: string, courseId: string): string {
    return `${courseId}:${contentId}`;
  }

  private serialise<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  constructor(readonly client: BlackboardClient) {}

  static forClient(client: BlackboardClient): WebAssignSession {
    let session = sessions.get(client);
    if (!session) {
      session = new WebAssignSession(client);
      sessions.set(client, session);
    }
    return session;
  }

  get jar(): CookieJar {
    return this.client.http.session.jar;
  }

  get userAgent(): string {
    return this.client.http.session.userAgent;
  }

  get launch(): WebAssignLaunch | undefined {
    return this.lastLaunch;
  }

  /**
   * Discard a cached launch. With arguments, only that assignment is dropped;
   * without, everything is. Callers pass the assignment after a session expiry.
   */
  invalidate(contentId?: string, courseId?: string): void {
    if (contentId && courseId) {
      const key = WebAssignSession.key(contentId, courseId);
      const removed = this.launches.get(key);
      this.launches.delete(key);
      this.launching.delete(key);
      if (removed && this.lastLaunch === removed) this.lastLaunch = undefined;
      return;
    }
    this.launches.clear();
    this.launching.clear();
    this.lastLaunch = undefined;
  }

  /** Every launch this session currently holds, for diagnostics. */
  get cachedLaunches(): Array<{ courseId: string; contentId: string; launch: WebAssignLaunch }> {
    return [...this.launches.entries()].map(([key, launch]) => {
      const [courseId = '', contentId = ''] = key.split(':');
      return { courseId, contentId, launch };
    });
  }

  private assertAllowed(url: URL, allowCengage: boolean): void {
    const bbHost = new URL(this.client.config.baseUrl).hostname;
    const host = url.hostname.toLowerCase();
    if (allowCengage && (host === bbHost || isLaunchHost(host))) return;
    if (isWebAssignHost(host)) return;
    throw new BlackboardError('FORBIDDEN', `Refusing to send session cookies to ${host}.`, {
      hint: 'Only the Blackboard instance, the Cengage gateway and WebAssign are reachable through this tool.',
    });
  }

  /** Walks the LTI chain and leaves the jar with a live WebAssign session. */
  async open(contentId: string, courseId: string): Promise<WebAssignLaunch> {
    const key = WebAssignSession.key(contentId, courseId);
    const cached = this.launches.get(key);
    if (cached) return cached;

    const inFlight = this.launching.get(key);
    if (inFlight) return inFlight;

    const pending = this.doOpen(contentId, courseId)
      .then((launch) => {
        this.launches.set(key, launch);
        this.lastLaunch = launch;
        return launch;
      })
      .finally(() => {
        this.launching.delete(key);
      });
    this.launching.set(key, pending);
    return pending;
  }

  protected async doOpen(contentId: string, courseId: string): Promise<WebAssignLaunch> {
    const item = await this.client.http.json<BbContent>({
      path: expand('content', { courseId, contentId }),
    });
    const detail = item.contentDetail?.['resource/x-bb-blti-link'];
    const launchLink = detail?.launchLink;
    if (typeof launchLink !== 'string' || !launchLink) {
      throw new BlackboardError('BAD_INPUT', `Content ${contentId} is not a launchable LTI link.`, {
        hint: 'Use bb_get_content to find an item whose type is blti-link before calling a WebAssign tool.',
      });
    }

    const hops: LaunchHop[] = [];
    let url = new URL(launchLink, this.client.config.baseUrl).toString();
    let method = 'GET';
    let body: URLSearchParams | undefined;
    let landedHtml = '';

    for (let hop = 0; hop < MAX_HOPS; hop += 1) {
      const target = new URL(url);
      this.assertAllowed(target, true);
      const cookie = await this.jar.getCookieString(url);
      const headers: Record<string, string> = {
        'User-Agent': this.userAgent,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: cookie,
      };
      if (method === 'POST') {
        headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
        headers.Origin = target.origin;
      }

      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
      } catch (err) {
        throw hopError(hops, `Network error during LTI launch at ${target.hostname}`, (err as Error).message);
      }

      for (const raw of res.headers.getSetCookie?.() ?? []) {
        await this.jar.setCookie(raw, url, { ignoreError: true });
      }
      hops.push({ method, url, status: res.status });
      // Never log query strings: they carry id_tokens, state and auth codes.
      log.debug(`LTI hop ${hops.length}: ${method} ${target.hostname}${target.pathname} -> ${res.status}`);

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) throw hopError(hops, `Redirect with no Location at ${target.hostname}`);
        url = new URL(location, url).toString();
        method = 'GET';
        body = undefined;
        continue;
      }
      if (!res.ok) throw hopError(hops, `HTTP ${res.status} during LTI launch at ${target.hostname}`);

      const html = await res.text();

      if (isWebAssignHost(target.hostname) && target.hostname === 'www.webassign.net') {
        landedHtml = html;
        break;
      }

      const asUrl = urlFromBody(html);
      if (asUrl) {
        url = new URL(asUrl, url).toString();
        method = 'GET';
        body = undefined;
        continue;
      }

      const form = parseLaunchForm(html, url);
      if (form) {
        log.debug(`LTI form handoff to ${new URL(form.action).host}${new URL(form.action).pathname}`);
        url = form.action;
        method = form.method;
        body = new URLSearchParams([...form.fields.entries()]);
        continue;
      }

      if (/type=["']password["']/i.test(html)) {
        throw new BlackboardError('NOT_AUTHENTICATED', 'Cengage is asking for an interactive sign-in.', {
          hint: 'Sign in to Blackboard and WebAssign in your browser, then run `blackboard-mcp auth login` again so the vendor cookies are imported.',
          detail: `stalled on ${target.hostname}\n\nchain:\n${hops.map((h) => `${h.method} ${h.url} -> ${h.status}`).join('\n')}`,
        });
      }

      throw hopError(hops, `Stalled on ${target.hostname} with no recognised handoff`, html.slice(0, 300));
    }

    if (!landedHtml) throw hopError(hops, 'LTI launch did not reach WebAssign');

    const landed = new URL(url);
    const dep = landed.searchParams.get('dep');
    if (!dep) throw hopError(hops, 'WebAssign page has no deployment id');

    const ayt = /data-ayt='([^']*)'/.exec(landedHtml)?.[1];
    let sectionId = '';
    let userId = '';
    if (ayt) {
      try {
        const info = JSON.parse(decodeEntities(ayt)) as Record<string, unknown>;
        if (typeof info.sectionId === 'number') sectionId = String(info.sectionId);
        if (typeof info.studentId === 'string') userId = info.studentId;
      } catch {
        // Some pages omit the attribute. The tool can still read the page.
      }
    }

    // Some layouts omit data-ayt; the launch URL still carries the section id.
    const courseKey = /WA-production-(\d+)/.exec(hops.map((h) => h.url).join(' '))?.[1];
    const launch: WebAssignLaunch = {
      deploymentId: dep,
      assignmentUrl: url,
      sectionId: sectionId || courseKey || '',
      userId,
      hops,
    };
    await this.client.http.session.persist();
    log.info('WebAssign LTI launch completed', { dep, hops: hops.length });
    return launch;
  }

  private requireLaunch(): WebAssignLaunch {
    if (!this.lastLaunch) {
      throw new BlackboardError('BAD_INPUT', 'WebAssign has not been launched yet.', {
        hint: 'Call wa_launch with a courseId and contentId first.',
      });
    }
    return this.lastLaunch;
  }

  /** A raw request to an allowlisted host, with the correct cookies per hop. */
  async request(
    pathOrUrl: string,
    init: {
      method?: string;
      body?: FetchBody;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    return this.serialise(async () => {
      const url = new URL(
        pathOrUrl.startsWith('/') ? `${WEBASSIGN_ORIGIN}${pathOrUrl}` : pathOrUrl,
      );
      this.assertAllowed(url, false);
      const headers: Record<string, string> = {
        'User-Agent': this.userAgent,
        Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: await this.jar.getCookieString(url.toString()),
        ...init.headers,
      };
      let res: Response;
      try {
        res = await fetch(url, {
          method: init.method ?? 'GET',
          headers,
          body: init.body,
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
      } catch (err) {
        throw new BlackboardError('NETWORK', `Could not reach ${url.hostname}.`, { cause: err });
      }
      for (const raw of res.headers.getSetCookie?.() ?? []) {
        await this.jar.setCookie(raw, url.toString(), { ignoreError: true });
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location') ?? '';
        if (isWebAssignLoginRedirect(location)) {
          throw new BlackboardError('SESSION_EXPIRED', 'The WebAssign session has expired.', {
            hint: 'Run the tool again: it re-launches automatically. If it keeps failing, run `blackboard-mcp auth login`.',
          });
        }
      }
      return res;
    });
  }

  async html(pathOrUrl: string): Promise<string> {
    this.requireLaunch();
    const res = await this.request(pathOrUrl);
    if (res.status === 401 || res.status === 403) {
      throw new BlackboardError('SESSION_EXPIRED', 'The WebAssign session has expired.', {
        hint: 'Run the tool again: it re-launches automatically. If it keeps failing, run `blackboard-mcp auth login`.',
      });
    }
    if (!res.ok) {
      throw new BlackboardError('UPSTREAM', `WebAssign returned HTTP ${res.status} for ${pathOrUrl}.`, {
        status: res.status,
        hint: 'Call wa_launch again to refresh the WebAssign session.',
      });
    }
    return res.text();
  }

  async json<T>(pathOrUrl: string, init?: { method?: string; body?: FetchBody; headers?: Record<string, string> }): Promise<T> {
    this.requireLaunch();
    const res = await this.request(pathOrUrl, init);
    const text = await res.text();
    if (!res.ok) {
      throw new BlackboardError('UPSTREAM', `WebAssign returned HTTP ${res.status} for ${pathOrUrl}.`, {
        status: res.status,
        detail: text.slice(0, 300),
      });
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new BlackboardError('UPSTREAM', `Expected JSON from WebAssign, got something else.`, {
        detail: text.slice(0, 300),
      });
    }
  }

  /** Seconds left in the WebAssign session; 0 when it has expired. */
  async secondsRemaining(): Promise<number> {
    this.requireLaunch();
    const res = await this.request('/web/Rest/Users/cmp_expiration');
    if (!res.ok) return 0;
    try {
      const body = (await res.json()) as { result?: { secondsRemaining?: number } };
      return body.result?.secondsRemaining ?? 0;
    } catch {
      return 0;
    }
  }
}

const sessions = new WeakMap<BlackboardClient, WebAssignSession>();
