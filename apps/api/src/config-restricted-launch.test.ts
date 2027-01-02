import assert from "node:assert/strict";
import test from "node:test";
import { environmentSchema } from "./config.js";

const base = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://synthetic:synthetic@localhost:5432/synthetic",
  JWT_ACCESS_SECRET: "a".repeat(48),
  JWT_REFRESH_SECRET: "b".repeat(48),
  SCHOOLOS_RESTRICTED_CORE_LAUNCH: "true",
};
test("restricted core accepts ordinary LiveKit and rejects forbidden activation", () => {
  const allowed = { ...base, LIVEKIT_URL: "wss://example.invalid", LIVEKIT_API_KEY: "synthetic", LIVEKIT_API_SECRET: "synthetic" };
  assert.equal(environmentSchema.safeParse(allowed).success, true);
  const cases = {
    AI_PROVIDER_URL: "https://example.invalid",
    AI_API_KEY: "synthetic",
    AI_EXAMINER_PROVIDER_URL: "https://example.invalid",
    AI_EXAMINER_API_KEY: "synthetic",
    AI_EXAMINER_MODEL: "synthetic",
    AI_EXAMINER_SECOND_PASS_PROVIDER_URL: "https://example.invalid",
    AI_EXAMINER_SECOND_PASS_API_KEY: "synthetic",
    AI_EXAMINER_SECOND_PASS_MODEL: "synthetic",
    AI_EXAMINER_CODE_RUNNER_URL: "https://example.invalid",
    AI_EXAMINER_CODE_RUNNER_TOKEN: "synthetic",
    SCHOOLOS_AI_METERING_TENANT_IDS: "synthetic",
    SCHOOLOS_VIDEO_WEBHOOK_ENABLED: "true",
    SCHOOLOS_VIDEO_EVIDENCE_TENANT_IDS: "synthetic",
    SCHOOLOS_VIDEO_SETTLEMENT_ENABLED: "true",
    SCHOOLOS_VIDEO_SETTLEMENT_TENANT_IDS: "synthetic",
    SCHOOLOS_VIDEO_ADMISSION_ENABLED: "true",
    SCHOOLOS_VIDEO_ADMISSION_TENANT_IDS: "synthetic",
    SCHOOLOS_VIDEO_ZERO_RELEASE_ENABLED: "true",
    SCHOOLOS_VIDEO_ZERO_RELEASE_TENANT_IDS: "synthetic",
    RAZORPAY_MODE: "live",
  };
  for (const [key, value] of Object.entries(cases)) {
    const result = environmentSchema.safeParse({ ...allowed, [key]: value });
    assert.equal(result.success, false, key);
    if (!result.success) assert.ok(result.error.issues.some(issue => issue.path[0] === key && /restricted core launch/.test(issue.message)), key);
  }
  assert.equal(environmentSchema.safeParse({ ...allowed, SCHOOLOS_RESTRICTED_CORE_LAUNCH: "false", RAZORPAY_MODE: "live" }).success, true);
  assert.equal(environmentSchema.safeParse({ ...allowed, SCHOOLOS_RESTRICTED_CORE_LAUNCH: "typo" }).success, false);
});

test("restricted core rejects the separate tutor/question-generation provider while ordinary mode retains it", () => {
  const provider = { AI_PROVIDER_URL: "https://example.invalid", AI_API_KEY: "synthetic", AI_MODEL: "synthetic-tutor" };
  const denied = environmentSchema.safeParse({ ...base, ...provider });
  assert.equal(denied.success, false);
  if (!denied.success) {
    for (const key of ["AI_PROVIDER_URL", "AI_API_KEY"]) {
      assert.ok(denied.error.issues.some(issue => issue.path[0] === key && /restricted core launch/.test(issue.message)), key);
    }
  }
  const disabled = environmentSchema.safeParse({ ...base, AI_PROVIDER_URL: "", AI_API_KEY: "", AI_MODEL: "learning-assistant" });
  assert.equal(disabled.success, true);
  const ordinary = environmentSchema.safeParse({ ...base, ...provider, SCHOOLOS_RESTRICTED_CORE_LAUNCH: "false" });
  assert.equal(ordinary.success, true);
});
