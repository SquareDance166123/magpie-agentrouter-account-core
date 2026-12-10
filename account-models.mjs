const ERROR_MESSAGES = Object.freeze({
  INVALID_ACCOUNT: 'Account configuration is invalid.',
  INVALID_PROFILE: 'The account profile response is invalid.',
  IDENTITY_MISMATCH: 'The returned user does not match the configured account.',
  INVALID_MODEL_LIST: 'The account model list is invalid.',
  INVALID_PRICING: 'The public model directory is invalid.',
  INVALID_TIMESTAMP: 'The observation timestamp is invalid.',
});

export class AccountDataError extends Error {
  constructor(code) {
    super(ERROR_MESSAGES[code] ?? ERROR_MESSAGES.INVALID_ACCOUNT);
    this.name = 'AccountDataError';
    this.code = ERROR_MESSAGES[code] ? code : 'INVALID_ACCOUNT';
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function normalizeUserId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    return String(value);
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  try {
    const normalized = BigInt(value.trim());
    return normalized > 0n ? normalized.toString() : null;
  } catch {
    return null;
  }
}

function normalizeAccount(account) {
  if (!isRecord(account)) throw new AccountDataError('INVALID_ACCOUNT');
  const accountId = typeof account.accountId === 'string' ? account.accountId.trim() : '';
  const site = account.site;
  const userId = normalizeUserId(account.userId);
  if (!accountId || (site !== 'air' && site !== 'org') || !userId) {
    throw new AccountDataError('INVALID_ACCOUNT');
  }
  return { accountId, site, userId };
}

function requireEnvelope(payload, code) {
  if (!isRecord(payload) || payload.success !== true || !hasOwn(payload, 'data')) {
    throw new AccountDataError(code);
  }
  return payload.data;
}

function optionalText(value, code) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new AccountDataError(code);
  const text = value.trim();
  return text || null;
}

function optionalQuota(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) return value;
  throw new AccountDataError('INVALID_PROFILE');
}

function normalizeStringArray(value, code, { missing = null } = {}) {
  if (value === undefined || value === null) return missing;
  if (!Array.isArray(value)) throw new AccountDataError(code);
  const seen = new Set();
  const result = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw new AccountDataError(code);
    const normalized = entry.trim();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

export function parseAccountProfile(payload, expectedUserId) {
  const expected = normalizeUserId(expectedUserId);
  if (!expected) throw new AccountDataError('INVALID_ACCOUNT');
  const data = requireEnvelope(payload, 'INVALID_PROFILE');
  if (!isRecord(data)) throw new AccountDataError('INVALID_PROFILE');

  const returnedIds = [];
  for (const key of ['id', 'userId']) {
    if (data[key] !== undefined && data[key] !== null) {
      const id = normalizeUserId(data[key]);
      if (!id) throw new AccountDataError('INVALID_PROFILE');
      returnedIds.push(id);
    }
  }
  if (returnedIds.length === 0) throw new AccountDataError('INVALID_PROFILE');
  if (returnedIds.some((id) => id !== expected)) throw new AccountDataError('IDENTITY_MISMATCH');

  return {
    userId: expected,
    username: optionalText(data.username, 'INVALID_PROFILE'),
    group: optionalText(data.group, 'INVALID_PROFILE'),
    quota: optionalQuota(data.quota),
    usedQuota: optionalQuota(data.used_quota ?? data.usedQuota),
  };
}

export function parseAccountModels(payload) {
  const data = requireEnvelope(payload, 'INVALID_MODEL_LIST');
  if (!Array.isArray(data)) throw new AccountDataError('INVALID_MODEL_LIST');
  const models = [];
  const seen = new Set();
  for (const item of data) {
    if (typeof item !== 'string') throw new AccountDataError('INVALID_MODEL_LIST');
    const id = item.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      models.push(id);
    }
  }
  return models;
}

export function parsePricing(payload) {
  const data = requireEnvelope(payload, 'INVALID_PRICING');
  if (!Array.isArray(data)) throw new AccountDataError('INVALID_PRICING');
  return data.map((item) => {
    if (!isRecord(item) || typeof item.model_name !== 'string' || !item.model_name.trim()) {
      throw new AccountDataError('INVALID_PRICING');
    }
    return {
      id: item.model_name.trim(),
      groups: normalizeStringArray(item.enable_groups, 'INVALID_PRICING'),
      endpoints: normalizeStringArray(item.supported_endpoint_types, 'INVALID_PRICING', { missing: [] }),
    };
  });
}

function normalizeObservedAt(value) {
  const milliseconds = typeof value === 'number' ? value : (typeof value === 'string' ? Date.parse(value) : NaN);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || !Number.isFinite(new Date(milliseconds).getTime())) {
    throw new AccountDataError('INVALID_TIMESTAMP');
  }
  return new Date(milliseconds).toISOString();
}

function createAbortError() {
  const error = new Error('Account discovery was cancelled.');
  error.name = 'AbortError';
  error.code = 'ABORTED';
  return error;
}

function validateParsedProfile(profile, expectedUserId) {
  if (!isRecord(profile)) throw new AccountDataError('INVALID_PROFILE');
  const userId = normalizeUserId(profile.userId);
  if (!userId) throw new AccountDataError('INVALID_PROFILE');
  if (userId !== expectedUserId) throw new AccountDataError('IDENTITY_MISMATCH');
  return {
    userId,
    username: optionalText(profile.username, 'INVALID_PROFILE'),
    group: optionalText(profile.group, 'INVALID_PROFILE'),
    quota: optionalQuota(profile.quota),
    usedQuota: optionalQuota(profile.usedQuota),
  };
}

export function buildAccountSnapshot({ account, profile, modelIds, pricing = [], observedAt } = {}) {
  const identity = normalizeAccount(account);
  const normalizedProfile = validateParsedProfile(profile, identity.userId);
  if (!Array.isArray(modelIds)) throw new AccountDataError('INVALID_MODEL_LIST');
  const ids = normalizeStringArray(modelIds, 'INVALID_MODEL_LIST');
  if (!Array.isArray(pricing)) throw new AccountDataError('INVALID_PRICING');
  const timestamp = normalizeObservedAt(observedAt);

  const pricingById = new Map();
  for (const item of pricing) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) {
      throw new AccountDataError('INVALID_PRICING');
    }
    const id = item.id.trim();
    const groups = normalizeStringArray(item.groups, 'INVALID_PRICING');
    const endpoints = normalizeStringArray(item.endpoints, 'INVALID_PRICING', { missing: [] });
    pricingById.set(id, { groups, endpoints });
  }

  const warnings = [];
  const models = ids.map((id) => {
    const metadata = pricingById.get(id);
    const enabledGroups = metadata?.groups ?? null;
    const endpointTypes = metadata?.endpoints ?? [];
    const groupListed = normalizedProfile.group === null || enabledGroups === null
      ? null
      : enabledGroups.includes(normalizedProfile.group);
    if (groupListed === false) warnings.push({ code: 'GROUP_METADATA_MISMATCH', modelId: id });
    return { id, source: 'account-api', endpointTypes: [...endpointTypes], enabledGroups: enabledGroups === null ? null : [...enabledGroups], groupListed };
  });

  return {
    schemaVersion: 1,
    accountId: identity.accountId,
    site: identity.site,
    userId: identity.userId,
    username: normalizedProfile.username,
    group: normalizedProfile.group,
    quota: normalizedProfile.quota,
    usedQuota: normalizedProfile.usedQuota,
    status: 'fresh',
    observedAt: timestamp,
    capabilityScope: 'account',
    keyPermissions: 'unknown',
    models,
    warnings,
  };
}

export async function discoverAccount(account, { client, signal, now = Date.now } = {}) {
  const identity = normalizeAccount(account);
  if (!client || typeof client.getProfile !== 'function' || typeof client.getModels !== 'function' || typeof client.getPricing !== 'function') {
    throw new AccountDataError('INVALID_ACCOUNT');
  }
  if (typeof now !== 'function') throw new AccountDataError('INVALID_TIMESTAMP');

  if (signal?.aborted) throw createAbortError();
  const rawProfile = await client.getProfile(account, { signal });
  if (signal?.aborted) throw createAbortError();
  const profile = parseAccountProfile(rawProfile, identity.userId);
  const rawModels = await client.getModels(account, { signal });
  if (signal?.aborted) throw createAbortError();
  const modelIds = parseAccountModels(rawModels);

  let pricing = [];
  let pricingUnavailable = false;
  try {
    const rawPricing = await client.getPricing(identity.site, { signal });
    if (signal?.aborted) throw createAbortError();
    pricing = parsePricing(rawPricing);
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    if (error?.code === 'ABORTED' || error?.code === 'TIMEOUT' || error?.name === 'AbortError') throw error;
    pricingUnavailable = true;
  }

  const observedAt = now();
  const snapshot = buildAccountSnapshot({ account, profile, modelIds, pricing, observedAt });
  if (pricingUnavailable) snapshot.warnings.push({ code: 'PRICING_UNAVAILABLE' });
  return snapshot;
}
