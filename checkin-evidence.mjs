const UNCONFIRMED_MESSAGE = "AgentRouter check-in result was not confirmed.";
const IDENTITY_MESSAGE = "AgentRouter login identity did not match this account.";
const CAPTCHA_MESSAGE = "Complete AgentRouter two-factor verification in the site, then retry check-in.";
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

function normalizedId(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value.trim())) return value.trim();
  return null;
}

/**
 * Map only the strict boolean evidence extracted from a fresh AgentRouter login.
 * Callers must not pass /api/user/self or quota data as check-in evidence.
 */
export function mapFreshLoginCheckinEvidence(checkedIn) {
  if (checkedIn === true) return { outcome: "claimed" };
  if (checkedIn === false) return { outcome: "done" };
  return { outcome: "failed", message: UNCONFIRMED_MESSAGE };
}

/** Bind strict check-in evidence to the configured account before mapping it. */
export function mapFreshLoginCheckinResponse(payload, expectedUserId) {
  if (!record(payload) || payload.success !== true) return { outcome: "failed", message: UNCONFIRMED_MESSAGE };
  const data = record(payload.data) ? payload.data : null;
  if (!data) return { outcome: "failed", message: IDENTITY_MESSAGE };
  const expected = normalizedId(expectedUserId);
  const actual = normalizedId(data.id);
  // An explicit identity conflict outranks a challenge, even when checked_in is true.
  if (!expected || (Object.hasOwn(data, "id") && actual !== expected)) {
    return { outcome: "failed", message: IDENTITY_MESSAGE };
  }
  // A pre-login 2FA challenge may omit the ID. It is never claim/done evidence.
  if (data.require_2fa === true) return { outcome: "captcha", message: CAPTCHA_MESSAGE };
  if (actual !== expected) return { outcome: "failed", message: IDENTITY_MESSAGE };
  return mapFreshLoginCheckinEvidence(data.checked_in);
}
