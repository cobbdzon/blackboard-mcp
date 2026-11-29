import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseAssignmentPage, parseAttempts, extractNextStep } from '../dist/webassign/page.js';
import { parseLaunchForm } from '../dist/webassign/launch.js';
import { isLaunchHost, isWebAssignHost } from '../dist/webassign/hosts.js';
import { assertAttemptsAvailable } from '../dist/webassign/client.js';
import { findQuestion, findPart } from '../dist/tools/webassign.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'webassign');
const fixture = (name: string): string => readFileSync(join(fixtures, name), 'utf8');

describe('webassign page parsing', () => {
  const page = parseAssignmentPage(fixture('assignment-page.html'));

  test('reads deployment, section, user, csrf and stamp', () => {
    assert.equal(page.deploymentId, '41113051');
    assert.equal(page.sectionId, '1735410');
    assert.equal(page.userId, '19868154');
    assert.equal(page.csrfToken, 'TOKEN-FROM-INPUT');
    assert.equal(page.stamp, '4');
    assert.match(page.title, /DE 2\.5 HW/);
  });

  test('reads per-part attempts from data-question-Display', () => {
    const first = page.questions[0]!;
    assert.equal(first.questionId, '5580009');
    assert.equal(first.attemptsUsed, 1);
    assert.equal(first.attemptsMax, 5);
    assert.equal(first.parts[0]!.attemptsUsed, 1);
    assert.equal(first.parts[0]!.attemptsMax, 5);
    assert.equal(first.parts[0]!.attemptsRemaining, 4);
    assert.equal(first.parts[0]!.exhausted, false);
  });

  test('marks a fully used part as exhausted', () => {
    const second = page.questions[1]!;
    assert.equal(second.exhausted, true);
    assert.equal(second.parts[0]!.exhausted, true);
    assert.equal(second.parts[0]!.attemptsRemaining, 0);
  });

  test('parses the RA field grammar and saved answers', () => {
    const part = page.questions[0]!.parts[0]!;
    assert.equal(part.questionId, '5580009');
    assert.equal(part.position, 0);
    assert.equal(part.box, 0);
    assert.equal(part.answerBoxId, '5584024');
    assert.equal(part.savedAnswer, 'ANSWER-ONE');
    assert.equal(part.kind, 'response');
  });

  test('prefers the accessibility caption, keeps the image as fallback', () => {
    const withCaption = page.questions[0]!.parts[0]!.figure;
    assert.match(withCaption?.caption ?? '', /curve crosses/);
    assert.match(withCaption?.imageUrl ?? '', /option|\.gif/);
    const withoutCaption = page.questions[1]!.parts[0]!.figure;
    assert.equal(withoutCaption?.caption, undefined);
    assert.match(withoutCaption?.imageUrl ?? '', /\.gif/);
  });

  test('recognises radio-choice figures', () => {
    const choices = parseAssignmentPage(fixture('figures.html'));
    const q = choices.questions[0]!;
    assert.equal(q.parts.length, 2);
    assert.equal(q.parts[0]!.kind, 'choice');
    assert.match(q.parts[0]!.figure?.caption ?? '', /Slopes rise/);
  });

  test('finds a tutorial next step', () => {
    assert.equal(extractNextStep(fixture('assignment-page.html')), '5580454_0_0_0');
  });

  test('parseAttempts mirrors the question view', () => {
    const attempts = parseAttempts(fixture('assignment-page.html'));
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0]!.parts[0]!.used, 1);
    assert.equal(attempts[1]!.exhausted, true);
  });

  test('never throws on empty or unrelated input', () => {
    assert.deepEqual(parseAssignmentPage('').questions, []);
    assert.deepEqual(parseAssignmentPage('<html><body>nothing</body></html>').questions, []);
    assert.deepEqual(parseAttempts(''), []);
  });
});

describe('webassign question resolution', () => {
  const page = parseAssignmentPage(fixture('assignment-page.html'));

  test('finds a question by code or id', () => {
    assert.equal(findQuestion(page, 'DE 2.5.015.EP.').questionId, '5580009');
    assert.equal(findQuestion(page, '5580454').questionId, '5580454');
  });

  test('reports available questions for an unknown code', () => {
    assert.throws(() => findQuestion(page, 'NOPE'), /No question matches/);
  });

  test('needs an explicit box when a question has several parts', () => {
    assert.throws(() => findPart(page, 'DE 2.5.015.EP.'), /has 2 parts/);
    assert.equal(findPart(page, 'DE 2.5.015.EP.', 1).part.box, 1);
  });
});

describe('webassign attempts guard', () => {
  const base = { questionId: '5580009', box: 0 };

  test('allows a part with attempts left', () => {
    assert.doesNotThrow(() => assertAttemptsAvailable({ ...base, attemptsUsed: 1, attemptsMax: 5 }));
  });

  test('refuses an exhausted part', () => {
    assert.throws(
      () => assertAttemptsAvailable({ ...base, attemptsUsed: 5, attemptsMax: 5 }),
      /No attempts remain/,
    );
  });

  test('requires acknowledgement for the final attempt', () => {
    assert.throws(
      () => assertAttemptsAvailable({ ...base, attemptsUsed: 4, attemptsMax: 5 }),
      /last attempt/,
    );
    assert.doesNotThrow(() =>
      assertAttemptsAvailable({ ...base, attemptsUsed: 4, attemptsMax: 5 }, true),
    );
  });

  test('does not block when the page did not expose counts', () => {
    assert.doesNotThrow(() => assertAttemptsAvailable({ ...base, attemptsUsed: null, attemptsMax: null }));
  });
});

describe('webassign host allowlist', () => {
  test('permits only the launch and WebAssign families', () => {
    for (const host of ['gateway.cengage.com', 'auth.cengage.com', 'account.cengage.com', 'developer.blackboard.com']) {
      assert.equal(isLaunchHost(host), true, host);
    }
    for (const host of ['www.webassign.net', 'd1y697tm02rkex.cloudfront.net']) {
      assert.equal(isWebAssignHost(host), true, host);
    }
    assert.equal(isLaunchHost('evil.example.com'), false);
    assert.equal(isWebAssignHost('evil.example.com'), false);
  });
});

describe('webassign launch form parsing', () => {
  test('recognises an auto-submit SSO form', () => {
    const form = parseLaunchForm(fixture('launch-form.html'), 'https://gateway.cengage.example.test/');
    assert.equal(form?.action, 'https://gateway.cengage.example.test/sso');
    assert.equal(form?.fields.get('SAMLResponse'), 'RESPONSE');
  });

  test('ignores ordinary forms', () => {
    const form = parseLaunchForm('<form action="/search"><input name="q" value="x"></form>', 'https://x.test/');
    assert.equal(form, null);
  });
});
