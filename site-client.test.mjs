import test from 'node:test';
import assert from 'node:assert/strict';
import { SITES, SiteError, createSiteClient } from './site-client.mjs';

// All credentials and responses are synthetic. Every client receives a stub fetch.
const TOKEN = 'fixture-site-access-token';
const COOKIE = 'session=fixture-cookie-value';
const MODEL_KEY = 'sk-fixture-model-key';
const account = (overrides = {}) => ({
  accountId: 'acct-A', site: 'org', userId: 101,
  siteAuth: { accessToken: TOKEN }, modelApiKey: MODEL_KEY, ...overrides,
});
const json = (payload = { success: true, data: [] }, options = {}) =>
  new Response(JSON.stringify(payload), {
    ...options, headers: { 'content-type': 'application/json', ...options.headers },
  });
function recorder(responder = () => json()) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const isRequest = input instanceof Request;
    const call = {
      url: isRequest ? input.url : String(input),
      method: init.method ?? (isRequest ? input.method : 'GET'),
      redirect: init.redirect ?? (isRequest ? input.redirect : undefined),
      headers: new Headers(init.headers ?? (isRequest ? input.headers : {})),
      signal: init.signal ?? (isRequest ? input.signal : undefined),
      body: init.body, credentials: init.credentials,
    };
    calls.push(call);
    return responder(call, calls.length);
  };
  return { calls, fetchImpl };
}
async function siteError(action, code) {
  await assert.rejects(async () => action(), error => {
    assert.ok(error instanceof SiteError);
    assert.equal(error.code, code);
    const dump = error.message + JSON.stringify(error);
    for (const secret of [TOKEN, COOKIE, MODEL_KEY, 'fixture-upstream-secret']) {
      assert.equal(dump.includes(secret), false, `error leaked ${secret}`);
    }
    return true;
  });
}
function abortableNeverFetch(_input, { signal }) {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
function hangingBody(signal, started) {
  let listener;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"success":true,"data":['));
      listener = () => controller.error(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      if (signal.aborted) listener();
      else signal.addEventListener('abort', listener, { once: true });
      started?.();
    },
    cancel() { signal.removeEventListener('abort', listener); },
  });
  return new Response(stream, { headers: { 'content-type': 'application/json' } });
}

test('SITES is the frozen pair of official origins', () => {
  assert.deepEqual(SITES, { air: 'https://ps.air-outer.com', org: 'https://agentrouter.org' });
  assert.ok(Object.isFrozen(SITES));
});

test('profile and models use raw site token, normalized user ID, and no gateway credentials', async () => {
  const r = recorder();
  const client = createSiteClient({ fetchImpl: r.fetchImpl });
  const auth = account({ siteAuth: { accessToken: TOKEN, cookie: COOKIE } });
  await client.getProfile(auth);
  await client.getModels(auth);
  assert.deepEqual(r.calls.map(c => c.url), [
    'https://agentrouter.org/api/user/self',
    'https://agentrouter.org/api/user/models',
  ]);
  for (const call of r.calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.get('accept'), 'application/json');
    assert.equal(call.headers.get('authorization'), TOKEN);
    assert.equal(call.headers.get('new-api-user'), '101');
    assert.equal(call.headers.has('cookie'), false);
    assert.equal(call.headers.has('originator'), false);
    assert.equal(call.headers.get('user-agent')?.includes('codex') ?? false, false);
    assert.equal(JSON.stringify([...call.headers]).includes(MODEL_KEY), false);
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.url.includes('/v1/models'), false);
  }
});

test('cookie authentication stays with the selected site and is never mixed with a token', async () => {
  const r = recorder();
  const client = createSiteClient({ fetchImpl: r.fetchImpl });
  await client.getModels(account({ site: 'air', userId: '202', siteAuth: { cookie: COOKIE } }));
  await client.getModels(account({ accountId: 'acct-C', userId: 303 }));
  assert.equal(r.calls[0].url, 'https://ps.air-outer.com/api/user/models');
  assert.equal(r.calls[0].headers.get('cookie'), COOKIE);
  assert.equal(r.calls[0].headers.get('new-api-user'), '202');
  assert.equal(r.calls[0].headers.has('authorization'), false);
  assert.equal(r.calls[1].url, 'https://agentrouter.org/api/user/models');
  assert.equal(r.calls[1].headers.get('authorization'), TOKEN);
  assert.equal(r.calls[1].headers.has('cookie'), false);
  assert.equal(r.calls[1].headers.get('new-api-user'), '303');
});

test('pricing is anonymous on each explicit site', async () => {
  const r = recorder();
  const client = createSiteClient({ fetchImpl: r.fetchImpl });
  await client.getProfile(account());
  await client.getPricing('org');
  await client.getPricing('air');
  assert.deepEqual(r.calls.slice(1).map(c => c.url), [
    'https://agentrouter.org/api/pricing',
    'https://ps.air-outer.com/api/pricing',
  ]);
  for (const call of r.calls.slice(1)) {
    for (const name of ['authorization', 'cookie', 'new-api-user', 'originator']) {
      assert.equal(call.headers.has(name), false, `${name} leaked to pricing`);
    }
  }
});

test('fresh login for daily check-in uses only the selected site and separate login credentials', async () => {
  const r = recorder(() => json({ success: true, data: { id: 101, checked_in: true } }));
  const client = createSiteClient({ fetchImpl: r.fetchImpl });
  const login = { username: 'fixture-login-user', password: 'fixture-login-password' };
  await client.loginForCheckin(account({ checkinAuth: login }));
  await client.loginForCheckin(account({ site: 'air', userId: 202, siteAuth: { cookie: COOKIE }, checkinAuth: login }));
  assert.deepEqual(r.calls.map(call => call.url), [
    'https://agentrouter.org/api/user/login', 'https://ps.air-outer.com/api/user/login',
  ]);
  for (const call of r.calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.headers.get('accept'), 'application/json');
    assert.equal(call.headers.get('content-type'), 'application/json');
    assert.equal(call.headers.get('user-agent'), 'Mozilla/5.0');
    for (const name of ['authorization', 'cookie', 'new-api-user', 'originator']) assert.equal(call.headers.has(name), false);
    assert.deepEqual(JSON.parse(call.body), login);
    assert.equal(JSON.stringify([...call.headers]).includes(MODEL_KEY), false);
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test('daily login credentials never enter profile, model-list, or pricing requests', async () => {
  const username = 'fixture-checkin-login-user';
  const password = 'fixture-checkin-login-secret';
  const auth = account({ checkinAuth: { username, password } });
  const r = recorder(); const client = createSiteClient({ fetchImpl: r.fetchImpl });
  await client.getProfile(auth);
  await client.getModels(auth);
  await client.getPricing('org');
  assert.equal(r.calls.length, 3);
  for (const call of r.calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.body, undefined);
    const headers = JSON.stringify([...call.headers]);
    assert.equal(headers.includes(username), false);
    assert.equal(headers.includes(password), false);
  }
});

test('fresh-login check-in validates auth and sends no request without separate credentials', async () => {
  const r = recorder(); const client = createSiteClient({ fetchImpl: r.fetchImpl });
  await siteError(() => client.loginForCheckin(account()), 'INVALID_CONFIG');
  await siteError(() => client.loginForCheckin(account({ checkinAuth: { username: 'fixture-user', password: '' } })), 'INVALID_CONFIG');
  assert.equal(r.calls.length, 0);
});

test('model API key alone never triggers a site-auth request', async () => {
  const r = recorder();
  const client = createSiteClient({ fetchImpl: r.fetchImpl });
  const auth = account({ siteAuth: {} });
  await siteError(() => client.getProfile(auth), 'MISSING_SITE_AUTH');
  await siteError(() => client.getModels(auth), 'MISSING_SITE_AUTH');
  assert.equal(r.calls.length, 0);
});

test('invalid account/site/userId never reaches fetch', async () => {
  const cases = [
    account({ site: 'https://other.example' }),
    account({ site: 'unknown' }),
    account({ accountId: '' }),
    account({ userId: 0 }),
    account({ userId: -1 }),
    account({ userId: 1.5 }),
    account({ userId: Number.MAX_SAFE_INTEGER + 1 }),
    account({ userId: '101x' }),
    account({ userId: '1e2' }),
  ];
  for (const auth of cases) {
    const r = recorder();
    const client = createSiteClient({ fetchImpl: r.fetchImpl });
    await siteError(() => client.getProfile(auth), 'INVALID_CONFIG');
    assert.equal(r.calls.length, 0);
  }
});

test('control characters in credential headers are rejected before fetch', async () => {
  for (const siteAuth of [{ accessToken: 'a\r\nb' }, { cookie: 'session=a\nb' }]) {
    const r = recorder();
    const client = createSiteClient({ fetchImpl: r.fetchImpl });
    await siteError(() => client.getModels(account({ siteAuth })), 'INVALID_CONFIG');
    assert.equal(r.calls.length, 0);
  }
});

test('site client returns an envelope without interpreting data as model metadata', async () => {
  const payload = { success: true, data: ['X', 'Y'], message: 'ok' };
  const client = createSiteClient({ fetchImpl: async () => json(payload) });
  assert.deepEqual(await client.getModels(account()), payload);
});

test('HTTP errors have fixed codes and do not expose response content', async () => {
  const cases = [[401, 'AUTH_REQUIRED'], [403, 'FORBIDDEN'], [429, 'RATE_LIMITED'],
    [500, 'UPSTREAM_ERROR'], [503, 'UPSTREAM_ERROR'], [400, 'UPSTREAM_ERROR'], [404, 'UPSTREAM_ERROR']];
  for (const [status, code] of cases) {
    const r = recorder(() => json({ success: false, message: TOKEN + ' fixture-upstream-secret' }, { status }));
    const client = createSiteClient({ fetchImpl: r.fetchImpl });
    await siteError(() => client.getModels(account()), code);
    assert.equal(r.calls.length, 1, 'site client must not retry another origin');
  }
});

test('HTTP status takes precedence over an HTML challenge body', async () => {
  for (const [status, code] of [[401, 'AUTH_REQUIRED'], [403, 'FORBIDDEN'], [429, 'RATE_LIMITED'], [503, 'UPSTREAM_ERROR']]) {
    const client = createSiteClient({ fetchImpl: async () => new Response('<html>captcha</html>', {
      status, headers: { 'content-type': 'text/html' },
    }) });
    await siteError(() => client.getModels(account()), code);
  }
});

test('success:false, non-boolean success, invalid JSON and 200 HTML stay distinguishable', async () => {
  const cases = [
    [() => json({ success: false, message: 'not signed in' }), 'API_ERROR'],
    [() => json({ success: 'true', data: [] }), 'API_ERROR'],
    [() => new Response('{broken', { headers: { 'content-type': 'application/json' } }), 'INVALID_JSON'],
    [() => new Response('<!doctype html><html>captcha</html>', { headers: { 'content-type': 'text/html' } }), 'WAF_CHALLENGE'],
    [() => new Response('<html>slider</html>', { headers: { 'content-type': 'application/json' } }), 'WAF_CHALLENGE'],
  ];
  for (const [response, code] of cases) {
    const client = createSiteClient({ fetchImpl: async () => response() });
    await siteError(() => client.getModels(account()), code);
  }
});

test('observable redirects and unexpected response origin are blocked without a second request', async () => {
  const factories = [
    () => new Response(null, { status: 302, headers: { location: 'https://other.example/steal' } }),
    () => { const r = json(); Object.defineProperty(r, 'redirected', { value: true }); return r; },
    () => { const r = json(); Object.defineProperty(r, 'url', { value: 'https://other.example/api/user/models' }); return r; },
  ];
  for (const response of factories) {
    const r = recorder(response);
    const client = createSiteClient({ fetchImpl: r.fetchImpl });
    await siteError(() => client.getModels(account()), 'REDIRECT_BLOCKED');
    assert.equal(r.calls.length, 1);
  }
});

test('unclassified TypeError stays NETWORK_ERROR rather than guessing a redirect from its message', async () => {
  const client = createSiteClient({ fetchImpl: async () => { throw new TypeError('redirect ' + TOKEN); } });
  await siteError(() => client.getModels(account()), 'NETWORK_ERROR');
});

test('Retry-After accepts integer seconds and strict HTTP-date only', async () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const cases = [
    ['0', 0], ['30', 30], ['Thu, 01 Jan 2026 00:00:45 GMT', 45],
    ['-1', undefined], ['1.5', undefined], ['1e2', undefined],
    ['2026-01-01T00:00:45Z', undefined], ['garbage-secret', undefined],
  ];
  for (const [header, expected] of cases) {
    const client = createSiteClient({ now: () => now, fetchImpl: async () => json(
      { success: false }, { status: 429, headers: { 'retry-after': header } },
    ) });
    await assert.rejects(() => client.getModels(account()), error => {
      assert.equal(error.code, 'RATE_LIMITED');
      assert.equal(error.retryAfterSeconds, expected, `Retry-After ${header}`);
      assert.equal(error.message.includes(header), false);
      return true;
    });
  }
});

test('response limits count received UTF-8 bytes rather than characters or content-length', async () => {
  const body = JSON.stringify({ success: true, data: ['中'.repeat(40)] });
  const limit = body.length + 1;
  assert.ok(new TextEncoder().encode(body).byteLength > limit);
  const client = createSiteClient({ maxBytes: limit, fetchImpl: async () => new Response(body, {
    headers: { 'content-type': 'application/json', 'content-length': '1' },
  }) });
  await siteError(() => client.getModels(account()), 'RESPONSE_TOO_LARGE');
});

test('response byte limit also covers chunked streams', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ success: true, data: ['X'.repeat(200)] }));
  const client = createSiteClient({ maxBytes: 64, fetchImpl: async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 40));
      controller.enqueue(bytes.subarray(40));
      controller.close();
    },
  }), { headers: { 'content-type': 'application/json' } }) });
  await siteError(() => client.getModels(account()), 'RESPONSE_TOO_LARGE');
});

test('already aborted signal stops before a request', async () => {
  const controller = new AbortController();
  controller.abort();
  const r = recorder();
  const client = createSiteClient({ fetchImpl: r.fetchImpl });
  await siteError(() => client.getModels(account(), { signal: controller.signal }), 'ABORTED');
  assert.equal(r.calls.length, 0);
});

test('external cancellation propagates while waiting for response headers', async () => {
  const controller = new AbortController();
  const client = createSiteClient({ fetchImpl: abortableNeverFetch, timeoutMs: 1000 });
  const pending = client.getModels(account(), { signal: controller.signal });
  controller.abort();
  await siteError(() => pending, 'ABORTED');
});

test('timeout covers response headers', { timeout: 1000 }, async () => {
  const keepAlive = setTimeout(() => {}, 500);
  try {
    const client = createSiteClient({ fetchImpl: abortableNeverFetch, timeoutMs: 25 });
    await siteError(() => client.getModels(account()), 'TIMEOUT');
  } finally { clearTimeout(keepAlive); }
});

test('external cancellation propagates while reading an incomplete response body', async () => {
  const controller = new AbortController();
  let bodyStarted;
  const ready = new Promise(resolve => { bodyStarted = resolve; });
  const client = createSiteClient({ fetchImpl: async (_input, { signal }) => hangingBody(signal, bodyStarted) });
  const pending = client.getModels(account(), { signal: controller.signal });
  await ready;
  controller.abort();
  await siteError(() => pending, 'ABORTED');
});

test('timeout remains active throughout the response body', { timeout: 1000 }, async () => {
  const keepAlive = setTimeout(() => {}, 500);
  try {
    const client = createSiteClient({ timeoutMs: 25, fetchImpl: async (_input, { signal }) => hangingBody(signal) });
    await siteError(() => client.getModels(account()), 'TIMEOUT');
  } finally { clearTimeout(keepAlive); }
});
