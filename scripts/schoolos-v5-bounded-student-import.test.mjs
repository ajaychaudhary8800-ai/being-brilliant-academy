import assert from "node:assert/strict";
import test from "node:test";
import { importStudentFile } from "../apps/web/components/student-import-result.ts";

const fixture = (count) => Array.from({ length: count }, (_, i) => ({ admissionNo: "SYNTH-" + i, password: "synthetic-" + i }));
const success = rows => ({ ok: true, json: async () => ({ data: { createdCount: rows.length, errorCount: 0, errors: [] } }) });

test("one 300-row file submits exactly six ordered 50-row requests", async () => {
  const rows = fixture(300), seen = [], updates = [];
  const result = await importStudentFile(rows, async chunk => { seen.push(...chunk); assert.equal(chunk.length, 50); return success(chunk); }, progress => updates.push(progress.confirmedRows));
  assert.deepEqual(seen, rows);
  assert.deepEqual(updates, [50,100,150,200,250,300]);
  assert.equal(result.createdCount, 300);
  assert.equal(result.confirmedRows, 300);
  assert.equal(result.uncertainRows, null);
});

test("all file credentials validated before any requests", async () => {
  const rows = fixture(300);
  rows[299].password = "";
  await assert.rejects(importStudentFile(rows, async () => assert.fail("must not submit")), /Every row/);
  await assert.rejects(importStudentFile(fixture(501), async () => assert.fail("must not submit")), /1–500/);
});

test("row failures are remapped to global parsed positions and unsafe text removed", async () => {
  let batch = 0;
  const result = await importStudentFile(fixture(101), async rows => {
    if (++batch !== 2) return success(rows);
    return { ok: true, json: async () => ({ data: { createdCount: 49, errorCount: 1, errors: [{ row: 3, message: "synthetic private detail" }] } }) };
  });
  assert.equal(result.createdCount, 100);
  assert.deepEqual(result.errors, [{ row: 53, message: "Unable to import this row; contact support" }]);
});

test("network failure stops immediately with precise uncertain and unsubmitted rows", async () => {
  let calls = 0;
  const result = await importStudentFile(fixture(300), async rows => { if (++calls === 2) throw Error("connection lost"); return success(rows); });
  assert.equal(calls, 2);
  assert.equal(result.confirmedRows, 50);
  assert.equal(result.createdCount, 50);
  assert.deepEqual(result.uncertainRows, { from: 52, to: 101 });
  assert.deepEqual(result.unsubmittedRows, { from: 102, to: 301 });
});

test("HTTP errors and malformed success responses stop rather than auto-retry", async () => {
  for (const response of [{ok:false,json:async()=>({})},{ok:true,json:async()=>({data:{createdCount:49,errorCount:0,errors:[]}})}]) {
    let calls = 0;
    const result = await importStudentFile(fixture(51), async () => { calls++; return response; });
    assert.equal(calls, 1);
    assert.equal(result.confirmedRows, 0);
    assert.deepEqual(result.uncertainRows, { from: 2, to: 51 });
    assert.deepEqual(result.unsubmittedRows, { from: 52, to: 52 });
  }
});
