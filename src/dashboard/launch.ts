import { decodeEntities, findForm, type ParsedForm } from '../lib/extract.js';

/**
 * The Student Dashboard LTI launch: harvesting the signed launch form from
 * the placement page and parsing the `serverInfo` profile the launch POST
 * embeds. See `./client.ts` for how the parsed credentials are then used to
 * sign consulting-central queries, and `./oauth1.ts` for the signing itself.
 *
 * The shared secret in `appProfile` is kept in memory only by callers: never
 * persisted, never logged.
 */

/** Mapua's Student Dashboard placement. Tenants differ: pass `placementId`. */
export const DEFAULT_DASHBOARD_PLACEMENT_ID = '_323_1';

export interface DashboardAppProfile {
  ccscUrl: string;
  dataUrl: string;
  queryServiceUrl?: string;
  restTargetUrl?: string;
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

/**
 * Finds the LTI launch form (`bltiLaunchForm`) in a launchPlacement page: the
 * form carrying `oauth_consumer_key` + `oauth_signature` hidden fields, posted
 * to the tool provider by the browser.
 */
export function parseDashboardLaunchForm(html: string, baseUrl: string): ParsedForm | null {
  return findForm(
    html,
    baseUrl,
    (form) => form.fields.has('oauth_consumer_key') && form.fields.has('oauth_signature'),
  );
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function recordField(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const v = obj[key];
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** The balanced `{...}` object starting at `start`, respecting JSON strings. */
function balancedJsonObject(text: string, start: number): string {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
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
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error('serverInfo JSON is unbalanced');
}

/**
 * Extracts the `serverInfo` JSON the launch POST embeds in an `ng-init`
 * attribute. The attribute value is HTML-entity-encoded; decode first, then
 * take the balanced `{...}` object following `serverInfo=`.
 *
 * The fields this client actually uses are validated to be strings here, at
 * the trust boundary; a malformed profile fails with a launch error instead
 * of exploding later inside request signing.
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

  const parsedUnknown: unknown = JSON.parse(balancedJsonObject(decoded, start));
  if (parsedUnknown === null || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    throw new Error('serverInfo is not a JSON object');
  }
  const parsed = parsedUnknown as Record<string, unknown>;

  const rawProfile = recordField(parsed, 'appProfile');
  const ccscUrl = rawProfile && stringField(rawProfile, 'ccscUrl');
  const dataUrl = rawProfile && stringField(rawProfile, 'dataUrl');
  const oauthConsumerKey = rawProfile && stringField(rawProfile, 'oauthConsumerKey');
  const oauthSharedSecretKey = rawProfile && stringField(rawProfile, 'oauthSharedSecretKey');
  if (!ccscUrl || !dataUrl || !oauthConsumerKey || !oauthSharedSecretKey) {
    throw new Error('launch response has no usable appProfile');
  }
  const appProfile: DashboardAppProfile = {
    ccscUrl,
    dataUrl,
    queryServiceUrl: stringField(rawProfile!, 'queryServiceUrl'),
    restTargetUrl: stringField(rawProfile!, 'restTargetUrl'),
    oauthConsumerKey,
    oauthSharedSecretKey,
  };

  const rawX = recordField(parsed, 'xBlackboard');
  const site = rawX && stringField(rawX, 'site');
  const ltiLaunchId = rawX && stringField(rawX, 'ltiLaunchId');
  const signature = rawX && stringField(rawX, 'signature');
  if (!site || !ltiLaunchId || !signature) {
    throw new Error('launch response has no usable xBlackboard block');
  }

  const rawLaunchData = recordField(parsed, 'ltiLaunchData') ?? {};
  const ltiLaunchData: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawLaunchData)) {
    if (typeof v === 'string') ltiLaunchData[k] = v;
  }

  const expiresIn = recordField(parsed, 'authToken')?.['expires_in'];
  return {
    appProfile,
    xBlackboard: { ltiLaunchId, signature, site },
    ltiLaunchData,
    authTokenExpiresIn: typeof expiresIn === 'number' && Number.isFinite(expiresIn) ? expiresIn : undefined,
  };
}
