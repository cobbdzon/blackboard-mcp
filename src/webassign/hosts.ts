/**
 * Host allowlist for the WebAssign LTI integration.
 *
 * The launch chain crosses Blackboard, Cengage and WebAssign. Every hop is
 * checked against this list before a cookie is attached, so an instructor
 * pasted link cannot turn a tool into a credentialed arbitrary URL fetcher.
 */

export const WEBASSIGN_ORIGIN = 'https://www.webassign.net';

/** Figures are served from WebAssign's plot CDN. */
export const FIGURE_HOST_SUFFIXES = ['.cloudfront.net'] as const;

const LAUNCH_EXACT_HOSTS = ['gateway.cengage.com', 'auth.cengage.com'] as const;
const LAUNCH_SUFFIXES = ['.cengage.com', '.cengage.info'] as const;

function matches(host: string, exact: readonly string[], suffixes: readonly string[]): boolean {
  const lower = host.toLowerCase().replace(/^\./, '');
  if (exact.some((h) => lower === h)) return true;
  return suffixes.some((s) => lower.endsWith(s));
}

/** Hosts allowed during the LTI launch chain. */
export function isLaunchHost(hostname: string): boolean {
  return matches(hostname, LAUNCH_EXACT_HOSTS, LAUNCH_SUFFIXES);
}

/** Hosts allowed for post-launch WebAssign reads and figure images. */
export function isWebAssignHost(hostname: string): boolean {
  return matches(hostname, ['www.webassign.net'], FIGURE_HOST_SUFFIXES);
}
