/** Pure AgentRouter Bridge credential and host-auth record codec. */
const MESSAGES = Object.freeze({
  INVALID_CREDENTIALS: "The AgentRouter credentials are invalid.",
  INVALID_AUTH_RECORD: "The AgentRouter authentication record is invalid.",
});
const CONTROLS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const MAX_SECRET_LENGTH = 16384;
const MAX_LABEL_LENGTH = 80;
const INPUT_KEYS = new Set(["site", "userId", "modelApiKey", "authMode", "siteCredential", "label", "checkinUsername", "checkinPassword"]);
const ACCOUNT_KEYS = new Set(["accountId", "site", "userId", "modelApiKey", "siteAuth", "label", "checkinAuth"]);
const SITE_AUTH_KEYS = new Set(["accessToken", "cookie"]);
const CHECKIN_AUTH_KEYS = new Set(["username", "password"]);
const AUTH_KEYS = new Set(["type", "key", "metadata"]);
const METADATA_KEYS = new Set([
  "agentrouterBridge", "accountId", "site", "userId", "siteAuthMode",
  "accessToken", "siteCookie", "label", "checkinUsername", "checkinPassword",
]);
const LEGACY_METADATA_KEYS = new Set([...METADATA_KEYS, "authMode"]);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** Unknown codes, causes, and caller-provided messages are never retained. */
export class AuthRecordError extends Error {
  constructor(code) {
    const safeCode = typeof code === "string" && own(MESSAGES, code)
      ? code : "INVALID_AUTH_RECORD";
    super(MESSAGES[safeCode]);
    this.name = "AuthRecordError";
    this.code = safeCode;
  }
}

function invalid() {
  throw new AuthRecordError("INVALID_AUTH_RECORD");
}

/** Snapshot own data properties only: no getters or inherited credentials. */
function dataRecord(value, allowedKeys, allowExtra = false) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== "string") invalid();
    const descriptor = descriptors[key];
    if (!own(descriptor, "value")) invalid();
    if (!allowedKeys.has(key)) {
      if (allowExtra) continue;
      invalid();
    }
    result[key] = descriptor.value;
  }
  return result;
}

function text(value, maxLength, allowEmpty = false) {
  // Check before trimming so line breaks and other controls are not hidden.
  if (typeof value !== "string" || CONTROLS.test(value)) invalid();
  const normalized = value.trim();
  if ((!allowEmpty && normalized.length === 0) || normalized.length > maxLength) invalid();
  return normalized;
}

function normalizeUserId(value) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) invalid();
    return String(value);
  }
  if (typeof value !== "string" || CONTROLS.test(value)) invalid();
  const normalized = value.trim();
  // Preserve integer strings exactly, including integers beyond number precision.
  if (!/^[1-9][0-9]*$/.test(normalized)) invalid();
  return normalized;
}

function optionalSecret(value) {
  if (value === undefined) return undefined;
  return text(value, MAX_SECRET_LENGTH, true) || undefined;
}

function exactSecret(value) {
  if (typeof value !== "string" || CONTROLS.test(value) || value.length < 1 || value.length > MAX_SECRET_LENGTH) invalid();
  return value;
}

function selectedSecret(values, tokenKey, cookieKey, requiredMode) {
  const token = optionalSecret(values[tokenKey]);
  const cookie = optionalSecret(values[cookieKey]);
  if (token !== undefined && cookie !== undefined) invalid();
  if (token === undefined && cookie === undefined) invalid();
  const mode = token !== undefined ? "token" : "cookie";
  if (requiredMode !== undefined && mode !== requiredMode) invalid();
  return { mode, credential: token ?? cookie };
}

function normalizeInput(inputs) {
  const site = text(inputs.site, 3);
  if (site !== "air" && site !== "org") invalid();
  const userId = normalizeUserId(inputs.userId);
  const modelApiKey = text(inputs.modelApiKey, MAX_SECRET_LENGTH);
  const authMode = text(inputs.authMode, 6);
  if (authMode !== "token" && authMode !== "cookie") invalid();
  const siteCredential = text(inputs.siteCredential, MAX_SECRET_LENGTH);
  const checkinUsername = inputs.checkinUsername === undefined ? undefined : text(inputs.checkinUsername, 320);
  const checkinPassword = inputs.checkinPassword === undefined ? undefined : exactSecret(inputs.checkinPassword);
  if ((checkinUsername === undefined) !== (checkinPassword === undefined)) invalid();
  const account = {
    accountId: "agentrouter-bridge:" + site + ":" + userId,
    site,
    userId,
    modelApiKey,
    siteAuth: authMode === "token"
      ? { accessToken: siteCredential }
      : { cookie: siteCredential },
  };
  if (inputs.label !== undefined) {
    const label = text(inputs.label, MAX_LABEL_LENGTH, true);
    if (label) account.label = label;
  }
  if (checkinUsername !== undefined) account.checkinAuth = { username: checkinUsername, password: checkinPassword };
  return account;
}

/**
 * Accept manual site/userId/model-key and exactly one selected site credential.
 * Returns a new canonical account; this function does not authenticate it.
 */
export function normalizeCredentials(inputs) {
  try {
    return normalizeInput(dataRecord(inputs, INPUT_KEYS));
  } catch {
    // Also replace unexpected object/proxy failures without retaining their causes.
    throw new AuthRecordError("INVALID_CREDENTIALS");
  }
}

/** Encode a canonical account into the bridge-owned version-1 or version-2 host record. */
export function encodeAuthRecord(account) {
  try {
    const source = dataRecord(account, ACCOUNT_KEYS);
    const siteAuth = dataRecord(source.siteAuth, SITE_AUTH_KEYS);
    const selected = selectedSecret(siteAuth, "accessToken", "cookie");
    const checkinAuth = source.checkinAuth === undefined ? undefined : dataRecord(source.checkinAuth, CHECKIN_AUTH_KEYS);
    const normalized = normalizeInput({
      site: source.site,
      userId: source.userId,
      modelApiKey: source.modelApiKey,
      authMode: selected.mode,
      siteCredential: selected.credential,
      label: source.label,
      checkinUsername: checkinAuth?.username,
      checkinPassword: checkinAuth?.password,
    });
    if (source.checkinAuth !== undefined && !normalized.checkinAuth) invalid();
    if (source.accountId !== normalized.accountId) invalid();
    const metadata = {
      agentrouterBridge: normalized.checkinAuth ? 2 : 1,
      accountId: normalized.accountId,
      site: normalized.site,
      userId: normalized.userId,
      siteAuthMode: selected.mode,
    };
    if (selected.mode === "token") metadata.accessToken = normalized.siteAuth.accessToken;
    else metadata.siteCookie = normalized.siteAuth.cookie;
    if (normalized.label !== undefined) metadata.label = normalized.label;
    if (normalized.checkinAuth) {
      metadata.checkinUsername = normalized.checkinAuth.username;
      metadata.checkinPassword = normalized.checkinAuth.password;
    }
    return { type: "api", key: normalized.modelApiKey, metadata };
  } catch {
    throw new AuthRecordError("INVALID_AUTH_RECORD");
  }
}

/**
 * Decode bridge versions 1 and 2. Root host fields may be present but are dropped;
 * metadata and nested site-auth fields use a closed schema with no URL override.
 */
export function decodeAuthRecord(auth) {
  try {
    const source = dataRecord(auth, AUTH_KEYS, true);
    if (source.type !== "api") invalid();
    const metadata = dataRecord(source.metadata, LEGACY_METADATA_KEYS);
    // Magpie versions with the old select key persisted a redundant authMode answer.
    if (metadata.authMode !== undefined && metadata.authMode !== metadata.siteAuthMode) invalid();
    delete metadata.authMode;
    const version = metadata.agentrouterBridge;
    if (version !== 1 && version !== 2) invalid();
    const hasCheckinUsername = metadata.checkinUsername !== undefined;
    const hasCheckinPassword = metadata.checkinPassword !== undefined;
    if ((version === 1 && (hasCheckinUsername || hasCheckinPassword)) ||
        (version === 2 && (!hasCheckinUsername || !hasCheckinPassword))) invalid();
    const mode = text(metadata.siteAuthMode, 6);
    if (mode !== "token" && mode !== "cookie") invalid();
    const selected = selectedSecret(metadata, "accessToken", "siteCookie", mode);
    const account = normalizeInput({
      site: metadata.site,
      userId: metadata.userId,
      modelApiKey: source.key,
      authMode: selected.mode,
      siteCredential: selected.credential,
      label: metadata.label,
      checkinUsername: metadata.checkinUsername,
      checkinPassword: metadata.checkinPassword,
    });
    if (metadata.accountId !== account.accountId) invalid();
    return account;
  } catch {
    throw new AuthRecordError("INVALID_AUTH_RECORD");
  }
}
