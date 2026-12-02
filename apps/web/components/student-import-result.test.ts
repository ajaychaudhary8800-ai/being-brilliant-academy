import assert from "node:assert/strict";
import test from "node:test";
import { parseStudentImportResult } from "./student-import-result";

test("import results retain failed row numbers and safe actions, never student records", () => {
  const result = parseStudentImportResult({ data: { createdCount: 298, errorCount: 2, created: [{ name: "PRIVATE_STUDENT", password: "PRIVATE_PASSWORD" }], errors: [{ row: 2, message: "Email already exists" }, { row: 301, message: "The selected batch is at full capacity" }] } }, 300);
  assert.deepEqual(result, { createdCount: 298, errorCount: 2, errors: [{ row: 2, message: "Email already exists" }, { row: 301, message: "The selected batch is at full capacity" }] });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});

test("unrecognized server messages cannot expose private values or markup", () => {
  for (const message of ["PRIVATE_PASSWORD", "Email already exists: PRIVATE_EMAIL", "<script>PRIVATE_DATA</script>", { password: "PRIVATE_PASSWORD" }, null]) {
    const result = parseStudentImportResult({ data: { createdCount: 0, errorCount: 1, errors: [{ row: 2, message }] } }, 1);
    assert.equal(result.errors[0]!.message, "Unable to import this row; contact support");
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  }
});

test("incomplete summaries and invalid or duplicate row numbers fail closed", () => {
  for (const data of [
    { createdCount: 1, errorCount: 0, errors: [] },
    { createdCount: 1, errorCount: 1, errors: [] },
    { createdCount: 0, errorCount: 2, errors: [{ row: 2 }, { row: 2 }] },
    ...[0, 1, 4, 2.5, "2"].map(row => ({ createdCount: 1, errorCount: 1, errors: [{ row }] })),
  ]) assert.throws(() => parseStudentImportResult({ data }, 2), /Check student records before retrying/);
});

test("complete success clears row issues and rejects impossible batch sizes", () => {
  assert.deepEqual(parseStudentImportResult({ data: { createdCount: 300, errorCount: 0, errors: [] } }, 300), { createdCount: 300, errorCount: 0, errors: [] });
  for (const total of [0, 501, 1.5]) assert.throws(() => parseStudentImportResult({ data: { createdCount: total, errorCount: 0, errors: [] } }, total));
});
