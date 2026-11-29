/**
 * Third-party hosts reached through an LTI launch.
 *
 * These are not identity providers. Keeping them separate matters: `idpHosts`
 * drives silent SSO renewal, so treating a vendor host as an IdP would both
 * claim renewal works when it does not and prune the wrong cookies on refresh.
 */

export const LINKED_COOKIE_HOSTS = [
  'gateway.cengage.com',
  'auth.cengage.com',
  'webassign.net',
  'cengage.com',
] as const;

/** True for a linked host, including cookies scoped to its parent domain. */
export function isLinkedHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/^\./, '');
  return LINKED_COOKIE_HOSTS.some(
    (h) => lower === h || lower.endsWith(`.${h}`),
  );
}
