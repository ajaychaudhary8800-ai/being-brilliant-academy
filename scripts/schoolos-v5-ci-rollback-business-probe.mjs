import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";

const target = new URL(process.env.DATABASE_URL || "");
assert.equal(target.hostname, "pg");
assert.equal(target.pathname, "/schoolos_synthetic");
assert.equal(process.env.NODE_ENV, "test");
const mode = process.env.PROBE_MODE;
assert.ok(["seed", "upgrade", "rollback", "reforward"].includes(mode));
const password = process.env.PROBE_PASSWORD;
assert.ok(password && password.length >= 24);
const db = new PrismaClient();
const slug = "synthetic-rollback-school", email = "admin@rollback.example.test";
const planCode = "SYNTHETIC_ROLLBACK_PLAN";
const now = new Date(), past = new Date(Date.now() - 86400000), future = new Date(Date.now() + 86400000);
const endpoint = "http://127.0.0.1:4000/api/v1";
async function request(path, token, method = "GET", body) {
  const response = await fetch(endpoint + path, {
    method, signal: AbortSignal.timeout(20000),
    headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json() };
}
async function main() {
  if (mode === "seed") {
    const hash = await bcrypt.hash(password, 12);
    await db.$transaction(async tx => {
      const plan = await tx.saaSPlan.create({ data: {
        code: planCode, name: "Synthetic rollback plan",
        limits: { branches: 1, users: 2, students: 1 }, entitlements: { finance: true },
      } });
      const org = await tx.organization.create({ data: {
        slug, email, name: "Synthetic rollback school", groupLabelType: "SECTION",
        subscriptionStatus: "ACTIVE", subscriptionPlan: planCode, subscriptionEndsAt: future,
        settings: { commercialEntitlements: { enforce: true } },
      } });
      const organizationId = org.id;
      await tx.saaSSubscription.create({ data: { organizationId, planId: plan.id, status: "ACTIVE", billingCycle: "ANNUAL", currentPeriodStart: past, currentPeriodEnd: future } });
      await tx.user.create({ data: { organizationId, email, name: "Synthetic Admin", passwordHash: hash, role: "SUPER_ADMIN", emailVerifiedAt: now } });
      const session = await tx.academicSession.findFirstOrThrow({ where: { organizationId, isCurrent: true } });
      const branch = await tx.branch.create({ data: { organizationId, branchCode: "ROLLBACK", branchName: "Synthetic Campus" } });
      const course = await tx.course.create({ data: { organizationId, branchId: branch.id, title: "Class 8", slug: slug + "-class", courseCode: "ROLLBACK-CLASS", fullDescription: "Synthetic compatibility fixture", regularPricePaise: 0 } });
      await tx.batch.create({ data: { organizationId, branchId: branch.id, courseId: course.id, code: "ROLLBACK-BATCH", name: "Class 8 A", academicSession: session.name, academicSessionId: session.id, startsAt: session.startsAt, capacity: 10 } });
    });
  }
  const org = await db.organization.findUniqueOrThrow({ where: { slug } });
  const organizationId = org.id;
  const batch = await db.batch.findFirstOrThrow({ where: { organizationId }, include: { session: true } });
  const login = await request("/auth/login", null, "POST", { organization: slug, email, password, portal: "admin", rememberMe: false });
  assert.equal(login.status, 200);
  const token = login.data.data.accessToken;
  assert.equal(login.data.data.user.organizationId, organizationId);
  const add = async i => request("/admin/students/import", token, "POST", { rows: [{
    admissionNo: "RB-" + i, rollNo: String(i), name: "Synthetic Student " + i,
    gender: "OTHER", dateOfBirth: "2015-01-01", fatherName: "Synthetic Parent",
    motherName: "Synthetic Parent", parentMobile: "9999999999", address: "Synthetic address",
    email: "student" + i + "@rollback.example.test", password: crypto.randomUUID(),
    branchId: batch.branchId, batchId: batch.id, academicSession: batch.session.name,
    admissionDate: batch.session.startsAt.toISOString().slice(0, 10),
  }] });
  if (mode === "seed") {
    const created = await add(1);
    assert.equal(created.status, 201);
    assert.equal(created.data.data.createdCount, 1);
  }
  if (mode === "upgrade") {
    // Synthetic paid license ledger, no provider call or real money movement.
    await db.$transaction(async tx => {
      const subscription = await tx.saaSSubscription.findUniqueOrThrow({ where: { organizationId } });
      const quote = await tx.schoolOSQuotation.create({ data: {
        quoteNo: "SYNTHETIC-ROLLBACK-Q", organizationId, clientName: "Synthetic fixture",
        planCode, billingCycle: "ANNUAL", status: "PAID", validUntil: future,
        pricingSnapshot: {}, subtotalPaise: 100, taxRateBps: 0, taxPaise: 0,
        totalPaise: 100, createdBy: "synthetic", updatedBy: "synthetic",
      } });
      const invoice = await tx.saaSInvoice.create({ data: {
        organizationId, subscriptionId: subscription.id, planId: subscription.planId,
        invoiceNo: "SYNTHETIC-ROLLBACK-I", amountPaise: 100, totalPaise: 100,
        status: "PAID", schoolOSQuoteId: quote.id, periodStart: past, periodEnd: future,
      } });
      await tx.schoolOSAddonLicense.createMany({ data: ["users", "students"].map(code => ({
        organizationId, invoiceId: invoice.id, quoteId: quote.id, category: "CAPACITY",
        code, units: 1, periodStart: past, periodEnd: future,
      })) });
    });
    const created = await add(2);
    assert.equal(created.status, 201);
    assert.equal(created.data.data.createdCount, 1);
  }
  const expected = mode === "seed" ? 1 : 2;
  const listed = await request("/admin/students?limit=100&sortBy=admissionNo&sortOrder=asc", token);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.data.data.map(row => row.admissionNo), Array.from({ length: expected }, (_, i) => "RB-" + (i + 1)));
  assert.equal(await db.studentProfile.count({ where: { organizationId, status: "ACTIVE" } }), expected);
  assert.equal(await db.user.count({ where: { organizationId, isActive: true } }), expected + 1);
  assert.equal(await db.studentAcademicEnrollment.count({ where: { organizationId, batchId: batch.id, status: "ACTIVE", source: "IMPORT" } }), expected);
  if (mode !== "seed") {
    const denied = await add(3);
    assert.equal(denied.status, 207);
    assert.equal(denied.data.data.createdCount, 0);
    assert.equal(await db.user.count({ where: { organizationId, email: "student3@rollback.example.test" } }), 0);
    assert.equal(await db.schoolOSAddonLicense.count({ where: { organizationId } }), 2);
  }
  console.log("V5_EXACT_ROLLBACK_" + mode.toUpperCase() + "_BUSINESS_RECORDS=PASS");
}
try { await main(); } catch { console.error("V5_EXACT_ROLLBACK_" + mode.toUpperCase() + "_BUSINESS_RECORDS=FAIL"); process.exitCode = 1; } finally { await db.$disconnect(); }
