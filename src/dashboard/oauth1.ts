import { createHmac, randomInt } from 'node:crypto';

/**
 * OAuth 1.0 HMAC-SHA1 signing for the consulting-central dashboard queries.
 *
 * The Student Dashboard LTI app signs every data request itself, in the
 * browser, with a shared secret the launch POST hands to its JavaScript
 * (`oauthSharedSecretKey` in the launch page's `serverInfo`). Reproducing
 * that signature on the server side is what makes this alternative path
 * callable without a browser: same session cookie, same launch, then signed
 * GETs instead of the Ultra internal API.
 *
 * Verified bit-for-bit against a live capture: all 26 signed query requests
 * in the recording recompute to the exact `oauth_signature` the browser sent,
 * using the standard RFC 5849 construction below (percent-encode per OAuth,
 * sort parameters, `METHOD & url & params`, key `secret&`).
 */
export function percentEncodeOAuth(value: string): string {
  // encodeURIComponent leaves ! ' ( ) * unescaped; OAuth requires them encoded.
  // Everything else (including ~) already matches RFC 3986.
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export interface OAuth1Params {
  method: string;
  /** Absolute URL without its query string. */
  url: string;
  /** Query parameters to sign (everything except `oauth_signature` itself). */
  params: Record<string, string>;
  consumerKey: string;
  secret: string;
  /** Injectable for tests; defaults to a numeric nonce like the browser app's. */
  nonce?: string;
  /** Seconds since epoch; injectable for tests. */
  timestamp?: string;
}

/**
 * Returns the full parameter set for a signed GET, including `oauth_signature`.
 * `nonce`/`timestamp` may be pinned by callers (tests, or replaying a HAR).
 */
export function signOAuth1(input: OAuth1Params): Record<string, string> {
  const params: Record<string, string> = {
    ...input.params,
    oauth_consumer_key: input.consumerKey,
    oauth_nonce: input.nonce ?? String(randomInt(0, 10_000_000_000_000)),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: input.timestamp ?? String(Math.floor(Date.now() / 1000)),
    oauth_version: '1.0',
  };

  const normalised = Object.entries(params)
    .filter(([k]) => k !== 'oauth_signature')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${percentEncodeOAuth(k)}=${percentEncodeOAuth(v)}`)
    .join('&');

  const baseString = [
    input.method.toUpperCase(),
    percentEncodeOAuth(input.url),
    percentEncodeOAuth(normalised),
  ].join('&');

  const signingKey = `${percentEncodeOAuth(input.secret)}&`;
  params.oauth_signature = createHmac('sha1', signingKey).update(baseString).digest('base64');
  return params;
}
