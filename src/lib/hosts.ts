/**
 * Host predicates shared across integrations. The main HTTP client has its
 * own broader allowlist (`client/http.ts`, instance + file CDNs + config
 * `extraHosts`); these narrower predicates are for launch/config URLs that
 * must stay on Anthology's own cloud hosts.
 */

/** True for `*.blackboard.com` hosts (not the bare `blackboard.com`). */
export function isBlackboardHost(hostname: string): boolean {
  return hostname.toLowerCase().endsWith('.blackboard.com');
}
