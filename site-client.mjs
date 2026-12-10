/** AgentRouter account APIs. Model gateway keys never enter this client. */
export const SITES = Object.freeze({
  air: "https://ps.air-outer.com",
  org: "https://agentrouter.org",
});

const MESSAGES = Object.freeze({
  INVALID_CONFIG: "The site client configuration is invalid.",
  MISSING_SITE_AUTH: "Site authentication is required.",
  ABORTED: "The site request was cancelled.",
  TIMEOUT: "The site request timed out.",
  NETWORK_ERROR: "The site request did not complete.",
  AUTH_REQUIRED: "The site requires a current sign-in.",
  FORBIDDEN: "The site did not permit this request.",
  RATE_LIMITED: "The site request limit was reached.",
  UPSTREAM_ERROR: "The site returned an HTTP error.",
  REDIRECT_BLOCKED: "The site returned a redirect.",
  WAF_CHALLENGE: "The site returned an HTML verification page.",
  INVALID_JSON: "The site returned invalid JSON.",
  API_ERROR: "The site did not report a successful operation.",
  RESPONSE_TOO_LARGE: "The site response exceeded the size limit.",
});
const CONTROLS = /[\x00-\x1f\x7f]/;
const HTML_START = /^\s*(?:<!doctype\s+html|<\/?(?:html|head|body|script|title|meta|div|form)\b)/i;
const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

/** Only fixed messages and bounded diagnostic scalars are retained. */
export class SiteError extends Error {
  constructor(code, details = {}) {
    const safeCode = typeof code === "string" && own(MESSAGES, code) ? code : "INVALID_CONFIG";
    super(MESSAGES[safeCode]);
    this.name = "SiteError";
    this.code = safeCode;
    if (record(details)) {
      if (Number.isInteger(details.status) && details.status >= 100 && details.status <= 599) {
        this.status = details.status;
      }
      if (Number.isSafeInteger(details.retryAfterSeconds) && details.retryAfterSeconds >= 0) {
        this.retryAfterSeconds = details.retryAfterSeconds;
      }
    }
  }
}

function siteOrigin(site) {
  if (typeof site !== "string" || !own(SITES, site)) throw new SiteError("INVALID_CONFIG");
  return SITES[site];
}

function normalizedUserId(value) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) throw new SiteError("INVALID_CONFIG");
    return String(value);
  }
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value.trim())) {
    throw new SiteError("INVALID_CONFIG");
  }
  return value.trim();
}

function optionalCredential(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || CONTROLS.test(value)) throw new SiteError("INVALID_CONFIG");
  return value.trim();
}

function publicHeaders() {
  return { Accept: "application/json", "User-Agent": "Mozilla/5.0" };
}

function accountRequest(account) {
  if (!record(account) || typeof account.accountId !== "string" || !account.accountId.trim() ||
      CONTROLS.test(account.accountId)) throw new SiteError("INVALID_CONFIG");
  const origin = siteOrigin(account.site);
  const userId = normalizedUserId(account.userId);
  if (account.siteAuth === undefined || account.siteAuth === null) throw new SiteError("MISSING_SITE_AUTH");
  if (!record(account.siteAuth)) throw new SiteError("INVALID_CONFIG");
  const token = optionalCredential(account.siteAuth.accessToken);
  const cookie = token ? "" : optionalCredential(account.siteAuth.cookie);
  if (!token && !cookie) throw new SiteError("MISSING_SITE_AUTH");
  const headers = { ...publicHeaders(), "New-Api-User": userId };
  if (token) headers.Authorization = token;
  else headers.Cookie = cookie;
  // Validate the HTTP header representation now, without including its values in an error.
  try { new Headers(headers); } catch { throw new SiteError("INVALID_CONFIG"); }
  return { origin, headers };
}

function requestSignal(options) {
  if (!record(options)) throw new SiteError("INVALID_CONFIG");
  const { signal } = options;
  if (signal !== undefined && signal !== null && !(signal instanceof AbortSignal)) {
    throw new SiteError("INVALID_CONFIG");
  }
  return signal ?? undefined;
}

function deadlineFor(externalSignal, timeoutMs) {
  if (externalSignal?.aborted) throw new SiteError("ABORTED");
  const controller = new AbortController();
  let stopped;
  let rejectGate;
  const gate = new Promise((_, reject) => { rejectGate = reject; });
  // The gate can be settled just before a race is attached.
  void gate.catch(() => {});
  const stop = code => {
    if (stopped) return;
    stopped = code;
    controller.abort();
    rejectGate(new SiteError(code));
  };
  const onAbort = () => stop("ABORTED");
  externalSignal?.addEventListener("abort", onAbort, { once: true });
  if (externalSignal?.aborted) onAbort();
  const timer = setTimeout(() => stop("TIMEOUT"), timeoutMs);
  return {
    signal: controller.signal,
    get stopped() { return stopped; },
    check() { if (stopped) throw new SiteError(stopped); },
    async race(promise) {
      if (stopped) throw new SiteError(stopped);
      return await Promise.race([promise, gate]);
    },
    dispose() {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    },
  };
}

function cancelBody(response) {
  try {
    const pending = response?.body?.cancel();
    if (pending && typeof pending.catch === "function") void pending.catch(() => {});
  } catch { /* Cleanup has no user-visible diagnostics. */ }
}

async function readBounded(response, deadline, maxBytes) {
  if (response.body === null || response.body === undefined) return "";
  if (typeof response.body.getReader !== "function") throw new SiteError("NETWORK_ERROR");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts = [];
  let bytes = 0;
  let complete = false;
  try {
    for (;;) {
      deadline.check();
      const part = await deadline.race(Promise.resolve().then(() => reader.read()));
      if (part.done) break;
      if (!(part.value instanceof Uint8Array)) throw new SiteError("NETWORK_ERROR");
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw new SiteError("RESPONSE_TOO_LARGE");
      try { parts.push(decoder.decode(part.value, { stream: true })); }
      catch { throw new SiteError("INVALID_JSON"); }
    }
    try { parts.push(decoder.decode()); } catch { throw new SiteError("INVALID_JSON"); }
    deadline.check();
    complete = true;
    return parts.join("");
  } finally {
    if (!complete) {
      try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
    }
    try { reader.releaseLock(); } catch {}
  }
}

function retryAfter(header, now) {
  if (typeof header !== "string" || header.length > 128 || CONTROLS.test(header)) return undefined;
  const value = header.trim();
  if (/^[0-9]+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  if (!HTTP_DATE.test(value)) return undefined;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toUTCString() !== value) return undefined;
  let current;
  try { current = now(); } catch { throw new SiteError("INVALID_CONFIG"); }
  if (typeof current !== "number" || !Number.isFinite(current)) throw new SiteError("INVALID_CONFIG");
  const seconds = Math.max(0, Math.ceil((timestamp - current) / 1000));
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

function responseCode(status) {
  if (status === 401) return "AUTH_REQUIRED";
  if (status === 403) return "FORBIDDEN";
  if (status === 429) return "RATE_LIMITED";
  return "UPSTREAM_ERROR";
}

/**
 * fetchImpl must return a standard Web Response (including a readable byte stream).
 * Successful envelopes are returned unchanged; business data is checked by the caller.
 * No account cache, periodic work, credential discovery, or cross-site retries live here.
 */
export function createSiteClient(options = {}) {
  if (!record(options)) throw new SiteError("INVALID_CONFIG");
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    maxBytes = 1048576,
    now = Date.now,
  } = options;
  if (typeof fetchImpl !== "function" || typeof now !== "function" ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new SiteError("INVALID_CONFIG");

  async function request(origin, path, headers, signal, requestOptions = {}) {
    const deadline = deadlineFor(signal, timeoutMs);
    let response;
    try {
      const pending = Promise.resolve().then(() => {
        deadline.check();
        return fetchImpl(origin + path, {
          method: requestOptions.method ?? "GET",
          ...(requestOptions.body === undefined ? {} : { body: requestOptions.body }),
          headers,
          credentials: "omit",
          redirect: "error",
          signal: deadline.signal,
        });
      });
      // A custom fetch may ignore cancellation and resolve after the deadline.
      void pending.then(value => { if (deadline.stopped) cancelBody(value); }, () => {});
      response = await deadline.race(pending);
      deadline.check();
      if (!response || !Number.isInteger(response.status) || response.status < 100 || response.status > 599 ||
          !response.headers || typeof response.headers.get !== "function") throw new SiteError("NETWORK_ERROR");
      const status = response.status;
      let wrongOrigin = false;
      if (response.url) {
        try {
          const target = new URL(response.url);
          wrongOrigin = target.origin !== origin || !!target.username || !!target.password;
        } catch { wrongOrigin = true; }
      }
      if ((status >= 300 && status < 400) || response.redirected === true || wrongOrigin) {
        throw new SiteError("REDIRECT_BLOCKED", { status });
      }
      if (status < 200 || status >= 300) {
        throw new SiteError(responseCode(status), {
          status,
          retryAfterSeconds: retryAfter(response.headers.get("retry-after"), now),
        });
      }
      const text = await readBounded(response, deadline, maxBytes);
      const contentType = response.headers.get("content-type") ?? "";
      if (/\btext\/html\b/i.test(contentType) || HTML_START.test(text)) {
        throw new SiteError("WAF_CHALLENGE", { status });
      }
      let payload;
      try { payload = JSON.parse(text); } catch { throw new SiteError("INVALID_JSON", { status }); }
      deadline.check();
      if (!record(payload) || payload.success !== true) throw new SiteError("API_ERROR", { status });
      return payload;
    } catch (error) {
      cancelBody(response);
      if (deadline.stopped) throw new SiteError(deadline.stopped);
      if (error instanceof SiteError) {
        // Rebuild even a SiteError: never propagate an injected error's message/cause.
        throw new SiteError(error.code, { status: error.status, retryAfterSeconds: error.retryAfterSeconds });
      }
      throw new SiteError("NETWORK_ERROR");
    } finally {
      deadline.dispose();
    }
  }

  return Object.freeze({
    async getProfile(account, options = {}) {
      const signal = requestSignal(options);
      if (signal?.aborted) throw new SiteError("ABORTED");
      const { origin, headers } = accountRequest(account);
      return request(origin, "/api/user/self", headers, signal);
    },
    async getModels(account, options = {}) {
      const signal = requestSignal(options);
      if (signal?.aborted) throw new SiteError("ABORTED");
      const { origin, headers } = accountRequest(account);
      return request(origin, "/api/user/models", headers, signal);
    },
    async getPricing(site, options = {}) {
      const signal = requestSignal(options);
      if (signal?.aborted) throw new SiteError("ABORTED");
      return request(siteOrigin(site), "/api/pricing", publicHeaders(), signal);
    },
    async loginForCheckin(account, options = {}) {
      const signal = requestSignal(options);
      if (signal?.aborted) throw new SiteError("ABORTED");
      if (!record(account) || !record(account.checkinAuth)) throw new SiteError("INVALID_CONFIG");
      const origin = siteOrigin(account.site);
      let username;
      let password;
      try {
        username = optionalCredential(account.checkinAuth.username);
        password = account.checkinAuth.password;
        if (!username || typeof password !== "string" || !password || CONTROLS.test(password) || password.length > 16384) {
          throw new SiteError("INVALID_CONFIG");
        }
        new Headers({ ...publicHeaders(), "Content-Type": "application/json" });
      } catch { throw new SiteError("INVALID_CONFIG"); }
      const headers = { ...publicHeaders(), "Content-Type": "application/json" };
      return request(origin, "/api/user/login", headers, signal, {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
    },
  });
}
