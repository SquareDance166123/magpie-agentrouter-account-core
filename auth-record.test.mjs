import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthRecordError, normalizeCredentials, encodeAuthRecord, decodeAuthRecord } from './auth-record.mjs';

// Synthetic, in-memory fixtures only. No network, filesystem, login, or account access.
const KEY = 'sk-fixture-model-key';
const TOKEN = 'fixture-site-access-token';
const COOKIE = 'session=fixture-site-session';
const MARKER = 'fixture-sensitive-error-marker';
const CHECKIN_PASSWORD = 'fixture-login-password';
const input = (changes = {}) => ({
  site: 'org', userId: 101, modelApiKey: KEY,
  authMode: 'token', siteCredential: TOKEN, ...changes,
});
const account = (changes = {}) => ({
  accountId: 'agentrouter-bridge:org:101', site: 'org', userId: '101',
  modelApiKey: KEY, siteAuth: { accessToken: TOKEN }, ...changes,
});
const auth = (changes = {}) => ({
  type: 'api', key: KEY,
  metadata: {
    agentrouterBridge: 1, accountId: 'agentrouter-bridge:org:101',
    site: 'org', userId: '101', siteAuthMode: 'token', accessToken: TOKEN,
  }, ...changes,
});
const metaAuth = (changes = {}) => auth({ metadata: { ...auth().metadata, ...changes } });
const clone = value => structuredClone(value);
function freeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function typed(code) {
  return error => {
    assert.ok(error instanceof AuthRecordError);
    assert.equal(error.name, 'AuthRecordError');
    assert.equal(error.code, code);
    assert.equal(error.message, code === 'INVALID_CREDENTIALS'
      ? 'The AgentRouter credentials are invalid.'
      : 'The AgentRouter authentication record is invalid.');
    assert.equal(Object.hasOwn(error, 'cause'), false);
    assert.equal(Object.hasOwn(error, 'input'), false);
    const visible = String(error) + String(error.stack) + JSON.stringify(error);
    for (const secret of [KEY, TOKEN, COOKIE, MARKER]) assert.equal(visible.includes(secret), false);
    return true;
  };
}
const invalidInput = value => assert.throws(() => normalizeCredentials(value), typed('INVALID_CREDENTIALS'));
const invalidAccount = value => assert.throws(() => encodeAuthRecord(value), typed('INVALID_AUTH_RECORD'));
const invalidAuth = value => assert.throws(() => decodeAuthRecord(value), typed('INVALID_AUTH_RECORD'));

// Normalization is tested independently of the host-record codec.
test('normalizes raw token credentials to the exact canonical account shape', () => {
  assert.deepEqual(normalizeCredentials(input()), account());
  assert.equal(Object.hasOwn(normalizeCredentials(input()), 'label'), false);
});

test('normalizes cookie credentials without inventing an access token', () => {
  assert.deepEqual(normalizeCredentials(input({ site: 'air', authMode: 'cookie', siteCredential: COOKIE })), {
    accountId: 'agentrouter-bridge:air:101', site: 'air', userId: '101',
    modelApiKey: KEY, siteAuth: { cookie: COOKIE },
  });
});

test('keeps positive integer user IDs canonical without rounding long strings', () => {
  for (const id of [1, Number.MAX_SAFE_INTEGER, '1', '9007199254740993', '123456789012345678901234567890']) {
    const result = normalizeCredentials(input({ userId: id }));
    assert.equal(result.userId, String(id));
    assert.equal(result.accountId, 'agentrouter-bridge:org:' + String(id));
  }
});

test('invalid user IDs include zero, leading zeros, fractions, unsafe numbers, and coercible values', () => {
  for (const userId of [undefined, null, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1,
    '', '0', '001', '-1', '+1', '1e2', '1.0', '1 2', '１２', true, 1n, {}, new Number(1)]) {
    invalidInput(input({ userId }));
  }
});

test('trims surrounding spaces in supported strings and omits an empty optional label', () => {
  assert.deepEqual(normalizeCredentials(input({
    site: ' org ', userId: ' 101 ', modelApiKey: ' ' + KEY + ' ',
    authMode: ' token ', siteCredential: ' ' + TOKEN + ' ', label: ' Account A ',
  })), account({ label: 'Account A' }));
  assert.equal(Object.hasOwn(normalizeCredentials(input({ label: '   ' })), 'label'), false);
});

test('site and authentication mode are exact enum values rather than URL overrides', () => {
  for (const site of ['', 'ORG', 'other', 'https://agentrouter.org', 'https://fixture.invalid', null, 1]) invalidInput(input({ site }));
  for (const authMode of ['', 'TOKEN', 'bearer', 'oauth', 'api', null, 1]) invalidInput(input({ authMode }));
});

test('missing required inputs and non-record roots have a fixed credentials error', () => {
  for (const key of ['site', 'userId', 'modelApiKey', 'authMode', 'siteCredential']) {
    const value = input(); delete value[key]; invalidInput(value);
  }
  for (const value of [undefined, null, [], '', 1, true, new Date(), () => input()]) invalidInput(value);
});

test('model API keys and selected site credentials must be nonempty strings', () => {
  for (const key of ['modelApiKey', 'siteCredential']) {
    for (const value of ['', ' ', undefined, null, 1, false, [], {}]) invalidInput(input({ [key]: value }));
  }
});

test('secret lengths accept one through 16384 characters and reject 16385', () => {
  for (const key of ['modelApiKey', 'siteCredential']) {
    for (const size of [1, 16384]) assert.ok(normalizeCredentials(input({ [key]: 'x'.repeat(size) })));
    invalidInput(input({ [key]: 'x'.repeat(16385) }));
  }
});

test('control characters are checked before trimming across every string input', () => {
  for (const control of ['\0', '\t', '\n', '\r', '\x1f', '\x7f', '\x80', '\x9f', '\u2028', '\u2029']) {
    for (const key of ['site', 'userId', 'modelApiKey', 'authMode', 'siteCredential', 'label']) {
      const value = input({ userId: '101', label: 'Account A' });
      value[key] = control + value[key] + control;
      invalidInput(value);
    }
  }
});

test('optional labels preserve the 80 character limit and reject nonstrings', () => {
  assert.equal(normalizeCredentials(input({ label: 'L'.repeat(80) })).label.length, 80);
  for (const label of ['L'.repeat(81), null, 1, false, [], {}]) invalidInput(input({ label }));
  assert.equal(Object.hasOwn(normalizeCredentials(input({ label: undefined })), 'label'), false);
});

test('credential inputs use a closed schema with no alternate host or browser fields', () => {
  for (const key of ['apiBase', 'baseURL', 'githubCookie', 'accessToken', 'cookie', 'metadata', 'accountId']) {
    invalidInput(input({ [key]: MARKER }));
  }
  invalidInput({ ...input(), [Symbol('extra')]: MARKER });
});

test('normalization accepts own data on null-prototype records but not inherited input', () => {
  assert.deepEqual(normalizeCredentials(Object.assign(Object.create(null), input())), account());
  invalidInput(Object.create(input()));
});

test('normalization does not invoke getters and sanitizes proxy failures', () => {
  let getterCalls = 0;
  const value = input();
  Object.defineProperty(value, 'modelApiKey', { get() { getterCalls++; throw new Error(MARKER); } });
  invalidInput(value);
  assert.equal(getterCalls, 0);
  invalidInput(new Proxy(input(), { getPrototypeOf() { throw new Error(MARKER); } }));
});

test('account IDs isolate sites and users without depending on labels or secrets', () => {
  const values = [input(), input({ site: 'air' }), input({ userId: 102 })].map(normalizeCredentials);
  assert.equal(new Set(values.map(value => value.accountId)).size, 3);
  assert.equal(normalizeCredentials(input({ label: 'Other', modelApiKey: 'another-key', siteCredential: 'another-token' })).accountId, account().accountId);
});

test('normalization leaves frozen input unchanged and returns fresh nested objects', () => {
  const source = freeze(input()); const before = clone(source);
  const first = normalizeCredentials(source); const second = normalizeCredentials(source);
  first.siteAuth.accessToken = 'changed';
  assert.deepEqual(source, before);
  assert.equal(second.siteAuth.accessToken, TOKEN);
});

// Encoding expectations are handwritten; a decode round trip alone is insufficient.
test('encodes token accounts as the exact bridge version-one host auth record', () => {
  assert.deepEqual(encodeAuthRecord(account({ label: 'Account A' })), metaAuth({ label: 'Account A' }));
  assert.equal(Object.hasOwn(encodeAuthRecord(account()).metadata, 'siteCookie'), false);
});

test('encodes cookie accounts under siteCookie and keeps model keys separate', () => {
  const source = account({ siteAuth: { cookie: COOKIE } });
  const result = encodeAuthRecord(source);
  assert.deepEqual(result, auth({ metadata: {
    agentrouterBridge: 1, accountId: source.accountId, site: 'org', userId: '101',
    siteAuthMode: 'cookie', siteCookie: COOKIE,
  } }));
  assert.equal(result.key, KEY);
  assert.equal(Object.hasOwn(result.metadata, 'accessToken'), false);
});

test('encodes version-two check-in credentials separately from site and model credentials', () => {
  const source = account({ checkinAuth: { username: ' fixture-login-user ', password: CHECKIN_PASSWORD } });
  const encoded = encodeAuthRecord(source);
  assert.deepEqual(encoded, auth({ metadata: {
    ...auth().metadata, agentrouterBridge: 2, checkinUsername: 'fixture-login-user', checkinPassword: CHECKIN_PASSWORD,
  } }));
  assert.deepEqual(decodeAuthRecord(encoded), account({
    checkinAuth: { username: 'fixture-login-user', password: CHECKIN_PASSWORD },
  }));
  assert.equal(encoded.key, KEY);
});

test('encoding rejects empty, partial, or extra check-in credential records', () => {
  for (const checkinAuth of [{}, { username: 'fixture-user' }, { password: CHECKIN_PASSWORD },
    { username: 'fixture-user', password: '' }, { username: '', password: CHECKIN_PASSWORD },
    { username: 'fixture-user', password: CHECKIN_PASSWORD, extra: MARKER }]) {
    invalidAccount(account({ checkinAuth }));
  }
});

test('encoding normalizes supported values and drops an empty alternate credential', () => {
  const source = account({ site: ' org ', userId: 101, modelApiKey: ' ' + KEY + ' ', siteAuth: { accessToken: ' ' + TOKEN + ' ', cookie: ' ' }, label: ' ' });
  assert.deepEqual(encodeAuthRecord(source), auth());
  assert.equal(Object.hasOwn(encodeAuthRecord(source).metadata, 'label'), false);
});

test('encoding validates identity rather than rebinding a supplied account ID', () => {
  for (const accountId of [undefined, null, '', 'agentrouter-bridge:air:101', 'agentrouter-bridge:org:102', ' agentrouter-bridge:org:101 ']) {
    invalidAccount(account({ accountId }));
  }
  invalidAccount(account({ site: 'air' }));
  invalidAccount(account({ userId: '102' }));
});

test('encoding requires exactly one valid nonempty site credential', () => {
  for (const siteAuth of [undefined, null, {}, [], { accessToken: '' }, { cookie: ' ' },
    { accessToken: TOKEN, cookie: COOKIE }, { accessToken: TOKEN, cookie: null },
    { accessToken: TOKEN, cookie: '\n' }, { accessToken: TOKEN, cookie: 'x'.repeat(16385) }]) {
    invalidAccount(account({ siteAuth }));
  }
  assert.deepEqual(encodeAuthRecord(account({ siteAuth: { accessToken: '', cookie: COOKIE } })).metadata.siteCookie, COOKIE);
});

test('encoding rejects unknown account and nested credential fields', () => {
  for (const key of ['apiBase', 'githubCookie', 'metadata', 'snapshot']) invalidAccount(account({ [key]: MARKER }));
  invalidAccount(account({ siteAuth: { accessToken: TOKEN, githubCookie: MARKER } }));
  invalidAccount(account({ siteAuth: { accessToken: TOKEN, apiBase: 'https://fixture.invalid' } }));
  invalidAccount({ ...account(), [Symbol('extra')]: MARKER });
});

test('encoding wraps invalid value types and boundary failures as auth-record errors', () => {
  for (const source of [undefined, null, [], new Date(), {}, account({ userId: '001' }),
    account({ modelApiKey: '' }), account({ modelApiKey: 'x'.repeat(16385) }), account({ label: 'L'.repeat(81) }),
    account({ siteAuth: { accessToken: TOKEN + '\r\n' } })]) invalidAccount(source);
});

test('encoding ignores no inherited fields and never invokes nested getters', () => {
  invalidAccount(Object.create(account()));
  invalidAccount(account({ siteAuth: Object.create({ accessToken: TOKEN }) }));
  let calls = 0;
  const siteAuth = {};
  Object.defineProperty(siteAuth, 'accessToken', { get() { calls++; return TOKEN; }, enumerable: true });
  invalidAccount(account({ siteAuth }));
  assert.equal(calls, 0);
  invalidAccount(new Proxy(account(), { ownKeys() { throw new Error(MARKER); } }));
});

test('encoding leaves frozen accounts intact and allocates a distinct metadata record', () => {
  const source = freeze(account()); const before = clone(source);
  const first = encodeAuthRecord(source); const second = encodeAuthRecord(source);
  first.metadata.accessToken = 'changed';
  assert.deepEqual(source, before);
  assert.equal(second.metadata.accessToken, TOKEN);
});

// Decoding starts from independently constructed host records.
test('decodes token records and drops host-owned root extras', () => {
  assert.deepEqual(decodeAuthRecord(auth({ expiresAt: 123, id: 'host-id', apiBase: 'https://fixture.invalid', githubCookie: MARKER })), account());
});

test('decodes a handwritten air-site cookie record to the exact account shape', () => {
  const record = auth({ metadata: {
    agentrouterBridge: 1, accountId: 'agentrouter-bridge:air:202', site: 'air', userId: '202',
    siteAuthMode: 'cookie', siteCookie: COOKIE, label: 'Air account',
  } });
  assert.deepEqual(decodeAuthRecord(record), account({
    accountId: 'agentrouter-bridge:air:202', site: 'air', userId: '202',
    siteAuth: { cookie: COOKIE }, label: 'Air account',
  }));
});

test('decoding requires API type, a model key, object metadata, and numeric schema version one', () => {
  for (const value of [undefined, null, [], '', 1, true, new Date(), {}]) invalidAuth(value);
  for (const type of [undefined, null, '', 'oauth', 'API', ' api ']) invalidAuth(auth({ type }));
  for (const key of [undefined, null, '', ' ', 1, {}]) invalidAuth(auth({ key }));
  for (const metadata of [undefined, null, [], '', 1]) invalidAuth(auth({ metadata }));
  for (const agentrouterBridge of [undefined, null, 0, 2, '1', true]) invalidAuth(metaAuth({ agentrouterBridge }));
});

test('decodes version-two check-in credentials only from the matching account record', () => {
  const record = auth({ metadata: {
    ...auth().metadata, agentrouterBridge: 2, checkinUsername: 'fixture-login-user', checkinPassword: CHECKIN_PASSWORD,
  } });
  assert.deepEqual(decodeAuthRecord(record), account({
    checkinAuth: { username: 'fixture-login-user', password: CHECKIN_PASSWORD },
  }));
  invalidAuth(auth({ metadata: { ...auth().metadata, agentrouterBridge: 2, checkinUsername: 'fixture-login-user' } }));
  invalidAuth(auth({ metadata: { ...auth().metadata, agentrouterBridge: 1, checkinUsername: 'fixture-login-user', checkinPassword: CHECKIN_PASSWORD } }));
});

test('decoding enforces account ID, site, and user ID consistency', () => {
  for (const changes of [
    { accountId: undefined }, { accountId: 'agentrouter-bridge:air:101' },
    { site: 'air' }, { userId: '102' }, { userId: '001' },
    { site: 'https://agentrouter.org' }, { site: 'https://fixture.invalid' },
  ]) invalidAuth(metaAuth(changes));
});

test('decoding selects exactly the metadata mode and rejects mixed nonempty credentials', () => {
  for (const changes of [
    { siteAuthMode: undefined }, { siteAuthMode: 'bearer' }, { siteAuthMode: 'cookie' },
    { accessToken: undefined }, { accessToken: '' }, { siteCookie: COOKIE },
    { accessToken: undefined, siteCookie: COOKIE }, { siteCookie: null },
  ]) invalidAuth(metaAuth(changes));
  assert.deepEqual(decodeAuthRecord(metaAuth({ siteCookie: ' ' })), account());
});

test('decoding migrates only a matching legacy Magpie authMode selector field', () => {
  assert.deepEqual(decodeAuthRecord(metaAuth({ authMode: 'token' })), account());
  const legacyCheckin = auth({ metadata: {
    ...auth().metadata, agentrouterBridge: 2, checkinUsername: 'fixture-login-user',
    checkinPassword: CHECKIN_PASSWORD, authMode: 'token',
  } });
  assert.deepEqual(decodeAuthRecord(legacyCheckin), account({
    checkinAuth: { username: 'fixture-login-user', password: CHECKIN_PASSWORD },
  }));
  for (const authMode of ['cookie', 'bearer', 1, null]) invalidAuth(metaAuth({ authMode }));
});

test('decoding closes metadata to arbitrary hosts, browser cookies, and wrong credential names', () => {
  for (const key of ['apiBase', 'baseURL', 'githubCookie', 'cookie', 'siteAuth', 'modelApiKey']) {
    invalidAuth(metaAuth({ [key]: MARKER }));
  }
  invalidAuth(metaAuth({ [Symbol('extra')]: MARKER }));
});

test('decoding revalidates control characters and length limits in stored records', () => {
  invalidAuth(auth({ key: KEY + '\n' }));
  invalidAuth(auth({ key: 'x'.repeat(16385) }));
  invalidAuth(metaAuth({ accessToken: TOKEN + '\x7f' }));
  invalidAuth(auth({ metadata: { ...auth().metadata, agentrouterBridge: 2, checkinUsername: 'fixture-user', checkinPassword: 'x'.repeat(16385) } }));
  invalidAuth(auth({ metadata: { ...auth().metadata, agentrouterBridge: 2, checkinUsername: 'fixture-user', checkinPassword: 'bad\nsecret' } }));
  invalidAuth(metaAuth({ accessToken: 'x'.repeat(16385) }));
  invalidAuth(metaAuth({ label: 'L'.repeat(81) }));
  invalidAuth(metaAuth({ userId: '101\n' }));
  const maxRecord = auth({ key: 'k'.repeat(16384), metadata: { ...auth().metadata, accessToken: 't'.repeat(16384), label: 'L'.repeat(80) } });
  assert.equal(decodeAuthRecord(maxRecord).modelApiKey.length, 16384);
});

test('decoding trims supported fields while retaining canonical stored identity', () => {
  const record = auth({ key: ' ' + KEY + ' ', metadata: {
    ...auth().metadata, site: ' org ', userId: 101, siteAuthMode: ' token ', accessToken: ' ' + TOKEN + ' ', label: ' Account A ',
  } });
  assert.deepEqual(decodeAuthRecord(record), account({ label: 'Account A' }));
});

test('decoding never invokes accessors and masks unexpected object inspection errors', () => {
  let calls = 0;
  const record = auth();
  Object.defineProperty(record.metadata, 'accessToken', { get() { calls++; throw new Error(MARKER); } });
  invalidAuth(record);
  assert.equal(calls, 0);
  invalidAuth(Object.create(auth()));
  invalidAuth(auth({ metadata: Object.create(auth().metadata) }));
  invalidAuth(new Proxy(auth(), { getOwnPropertyDescriptor() { throw new Error(MARKER); } }));
});

test('decoding accepts null-prototype own-data records without leaking host-only fields', () => {
  const record = Object.assign(Object.create(null), auth());
  record.metadata = Object.assign(Object.create(null), record.metadata);
  assert.deepEqual(decodeAuthRecord(record), account());
});

test('decoding leaves frozen records unchanged and allocates independent credentials', () => {
  const source = freeze(auth()); const before = clone(source);
  const first = decodeAuthRecord(source); const second = decodeAuthRecord(source);
  first.siteAuth.accessToken = 'changed';
  assert.deepEqual(source, before);
  assert.equal(second.siteAuth.accessToken, TOKEN);
});

test('all site and mode pairs round-trip without moving a credential to another account', () => {
  for (const site of ['air', 'org']) {
    for (const authMode of ['token', 'cookie']) {
      const normalized = normalizeCredentials(input({ site, authMode, siteCredential: authMode === 'token' ? TOKEN : COOKIE, label: 'Fixture' }));
      const encoded = encodeAuthRecord(normalized);
      assert.deepEqual(decodeAuthRecord(encoded), normalized);
      assert.equal(encoded.metadata.site, site);
      assert.equal(encoded.metadata.siteAuthMode, authMode);
      assert.equal(encoded.metadata.accountId, 'agentrouter-bridge:' + site + ':101');
    }
  }
});

test('two stored accounts remain independent through decode, mutation, and re-encode', () => {
  const first = decodeAuthRecord(auth());
  const second = decodeAuthRecord(auth({ key: 'sk-fixture-model-B', metadata: {
    agentrouterBridge: 1, accountId: 'agentrouter-bridge:air:202', site: 'air', userId: '202',
    siteAuthMode: 'cookie', siteCookie: 'session=fixture-B',
  } }));
  first.siteAuth.accessToken = 'changed';
  const encodedB = encodeAuthRecord(second);
  assert.equal(encodedB.key, 'sk-fixture-model-B');
  assert.equal(encodedB.metadata.siteCookie, 'session=fixture-B');
  assert.equal(encodedB.metadata.accountId, 'agentrouter-bridge:air:202');
  assert.equal(Object.hasOwn(encodedB.metadata, 'accessToken'), false);
});

test('the public error constructor retains only supported fixed codes and messages', () => {
  typed('INVALID_CREDENTIALS')(new AuthRecordError('INVALID_CREDENTIALS', { cause: new Error(MARKER) }));
  typed('INVALID_AUTH_RECORD')(new AuthRecordError('INVALID_AUTH_RECORD', MARKER));
  for (const code of [undefined, null, MARKER, { message: MARKER }, '__proto__']) {
    typed('INVALID_AUTH_RECORD')(new AuthRecordError(code));
  }
});
