import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AccountDataError, parseAccountProfile, parseAccountModels, parsePricing,
  buildAccountSnapshot, discoverAccount,
} from './account-models.mjs';
import { SiteError } from './site-client.mjs';

// Synthetic fixtures only; injected clients never access a website.
const OBSERVED_AT = '2026-12-10T00:00:00.000Z';
const NOW = Date.parse(OBSERVED_AT);
const secrets = ['fixture-access-A', 'fixture-cookie-A', 'sk-fixture-api-A'];
const account = (overrides = {}) => ({
  accountId: 'A', site: 'org', userId: 101,
  siteAuth: { accessToken: secrets[0], cookie: secrets[1] },
  modelApiKey: secrets[2], ...overrides,
});
const profileEnvelope = (overrides = {}) => ({
  success: true, data: { id: 101, username: 'user-A', group: 'core', quota: 4180600, used_quota: 38569400, ...overrides },
});
const modelsEnvelope = (models = ['X', 'Y']) => ({ success: true, data: models });
const pricingEnvelope = (rows = [
  { model_name: 'X', enable_groups: ['core'], supported_endpoint_types: ['openai'] },
  { model_name: 'Y', enable_groups: ['core', 'pro'], supported_endpoint_types: ['gemini', 'openai'] },
  { model_name: 'Z', enable_groups: ['pro'], supported_endpoint_types: ['anthropic'] },
]) => ({ success: true, data: rows });
const parsedProfile = (changes = {}, expectedId = 101) => parseAccountProfile(profileEnvelope(changes), expectedId);
const dataError = code => error => {
  assert.ok(error instanceof AccountDataError);
  assert.equal(error.code, code);
  return true;
};
function clean(value) {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) assert.equal(serialized.includes(secret), false, `credential leaked: ${secret}`);
}
function snapshot(changes = {}) {
  return buildAccountSnapshot({
    account: account(), profile: parsedProfile(), modelIds: ['X', 'Y'],
    pricing: parsePricing(pricingEnvelope()), observedAt: OBSERVED_AT, ...changes,
  });
}
function siteFailure(code) {
  // The code is part of the contract; preserve it even if the constructor evolves.
  const error = new SiteError(code);
  error.code = code;
  return error;
}

test('profile validates account identity, retains raw quotas and excludes credential fields', () => {
  const input = profileEnvelope({ access_token: secrets[0], cookie: secrets[1], password: 'fixture-password' });
  const result = parseAccountProfile(input, '101');
  assert.equal(String(result.userId), '101');
  assert.equal(result.username, 'user-A');
  assert.equal(result.group, 'core');
  assert.equal(result.quota, 4180600);
  assert.equal(result.usedQuota, 38569400);
  assert.deepEqual(Object.keys(result).sort(), ['group', 'quota', 'usedQuota', 'userId', 'username']);
  clean(result);
  assert.equal(JSON.stringify(result).includes('fixture-password'), false);
});

test('missing group remains null rather than guessing default or core', () => {
  const payload = profileEnvelope();
  delete payload.data.group;
  const profile = parseAccountProfile(payload, 101);
  assert.equal(profile.group, null);
  const result = snapshot({ profile });
  assert.equal(result.group, null);
  assert.ok(result.models.every(model => model.groupListed === null));
});

test('identity mismatch and invalid profile payloads are not model successes', () => {
  assert.throws(() => parseAccountProfile(profileEnvelope({ id: 202 }), 101), dataError('IDENTITY_MISMATCH'));
  for (const payload of [null, {}, { success: false, data: {} }, { success: true, data: null }]) {
    assert.throws(() => parseAccountProfile(payload, 101), dataError('INVALID_PROFILE'));
  }
});

test('account models use stable exact-ID deduplication', () => {
  assert.deepEqual(parseAccountModels(modelsEnvelope(['X', 'Y', 'X', 'x'])), ['X', 'Y', 'x']);
});

test('successful empty models remain a fresh empty capability set', () => {
  const modelIds = parseAccountModels(modelsEnvelope([]));
  assert.deepEqual(modelIds, []);
  const result = snapshot({ modelIds });
  assert.deepEqual(result.models, []);
  assert.equal(result.status, 'fresh');
  assert.equal(result.capabilityScope, 'account');
  assert.equal(result.keyPermissions, 'unknown');
});

test('malformed model envelopes and mixed entries throw instead of yielding a fallback', () => {
  const malformed = [
    null, {}, { success: false, data: ['X'] }, { success: 'true', data: ['X'] },
    { success: true }, { success: true, data: { X: {} } },
    { success: true, data: ['X', 7] }, { success: true, data: ['X', null] },
    { success: true, data: [{ id: 'X' }] },
  ];
  for (const payload of malformed) {
    assert.throws(() => parseAccountModels(payload), dataError('INVALID_MODEL_LIST'));
  }
});

test('pricing parses metadata without becoming an account model list', () => {
  assert.deepEqual(parsePricing(pricingEnvelope()), [
    { id: 'X', groups: ['core'], endpoints: ['openai'] },
    { id: 'Y', groups: ['core', 'pro'], endpoints: ['gemini', 'openai'] },
    { id: 'Z', groups: ['pro'], endpoints: ['anthropic'] },
  ]);
  assert.deepEqual(parsePricing(pricingEnvelope([{ model_name: 'no-metadata' }])), [
    { id: 'no-metadata', groups: null, endpoints: [] },
  ]);
  for (const payload of [{ success: false, data: [] }, { success: true, data: {} }]) {
    assert.throws(() => parsePricing(payload), dataError('INVALID_PRICING'));
  }
});

test('snapshot scope is account-only and pricing never expands the authoritative list', () => {
  const result = snapshot();
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.accountId, 'A');
  assert.equal(result.site, 'org');
  assert.equal(String(result.userId), '101');
  assert.equal(result.group, 'core');
  assert.equal(result.status, 'fresh');
  assert.equal(Date.parse(result.observedAt), NOW);
  assert.equal(result.capabilityScope, 'account');
  assert.equal(result.keyPermissions, 'unknown');
  assert.deepEqual(result.models.map(model => model.id), ['X', 'Y']);
  assert.deepEqual(result.models.map(model => model.source), ['account-api', 'account-api']);
  assert.deepEqual(result.models[0].endpointTypes, ['openai']);
  assert.deepEqual(result.models[0].enabledGroups, ['core']);
  assert.equal(result.models[0].groupListed, true);
  assert.equal(result.models.some(model => model.id === 'Z'), false);
  clean(result);
});

test('pricing group conflicts warn without deleting or adding account model IDs', () => {
  const result = snapshot({
    pricing: parsePricing(pricingEnvelope([
      { model_name: 'X', enable_groups: ['pro'], supported_endpoint_types: ['openai'] },
      { model_name: 'Z', enable_groups: ['core'], supported_endpoint_types: ['openai'] },
    ])),
  });
  assert.deepEqual(result.models.map(model => model.id), ['X', 'Y']);
  assert.equal(result.models[0].groupListed, false);
  assert.equal(result.models[1].groupListed, null);
  assert.ok(result.warnings.some(w => w.code === 'GROUP_METADATA_MISMATCH' && w.modelId === 'X'));
  assert.equal(result.models.some(model => model.id === 'Z'), false);
});

test('A={X,Y}, B={Z}, C={X}: capability membership stays isolated per account', () => {
  const definitions = [
    { id: 'A', userId: 101, site: 'org', group: 'core', ids: ['X', 'Y'] },
    { id: 'B', userId: 202, site: 'air', group: 'pro', ids: ['Z'] },
    { id: 'C', userId: 303, site: 'org', group: 'core', ids: ['X'] },
  ];
  const snapshots = definitions.map(d => snapshot({
    account: account({ accountId: d.id, userId: d.userId, site: d.site }),
    profile: parsedProfile({ id: d.userId, username: `user-${d.id}`, group: d.group }, d.userId),
    modelIds: d.ids,
  }));
  const candidates = model => snapshots.filter(s => s.models.some(m => m.id === model)).map(s => s.accountId);
  assert.deepEqual(candidates('X'), ['A', 'C']);
  assert.deepEqual(candidates('Y'), ['A']);
  assert.deepEqual(candidates('Z'), ['B']);
  assert.deepEqual(candidates('Q'), []);
  for (const s of snapshots) assert.equal(s.keyPermissions, 'unknown');
});

test('group changes do not reuse a global model set or change stable account identity', () => {
  const before = snapshot();
  const after = snapshot({ profile: parsedProfile({ group: 'pro' }), modelIds: ['Z'] });
  assert.equal(before.accountId, after.accountId);
  assert.equal(before.group, 'core');
  assert.equal(after.group, 'pro');
  assert.deepEqual(before.models.map(m => m.id), ['X', 'Y']);
  assert.deepEqual(after.models.map(m => m.id), ['Z']);
});

test('snapshots do not mutate their input lists or share output metadata with another account', () => {
  const modelIds = ['X'];
  const pricing = parsePricing(pricingEnvelope());
  const inputCopy = structuredClone({ modelIds, pricing });
  const first = snapshot({ modelIds, pricing });
  const second = snapshot({ modelIds, pricing });
  assert.deepEqual({ modelIds, pricing }, inputCopy);
  assert.notEqual(first.models, second.models);
  assert.notEqual(first.models[0], second.models[0]);
  first.models[0].endpointTypes.push('fixture-only');
  assert.equal(second.models[0].endpointTypes.includes('fixture-only'), false);
  assert.deepEqual(pricing, inputCopy.pricing);
});

test('invalid account or observation timestamp has a typed model-domain error', () => {
  assert.throws(() => snapshot({ account: account({ site: 'https://other.example' }) }), dataError('INVALID_ACCOUNT'));
  assert.throws(() => snapshot({ observedAt: 'not-a-date' }), dataError('INVALID_TIMESTAMP'));
});

test('discoverAccount validates profile first and forwards the external signal to every call', async () => {
  const controller = new AbortController();
  const auth = account();
  const calls = [];
  const client = {
    async getProfile(a, { signal } = {}) {
      assert.equal(a, auth); assert.equal(signal, controller.signal);
      calls.push('profile'); return profileEnvelope();
    },
    async getModels(a, { signal } = {}) {
      assert.equal(a, auth); assert.equal(signal, controller.signal);
      calls.push('models'); return modelsEnvelope();
    },
    async getPricing(site, { signal } = {}) {
      assert.equal(site, 'org'); assert.equal(signal, controller.signal);
      calls.push('pricing'); return pricingEnvelope();
    },
  };
  const result = await discoverAccount(auth, { client, signal: controller.signal, now: () => NOW });
  assert.deepEqual(calls, ['profile', 'models', 'pricing']);
  assert.deepEqual(result.models.map(m => m.id), ['X', 'Y']);
  assert.equal(Date.parse(result.observedAt), NOW);
  clean(result);
});

test('identity mismatch stops before any model or pricing query', async () => {
  const calls = [];
  const client = {
    async getProfile() { calls.push('profile'); return profileEnvelope({ id: 999 }); },
    async getModels() { calls.push('models'); return modelsEnvelope(); },
    async getPricing() { calls.push('pricing'); return pricingEnvelope(); },
  };
  await assert.rejects(() => discoverAccount(account(), { client }), dataError('IDENTITY_MISMATCH'));
  assert.deepEqual(calls, ['profile']);
});

test('profile and model failures propagate instead of becoming a successful empty result', async () => {
  for (const failedStage of ['profile', 'models']) {
    const failure = siteFailure('AUTH_REQUIRED');
    const calls = [];
    const client = {
      async getProfile() { calls.push('profile'); if (failedStage === 'profile') throw failure; return profileEnvelope(); },
      async getModels() { calls.push('models'); throw failure; },
      async getPricing() { calls.push('pricing'); return pricingEnvelope(); },
    };
    await assert.rejects(() => discoverAccount(account(), { client }), e => e === failure);
    assert.deepEqual(calls, failedStage === 'profile' ? ['profile'] : ['profile', 'models']);
  }
});

test('ordinary pricing failure preserves the account set with a sanitized warning', async () => {
  const client = {
    async getProfile() { return profileEnvelope(); },
    async getModels() { return modelsEnvelope(); },
    async getPricing() { throw new Error(secrets[0] + ' fixture-upstream-secret'); },
  };
  const result = await discoverAccount(account(), { client, now: () => NOW });
  assert.equal(result.status, 'fresh');
  assert.deepEqual(result.models.map(m => m.id), ['X', 'Y']);
  assert.ok(result.warnings.some(w => w.code === 'PRICING_UNAVAILABLE'));
  clean(result);
  assert.equal(JSON.stringify(result).includes('fixture-upstream-secret'), false);
});

test('malformed pricing is treated as unavailable rather than broadening model permissions', async () => {
  const client = {
    async getProfile() { return profileEnvelope(); },
    async getModels() { return modelsEnvelope(['X']); },
    async getPricing() { return { success: true, data: {} }; },
  };
  const result = await discoverAccount(account(), { client, now: () => NOW });
  assert.deepEqual(result.models.map(m => m.id), ['X']);
  assert.ok(result.warnings.some(w => w.code === 'PRICING_UNAVAILABLE'));
});

test('pricing ABORTED and TIMEOUT errors are never swallowed as metadata warnings', async () => {
  for (const code of ['ABORTED', 'TIMEOUT']) {
    const error = siteFailure(code);
    const client = {
      async getProfile() { return profileEnvelope(); },
      async getModels() { return modelsEnvelope(); },
      async getPricing() { throw error; },
    };
    await assert.rejects(() => discoverAccount(account(), { client }), e => e === error || e.code === code);
  }
});

test('already-aborted discovery performs no profile or model work', async () => {
  const controller = new AbortController();
  controller.abort();
  const calls = [];
  const client = {
    async getProfile() { calls.push('profile'); return profileEnvelope(); },
    async getModels() { calls.push('models'); return modelsEnvelope(); },
    async getPricing() { calls.push('pricing'); return pricingEnvelope(); },
  };
  await assert.rejects(() => discoverAccount(account(), { client, signal: controller.signal }),
    e => e.code === 'ABORTED' || e.name === 'AbortError');
  assert.deepEqual(calls, []);
});

test('external abort after profile stops before models despite a stub returning success', async () => {
  const controller = new AbortController();
  const calls = [];
  const client = {
    async getProfile() { calls.push('profile'); controller.abort(); return profileEnvelope(); },
    async getModels() { calls.push('models'); return modelsEnvelope(); },
    async getPricing() { calls.push('pricing'); return pricingEnvelope(); },
  };
  await assert.rejects(() => discoverAccount(account(), { client, signal: controller.signal }),
    e => e.code === 'ABORTED' || e.name === 'AbortError');
  assert.deepEqual(calls, ['profile']);
});

test('external abort during pricing cannot be converted into a fresh snapshot', async () => {
  const controller = new AbortController();
  const client = {
    async getProfile() { return profileEnvelope(); },
    async getModels() { return modelsEnvelope(); },
    async getPricing() { controller.abort(); return pricingEnvelope(); },
  };
  await assert.rejects(() => discoverAccount(account(), { client, signal: controller.signal }),
    e => e.code === 'ABORTED' || e.name === 'AbortError');
});

test('two consecutive discoveries observe account changes instead of a hidden global cache', async () => {
  let round = 0;
  const client = {
    async getProfile() { round++; return profileEnvelope({ group: round === 1 ? 'core' : 'pro' }); },
    async getModels() { return modelsEnvelope(round === 1 ? ['X', 'Y'] : ['Z']); },
    async getPricing() { return pricingEnvelope(); },
  };
  const before = await discoverAccount(account(), { client, now: () => NOW });
  const after = await discoverAccount(account(), { client, now: () => NOW + 1000 });
  assert.equal(before.group, 'core');
  assert.equal(after.group, 'pro');
  assert.deepEqual(before.models.map(m => m.id), ['X', 'Y']);
  assert.deepEqual(after.models.map(m => m.id), ['Z']);
  assert.equal(after.keyPermissions, 'unknown');
});
