import { BlackboardError } from '../lib/errors.js';
import type { WebAssignLaunch, WebAssignSession } from './launch.js';

/** One answer box, in the shape WebAssign's REST endpoints expect. */
export interface AnswerEntry {
  id: string;
  position: number;
  responses: Array<{ box: string; pos: string; response: string }>;
}

export function answerEntry(
  questionId: string,
  position: number,
  box: number,
  answer: string,
): AnswerEntry {
  return {
    id: questionId,
    position,
    responses: [{ box: String(box), pos: String(position), response: answer }],
  };
}

/**
 * A 3xx on a write usually means a concurrent request used a stale CSRF token.
 * Requests are serialised per process, so the actionable advice is to retry
 * sequentially rather than in parallel.
 */
function writeFailure(kind: string, res: Response, detail: string): BlackboardError {
  if (res.status >= 301 && res.status <= 303) {
    return new BlackboardError('UPSTREAM', `WebAssign answered ${res.status} to a ${kind}.`, {
      status: res.status,
      detail,
      hint: 'This usually means a concurrent write used a stale CSRF token. Requests are serialised per process, so retry sequentially rather than in parallel.',
    });
  }
  return new BlackboardError('UPSTREAM', `WebAssign ${kind} failed with HTTP ${res.status}.`, {
    status: res.status,
    detail,
  });
}

function assertWrites(wa: WebAssignSession): void {
  if (!wa.client.config.allowWrites) {
    throw new BlackboardError('FORBIDDEN', 'Writes are disabled on this server.', {
      hint: 'Set BLACKBOARD_MCP_ALLOW_WRITES=1 to permit WebAssign answer writes. Autosave does not consume an attempt; submission does.',
    });
  }
}

/**
 * The attempts gate. Kept pure so it can be tested without a live WebAssign
 * session: a tool must never spend an attempt it has not warned about.
 */
export function assertAttemptsAvailable(
  part: { questionId: string; box: number; attemptsUsed: number | null; attemptsMax: number | null },
  acknowledgeLastAttempt = false,
): void {
  const { attemptsUsed: used, attemptsMax: max, box, questionId } = part;
  if (used === null || max === null) return;
  if (used >= max) {
    throw new BlackboardError('FORBIDDEN', `No attempts remain on box ${box} of ${questionId}.`, {
      hint: 'Nothing was submitted. Check wa_attempts; this part is exhausted.',
    });
  }
  if (max - used === 1 && !acknowledgeLastAttempt) {
    throw new BlackboardError('FORBIDDEN', `This is the last attempt on box ${box} of ${questionId}.`, {
      hint: 'Tell the user this is their final attempt. If they still want to spend it, pass acknowledgeLastAttempt: true along with confirm: true.',
    });
  }
}

function requireToken(value: string | undefined, what: string): string {
  if (!value) {
    throw new BlackboardError('SESSION_EXPIRED', `WebAssign page has no ${what}.`, {
      hint: 'Call wa_launch again to refresh the page, then retry.',
    });
  }
  return value;
}

export interface SaveResult {
  ok: boolean;
  message?: string;
  liveUpdate?: string;
}

/**
 * Saves an answer without grading it. This is the safe write: it does not use
 * up an attempt and can be overwritten.
 */
export async function autosave(
  wa: WebAssignSession,
  launch: WebAssignLaunch,
  csrf: string | undefined,
  userId: string,
  entry: AnswerEntry,
): Promise<SaveResult> {
  assertWrites(wa);
  const token = requireToken(csrf, 'CSRF token');
  const payload = {
    deployment: launch.deploymentId,
    user: userId,
    responses: [{ ...entry, masteryGroup: null }],
    allResponses: [{ ...entry, masteryGroup: null }],
    smw: [],
  };
  const url = `/web/Rest/Response/save?dep=${encodeURIComponent(launch.deploymentId)}&user=${encodeURIComponent(userId)}&tags=autosave`;
  const res = await wa.request(url, {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-CSRF-TOKEN': token,
      'X-Requested-With': 'XMLHttpRequest',
      'X-Request': 'JSON',
      Accept: 'application/json',
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw writeFailure('autosave', res, body.slice(0, 300));
  }
  try {
    const parsed = JSON.parse(body) as {
      message?: string;
      live_update?: string;
      status?: string;
    };
    return { ok: parsed.status === '200' || parsed.message === 'saved', message: parsed.message, liveUpdate: parsed.live_update };
  } catch {
    return { ok: false, message: 'Unrecognised response from WebAssign', liveUpdate: body.slice(0, 300) };
  }
}

/**
 * Grades one question part. Returns the full HTML page WebAssign sends back;
 * callers parse it for the rotated CSRF token, stamp and new attempt counts.
 */
export async function submitAnswer(
  wa: WebAssignSession,
  launch: WebAssignLaunch,
  csrf: string | undefined,
  entry: AnswerEntry,
  stamp: string | undefined,
  tutorial: boolean,
): Promise<string> {
  assertWrites(wa);
  const token = requireToken(csrf, 'CSRF token');
  const data: Record<string, unknown> = {
    deployment: launch.deploymentId,
    responses: [entry],
    smw: [],
    stamp: stamp ?? '1',
  };
  if (tutorial) data.tutorial = { deployment: launch.deploymentId };

  const form = new FormData();
  form.set('data', JSON.stringify(data));
  form.set('CSRFToken', token);
  const url = `/web/Student/Assignment-Responses/submit?dep=${encodeURIComponent(launch.deploymentId)}&tags=autosave`;
  const res = await wa.request(url, { method: 'POST', body: form });
  const html = await res.text();
  if (!res.ok) {
    throw writeFailure('submit', res, html.slice(0, 300));
  }
  return html;
}

/** Advances a sequential (tutorial) question by one step. */
export async function advanceTutorial(
  wa: WebAssignSession,
  launch: WebAssignLaunch,
  csrf: string | undefined,
  nextStep: string,
  stamp: string | undefined,
): Promise<string> {
  assertWrites(wa);
  const token = requireToken(csrf, 'CSRF token');
  const data = {
    tutorial: {
      deployment: launch.deploymentId,
      next_step: nextStep,
      tutorial_start: 1,
    },
    stamp: stamp ?? '1',
  };
  const form = new FormData();
  form.set('data', JSON.stringify(data));
  form.set('CSRFToken', token);
  const url = `/web/Student/Assignment-Responses/tutorial?dep=${encodeURIComponent(launch.deploymentId)}&tags=autosave`;
  const res = await wa.request(url, { method: 'POST', body: form });
  const html = await res.text();
  if (!res.ok) {
    throw writeFailure('tutorial step', res, html.slice(0, 300));
  }
  return html;
}
