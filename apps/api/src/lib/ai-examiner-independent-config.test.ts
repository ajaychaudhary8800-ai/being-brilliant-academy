import assert from "node:assert/strict";
import test from "node:test";
import { isIndependentVerifierConfiguration } from "./ai-examiner-second-pass-provider.js";

test("independent verifier requires complete HTTPS configuration and distinct model or provider origin", () => {
  const base = { primaryUrl: "https://primary.example/v1/responses", primaryModel: "model-a", verifierUrl: "https://primary.example/v1/responses", verifierModel: "model-a", verifierKey: "synthetic" };
  assert.equal(isIndependentVerifierConfiguration(base), false);
  assert.equal(isIndependentVerifierConfiguration({ ...base, verifierUrl: "https://primary.example/v1/chat/completions" }), false);
  assert.equal(isIndependentVerifierConfiguration({ ...base, verifierModel: " MODEL-A " }), false);
  assert.equal(isIndependentVerifierConfiguration({ ...base, verifierModel: "model-b" }), true);
  assert.equal(isIndependentVerifierConfiguration({ ...base, verifierUrl: "https://secondary.example/v1/responses" }), true);
  assert.equal(isIndependentVerifierConfiguration({ ...base, verifierUrl: "http://secondary.example/v1/responses" }), false);
  assert.equal(isIndependentVerifierConfiguration({ ...base, verifierUrl: "https://user:pass@secondary.example/v1/responses" }), false);
  assert.equal(isIndependentVerifierConfiguration({ ...base, verifierModel: "model-b", verifierKey: " " }), false);
});
