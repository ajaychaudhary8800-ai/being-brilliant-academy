import "express-async-errors";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Role } from "@prisma/client";
import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import { env } from "../config.js";
import { errorHandler } from "../lib/http.js";
import { prisma, systemPrisma } from "../lib/prisma.js";
import hr from "./hr-payroll.js";

test("HR employee creation and import require explicit distinct initial credentials", async t => {
  const organizationId = "synthetic-hr-credentials";
  const userId = "synthetic-hr-admin";
  const restored: Array<() => void> = [];
  function patch(target: any, key: string, value: (...args: any[]) => any) {
    const previous = target[key];
    target[key] = value;
    restored.unshift(() => { target[key] = previous; });
  }
  let transactions = 0, relationReads = 0;
  const storedHashes: string[] = [];
  patch(systemPrisma.user, "findFirst", async () => ({ isActive: true, role: Role.SUPER_ADMIN }));
  patch(systemPrisma.organization, "findUnique", async () => ({ id: organizationId, isActive: true, deletedAt: null, subscriptionStatus: "ACTIVE", trialEndsAt: null, subscriptionEndsAt: null, settings: {}, subscriptionPlan: null, saasSubscription: null }));
  patch(systemPrisma.tenantAccessAudit, "create", async () => ({}));
  patch(prisma.designation, "findFirst", async () => { relationReads++; return { id: "synthetic" }; });
  patch(prisma.branch, "findFirst", async () => { relationReads++; return { id: "synthetic" }; });
  patch(prisma.employee, "findUnique", async () => null);
  patch(prisma.user, "findUnique", async () => null);
  patch(prisma.employee, "findMany", async () => []);
  patch(prisma.user, "findMany", async () => []);
  patch(prisma.auditLog, "create", async () => ({}));
  patch(prisma, "$transaction", async (work: any) => {
    transactions++;
    return work({
      user: { create: async ({ data }: any) => {
        assert.equal(data.organizationId, organizationId);
        assert.equal(data.role, Role.EMPLOYEE);
        storedHashes.push(data.passwordHash);
        return { id: "synthetic-employee-user-" + storedHashes.length };
      } },
      employee: { create: async ({ data }: any) => ({ id: data.userId, employeeCode: data.employeeCode }) },
      employeeMovement: { create: async () => ({}) },
      auditLog: { create: async () => ({}) },
    });
  });
  const app = express();
  app.use(express.json());
  app.use(hr);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    restored.forEach(restore => restore());
  });
  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const bearer = jwt.sign({ userId, organizationId, role: Role.SUPER_ADMIN }, env.JWT_ACCESS_SECRET, { expiresIn: "5m" });
  const row = { employeeCode: "EMP-TEST-1", name: "Synthetic Employee", email: "employee1@example.test", branchId: "cm123456789012345678901234", departmentId: "cm123456789012345678901235", designationId: "cm123456789012345678901236", joiningDate: "2026-12-01", employmentType: "FULL_TIME" };
  async function post(path: string, body: unknown) {
    const res = await fetch(origin + path, { method: "POST", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  }
  for (const password of [undefined, "", "short", 123456789012, " ".repeat(10), "ChangeMe123!", "界".repeat(25)]) {
    const denied = await post("/hr/employees", { ...row, password });
    assert.equal(denied.status, 422);
    assert.equal(transactions, 0);
    assert.equal(relationReads, 0);
  }
  const initial = "synthetic-" + "A".repeat(16);
  const second = { ...row, employeeCode: "EMP-TEST-2", email: "employee2@example.test" };
  const missing = await post("/hr/import/employees", { rows: [{ ...row, password: initial }, second] });
  assert.equal(missing.status, 422);
  const duplicate = await post("/hr/import/employees", { rows: [{ ...row, password: initial }, { ...second, password: initial }] });
  assert.equal(duplicate.status, 422);
  assert.equal(duplicate.body.error.code, "DUPLICATE_IMPORT_PASSWORD");
  assert.doesNotMatch(JSON.stringify(duplicate.body), new RegExp(initial));
  assert.equal(transactions, 0);
  assert.equal(relationReads, 0);

  const single = await post("/hr/employees", { ...row, password: initial });
  assert.equal(single.status, 201);
  assert.equal(await bcrypt.compare(initial, storedHashes[0]!), true);
  const credentials = ["synthetic-" + "B".repeat(16), "synthetic-" + "C".repeat(16)];
  const bulk = await post("/hr/import/employees", { rows: [{ ...row, password: credentials[0] }, { ...second, password: credentials[1] }] });
  assert.equal(bulk.status, 201);
  assert.equal(bulk.body.meta.imported, 2);
  assert.equal(transactions, 2);
  assert.equal(storedHashes.length, 3);
  assert.equal(await bcrypt.compare(credentials[0]!, storedHashes[1]!), true);
  assert.equal(await bcrypt.compare(credentials[1]!, storedHashes[2]!), true);
  assert.doesNotMatch(JSON.stringify({ single, bulk }), /passwordHash|synthetic-[ABC]{16}/);
});
