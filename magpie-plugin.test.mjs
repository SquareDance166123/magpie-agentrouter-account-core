import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, { _internal } from './magpie-plugin.mjs';
import { SITES, SiteError } from './site-client.mjs';
import { encodeAuthRecord, normalizeCredentials } from './auth-record.mjs';

// All input and responses are synthetic. Transport injection is confined to _internal.
const KEY_A = 'sk-fixture-model-A';
const KEY_B = 'sk-fixture-model-B';
const TOKEN_A = 'fixture-site-token-A';
const TOKEN_B = 'fixture-site-token-B';
const COOKIE_C = 'session=fixture-site-cookie-C';
const MARKER = 'fixture-private-upstream-marker';
const authFor = (site, userId, modelApiKey, authMode, siteCredential) =>
  encodeAuthRecord(normalizeCredentials({ site, userId, modelApiKey, authMode, siteCredential }));
const AUTH_A = authFor('org', 101, KEY_A, 'token', TOKEN_A);
const AUTH_B = authFor('air', 202, KEY_B, 'token', TOKEN_B);
const AUTH_C = authFor('org', 303, 'sk-fixture-model-C', 'cookie', COOKIE_C);
const AUTH_CHECKIN = encodeAuthRecord(normalizeCredentials({
  site: 'org', userId: 101, modelApiKey: KEY_A, authMode: 'token', siteCredential: TOKEN_A,
  checkinUsername: 'fixture-login-user', checkinPassword: 'fixture-login-password',
}));
const PROVIDER = { models: { X: { name: 'Named X', contextWindow: 32000 }, Q: { name: 'Public only' } } };
const json = (payload, status = 200, headers = {}) => new Response(JSON.stringify(payload), {
  status, headers: { 'content-type': 'application/json', ...headers },
});
const defaultProfile = userId => ({ id: Number(userId), username: 'user-' + userId, group: 'core', quota: 1000, used_quota: 250 });
const defaultModels = userId => ({ '101': ['X', 'Y'], '202': ['Z'], '303': ['X'] })[userId] ?? [];
const urlOf = input => new URL(input instanceof Request ? input.url : input);
function fixture({ modelsFor = defaultModels, profileFor = defaultProfile, siteOverride, loginFor, upstream } = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = urlOf(input);
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    const call = { input, init, url, headers };
    calls.push(call);
    if (url.pathname === '/api/user/login') {
      if (loginFor) return loginFor(call);
      return json({ success: true, data: { id: 101, checked_in: true } });
    }
    if (url.pathname === '/api/user/self' || url.pathname === '/api/user/models') {
      const kind = url.pathname.endsWith('/self') ? 'profile' : 'models';
      const override = siteOverride ? await siteOverride(kind, call) : undefined;
      if (override !== undefined) return override;
      const userId = headers.get('New-Api-User');
      const data = kind === 'profile' ? profileFor(userId, call) : modelsFor(userId, call);
      return json({ success: true, data });
    }
    if (url.pathname.startsWith('/v1/')) {
      return upstream ? upstream(call) : new Response('fixture response', { status: 200 });
    }
    throw new Error('unexpected fixture request: ' + url.pathname);
  };
  return { plugin: _internal.createTestPlugin(fetchImpl), calls };
}
const hooksFor = (instance = plugin, options = {}) => instance.server({}, options);
const siteCalls = (calls, suffix) => calls.filter(call => call.url.pathname === '/api/user/' + suffix);
const upstreamCalls = calls => calls.filter(call => call.url.pathname.startsWith('/v1/'));
const requestFor = (site, model, extra = {}) => ({
  input: SITES[site] + '/v1/chat/completions',
  init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [] }), ...extra },
});
const invoke = (loader, request) => loader.fetch(request.input, request.init);
const hasCode = code => error => error?.code === code;
function assertClean(value) {
  const visible = value instanceof Error ? String(value) + String(value.stack) + JSON.stringify(value) : JSON.stringify(value);
  for (const secret of [KEY_A, KEY_B, TOKEN_A, TOKEN_B, COOKIE_C, MARKER, AUTH_CHECKIN.metadata.checkinUsername, AUTH_CHECKIN.metadata.checkinPassword]) {
    assert.equal(visible.includes(secret), false, 'private fixture value appeared in result');
  }
}

// Registration and host-facing auth.
test('default export and server expose required Magpie provider hooks including check-in', async () => {
  assert.equal(plugin.id, 'agentrouter-bridge');
  assert.equal(typeof plugin.server, 'function');
  assert.ok(Object.isFrozen(plugin));
  const hooks = await hooksFor();
  assert.deepEqual(Object.keys(hooks).sort(), ['auth', 'chat.headers', 'config', 'provider']);
  assert.equal(hooks.auth.provider, plugin.id);
  assert.equal(hooks.provider.id, plugin.id);
  for (const fn of [hooks.config, hooks.auth.loader, hooks.auth.usage, hooks.auth.checkin, hooks.provider.models, hooks['chat.headers']]) assert.equal(typeof fn, 'function');
  for (const deferred of ['refresh', 'action']) assert.equal(Object.hasOwn(hooks.auth, deferred), false);
});

test('config registers an empty provider directory and preserves existing provider settings', async () => {
  const hooks = await hooksFor();
  const cfg = {};
  await hooks.config(cfg);
  assert.deepEqual(cfg.provider[plugin.id], {
    name: 'AgentRouter', npm: '@ai-sdk/openai-compatible', api: SITES.org + '/v1', models: {},
  });
  const existing = { name: 'Fixture override', models: { Local: {} } };
  const configured = { provider: { [plugin.id]: existing, other: { name: 'Other' } } };
  await hooks.config(configured);
  assert.equal(configured.provider[plugin.id], existing);
  assert.equal(configured.provider.other.name, 'Other');
  for (const bad of [null, [], 1, { provider: [] }]) await assert.rejects(hooks.config(bad), /provider configuration is invalid/);
});

test('manual API auth prompts distinguish site credentials from the model API key and mask both', async () => {
  const hooks = await hooksFor();
  assert.equal(hooks.auth.methods.length, 2);
  const method = hooks.auth.methods[0];
  assert.equal(method.type, 'api');
  assert.equal(method.placeholder, 'Model API key');
  assert.equal(typeof method.authorize, 'function');
  const fields = Object.fromEntries(method.prompts.map(prompt => [prompt.key, prompt]));
  assert.deepEqual(Object.keys(fields), ['site', 'userId', 'siteAuthMode', 'siteCredential', 'modelApiKey']);
  assert.deepEqual(fields.site.options.map(item => item.value).sort(), ['air', 'org']);
  assert.deepEqual(fields.siteAuthMode.options.map(item => item.value).sort(), ['cookie', 'token']);
  assert.equal(fields.siteCredential.type, 'password');
  assert.equal(fields.modelApiKey.type, 'password');
  assert.equal(fields.modelApiKey.message, 'Model API key');
  assert.equal(fields.modelApiKey.placeholder, 'Used only for /v1 model requests');
});

test('opt-in check-in auth stores login credentials but performs no login during authorization', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const method = hooks.auth.methods[1];
  assert.equal(method.label, 'AgentRouter account with daily check-in');
  assert.deepEqual(method.prompts.map(prompt => prompt.key), ['site', 'userId', 'siteAuthMode', 'siteCredential', 'checkinUsername', 'checkinPassword', 'modelApiKey']);
  const result = await method.authorize({
    site: 'org', userId: 101, siteAuthMode: 'token', siteCredential: TOKEN_A, modelApiKey: KEY_A,
    checkinUsername: 'fixture-login-user', checkinPassword: 'fixture-login-password',
  });
  assert.equal(result.type, 'success');
  assert.equal(result.metadata.agentrouterBridge, 2);
  assert.equal(result.metadata.checkinUsername, 'fixture-login-user');
  assert.equal(result.metadata.checkinPassword, 'fixture-login-password');
  assert.equal(result.key, KEY_A);
  assert.equal(f.calls.length, 0);
});

test('accounts without explicit check-in credentials remain inactive and make no login request', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  assert.deepEqual(await hooks.auth.checkin(async () => AUTH_A, PROVIDER), {
    outcome: 'inactive', message: 'AgentRouter username/password check-in is not configured for this account.',
  });
  assert.equal(f.calls.length, 0);
});

test('check-in performs one fresh login and maps strict account-bound evidence', async () => {
  const f = fixture({ loginFor: () => json({ success: true, data: { id: 101, checked_in: true } }) });
  const hooks = await hooksFor(f.plugin);
  assert.deepEqual(await hooks.auth.checkin(async () => AUTH_CHECKIN, PROVIDER), { outcome: 'claimed' });
  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  assert.equal(call.url.pathname, '/api/user/login');
  assert.equal(call.url.origin, SITES.org);
  assert.equal(call.init.method, 'POST');
  const headers = new Headers(call.init.headers);
  assert.equal(headers.get('accept'), 'application/json');
  assert.equal(headers.get('content-type'), 'application/json');
  for (const name of ['authorization', 'cookie', 'new-api-user']) assert.equal(headers.has(name), false);
  assert.deepEqual(JSON.parse(call.init.body), { username: 'fixture-login-user', password: 'fixture-login-password' });
});

test('check-in distinguishes done, captcha, identity mismatch, and unconfirmed evidence', async () => {
  const cases = [
    [{ success: true, data: { id: 101, checked_in: false } }, 'done'],
    [{ success: true, data: { id: 101, require_2fa: true } }, 'captcha'],
    [{ success: true, data: { require_2fa: true } }, 'captcha'],
    [{ success: true, data: { id: 202, require_2fa: true, checked_in: true } }, 'failed'],
    [{ success: true, data: { id: 202, checked_in: true } }, 'failed'],
    [{ success: true, data: { id: 101, checked_in: 'true' } }, 'failed'],
  ];
  for (const [payload, outcome] of cases) {
    const f = fixture({ loginFor: () => json(payload) }); const hooks = await hooksFor(f.plugin);
    assert.equal((await hooks.auth.checkin(async () => AUTH_CHECKIN, PROVIDER)).outcome, outcome);
    assert.equal(f.calls.length, 1);
  }
});

test('check-in transport failures return fixed sanitized failures without a second request', async () => {
  const f = fixture({ loginFor: () => { throw new Error(MARKER + TOKEN_A); } });
  const hooks = await hooksFor(f.plugin);
  const result = await hooks.auth.checkin(async () => AUTH_CHECKIN, PROVIDER);
  assert.equal(result.outcome, 'failed');
  assertClean(result);
  assert.equal(f.calls.length, 1);
});

test('check-in HTTP failures are sanitized without expiring independent model or site credentials', async () => {
  const cases = [
    [401, 'AgentRouter check-in login needs current credentials; update the separate check-in login.'],
    [403, 'AgentRouter check-in was blocked by the site.'],
    [429, 'AgentRouter check-in was rate limited. Retry-After: 30 seconds.'],
    [503, 'AgentRouter check-in login did not complete.'],
  ];
  for (const [status, message] of cases) {
    const f = fixture({ loginFor: () => json({ success: false, message: MARKER + TOKEN_A }, status, { 'retry-after': '30' }) });
    const hooks = await hooksFor(f.plugin);
    const result = await hooks.auth.checkin(async () => AUTH_CHECKIN, PROVIDER);
    assert.deepEqual(result, { outcome: 'failed', message });
    assertClean(result);
    assert.equal(Object.hasOwn(result, 'signIn'), false);
    assert.equal(f.calls.length, 1);
    if (status === 401) {
      assert.equal((await hooks.auth.usage(async () => AUTH_CHECKIN, PROVIDER)).windows[0].balance, 1000);
      assert.deepEqual(Object.keys(await hooks.provider.models(PROVIDER, { auth: AUTH_CHECKIN })), ['X', 'Y']);
    }
  }
});

test('check-in limits retry hints to bounded numeric seconds', async () => {
  for (const header of ['0', '86400', '86401', '1e2', MARKER]) {
    const f = fixture({ loginFor: () => json({ success: false }, 429, { 'retry-after': header }) });
    const hooks = await hooksFor(f.plugin);
    const result = await hooks.auth.checkin(async () => AUTH_CHECKIN, PROVIDER);
    const hint = header === '0' || header === '86400' ? ' Retry-After: ' + header + ' seconds.' : '';
    assert.deepEqual(result, { outcome: 'failed', message: 'AgentRouter check-in was rate limited.' + hint });
    assertClean(result);
    assert.equal(f.calls.length, 1);
  }
});

test('check-in distinguishes typed cancellation, timeout, and HTML challenges', async () => {
  const cases = [
    [() => { throw new SiteError('ABORTED'); }, { outcome: 'failed', message: 'AgentRouter check-in was cancelled.' }],
    [() => { throw new SiteError('TIMEOUT'); }, { outcome: 'failed', message: 'AgentRouter check-in timed out.' }],
    [() => new Response('<html>' + MARKER + '</html>', { headers: { 'content-type': 'text/html' } }),
      { outcome: 'captcha', message: 'Complete AgentRouter site verification before retrying check-in.' }],
  ];
  for (const [loginFor, expected] of cases) {
    const f = fixture({ loginFor }); const hooks = await hooksFor(f.plugin);
    const result = await hooks.auth.checkin(async () => AUTH_CHECKIN, PROVIDER);
    assert.deepEqual(result, expected);
    assertClean(result);
    assert.equal(f.calls.length, 1);
  }
});

test('host select-answer metadata merges cleanly and old authMode records still load account models', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const method = hooks.auth.methods[0];
  const inputs = { site: 'org', userId: 101, siteAuthMode: 'token', siteCredential: TOKEN_A, modelApiKey: KEY_A };
  const result = await method.authorize(inputs);
  assert.equal(result.type, 'success');
  const plainAnswers = Object.fromEntries(method.prompts
    .filter(prompt => prompt.type === 'select')
    .map(prompt => [prompt.key, inputs[prompt.key]]));
  assert.deepEqual(plainAnswers, { site: 'org', siteAuthMode: 'token' });
  const legacyHostRecord = {
    type: 'api', key: result.key,
    metadata: { ...plainAnswers, ...result.metadata, authMode: inputs.siteAuthMode },
  };
  const legacyLoader = await hooks.auth.loader(async () => legacyHostRecord, PROVIDER);
  assert.equal(legacyLoader.baseURL, SITES.org + '/v1');
  assert.equal(legacyLoader.apiKey, KEY_A);
  assert.equal((await invoke(legacyLoader, requestFor('org', 'X'))).status, 200);
  const hostRecord = { type: 'api', key: result.key, metadata: { ...plainAnswers, ...result.metadata } };
  assert.deepEqual(hostRecord.metadata, result.metadata);
  const loader = await hooks.auth.loader(async () => hostRecord, PROVIDER);
  assert.equal(loader.baseURL, SITES.org + '/v1');
  assert.equal(loader.apiKey, KEY_A);
  assert.equal(siteCalls(f.calls, 'self').length, 2);
  assert.equal(siteCalls(f.calls, 'models').length, 2);
  assert.equal((await invoke(loader, requestFor('org', 'X'))).status, 200);
  assert.equal(upstreamCalls(f.calls).length, 2);
});

test('authorize stores the model API key separately from site token and performs no fetch', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const result = await hooks.auth.methods[0].authorize({ modelApiKey: KEY_A, site: 'org', userId: '101', authMode: 'token', siteCredential: TOKEN_A });
  assert.deepEqual(result, { type: 'success', key: AUTH_A.key, metadata: AUTH_A.metadata });
  assert.equal(Object.hasOwn(result.metadata, 'siteCookie'), false);
  assert.equal(f.calls.length, 0);
});

test('authorize supports cookie credentials and fallback modelApiKey input without mixing modes', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const result = await hooks.auth.methods[0].authorize({ modelApiKey: 'sk-fixture-model-C', site: 'org', userId: 303, authMode: 'cookie', siteCredential: COOKIE_C });
  assert.deepEqual(result, { type: 'success', key: AUTH_C.key, metadata: AUTH_C.metadata });
  assert.equal(Object.hasOwn(result.metadata, 'accessToken'), false);
  assert.equal(f.calls.length, 0);
});

test('invalid authorize inputs produce a fixed failure and never invoke accessors', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  let accessed = 0;
  const withGetter = { site: 'org', userId: '101', authMode: 'token', siteCredential: TOKEN_A };
  Object.defineProperty(withGetter, 'key', { get() { accessed++; throw new Error(MARKER); } });
  for (const inputs of [null, {}, withGetter, { key: KEY_A, site: 'https://fixture.invalid', userId: 101, authMode: 'token', siteCredential: TOKEN_A }]) {
    const result = await hooks.auth.methods[0].authorize(inputs);
    assert.deepEqual(result, { type: 'failed', error: 'Enter a model API key, site, user ID, and site credential.' });
    assertClean(result);
  }
  assert.equal(accessed, 0);
  assert.equal(f.calls.length, 0);
});

test('chat.headers is a no-op and server options never replace the internal test transport', async () => {
  const f = fixture(); let optionCalls = 0;
  const hooks = await hooksFor(f.plugin, { fetchImpl() { optionCalls++; throw new Error('not a transport'); } });
  const output = { headers: { Authorization: 'Bearer model-key', 'x-host': 'kept' } };
  const before = structuredClone(output);
  await hooks['chat.headers']({ model: 'X' }, output);
  assert.deepEqual(output, before);
  await hooks.provider.models(PROVIDER, { auth: AUTH_A });
  assert.equal(optionCalls, 0);
  assert.equal(f.calls.length, 2);
});

test('invalid auth records stop provider, loader, and usage before transport calls', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  for (const auth of [null, {}, { ...AUTH_A, metadata: { ...AUTH_A.metadata, site: 'https://fixture.invalid' } }]) {
    await assert.rejects(hooks.provider.models(PROVIDER, { auth }), hasCode('INVALID_AUTH_RECORD'));
    await assert.rejects(hooks.auth.loader(async () => auth, PROVIDER), hasCode('INVALID_AUTH_RECORD'));
    await assert.rejects(hooks.auth.usage(async () => auth, PROVIDER), hasCode('INVALID_AUTH_RECORD'));
  }
  assert.equal(f.calls.length, 0);
});

// Per-account discovery is authoritative, not the provider's combined catalog.
test('A={X,Y}, B={Z}, C={X} model sets stay isolated during concurrent discovery', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const [a, b, c] = await Promise.all([AUTH_A, AUTH_B, AUTH_C].map(auth => hooks.provider.models(PROVIDER, { auth })));
  assert.deepEqual(Object.keys(a), ['X', 'Y']);
  assert.deepEqual(Object.keys(b), ['Z']);
  assert.deepEqual(Object.keys(c), ['X']);
  assert.equal(a.X.name, 'Named X');
  assert.equal(a.X.contextWindow, 32000);
  assert.equal(a.Y.name, 'Y');
  assert.equal(a.X.api.url, SITES.org + '/v1');
  assert.equal(b.Z.api.url, SITES.air + '/v1');
  assert.equal(a.X.api.npm, '@ai-sdk/openai-compatible');
  assert.equal(a.X.api.id, 'X');
  for (const models of [a, b, c]) {
    assert.equal(Object.hasOwn(models, 'Q'), false);
    assert.equal(Object.hasOwn(models, Symbol.for('magpie.fellBack')), false);
    assertClean(models);
  }
  assert.equal(siteCalls(f.calls, 'models').length, 3);
});

test('profile and model discovery requests use raw site tokens and never model API keys', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  await hooks.provider.models(PROVIDER, { auth: AUTH_A });
  await hooks.provider.models(PROVIDER, { auth: AUTH_B });
  assert.equal(f.calls.length, 4);
  for (const call of f.calls) {
    const isA = call.url.origin === SITES.org;
    assert.equal(call.url.origin, isA ? SITES.org : SITES.air);
    assert.equal(call.headers.get('Authorization'), isA ? TOKEN_A : TOKEN_B);
    assert.equal(call.headers.get('New-Api-User'), isA ? '101' : '202');
    assert.equal(call.headers.has('Cookie'), false);
    assert.equal(call.init.redirect, 'error');
    assert.ok(['/api/user/self', '/api/user/models'].includes(call.url.pathname));
  }
});

test('cookie site authentication sends no Authorization or model key', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  assert.deepEqual(Object.keys(await hooks.provider.models(PROVIDER, { auth: AUTH_C })), ['X']);
  assert.equal(f.calls.length, 2);
  for (const call of f.calls) {
    assert.equal(call.url.origin, SITES.org);
    assert.equal(call.headers.get('Cookie'), COOKIE_C);
    assert.equal(call.headers.get('New-Api-User'), '303');
    assert.equal(call.headers.has('Authorization'), false);
  }
});

test('successfully empty models remain empty with no all-provider fallback marker', async () => {
  const f = fixture({ modelsFor: () => [] }); const hooks = await hooksFor(f.plugin);
  const models = await hooks.provider.models(PROVIDER, { auth: AUTH_A });
  assert.deepEqual(models, {});
  assert.deepEqual(Reflect.ownKeys(models), []);
  const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  const response = await invoke(loader, requestFor('org', 'X'));
  assert.equal(response.status, 403);
  assert.equal(upstreamCalls(f.calls).length, 0);
});

test('model API HTTP failures propagate with fixed code and Retry-After rather than full models', async () => {
  const f = fixture({ siteOverride: kind => kind === 'models' ? json({ message: MARKER }, 429, { 'retry-after': '37' }) : undefined });
  const hooks = await hooksFor(f.plugin);
  await assert.rejects(hooks.provider.models(PROVIDER, { auth: AUTH_A }), error => {
    assert.ok(error instanceof SiteError);
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterSeconds, 37);
    assertClean(error);
    return true;
  });
  await assert.rejects(hooks.auth.loader(async () => AUTH_A, PROVIDER), hasCode('RATE_LIMITED'));
  assert.equal(siteCalls(f.calls, 'models').length, 2);
  assert.equal(upstreamCalls(f.calls).length, 0);
});

test('malformed or API-failed model lists never become an empty or complete catalog', async () => {
  for (const payload of [{ success: false, data: ['X'] }, { success: true, data: {} }, { success: true, data: ['X', 1] }]) {
    const f = fixture({ siteOverride: kind => kind === 'models' ? json(payload) : undefined });
    const hooks = await hooksFor(f.plugin);
    await assert.rejects(hooks.provider.models(PROVIDER, { auth: AUTH_A }));
    assert.equal(upstreamCalls(f.calls).length, 0);
  }
});

test('model IDs with control characters or excessive length fail discovery', async () => {
  for (const id of ['X\nY', 'x'.repeat(1025)]) {
    const f = fixture({ modelsFor: () => [id] }); const hooks = await hooksFor(f.plugin);
    await assert.rejects(hooks.provider.models(PROVIDER, { auth: AUTH_A }), hasCode('INVALID_MODEL_LIST'));
  }
});

test('identity mismatch prevents model discovery and all model requests', async () => {
  const f = fixture({ profileFor: () => defaultProfile(999) }); const hooks = await hooksFor(f.plugin);
  await assert.rejects(hooks.provider.models(PROVIDER, { auth: AUTH_A }), hasCode('IDENTITY_MISMATCH'));
  assert.equal(siteCalls(f.calls, 'self').length, 1);
  assert.equal(siteCalls(f.calls, 'models').length, 0);
  assert.equal(upstreamCalls(f.calls).length, 0);
});

test('site 401 marks sign-in expired without fetching a different site or leaking response content', async () => {
  const f = fixture({ siteOverride: () => json({ message: MARKER }, 401) }); const hooks = await hooksFor(f.plugin);
  for (const action of [
    () => hooks.provider.models(PROVIDER, { auth: AUTH_A }),
    () => hooks.auth.loader(async () => AUTH_A, PROVIDER),
    () => hooks.auth.usage(async () => AUTH_A, PROVIDER),
  ]) await assert.rejects(action(), error => { assert.equal(error.signIn, 'expired'); assertClean(error); return true; });
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every(call => call.url.origin === SITES.org && call.url.pathname === '/api/user/self'));
});

test('repeated model discovery observes changed capabilities without a module-global cache', async () => {
  let ids = ['X']; const f = fixture({ modelsFor: () => ids }); const hooks = await hooksFor(f.plugin);
  assert.deepEqual(Object.keys(await hooks.provider.models(PROVIDER, { auth: AUTH_A })), ['X']);
  ids = ['Y'];
  assert.deepEqual(Object.keys(await hooks.provider.models(PROVIDER, { auth: AUTH_A })), ['Y']);
  assert.equal(siteCalls(f.calls, 'models').length, 2);
});

// Each loader binds one account; only the host chooses other accounts.
test('loader resolves one auth record and exposes only that site base URL and model key', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin); let reads = 0;
  const loader = await hooks.auth.loader(async () => { reads++; return AUTH_B; }, PROVIDER);
  assert.equal(reads, 1);
  assert.equal(loader.baseURL, SITES.air + '/v1');
  assert.equal(loader.apiKey, KEY_B);
  assert.equal(typeof loader.fetch, 'function');
  assert.equal(Object.hasOwn(loader, 'headers'), false);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.headers.get('Authorization') === TOKEN_B));
});

test('loader A cannot use B models and loader B cannot use A models', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const [a, b] = await Promise.all([hooks.auth.loader(async () => AUTH_A, PROVIDER), hooks.auth.loader(async () => AUTH_B, PROVIDER)]);
  assert.equal((await invoke(a, requestFor('org', 'Z'))).status, 403);
  assert.equal((await invoke(b, requestFor('air', 'X'))).status, 403);
  assert.equal(upstreamCalls(f.calls).length, 0);
  assert.equal((await invoke(b, requestFor('air', 'Z'))).status, 200);
  assert.equal(upstreamCalls(f.calls).length, 1);
});

test('unknown model gets a sanitized local 403 without any upstream attempt', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  const response = await invoke(loader, requestFor('org', 'not-in-account'));
  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.error.code, 'model_not_found');
  assertClean(body);
  assert.equal(f.calls.length, 2);
});

test('missing, malformed, and nonstring model fields produce local 400 responses', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  for (const body of [undefined, '', '{not-json', '{}', '[]', '{"model":null}', '{"model":7}', '{"model":" "}']) {
    const response = await loader.fetch(SITES.org + '/v1/chat/completions', { method: 'POST', body });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, 'invalid_request');
  }
  assert.equal(upstreamCalls(f.calls).length, 0);
});

test('cross-site, foreign-origin, credentialed-URL, and non-v1 targets fail before forwarding', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  for (const target of [SITES.air + '/v1/chat/completions', 'https://fixture.invalid/v1/chat/completions',
    SITES.org + '/api/user/self', SITES.org + '/v10/chat/completions', 'https://user:password@agentrouter.org/v1/chat/completions',
    'http://agentrouter.org/v1/chat/completions', SITES.org + ':444/v1/chat/completions']) {
    await assert.rejects(loader.fetch(target, requestFor('org', 'X').init), /request target is invalid/);
  }
  assert.equal(upstreamCalls(f.calls).length, 0);
});

test('allowed model requests preserve host body, model key headers, and original AbortSignal', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  const controller = new AbortController();
  const req = requestFor('org', 'X', { signal: controller.signal, headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + KEY_A, 'x-host': 'fixture' } });
  const before = structuredClone({ headers: req.init.headers, body: req.init.body });
  assert.equal((await invoke(loader, req)).status, 200);
  const [call] = upstreamCalls(f.calls);
  assert.equal(call.input, req.input);
  assert.equal(call.init, req.init);
  assert.equal(call.init.signal, controller.signal);
  assert.deepEqual({ headers: req.init.headers, body: req.init.body }, before);
  assert.equal(call.headers.get('Authorization'), 'Bearer ' + KEY_A);
  assert.equal(call.headers.has('Cookie'), false);
  assert.equal(call.headers.has('New-Api-User'), false);
  assert.equal(JSON.stringify(call.init).includes(TOKEN_A), false);
});

test('cookie-backed loader forwards model key only and keeps the site session out of model calls', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin);
  const loader = await hooks.auth.loader(async () => AUTH_C, PROVIDER);
  assert.equal(loader.apiKey, 'sk-fixture-model-C');
  await invoke(loader, requestFor('org', 'X', { headers: { Authorization: 'Bearer ' + loader.apiKey } }));
  const [call] = upstreamCalls(f.calls);
  assert.equal(call.headers.get('Authorization'), 'Bearer sk-fixture-model-C');
  assert.equal(call.headers.has('Cookie'), false);
  assert.equal(call.headers.has('New-Api-User'), false);
});

test('Request input is inspected by clone without consuming or replacing the original body', async () => {
  let seen;
  const f = fixture({ upstream: async call => { seen = call; return new Response(await call.input.text()); } });
  const hooks = await hooksFor(f.plugin); const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  const body = JSON.stringify({ model: 'X', messages: [{ role: 'user', content: 'fixture' }] });
  const request = new Request(SITES.org + '/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + KEY_A }, body });
  const result = await loader.fetch(request);
  assert.equal(seen.input, request);
  assert.equal(await result.text(), body);
  assert.equal(upstreamCalls(f.calls).length, 1);
});

test('standard binary and Blob JSON body representations retain their original body object', async () => {
  const f = fixture(); const hooks = await hooksFor(f.plugin); const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  const bytes = new TextEncoder().encode(JSON.stringify({ model: 'X' }));
  for (const body of [bytes, bytes.buffer, new DataView(bytes.buffer), new Blob([bytes])]) {
    const req = requestFor('org', 'X', { body });
    assert.equal((await invoke(loader, req)).status, 200);
    assert.equal(upstreamCalls(f.calls).at(-1).init.body, body);
  }
  assert.equal(upstreamCalls(f.calls).length, 4);
});

test('every upstream HTTP status is returned as the same Response without internal retry', async () => {
  for (const status of [200, 400, 401, 403, 429, 500, 503]) {
    const original = json({ error: { message: 'fixture body' } }, status, { 'retry-after': '19', 'x-fixture': 'kept' });
    const f = fixture({ upstream: () => original }); const hooks = await hooksFor(f.plugin);
    const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
    const response = await invoke(loader, requestFor('org', 'X'));
    assert.equal(response, original);
    assert.equal(response.status, status);
    assert.equal(response.headers.get('retry-after'), '19');
    assert.equal(response.headers.get('x-fixture'), 'kept');
    assert.equal(response.bodyUsed, false);
    assert.equal(upstreamCalls(f.calls).length, 1);
  }
});

test('SSE delivery preserves the Response and stream without reading ahead or replaying', async () => {
  let streamController;
  const stream = new ReadableStream({ start(controller) { streamController = controller; } });
  const original = new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  const f = fixture({ upstream: () => original }); const hooks = await hooksFor(f.plugin);
  const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  const response = await invoke(loader, requestFor('org', 'X'));
  assert.equal(response, original);
  assert.equal(response.body, stream);
  assert.equal(response.bodyUsed, false);
  streamController.enqueue(new TextEncoder().encode('data: first\n\n'));
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n');
  const streamError = new Error('fixture stream disconnected');
  streamController.error(streamError);
  await assert.rejects(reader.read(), error => error === streamError);
  reader.releaseLock();
  assert.equal(upstreamCalls(f.calls).length, 1);
});

test('consumer cancellation reaches the exact upstream body without a second attempt', async () => {
  let cancelReason;
  const stream = new ReadableStream({ cancel(reason) { cancelReason = reason; } });
  const original = new Response(stream);
  const f = fixture({ upstream: () => original }); const hooks = await hooksFor(f.plugin);
  const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  const response = await invoke(loader, requestFor('org', 'X'));
  await response.body.cancel('fixture-stop');
  assert.equal(cancelReason, 'fixture-stop');
  assert.equal(upstreamCalls(f.calls).length, 1);
});

test('upstream cancellation receives the same signal and escapes as AbortError without a retry', async () => {
  const controller = new AbortController(); let seenSignal;
  const f = fixture({ upstream: call => {
    seenSignal = call.init.signal;
    controller.abort('fixture-abort');
    const error = new Error(MARKER); error.name = 'AbortError'; throw error;
  } });
  const hooks = await hooksFor(f.plugin); const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  await assert.rejects(invoke(loader, requestFor('org', 'X', { signal: controller.signal })), error => {
    assert.equal(error.name, 'AbortError'); assertClean(error); return true;
  });
  assert.equal(seenSignal, controller.signal);
  assert.equal(upstreamCalls(f.calls).length, 1);
});

test('ordinary upstream exceptions are sanitized and do not trigger internal account fallback', async () => {
  const f = fixture({ upstream: () => { throw new Error(MARKER + TOKEN_A); } });
  const hooks = await hooksFor(f.plugin); const loader = await hooks.auth.loader(async () => AUTH_A, PROVIDER);
  await assert.rejects(invoke(loader, requestFor('org', 'X')), error => {
    assert.equal(error.message, 'The AgentRouter model request did not complete.');
    assertClean(error); return true;
  });
  assert.equal(upstreamCalls(f.calls).length, 1);
  assert.ok(f.calls.every(call => call.url.origin === SITES.org));
});

// Usage remains in upstream quota units. Unknown values stay unknown, not zero.
test('usage maps remaining quota to an isolated balance per account', async () => {
  const f = fixture({ profileFor: userId => userId === '101' ? defaultProfile(userId) : {
    id: Number(userId), username: 'user-B', group: 'pro', quota: 2000, used_quota: 600,
  } });
  const hooks = await hooksFor(f.plugin);
  const [a, b] = await Promise.all([hooks.auth.usage(async () => AUTH_A, PROVIDER), hooks.auth.usage(async () => AUTH_B, PROVIDER)]);
  assert.equal(a.user, 'user-101'); assert.equal(a.plan, 'core');
  assert.equal(b.user, 'user-B'); assert.equal(b.plan, 'pro');
  assert.deepEqual(a.windows[0], { name: 'Quota', balance: 1000 });
  assert.deepEqual(b.windows[0], { name: 'Quota', balance: 2000 });
  assertClean(a); assertClean(b);
  assert.equal(siteCalls(f.calls, 'models').length, 0);
});

test('unknown or unsafe remaining quota omits the balance window', async () => {
  for (const values of [
    { quota: null, used_quota: 250 }, { used_quota: 250 },
    { quota: 'unknown', used_quota: '0' }, { quota: -1, used_quota: 0 },
    { quota: 1.5, used_quota: 0 },
    { quota: '9007199254740993', used_quota: '2' }, { quota: 9007199254740992, used_quota: 2 },
  ]) {
    const f = fixture({ profileFor: userId => ({ id: Number(userId), ...values }) });
    const hooks = await hooksFor(f.plugin);
    const usage = await hooks.auth.usage(async () => AUTH_A, PROVIDER);
    assert.equal(Object.hasOwn(usage, 'windows'), false);
    assert.equal(Object.hasOwn(usage, 'used'), false);
  }
});

test('balance uses quota regardless of used quota and retains an explicit zero', async () => {
  for (const values of [
    { quota: 100, used_quota: 100, expectedBalance: 100 },
    { quota: 1000, used_quota: 250, expectedBalance: 1000 },
    { quota: 100, used_quota: 150, expectedBalance: 100 },
    { quota: 0, used_quota: 1, expectedBalance: 0 },
    { quota: 1000, used_quota: null, expectedBalance: 1000 },
    { quota: 1000, used_quota: 'unknown', expectedBalance: 1000 },
  ]) {
    const { expectedBalance, ...profile } = values;
    const f = fixture({ profileFor: userId => ({ id: Number(userId), ...profile }) });
    const hooks = await hooksFor(f.plugin);
    const usage = await hooks.auth.usage(async () => AUTH_A, PROVIDER);
    assert.deepEqual(usage.windows[0], { name: 'Quota', balance: expectedBalance });
    assert.equal(Object.hasOwn(usage.windows[0], 'amount'), false);
    assert.equal(Object.hasOwn(usage.windows[0], 'limit'), false);
    assert.equal(Object.hasOwn(usage.windows[0], 'used'), false);
  }
});

test('usage identity and HTTP failures are errors, not synthesized empty balances', async () => {
  const mismatch = fixture({ profileFor: () => defaultProfile(999) });
  const wrongHooks = await hooksFor(mismatch.plugin);
  await assert.rejects(wrongHooks.auth.usage(async () => AUTH_A, PROVIDER), hasCode('IDENTITY_MISMATCH'));
  const failed = fixture({ siteOverride: () => json({ message: MARKER }, 503) });
  const failedHooks = await hooksFor(failed.plugin);
  await assert.rejects(failedHooks.auth.usage(async () => AUTH_A, PROVIDER), hasCode('UPSTREAM_ERROR'));
});

test('test transport construction requires a function and is not exposed as a default plugin hook', () => {
  assert.throws(() => _internal.createTestPlugin(), /test fetch implementation is required/);
  assert.equal(Object.hasOwn(plugin, '_internal'), false);
  assert.equal(Object.hasOwn(plugin, 'fetchImpl'), false);
});
