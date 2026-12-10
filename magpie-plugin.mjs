import { SITES, SiteError, createSiteClient } from "./site-client.mjs";
import { mapFreshLoginCheckinResponse } from "./checkin-evidence.mjs";
import { AccountDataError, parseAccountModels, parseAccountProfile } from "./account-models.mjs";
import { AuthRecordError, decodeAuthRecord, encodeAuthRecord, normalizeCredentials } from "./auth-record.mjs";

const ID = "agentrouter-bridge";
const DISPLAY_NAME = "AgentRouter";
const OPENAI_COMPATIBLE_NPM = "@ai-sdk/openai-compatible";
const ACCOUNT_ERROR = "The AgentRouter account could not be verified.";
const MODEL_NOT_AVAILABLE = "This model is not available to this AgentRouter account.";
const INVALID_MODEL_REQUEST = "The model request must contain a valid JSON model field.";
const INVALID_REQUEST_TARGET = "The AgentRouter request target is invalid.";
const INVALID_AUTH_INPUT = "Enter a model API key, site, user ID, and site credential.";
const CHECKIN_INACTIVE = "AgentRouter username/password check-in is not configured for this account.";
const CHECKIN_FAILED = "AgentRouter check-in login did not complete.";
const MODEL_ID_CONTROLS = /[\x00-\x1f\x7f-\x9f]/;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function readOwnDataValue(object, key) {
  if (!isRecord(object)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !own(descriptor, "value")) return undefined;
  return descriptor.value;
}

function authExpiredError() {
  const error = new Error("AgentRouter site sign-in expired; sign in again.");
  error.signIn = "expired";
  return error;
}

function rethrowSiteAuthError(error) {
  if (error && error.code === "AUTH_REQUIRED") throw authExpiredError();
  throw error;
}

function checkinFailure(error) {
  if (!(error instanceof SiteError)) return { outcome: "failed", message: CHECKIN_FAILED };
  // These login credentials are independent of both site query auth and model auth.
  // A login 401 must not expire the whole Magpie seat or its otherwise valid keys.
  if (error.code === "AUTH_REQUIRED") return {
    outcome: "failed", message: "AgentRouter check-in login needs current credentials; update the separate check-in login.",
  };
  if (error.code === "WAF_CHALLENGE") return {
    outcome: "captcha", message: "Complete AgentRouter site verification before retrying check-in.",
  };
  if (error.code === "RATE_LIMITED") {
    const seconds = error.retryAfterSeconds;
    const hint = Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 86400
      ? " Retry-After: " + seconds + " seconds." : "";
    return { outcome: "failed", message: "AgentRouter check-in was rate limited." + hint };
  }
  if (error.code === "ABORTED") return { outcome: "failed", message: "AgentRouter check-in was cancelled." };
  if (error.code === "TIMEOUT") return { outcome: "failed", message: "AgentRouter check-in timed out." };
  if (error.code === "FORBIDDEN") return { outcome: "failed", message: "AgentRouter check-in was blocked by the site." };
  return { outcome: "failed", message: CHECKIN_FAILED };
}

function siteOptions(signal) {
  return signal === undefined || signal === null ? {} : { signal };
}

async function readAccountModels(client, account, signal) {
  const profileResponse = await client.getProfile(account, siteOptions(signal));
  const profile = parseAccountProfile(profileResponse, account.userId);
  const modelsResponse = await client.getModels(account, siteOptions(signal));
  const modelIds = parseAccountModels(modelsResponse);
  for (const modelId of modelIds) {
    if (MODEL_ID_CONTROLS.test(modelId) || modelId.length > 1024) {
      throw new AccountDataError("INVALID_MODEL_LIST");
    }
  }
  return { profile, modelIds };
}

function siteBaseURL(site) {
  return SITES[site] + "/v1";
}

function buildModel(modelId, provider, site) {
  const catalog = isRecord(provider) && isRecord(provider.models) ? provider.models : null;
  const base = catalog && own(catalog, modelId) && isRecord(catalog[modelId])
    ? catalog[modelId]
    : {};
  const oldApi = isRecord(base.api) ? base.api : {};
  return {
    ...base,
    id: modelId,
    name: typeof base.name === "string" && base.name.trim() ? base.name : modelId,
    api: {
      ...oldApi,
      id: modelId,
      url: siteBaseURL(site),
      npm: OPENAI_COMPATIBLE_NPM,
    },
  };
}

function requestURL(input) {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return input;
    if (typeof Request !== "undefined" && input instanceof Request) return new URL(input.url);
    if (input && typeof input.url === "string") return new URL(input.url);
  } catch {
    return null;
  }
  return null;
}

function validModelTarget(input, site) {
  const url = requestURL(input);
  if (!url || url.origin !== new URL(SITES[site]).origin || url.username || url.password ||
      !(url.pathname === "/v1" || url.pathname.startsWith("/v1/"))) {
    throw new Error(INVALID_REQUEST_TARGET);
  }
}

function requestSignal(input, init) {
  if (isRecord(init) && own(init, "signal")) return init.signal ?? undefined;
  if (typeof Request !== "undefined" && input instanceof Request) return input.signal;
  return undefined;
}

async function bodyText(input, init) {
  let body;
  if (isRecord(init) && own(init, "body")) {
    body = init.body;
  } else if (typeof Request !== "undefined" && input instanceof Request) {
    body = await input.clone().text();
  }
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder("utf-8", { fatal: true }).decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder("utf-8", { fatal: true }).decode(body);
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    );
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.text();
  return null;
}

async function requestModelId(input, init) {
  try {
    const text = await bodyText(input, init);
    if (typeof text !== "string") return null;
    const payload = JSON.parse(text);
    if (!isRecord(payload) || typeof payload.model !== "string" || !payload.model.trim()) return null;
    return payload.model;
  } catch {
    return null;
  }
}

function jsonErrorResponse(status, message, code) {
  return new Response(JSON.stringify({
    error: { message, type: "invalid_request_error", code },
  }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function modelApiKeyFromInputs(inputs) {
  const key = readOwnDataValue(inputs, "key");
  if (key !== undefined) return key;
  return readOwnDataValue(inputs, "modelApiKey");
}

function encodeInputs(inputs, includeCheckin = false) {
  const account = normalizeCredentials({
    site: readOwnDataValue(inputs, "site"),
    userId: readOwnDataValue(inputs, "userId"),
    modelApiKey: modelApiKeyFromInputs(inputs),
    authMode: readOwnDataValue(inputs, "siteAuthMode") ?? readOwnDataValue(inputs, "authMode"),
    siteCredential: readOwnDataValue(inputs, "siteCredential"),
    ...(includeCheckin ? {
      checkinUsername: readOwnDataValue(inputs, "checkinUsername"),
      checkinPassword: readOwnDataValue(inputs, "checkinPassword"),
    } : {}),
  });
  const auth = encodeAuthRecord(account);
  return { type: "success", key: auth.key, metadata: auth.metadata };
}

function makeAuthMethod() {
  return {
    type: "api",
    label: "AgentRouter account",
    placeholder: "Model API key",
    prompts: [
      {
        type: "select",
        key: "site",
        message: "AgentRouter site",
        options: [
          { label: "AgentRouter", value: "org", hint: "agentrouter.org" },
          { label: "PS Air", value: "air", hint: "ps.air-outer.com" },
        ],
      },
      { type: "text", key: "userId", message: "Site user ID" },
      {
        type: "select",
        // Magpie persists select answers beside result.metadata; this key must match the canonical record field.
        key: "siteAuthMode",
        message: "Site credential type",
        options: [
          { label: "Access token", value: "token" },
          { label: "Cookie", value: "cookie" },
        ],
      },
      {
        type: "password",
        key: "siteCredential",
        message: "Site access token or cookie",
        placeholder: "Used only for account profile and model-list reads",
      },
      {
        type: "password",
        key: "modelApiKey",
        message: "Model API key",
        placeholder: "Used only for /v1 model requests",
      },
    ],
    async authorize(inputs) {
      try {
        return encodeInputs(inputs);
      } catch {
        return { type: "failed", error: INVALID_AUTH_INPUT };
      }
    },
  };
}

function makeCheckinAuthMethod() {
  const base = makeAuthMethod();
  return {
    ...base,
    label: "AgentRouter account with daily check-in",
    placeholder: "Model API key (daily check-in enabled)",
    prompts: [
      ...base.prompts.slice(0, 4),
      { type: "text", key: "checkinUsername", message: "AgentRouter login username", placeholder: "Used only for fresh daily check-in login" },
      { type: "password", key: "checkinPassword", message: "AgentRouter login password", placeholder: "Used only for fresh daily check-in login" },
      base.prompts[4],
    ],
    async authorize(inputs) {
      try {
        return encodeInputs(inputs, true);
      } catch {
        return { type: "failed", error: INVALID_AUTH_INPUT };
      }
    },
  };
}

function accountFromAuth(auth) {
  try {
    return decodeAuthRecord(auth);
  } catch (error) {
    if (error instanceof AuthRecordError) throw error;
    throw new AuthRecordError("INVALID_AUTH_RECORD");
  }
}

function quotaNumber(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value)) return null;
  try {
    const exact = BigInt(value);
    if (exact > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(exact);
  } catch {
    return null;
  }
}

function createPlugin(fetchImpl) {
  const siteClient = createSiteClient({ fetchImpl });

  async function server(input, options) {
    // Magpie's options are configuration only; test transports are injected through _internal.
    void input;
    void options;
    return {
      config: async (cfg) => {
        if (!isRecord(cfg)) throw new Error("Magpie provider configuration is invalid.");
        cfg.provider ??= {};
        if (!isRecord(cfg.provider)) throw new Error("Magpie provider configuration is invalid.");
        cfg.provider[ID] ??= {
          name: DISPLAY_NAME,
          npm: OPENAI_COMPATIBLE_NPM,
          api: siteBaseURL("org"),
          models: {},
        };
      },
      auth: {
        provider: ID,
        methods: [makeAuthMethod(), makeCheckinAuthMethod()],
        async loader(getAuth, provider) {
          void provider;
          const account = accountFromAuth(await getAuth());
          let modelIds;
          try {
            ({ modelIds } = await readAccountModels(siteClient, account));
          } catch (error) {
            rethrowSiteAuthError(error);
          }
          const allowedModels = new Set(modelIds);
          return {
            baseURL: siteBaseURL(account.site),
            apiKey: account.modelApiKey,
            fetch: async (request, init) => {
              validModelTarget(request, account.site);
              const modelId = await requestModelId(request, init);
              if (modelId === null) {
                return jsonErrorResponse(400, INVALID_MODEL_REQUEST, "invalid_request");
              }
              if (!allowedModels.has(modelId)) {
                return jsonErrorResponse(403, MODEL_NOT_AVAILABLE, "model_not_found");
              }
              try {
                return await fetchImpl(request, init);
              } catch (error) {
                const signal = requestSignal(request, init);
                if (signal?.aborted || error?.name === "AbortError") {
                  const aborted = new Error("The AgentRouter model request was cancelled.");
                  aborted.name = "AbortError";
                  throw aborted;
                }
                throw new Error("The AgentRouter model request did not complete.");
              }
            },
          };
        },
        async usage(getAuth, provider) {
          void provider;
          const account = accountFromAuth(await getAuth());
          try {
            const payload = await siteClient.getProfile(account);
            const profile = parseAccountProfile(payload, account.userId);
            const result = {};
            if (profile.group) result.plan = profile.group;
            if (profile.username || account.label) result.user = profile.username ?? account.label;
            const quota = quotaNumber(profile.quota);
            if (quota !== null) result.windows = [{ name: "Quota", balance: quota }];
            return result;
          } catch (error) {
            rethrowSiteAuthError(error);
          }
        },
        async checkin(getAuth, provider) {
          void provider;
          const account = accountFromAuth(await getAuth());
          if (!account.checkinAuth) return { outcome: "inactive", message: CHECKIN_INACTIVE };
          try {
            const payload = await siteClient.loginForCheckin(account);
            return mapFreshLoginCheckinResponse(payload, account.userId);
          } catch (error) {
            return checkinFailure(error);
          }
        },
      },
      provider: {
        id: ID,
        async models(provider, { auth }) {
          const account = accountFromAuth(auth);
          try {
            const { modelIds } = await readAccountModels(siteClient, account);
            return Object.fromEntries(modelIds.map((modelId) => [
              modelId,
              buildModel(modelId, provider, account.site),
            ]));
          } catch (error) {
            rethrowSiteAuthError(error);
          }
        },
      },
      "chat.headers": async (chatInput, output) => {
        void chatInput;
        void output;
      },
    };
  }

  return Object.freeze({ id: ID, server });
}

function createTestPlugin(fetchImpl) {
  if (typeof fetchImpl !== "function") throw new TypeError("A test fetch implementation is required.");
  return createPlugin(fetchImpl);
}

export const _internal = Object.freeze({ createTestPlugin });
const plugin = createPlugin(globalThis.fetch);
export default plugin;
