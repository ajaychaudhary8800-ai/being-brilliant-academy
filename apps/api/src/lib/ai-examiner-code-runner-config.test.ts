import assert from "node:assert/strict";
import test from "node:test";
import { isSecureCodeRunnerConfiguration } from "./ai-examiner-code-runner.js";

test("external runner requires authenticated HTTPS without embedded credentials", () => {
  assert.equal(isSecureCodeRunnerConfiguration("https://runner.example.invalid/execute", "synthetic"), true);
  for (const url of ["http://runner.example.invalid/execute", "https://user:pass@runner.example.invalid/execute", "https://runner.example.invalid/execute#fragment", "file:///tmp/runner", "not-a-url"]) {
    assert.equal(isSecureCodeRunnerConfiguration(url, "synthetic"), false, url);
  }
  assert.equal(isSecureCodeRunnerConfiguration("https://runner.example.invalid/execute", " "), false);
  assert.equal(isSecureCodeRunnerConfiguration(undefined, "synthetic"), false);
});
