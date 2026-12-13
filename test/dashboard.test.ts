import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { signOAuth1, percentEncodeOAuth } from '../dist/dashboard/oauth1.js';
import {
  parseDashboardLaunchForm,
  parseServerInfo,
  resolveQueryStringParams,
  classifySection,
  StudentDashboardSession,
  pickDashboard,
  type DashboardLaunch,
  type DashboardSection,
} from '../dist/dashboard/client.js';
import { renderDashboard } from '../dist/tools/dashboard.js';
import { stripHtml, numberOrUndefined, findForm } from '../dist/lib/extract.js';
import { isBlackboardHost } from '../dist/lib/hosts.js';
import { BlackboardError } from '../dist/lib/errors.js';
import type { BlackboardClient } from '../dist/client/index.js';

// Known-answer vectors generated independently (Python hmac/hashlib) from the
// RFC 5849 construction, cross-checked against a live capture in which all 26
// browser-signed consulting-central requests recompute exactly. Synthetic
// secrets only — the real launch secret must never be committed.

describe('oauth1 signing', () => {
  test('matches the independent vector for a consulting-shaped GET', () => {
    const signed = signOAuth1({
      method: 'GET',
      url: 'https://example.blackboard.com/webapps/consulting-central/webservice/query/json/AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE',
      params: { batch_uid: 'student@example.edu' },
      consumerKey: '00000000-1111-2222-3333-444444444444',
      secret: 'test-shared-secret',
      nonce: '1234567890123',
      timestamp: '1797140941',
    });
    assert.equal(signed.oauth_signature, 'dQX+8HEydVlr35UPHU8fniBEuqA=');
    assert.equal(signed.oauth_signature_method, 'HMAC-SHA1');
    assert.equal(signed.oauth_version, '1.0');
  });

  test('encodes parameter values containing space, +, / and =', () => {
    const signed = signOAuth1({
      method: 'GET',
      url: 'https://example.blackboard.com/webapps/consulting-central/webservice/query/json/BBBBBBBB-CCCC-DDDD-EEEE-FFFFFFFFFFFF',
      params: { batch_uid: 'a b+c/d=e@example.edu', course_id: 'MEC31-3_A3_2Q2627' },
      consumerKey: 'key-1',
      secret: 's3cr3t/with+special=chars',
      nonce: '42',
      timestamp: '1700000000',
    });
    assert.equal(signed.oauth_signature, 'WuFqnVyrply+AKMtK1F+cNtRlVI=');
  });

  test('percent-encodes per OAuth (not encodeURIComponent) rules', () => {
    assert.equal(percentEncodeOAuth("!'()*"), '%21%27%28%29%2A');
    assert.equal(percentEncodeOAuth('~tilde-_.'), '~tilde-_.');
    assert.equal(percentEncodeOAuth('é'), '%C3%A9');
    assert.equal(percentEncodeOAuth('a b+c/d=e'), 'a%20b%2Bc%2Fd%3De');
  });
});

describe('dashboard launch parsing', () => {
  test('finds the blti launch form among other forms and decodes entities', () => {
    const html = `
      <form action="/search"><input name="q" value="decoy"></form>
      <form method="POST" name="bltiLaunchForm"
            action="https://api.cloudbb.blackboard.com/v1/cstp/lti/v1/449440/datavisualization">
        <input type="hidden" name="context_title" value="Student Dashboard" />
        <input type="hidden" name="oauth_consumer_key" value="consumer-1" />
        <input type="hidden" name="oauth_signature" value="sig&#43;abc=" />
        <input type="hidden" name="custom_dashboardid" value="dash-1" />
      </form>`;
    const form = parseDashboardLaunchForm(html, 'https://bb.example.edu');
    assert.ok(form);
    assert.equal(
      form.action,
      'https://api.cloudbb.blackboard.com/v1/cstp/lti/v1/449440/datavisualization',
    );
    assert.equal(form.fields.get('oauth_signature'), 'sig+abc=');
    assert.equal(form.fields.get('custom_dashboardid'), 'dash-1');
  });

  test('returns null when no signed launch form is present', () => {
    assert.equal(parseDashboardLaunchForm('<p>nothing here</p>', 'https://bb.example.edu'), null);
  });

  test('parses entity-encoded serverInfo with nested objects and braces in strings', () => {
    const serverInfo = {
      ltiLaunchData: {
        lis_person_sourcedid: 'student@example.edu',
        custom_dashboardid: '12d84a86-0923-8207-86d1-af3a2879623x',
        context_title: 'Student Dashboard',
      },
      appProfile: {
        ccscUrl: 'https://api.cloudbb.blackboard.com/v1/ccsc/api',
        dataUrl: 'https://bb.example.edu/webapps/consulting-central/webservice/query/json',
        queryServiceUrl: 'https://bb.example.edu/learn/api/v1/cc/SIT/queries',
        restTargetUrl: 'https://bb.example.edu/learn/api/public/v1',
        oauthConsumerKey: 'consumer-1',
        oauthSharedSecretKey: 'synthetic-secret-with-{braces}-in-it',
      },
      xBlackboard: {
        ltiLaunchId: 'launch-1',
        signature: '{"time":1797140938450,"hmac":"abc="}',
        site: 'consumer-1',
      },
      authToken: { access_token: 'synthetic', token_type: 'bearer', expires_in: 3501, scope: 'read' },
    };
    const encoded = JSON.stringify(serverInfo).replace(/"/g, '&#34;');
    const html = `<div ng-init="serverInfo=${encoded}">after</div>`;
    const parsed = parseServerInfo(html);
    assert.equal(parsed.appProfile.oauthSharedSecretKey, 'synthetic-secret-with-{braces}-in-it');
    assert.equal(parsed.appProfile.dataUrl, 'https://bb.example.edu/webapps/consulting-central/webservice/query/json');
    assert.equal(parsed.xBlackboard.site, 'consumer-1');
    assert.equal(parsed.xBlackboard.signature, '{"time":1797140938450,"hmac":"abc="}');
    assert.equal(parsed.ltiLaunchData['lis_person_sourcedid'], 'student@example.edu');
    assert.equal(parsed.authTokenExpiresIn, 3501);
  });

  test('rejects a launch response without serverInfo', () => {
    assert.throws(() => parseServerInfo('<html>login page</html>'), /no serverInfo/);
  });
});

describe('visualisation classification and query templates', () => {
  test('classifies the captured visualisation titles', () => {
    assert.equal(classifySection('SL Student Dashboard Title'), 'title');
    assert.equal(classifySection('SL Assignments Due Today'), 'dueToday');
    assert.equal(classifySection('SL Assignments Due Tomorrow'), 'dueTomorrow');
    assert.equal(classifySection('SL Student Progress Summary HTML'), 'progressSummary');
    assert.equal(classifySection('SL Student Assignment Status Summary'), 'progressByCourse');
    assert.equal(classifySection('SL Assignment Due Next 7 Days'), 'next7Days');
    assert.equal(classifySection('SL Course Dashboard Title'), 'courseTitle');
    assert.equal(classifySection('SL Course Late Assignments'), 'late');
    assert.equal(classifySection('SL Course Completed Assignments'), 'completed');
    assert.equal(classifySection('SL Course Uncompleted Assignments'), 'uncompleted');
    assert.equal(classifySection('Something Custom'), 'unknown');
  });

  test('resolves the captured queryString templates', () => {
    assert.deepEqual(
      resolveQueryStringParams('batch_uid=@X@user_id@X@', { userId: 'student@example.edu' }),
      { batch_uid: 'student@example.edu' },
    );
    assert.deepEqual(
      resolveQueryStringParams('batch_uid=@X@user_id@X@&course_id=course_id', {
        userId: 'student@example.edu',
        courseId: 'MEC31-3_A3_2Q2627',
      }),
      { batch_uid: 'student@example.edu', course_id: 'MEC31-3_A3_2Q2627' },
    );
    // Without a course, the course placeholder is dropped rather than sent.
    assert.deepEqual(
      resolveQueryStringParams('course_id=course_id&batch_uid=@X@user_id@X@', {
        userId: 'student@example.edu',
      }),
      { batch_uid: 'student@example.edu' },
    );
    // Only allowlisted user tokens resolve; other @X@ tokens are dropped
    // (and logged) instead of being guessed at by substring.
    assert.deepEqual(
      resolveQueryStringParams('batch_uid=@X@user_email@X@&batch_uid=@X@user_id@X@', {
        userId: 'student@example.edu',
      }),
      { batch_uid: 'student@example.edu' },
    );
  });
});

function serverInfoHtml(mutate?: (info: Record<string, any>) => void): string {
  const info: Record<string, any> = {
    ltiLaunchData: { lis_person_sourcedid: 'student@example.edu', custom_dashboardid: 'dash-1' },
    appProfile: {
      ccscUrl: 'https://api.cloudbb.blackboard.com/v1/ccsc/api',
      dataUrl: 'https://bb.example.edu/webapps/consulting-central/webservice/query/json',
      oauthConsumerKey: 'consumer-1',
      oauthSharedSecretKey: 'synthetic-secret',
    },
    xBlackboard: { ltiLaunchId: 'launch-1', signature: 'sig', site: 'consumer-1' },
    authToken: { expires_in: 3501 },
  };
  mutate?.(info);
  return `<div ng-init="serverInfo=${JSON.stringify(info).replace(/"/g, '&#34;')}">`;
}

describe('serverInfo validation', () => {
  test('rejects a non-string shared secret at the boundary', () => {
    assert.throws(
      () => parseServerInfo(serverInfoHtml((i) => { i.appProfile.oauthSharedSecretKey = 42; })),
      /no usable appProfile/,
    );
  });

  test('rejects an xBlackboard block with a missing signature', () => {
    assert.throws(
      () => parseServerInfo(serverInfoHtml((i) => { delete i.xBlackboard.signature; })),
      /no usable xBlackboard/,
    );
  });

  test('keeps only string-valued ltiLaunchData entries', () => {
    const parsed = parseServerInfo(serverInfoHtml((i) => { i.ltiLaunchData.numeric = 7; }));
    assert.equal(parsed.ltiLaunchData['lis_person_sourcedid'], 'student@example.edu');
    assert.equal('numeric' in parsed.ltiLaunchData, false);
  });
});

function fakeLaunch(overrides: Partial<DashboardLaunch> = {}): DashboardLaunch {
  return {
    placementId: '_323_1',
    expiresAt: Date.now() + 60_000,
    appProfile: {
      ccscUrl: 'https://api.cloudbb.blackboard.com/v1/ccsc/api',
      dataUrl: 'https://bb.example.edu/webapps/consulting-central/webservice/query/json',
      oauthConsumerKey: 'consumer-1',
      oauthSharedSecretKey: 'synthetic-secret',
    },
    xBlackboard: { ltiLaunchId: 'launch-1', signature: 'sig', site: 'site-1' },
    batchUid: 'student@example.edu',
    dashboardId: 'dash-1',
    ...overrides,
  };
}

function fakeClient(http: Record<string, unknown>): BlackboardClient {
  return { http, config: { baseUrl: 'https://bb.example.edu' } } as unknown as BlackboardClient;
}

function launchSession(counters: { text: number; request: number }, opts: { action?: string; postHtml?: string } = {}) {
  const action = opts.action ?? 'https://api.cloudbb.blackboard.com/v1/cstp/lti/v1/449440/datavisualization';
  const formHtml =
    `<form method="POST" action="${action}">` +
    '<input type="hidden" name="oauth_consumer_key" value="consumer-1">' +
    '<input type="hidden" name="oauth_signature" value="sig-1"></form>';
  const client = fakeClient({
    text: async () => { counters.text += 1; return formHtml; },
    request: async () => {
      counters.request += 1;
      return { body: { text: async () => opts.postHtml ?? serverInfoHtml() } };
    },
    json: async () => ({}),
  });
  return new StudentDashboardSession(client);
}

describe('dashboard launch session', () => {
  test('caches a launch and de-duplicates concurrent launches', async () => {
    const counters = { text: 0, request: 0 };
    const session = launchSession(counters);
    const [a, b] = await Promise.all([session.launch(), session.launch()]);
    const c = await session.launch();
    assert.equal(counters.text, 1);
    assert.equal(counters.request, 1);
    assert.equal(a, b);
    assert.equal(a, c);
    assert.equal(a.batchUid, 'student@example.edu');
  });

  test('refuses to follow a launch form off *.blackboard.com', async () => {
    const counters = { text: 0, request: 0 };
    const session = launchSession(counters, { action: 'https://evil.example.com/launch' });
    await assert.rejects(session.launch(), (err: unknown) => err instanceof BlackboardError && err.code === 'FORBIDDEN');
    assert.equal(counters.request, 0);
  });

  test('refuses a launch profile whose data URL is off-instance', async () => {
    const counters = { text: 0, request: 0 };
    const session = launchSession(counters, {
      postHtml: serverInfoHtml((i) => { i.appProfile.dataUrl = 'https://other.example.edu/query'; }),
    });
    await assert.rejects(session.launch(), (err: unknown) => err instanceof BlackboardError && err.code === 'FORBIDDEN');
  });

  test('re-launches once when the launch credentials went stale', async () => {
    let launches = 0;
    let queryCalls = 0;
    const client = fakeClient({
      json: async () => {
        queryCalls += 1;
        if (queryCalls === 1) throw new BlackboardError('SESSION_EXPIRED', 'stale launch');
        return { results: [{ ok: 1 }] };
      },
    });
    const session = new StudentDashboardSession(client);
    session.launch = async () => { launches += 1; return fakeLaunch(); };
    const rows = await session.query('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.deepEqual(rows, [{ ok: 1 }]);
    assert.equal(launches, 2);
  });

  test('does not re-launch on a genuine FORBIDDEN', async () => {
    let launches = 0;
    const client = fakeClient({
      json: async () => { throw new BlackboardError('FORBIDDEN', 'no permission'); },
    });
    const session = new StudentDashboardSession(client);
    session.launch = async () => { launches += 1; return fakeLaunch(); };
    await assert.rejects(
      session.query('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'),
      (err: unknown) => err instanceof BlackboardError && err.code === 'FORBIDDEN',
    );
    assert.equal(launches, 1);
  });
});

describe('dashboardSections assembly', () => {
  function assemblySession(seen: { courseId?: string }) {
    const overview = { id: 'dash-1', title: 'SL Student Dashboard', visualizations: ['viz-skip', 'viz-2'] };
    const course = { id: 'dash-course', title: 'SL Student Course Dashboard', visualizations: ['viz-course'] };
    const client = fakeClient({
      json: async (opts: { path: string; query?: Record<string, string> }) => {
        const p = opts.path;
        if (p.includes('/data-visualization-dashboard/dash-1')) return { info: overview };
        if (p.includes('/data-visualization-dashboard')) return [{ info: overview }, { info: course }];
        if (p.includes('/data-visualization/viz-skip')) return { info: { title: 'No Query Widget' } };
        if (p.includes('/data-visualization/viz-2')) {
          return { info: { dataQuery: 'uuid-2', queryString: 'batch_uid=@X@user_id@X@' } };
        }
        if (p.includes('/data-visualization/viz-course')) {
          return {
            info: {
              title: 'SL Course Late Assignments',
              dataQuery: 'uuid-course',
              queryString: 'batch_uid=@X@user_id@X@&course_id=course_id',
            },
          };
        }
        if (p.includes('/query/json/uuid-2')) return { results: [{ title: 'HW1' }] };
        if (p.includes('/query/json/uuid-course')) {
          seen.courseId = opts.query?.['course_id'];
          return { results: [{ title: 'Late HW' }] };
        }
        throw new Error(`unexpected path ${p}`);
      },
    });
    const session = new StudentDashboardSession(client);
    session.launch = async () => fakeLaunch();
    return session;
  }

  test('keeps fallback titles aligned when an earlier visualisation is skipped', async () => {
    const session = assemblySession({});
    const data = await session.dashboardSections();
    assert.equal(data.sections.length, 1);
    // Regression: indexed by sections.length this used to be 'viz-skip'.
    assert.equal(data.sections[0]!.title, 'viz-2');
    assert.equal(data.sections[0]!.kind, 'unknown');
    assert.deepEqual(data.sections[0]!.rows, [{ title: 'HW1' }]);
    assert.equal(data.placementId, '_323_1');
    assert.equal(data.dashboardId, 'dash-1');
  });

  test('course mode lists and picks the course dashboard, scoping queries by human course code', async () => {
    const seen: { courseId?: string } = {};
    const session = assemblySession(seen);
    const data = await session.dashboardSections({ courseId: 'MEC31-3_A3_2Q2627' });
    assert.equal(data.dashboardId, 'dash-course');
    assert.equal(data.sections[0]!.kind, 'late');
    assert.equal(seen.courseId, 'MEC31-3_A3_2Q2627');
  });
});

describe('pickDashboard', () => {
  test('overview picks the student dashboard, course mode the course one', () => {
    const infos = [
      { title: 'SL Student Course Dashboard', id: 'course' },
      { title: 'SL Student Dashboard', id: 'overview' },
    ];
    assert.equal(pickDashboard(infos, false).id, 'overview');
    assert.equal(pickDashboard(infos, true).id, 'course');
  });

  test('falls back to a type match, then throws on an empty list', () => {
    const infos = [{ title: 'Alpha', type: 'student-dashboard', id: 'a' }, { title: 'Beta', id: 'b' }];
    assert.equal(pickDashboard(infos, false).id, 'a');
    assert.throws(() => pickDashboard([], false), /no dashboards/);
  });
});

function section(
  kind: DashboardSection['kind'],
  title: string,
  rows: Array<Record<string, unknown>>,
): DashboardSection {
  return { title, kind, type: 'viz', queryUuid: 'u', rows };
}

describe('renderDashboard', () => {
  const base = { limit: 50, placementId: '_323_1' };

  test('renders due counts from alternate field names and sorts progress by percent', () => {
    const out = renderDashboard(
      {
        dashboardTitle: 'Student Dashboard',
        dashboardId: 'd',
        placementId: '_323_1',
        sections: [
          section('dueTomorrow', 'Due Tomorrow', [{ today: 3, tomorrow: 4 }]),
          section('progressByCourse', 'Progress', [
            { course_name: 'B', course_id: 'B1', percent: 80, complete: 4, total: 5 },
            { course_name: 'A', course_id: 'A1', percent: 20, complete: 1, total: 5 },
          ]),
        ],
      },
      base,
    );
    assert.ok(out.includes('Due today: **3** · Due tomorrow: **4**'));
    assert.ok(out.indexOf('| A |') < out.indexOf('| B |'), 'progress rows sorted ascending by percent');
  });

  test('course grade facts fall back to the title note when grade is empty', () => {
    const out = renderDashboard(
      {
        dashboardTitle: 'Course Dashboard',
        dashboardId: 'd',
        placementId: '_323_1',
        sections: [
          section('courseTitle', 'Course Title', [
            { student_name: 'Ada', grade: '', 'calculated grade': '92', title: 'Passing note' },
          ]),
        ],
      },
      { ...base, humanCourseId: 'MEC31-3_A3_2Q2627', courseLabelText: 'Math' },
    );
    assert.ok(out.includes('92'));
    assert.ok(out.includes('Passing note'));
    assert.ok(out.includes('(MEC31-3_A3_2Q2627)'));
  });

  test('duplicate kinds and unknown widgets render generically; title widgets are skipped', () => {
    const out = renderDashboard(
      {
        dashboardTitle: 'Student Dashboard',
        dashboardId: 'd',
        placementId: '_323_1',
        sections: [
          section('title', 'BannerZZZ', [{ student_name: 'Ada' }]),
          section('late', 'Late One', [{ title: 'HW1', due_date: '2026-01-01', possible: 10 }]),
          section('late', 'Late Two', [{ title: 'HW2', due_date: '2026-01-02', possible: 10 }]),
          section('unknown', 'Custom Widget', [{ foo: 'bar' }]),
        ],
      },
      base,
    );
    assert.ok(!out.includes('BannerZZZ'));
    assert.ok(out.includes('## Late assignments (1)'));
    assert.ok(out.includes('## Late Two (1)'), 'second late section is not silently dropped');
    assert.ok(out.includes('## Custom Widget (1)'));
  });
});

describe('shared extract/host helpers', () => {
  test('stripHtml strips tags, decodes entities and flattens whitespace', () => {
    assert.equal(stripHtml('<a href="/x">Ada</a> &amp; <b>Bob</b>'), 'Ada & Bob');
    assert.equal(stripHtml(null), '');
    assert.equal(stripHtml(42), '42');
  });

  test('numberOrUndefined only accepts real numbers and numeric strings', () => {
    assert.equal(numberOrUndefined(12.5), 12.5);
    assert.equal(numberOrUndefined('12.5'), 12.5);
    assert.equal(numberOrUndefined(true), undefined);
    assert.equal(numberOrUndefined(''), undefined);
    assert.equal(numberOrUndefined(null), undefined);
  });

  test('findForm skips unrecognised forms and returns the recognised one', () => {
    const html =
      '<form action="/search"><input name="q" value="x"></form>' +
      '<form method="POST" action="/handoff"><input type="hidden" name="SAMLResponse" value="abc&#43;def"></form>';
    const form = findForm(html, 'https://bb.example.edu', (f) => f.fields.has('SAMLResponse'));
    assert.equal(form?.action, 'https://bb.example.edu/handoff');
    assert.equal(form?.method, 'POST');
    assert.equal(form?.fields.get('SAMLResponse'), 'abc+def');
  });

  test('isBlackboardHost requires a *.blackboard.com subdomain', () => {
    assert.equal(isBlackboardHost('api.cloudbb.blackboard.com'), true);
    assert.equal(isBlackboardHost('blackboard.com'), false);
    assert.equal(isBlackboardHost('evilblackboard.com'), false);
    assert.equal(isBlackboardHost('bb.example.edu'), false);
  });
});
