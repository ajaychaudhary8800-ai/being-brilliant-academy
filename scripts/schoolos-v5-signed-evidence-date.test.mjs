import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { commercialEvidenceSignedAt } from "../apps/web/app/admin/commercial-documents/signed-evidence-date.ts";

const now = new Date("2027-01-02T13:00:00Z");
const created = new Date("2027-01-02T06:20:30Z");
const expires = new Date("2027-01-17T06:20:30Z");
const order = value => commercialEvidenceSignedAt("SIGNED_ORDER_FORM", value, now);

test("same-day real signing time survives UTC serialization", () => {
  const actual = new Date(order("2027-01-02T11:43:52"));
  assert.equal(actual.toISOString(), "2027-01-02T11:43:52.000Z");
  assert.ok(actual >= created && actual <= now && actual <= expires);
  assert.ok(new Date("2027-01-02") < created, "old date-only upload failed");
});
test("preserve minute precision with zero seconds", () => {
  assert.equal(order("2027-01-02T11:43"), "2027-01-02T11:43:00.000Z");
});
test("invalid, missing, future, and date-only Order Form inputs are rejected", () => {
  for (const value of ["", "2027-01-02", "2027-02-30T10:00", "2027-01-02T24:00", "2027-01-02T13:00:01", "2027-01-02T11:43Z", "2027-01-02T11:43+05:30"]) {
    assert.throws(() => order(value), /Order Form signing/);
  }
});
test("other evidence types retain date-only and optional date behavior", () => {
  assert.equal(commercialEvidenceSignedAt("OTHER", "2027-01-02", now), "2027-01-02");
  assert.equal(commercialEvidenceSignedAt("INVOICE", "", now), undefined);
});
test("binding still checks exact prior creation, current time and expiry; upload uses helper", () => {
  const route = readFileSync(new URL("../apps/api/src/routes/schoolos-contracts.ts", import.meta.url), "utf8");
  const page = readFileSync(new URL("../apps/web/app/admin/commercial-documents/page.tsx", import.meta.url), "utf8");
  assert.match(route, /document\.signedAt > new Date\(\) \|\| document\.signedAt < quote\.createdAt \|\| document\.signedAt > quote\.validUntil/);
  assert.match(page, /commercialEvidenceSignedAt\(type, String\(data\.get\("signedAt"\) \?\? ""\)\)/);
  assert.match(page, /name="signedAt" type="datetime-local" step="1" required/);
  assert.match(page, /documentType: type,\s+documentReference:[^\n]*\n\s+signedAt,/);
  assert.ok(new Date(order("2027-01-02T06:20:29")) < created);
});
