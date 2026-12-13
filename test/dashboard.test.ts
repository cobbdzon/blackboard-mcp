import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { signOAuth1, percentEncodeOAuth } from '../dist/dashboard/oauth1.js';
import {
  parseDashboardLaunchForm,
  parseServerInfo,
  resolveQueryStringParams,
  classifySection,
} from '../dist/dashboard/client.js';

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
  });
});
