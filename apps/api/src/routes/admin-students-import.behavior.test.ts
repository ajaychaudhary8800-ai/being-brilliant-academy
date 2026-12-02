import "express-async-errors";
import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { ZodError } from "zod";
import { AppError } from "../lib/http.js";
import adminStudents from "./admin-students.js";

// Exercise the registered import handler and its real Zod schema. Authentication
// is intentionally outside this unit's scope; the existing HTTP tests cover it.
// Fail at hashing so this test never contacts PostgreSQL or creates an account.
const importLayer = (adminStudents as any).stack.find((layer: any) =>
  layer.route?.path === "/students/import" && layer.route.methods.post);
assert.ok(importLayer, "Student import route must be registered");
const importHandler = importLayer.route.stack[0].handle;

function student(admissionNo = "SYNTH-001") {
  return {
    admissionNo, rollNo: admissionNo, name: "Synthetic Student", gender: "OTHER",
    dateOfBirth: "2015-01-01", fatherName: "Synthetic Parent", motherName: "Synthetic Parent",
    parentMobile: "9000000000", email: `${admissionNo.toLowerCase()}@example.invalid`,
    password: "synthetic-initial-credential", address: "Synthetic address",
    branchId: "cbranch000000000000000001", batchId: "cbatch000000000000000001",
    academicSession: "2026-27", admissionDate: "2026-12-02",
  };
}

async function invoke(rows: unknown[]) {
  let status = 0;
  let body: any;
  const response = {
    status(value: number) { status = value; return this; },
    json(value: unknown) { body = value; return this; },
  };
  // express-async-errors wraps handlers and reports async rejection via next().
  await new Promise<void>((resolve, reject) => {
    const res = { ...response, json(value: unknown) { response.json(value); resolve(); return this; } };
    try {
      const result = importHandler({ body: { rows } }, res, (error: unknown) => error ? reject(error) : resolve());
      Promise.resolve(result).catch(reject);
    } catch (error) { reject(error); }
  });
  return { status, body };
}

test("student import requires explicit credentials and redacts internal row failures", async t => {
  const attemptedPasswords: string[] = [];
  let failure: unknown = new Error("SYNTHETIC_PRIVATE_DATABASE_DETAIL");
  t.mock.method(bcrypt, "hash", (async (password: string) => {
    attemptedPasswords.push(password);
    throw failure;
  }) as any);

  for (const [label, password] of [
    ["missing", undefined], ["empty", ""], ["null", null],
    ["short", "1234567"], ["oversized", "x".repeat(129)],
  ] as const) {
    await t.test(`${label} credential rejects the complete batch before hashing`, async () => {
      attemptedPasswords.length = 0;
      await assert.rejects(invoke([student(), { ...student("SYNTH-002"), password }]), ZodError);
      assert.equal(attemptedPasswords.length, 0);
    });
  }

  await t.test("valid credential bounds reach hashing unchanged; unknown details never escape", async () => {
    attemptedPasswords.length = 0;
    const credentials = ["12345678", "x".repeat(128)];
    const result = await invoke(credentials.map((password, i) => ({ ...student(`SYNTH-00${i + 1}`), password })));
    assert.deepEqual(attemptedPasswords, credentials);
    assert.equal(result.status, 207);
    assert.deepEqual(result.body.data, {
      created: [], createdCount: 0, errorCount: 2,
      errors: [2, 3].map(row => ({ row, message: "Unable to import this row; contact support" })),
    });
    assert.doesNotMatch(JSON.stringify(result.body), /SYNTHETIC_PRIVATE_DATABASE_DETAIL/);
  });

  for (const [label, error] of [
    ["null thrown value", null],
    ["internal AppError", new AppError(500, "INTERNAL_TEST", "SYNTHETIC_INTERNAL_DETAIL")],
  ] as const) {
    await t.test(`${label} produces only the generic row error`, async () => {
      failure = error;
      const result = await invoke([student()]);
      assert.equal(result.status, 207);
      assert.equal(result.body.data.errors[0].message, "Unable to import this row; contact support");
    });
  }

  await t.test("mapped business conflicts remain actionable", async () => {
    failure = { code: "P2002", meta: { target: ["email"] }, message: "SYNTHETIC_QUERY_DETAIL" };
    const result = await invoke([student()]);
    assert.equal(result.status, 207);
    assert.deepEqual(result.body.data.errors, [{ row: 2, message: "Email already exists" }]);
    assert.doesNotMatch(JSON.stringify(result.body), /SYNTHETIC_QUERY_DETAIL/);
  });
});
