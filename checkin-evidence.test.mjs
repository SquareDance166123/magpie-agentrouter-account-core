import test from "node:test";
import assert from "node:assert/strict";
import { mapFreshLoginCheckinEvidence, mapFreshLoginCheckinResponse } from "./checkin-evidence.mjs";

test("fresh-login checked_in=true is the only claimed result", () => {
  assert.deepEqual(mapFreshLoginCheckinEvidence(true), { outcome: "claimed" });
});

test("fresh-login checked_in=false maps to already-done", () => {
  assert.deepEqual(mapFreshLoginCheckinEvidence(false), { outcome: "done" });
});

test("missing, malformed, or non-boolean evidence never becomes claimed", () => {
  for (const evidence of [undefined, null, 0, 1, "true", {}, new Boolean(true)]) {
    const result = mapFreshLoginCheckinEvidence(evidence);
    assert.deepEqual(result, {
      outcome: "failed",
      message: "AgentRouter check-in result was not confirmed.",
    });
    assert.equal(JSON.stringify(result).includes(String(evidence)), false);
  }
});

test("fresh-login response requires a success envelope and matching account identity", () => {
  assert.deepEqual(mapFreshLoginCheckinResponse({ success: true, data: { id: 101, checked_in: true } }, 101), { outcome: "claimed" });
  assert.deepEqual(mapFreshLoginCheckinResponse({ success: true, data: { id: "101", checked_in: false } }, "101"), { outcome: "done" });
  assert.deepEqual(mapFreshLoginCheckinResponse({ success: false, data: { id: 101, checked_in: true } }, 101), {
    outcome: "failed", message: "AgentRouter check-in result was not confirmed.",
  });
  assert.deepEqual(mapFreshLoginCheckinResponse({ data: { id: 101, checked_in: true } }, 101), {
    outcome: "failed", message: "AgentRouter check-in result was not confirmed.",
  });
  assert.deepEqual(mapFreshLoginCheckinResponse({ success: true, data: { id: 202, checked_in: true } }, 101), {
    outcome: "failed", message: "AgentRouter login identity did not match this account.",
  });
  assert.deepEqual(mapFreshLoginCheckinResponse({ success: true, data: { id: 101, require_2fa: true } }, 101), {
    outcome: "captcha", message: "Complete AgentRouter two-factor verification in the site, then retry check-in.",
  });
  assert.deepEqual(mapFreshLoginCheckinResponse({ success: true, data: { require_2fa: true } }, 101), {
    outcome: "captcha", message: "Complete AgentRouter two-factor verification in the site, then retry check-in.",
  });
  assert.deepEqual(mapFreshLoginCheckinResponse({ success: true, data: { id: 101, checked_in: "true" } }, 101), {
    outcome: "failed", message: "AgentRouter check-in result was not confirmed.",
  });
});

test("an explicit conflicting identity outranks 2FA and claimed evidence", () => {
  for (const id of [202, "202", null, undefined, "", 0, -1, 1.5, {}, "101x"]) {
    assert.deepEqual(mapFreshLoginCheckinResponse({ success: true, data: { id, require_2fa: true, checked_in: true } }, 101), {
      outcome: "failed", message: "AgentRouter login identity did not match this account.",
    });
  }
});

test("a missing-ID challenge never yields a claim or bypasses an invalid expected identity", () => {
  const payload = { success: true, data: { require_2fa: true, checked_in: true } };
  assert.equal(mapFreshLoginCheckinResponse(payload, 101).outcome, "captcha");
  for (const expected of [undefined, null, "", 0, -1, {}, "101x"]) {
    assert.equal(mapFreshLoginCheckinResponse(payload, expected).outcome, "failed");
  }
  assert.equal(mapFreshLoginCheckinResponse({ success: true, data: { checked_in: true } }, 101).outcome, "failed");
});

test("evidence results are newly allocated for each account invocation", () => {
  const first = mapFreshLoginCheckinEvidence(true);
  first.outcome = "failed";
  assert.deepEqual(mapFreshLoginCheckinEvidence(true), { outcome: "claimed" });
});
