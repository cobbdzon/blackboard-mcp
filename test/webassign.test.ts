import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CookieJar } from 'tough-cookie';

import { parseAssignmentPage, parseAttempts, extractNextStep, extractTutorialTokens, planTutorialStep, splitSteps, renderWaMath, looksLikeWebAssignLogin } from '../dist/webassign/page.js';
import { parseLaunchForm, WebAssignSession, isWebAssignLoginRedirect } from '../dist/webassign/launch.js';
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

  test('prompt text does not leak inline scripts', () => {
    const html = `<div id="question7000004_0">
      <div data-question-Display='{&quot;questionID&quot;:&quot;7000004&quot;}'></div>
      <div class="studentQuestionContent">
        <script>MathJax.Hub.Config({tex2jax:{}});</script>
        Solve this equation.
      </div>
    </div>`;
    const parsed = parseAssignmentPage(html);
    assert.doesNotMatch(parsed.questions[0]!.prompt, /MathJax|Hub\.Config|tex2jax/);
    assert.match(parsed.questions[0]!.prompt, /Solve this equation/);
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

describe('webassign numeric boxes and per-box attempts', () => {
  const page = parseAssignmentPage(fixture('tutorial-page.html'));
  const question = page.questions.find((q) => q.questionId === '7000001')!;

  test('numeric boxes are discovered from wa_question_box metadata', () => {
    assert.equal(question.parts.length, 2);
    assert.deepEqual(question.parts.map((p) => p.box), [0, 1]);
    assert.deepEqual(question.parts.map((p) => p.kind), ['response', 'numeric']);
  });

  test('attempts come from the part table, not from position', () => {
    // summary.parts[0] says submissions=1, but box 0's table row says 0/5.
    assert.equal(question.parts[0]!.attemptsUsed, 0);
    assert.equal(question.parts[0]!.attemptsMax, 5);
    assert.equal(question.parts[1]!.attemptsUsed, 1);
    assert.equal(question.parts[1]!.attemptsMax, 5);
  });

  test('score and possible come from the part table', () => {
    assert.equal(question.parts[0]!.score, undefined);
    assert.equal(question.parts[0]!.possible, 0.5);
    assert.equal(question.parts[1]!.score, 0.5);
    assert.equal(question.parts[1]!.possible, 0.5);
  });

  test('an exhausted part is flagged', () => {
    const noAttempts = parseAssignmentPage(
      fixture('tutorial-page.html').replace(/class="submissions ">\d\/5</g, 'class="submissions ">5/5</td>'),
    );
    const q = noAttempts.questions.find((x) => x.questionId === '7000001')!;
    assert.equal(q.parts[0]!.exhausted, true);
    assert.equal(q.parts[1]!.exhausted, true);
  });

  test('saved numeric values are read from the text input', () => {
    const html = `<div id="question7000001_0">
      <div data-question-Display='{&quot;questionID&quot;:&quot;7000001&quot;}'></div>
      <input type='text' name='RN_7000001_0_1_7000101' value='3' />
    </div>`;
    const parsed = parseAssignmentPage(html);
    assert.equal(parsed.questions[0]!.parts[0]!.savedAnswer, '3');
  });

  test('tutorial tokens are scoped to a question', () => {
    const all = extractTutorialTokens(fixture('tutorial-page.html'), '7000001');
    assert.deepEqual(all.map((t) => t.step), ['7000001_0_0_0', '7000001_0_0_2']);
    assert.ok(!all.some((t) => t.step.startsWith('7000002')));
  });

  test('an ambiguous tutorial is not guessed', () => {
    assert.equal(extractNextStep(fixture('tutorial-page.html'), '7000001'), undefined);
    assert.equal(extractNextStep(fixture('tutorial-page.html'), '7000002'), '7000002_0_0_0');
  });

  test('requests are serialised so two submits cannot race', async () => {
    const realFetch = globalThis.fetch;
    const order: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const tag = String(input).includes('/a') ? 'a' : 'b';
      order.push(`${tag}-start`);
      await new Promise((r) => setTimeout(r, 30));
      order.push(`${tag}-end`);
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    try {
      const client = {
        config: { baseUrl: 'https://bb.example.test' },
        http: { session: { jar: new CookieJar(), userAgent: 'test' } },
      } as never;
      const wa = new WebAssignSession(client);
      await Promise.all([wa.request('/web/Rest/a'), wa.request('/web/Rest/b')]);
      assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('login redirects are recognised as session expiry', () => {
    assert.equal(isWebAssignLoginRedirect('/wa-auth/login?targeturl=x'), true);
    assert.equal(isWebAssignLoginRedirect('/web/Student/Assignment-Responses/last?dep=1'), false);
  });

  test('the launch cache is keyed by content, not process-wide', async () => {
    class FakeSession extends WebAssignSession {
      opened: string[] = [];
      protected override async doOpen(contentId: string, courseId: string) {
        this.opened.push(`${courseId}:${contentId}`);
        const dep = contentId.replace(/\D/g, '');
        return {
          deploymentId: dep,
          assignmentUrl: `https://www.webassign.net/web/Student/Assignment-Responses/last?dep=${dep}`,
          sectionId: '1',
          userId: '1',
          hops: [],
        };
      }
    }

    const session = new FakeSession({} as never);
    const first = await session.open('_2_1', '_1_1');
    const again = await session.open('_2_1', '_1_1');
    const second = await session.open('_3_1', '_1_1');

    assert.equal(first.deploymentId, '21');
    assert.equal(again.deploymentId, '21');
    assert.equal(second.deploymentId, '31');
    assert.deepEqual(session.opened, ['_1_1:_2_1', '_1_1:_3_1']);
  });
});

describe('webassign grader feedback and step planning', () => {
  const page = parseAssignmentPage(fixture('feedback-page.html'));
  const question = page.questions.find((q) => q.questionId === '7000003')!;
  const tokens = extractTutorialTokens(fixture('feedback-page.html'), '7000003');

  test('numeric saved value is read from the text input', () => {
    assert.equal(question.parts.find((p) => p.box === 1)!.savedAnswer, '3');
  });

  test('marks are attributed by field name', () => {
    assert.equal(question.parts.find((p) => p.box === 0)!.mark, 'correct');
    assert.equal(question.parts.find((p) => p.box === 1)!.mark, 'incorrect');
    assert.equal(question.parts.find((p) => p.box === 2)!.mark, undefined);
  });

  test('the grader hint is attached to the wrong box', () => {
    assert.match(question.parts.find((p) => p.box === 1)!.hint ?? '', /variable/);
    assert.equal(question.parts.find((p) => p.box === 0)!.hint, undefined);
  });

  test('disabled boxes are flagged', () => {
    assert.equal(question.parts.find((p) => p.box === 3)!.enabled, false);
    assert.equal(question.parts.find((p) => p.box === 1)!.enabled, true);
  });

  test('prompt text has no script leakage', () => {
    assert.doesNotMatch(question.prompt, /MathJax|WIRIS|Hub\.Config|tex2jax/);
    assert.match(question.prompt, /initial-value problem/);
  });

  test('step planning blocks ungraded enabled boxes', () => {
    const plan = planTutorialStep(question, [], tokens);
    assert.ok(plan.blocked.includes(2), 'box 2 is enabled but ungraded');
    assert.ok(!plan.blocked.includes(3), 'box 3 is disabled, so it cannot be forfeited');
  });

  test('step planning lists the boxes it would submit', () => {
    const plan = planTutorialStep(question, [{ box: 2, answer: '4' }], tokens);
    assert.deepEqual(plan.submits, [2]);
    assert.ok(!plan.blocked.includes(2));
  });

  test('an unstarted tutorial blocks nothing and says so', () => {
    const intro = parseAssignmentPage(`<div id='question7000007_0'>
      <div data-question-Display='{&quot;questionID&quot;:&quot;7000007&quot;}'></div>
      <div class="studentQuestionContent">This question has several parts.</div>
      <input type='hidden' class='wa_question_box ' value='RA_7000007_0_0_7000400' />
      <input type='submit' name='step_button_7000007_0_0_0' value='Click here to begin!' />
    </div>`).questions[0]!;
    const plan = planTutorialStep(intro, [], []);
    assert.equal(plan.notStarted, true);
    assert.deepEqual(plan.blocked, []);
    assert.equal(intro.awaitingStart, 'Click here to begin!');
  });

  test('a started tutorial reports blocked boxes', () => {
    assert.equal(planTutorialStep(question, [], tokens).notStarted, false);
  });
});

describe('webassign tutorial step text', () => {
  const page = parseAssignmentPage(fixture('tutorial-steps.html'));
  const question = page.questions[0]!;

  test('step text has no embedded markers', () => {
    assert.doesNotMatch(question.prompt, /\[embedded:/);
  });

  test('the parser does not truncate a long prompt', () => {
    const longText = 'Step 1 ' + 'x'.repeat(9000);
    const html = `<div id="question7000006_0">
      <div data-question-Display='{&quot;questionID&quot;:&quot;7000006&quot;}'></div>
      <div class="studentQuestionContent">${longText}</div>
    </div>`;
    const parsed = parseAssignmentPage(html);
    assert.ok(parsed.questions[0]!.prompt.length > 9000);
  });

  test('steps are split in order', () => {
    assert.deepEqual(question.steps.map((s) => s.index), [1, 2, 3]);
  });

  test('lastStep is the highest revealed step', () => {
    assert.equal(question.lastStep?.index, 3);
    assert.match(question.lastStep?.text ?? '', /substitute and solve/);
  });

  test('an unrevealed step is absent', () => {
    assert.ok(!question.steps.some((s) => s.index === 4));
    assert.ok(!splitSteps(question.prompt).some((s) => s.index === 4));
  });
});

describe('webassign math rendering', () => {
  const page = parseAssignmentPage(fixture('math-render.html'));
  const prompt = page.questions[0]!.prompt;

  test('a fraction renders as a quotient', () => {
    assert.match(prompt, /\(\(1\)\)\/\(\(2 \+ e\^\(x\)\)\)/);
  });

  test('exponents are not dropped', () => {
    assert.match(prompt, /\^\(x\)/);
  });

  test('parenthesis tables survive as brackets', () => {
    const html =
      "<table class='watexparenleft'><tr><td></td></tr></table>x" +
      "<table class='watexparenright'><tr><td></td></tr></table>";
    assert.equal(renderWaMath(html), '(x)');
  });

  test('the renderer is idempotent on flat text', () => {
    const flat = 'Solve y = 1 + x';
    assert.equal(renderWaMath(flat), flat);
  });

  test('a sign-in page is recognised, a real question is not', () => {
    assert.equal(looksLikeWebAssignLogin('<html><a href="/wa-auth/login">Sign in</a></html>'), true);
    assert.equal(looksLikeWebAssignLogin(prompt), false);
  });

  test('a fully marked tutorial is complete', () => {
    const html = `<div id="question7000009_0">
      <div data-question-Display='{&quot;questionID&quot;:&quot;7000009&quot;,&quot;summary&quot;:{&quot;parts&quot;:[{&quot;submissions&quot;:1,&quot;totalSubmissions&quot;:5,&quot;scoreState&quot;:&quot;full_credit&quot;}]}}'></div>
      <div class="studentQuestionContent">Step 1 Done.</div>
      <input name='RA_7000009_0_0_7000600' value='ok' />
      <span id='RA_7000009_0_0_7000600_mark' class='waMark single mCorrect'></span>
    </div>`;
    const q = parseAssignmentPage(html).questions[0]!;
    assert.equal(q.steps.length, 1);
    assert.ok(q.parts.every((p) => p.mark === 'correct'));
  });
});
