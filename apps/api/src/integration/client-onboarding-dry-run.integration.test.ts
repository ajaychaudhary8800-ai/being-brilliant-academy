import "express-async-errors";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { OrganizationSubscriptionStatus, Role } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { env } from "../config.js";
import { errorHandler } from "../lib/http.js";
import { systemPrisma } from "../lib/prisma.js";
import admin from "../routes/admin.js";
import attendance from "../routes/attendance.js";
import attendanceLeaveEnforcement from "../routes/attendance-leave-enforcement.js";
import organizationProvisioning from "../routes/organization-provisioning.js";

const enabled = process.env.RUN_POSTGRES_INTEGRATION === "1";

function assertSafeTarget() {
  const configured = process.env.TEST_DATABASE_URL;
  let parsed: URL | null = null;
  try { parsed = configured ? new URL(configured) : null; } catch { parsed = null; }
  const name = parsed?.pathname.replace(/^\//, "") ?? "";
  if (
    !configured
    || process.env.DATABASE_URL !== configured
    || !parsed
    || !["postgres:", "postgresql:"].includes(parsed.protocol)
    || !new Set(["localhost", "127.0.0.1", "::1"]).has(parsed.hostname)
    || !/(^|[_-])(test|integration)([_-]|$)/i.test(name)
  ) {
    throw new Error("Refusing client-onboarding dry run outside a local TEST_DATABASE_URL");
  }
}

async function request(
  port: number,
  path: string,
  bearer: string,
  options: { method?: string; body?: unknown } = {},
) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: options.method ?? "GET",
    headers: {
      Authorization: `Bearer ${bearer}`,
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) as any : null,
  };
}

test("real PostgreSQL completes the full client onboarding dry run to READY / 100%", { skip: !enabled, timeout: 120_000 }, async () => {
  assertSafeTarget();

  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const slug = `client-dryrun-${suffix}`;
  const planCode = `DRYRUN_${suffix.toUpperCase()}`;
  const tenantAdminEmail = `client-admin-${suffix}@example.test`;
  const managerEmail = `branch-manager-${suffix}@example.test`;
  const platformEmail = `platform-dryrun-${suffix}@example.test`;
  const otherOrganizationId = `client-dryrun-other-${suffix}`;

  let server: Server | undefined;
  let platformUserId: string | undefined;
  let organizationId: string | undefined;
  let tenantAdminId: string | undefined;
  let branchId: string | undefined;
  let managerUserId: string | undefined;

  try {
    const platformOrganization = await systemPrisma.organization.findUnique({
      where: { id: "org_default" },
      select: {
        id: true,
        isActive: true,
        deletedAt: true,
        subscriptionStatus: true,
        trialEndsAt: true,
        subscriptionEndsAt: true,
      },
    });
    assert.ok(platformOrganization, "fresh migration database must contain org_default");
    assert.equal(platformOrganization.isActive, true);
    assert.equal(platformOrganization.deletedAt, null);

    const platformUser = await systemPrisma.user.create({
      data: {
        organizationId: "org_default",
        email: platformEmail,
        passwordHash: "integration-only",
        name: "Client Dry Run Platform Admin",
        role: Role.SUPER_ADMIN,
        emailVerifiedAt: new Date(),
      },
    });
    platformUserId = platformUser.id;

    await systemPrisma.saaSPlan.create({
      data: {
        code: planCode,
        name: "Client Dry Run Plan",
        description: "Integration-only plan for the onboarding dry run",
        monthlyPricePaise: 100_000,
        annualPricePaise: 1_000_000,
        trialDays: 14,
        currency: "INR",
        taxRateBps: 1800,
        entitlements: { "*": true },
        limits: { branches: 2, users: 25, students: 500 },
        isActive: true,
      },
    });

    const application = express();
    application.use(express.json());
    application.use("/api/v1", organizationProvisioning);
    application.use("/api/v1/attendance", attendanceLeaveEnforcement);
    application.use("/api/v1/attendance", attendance);
    application.use("/api/v1/admin", admin);
    application.use(errorHandler);

    server = application.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server!.once("listening", resolve);
      server!.once("error", reject);
    });
    const port = (server.address() as AddressInfo).port;

    const platformToken = jwt.sign(
      { userId: platformUser.id, role: Role.SUPER_ADMIN, organizationId: "org_default" },
      env.JWT_ACCESS_SECRET,
      { expiresIn: "5m" },
    );

    const provisioned = await request(port, "/api/v1/platform/organizations", platformToken, {
      method: "POST",
      body: {
        name: "Client Dry Run Academy",
        legalName: "Client Dry Run Academy Private Limited",
        email: `client-${suffix}@example.test`,
        phone: "9876543210",
        primaryColor: "#14532D",
        secondaryColor: "#0F172A",
        timezone: "Asia/Kolkata",
        locale: "en-IN",
        currency: "INR",
        academicYearStartMonth: 4,
        slug,
        subscriptionStatus: OrganizationSubscriptionStatus.ACTIVE,
        subscriptionPlan: planCode,
        subscriptionEndsAt: "2030-03-31T23:59:59.000Z",
        adminName: "Dry Run Client Admin",
        adminEmail: tenantAdminEmail,
        adminPassword: "DryRun-Admin-123!",
        sendSetupEmail: false,
        settings: {},
      },
    });

    assert.equal(provisioned.status, 201, JSON.stringify(provisioned.body));
    organizationId = provisioned.body.data.organization.id;
    tenantAdminId = provisioned.body.data.admin.id;
    assert.equal(provisioned.body.data.organization.slug, slug);
    assert.equal(provisioned.body.data.subscription.plan.code, planCode);
    assert.equal(provisioned.body.data.subscription.status, OrganizationSubscriptionStatus.ACTIVE);

    const tenantToken = jwt.sign(
      { userId: tenantAdminId, role: Role.SUPER_ADMIN, organizationId },
      env.JWT_ACCESS_SECRET,
      { expiresIn: "5m" },
    );

    const initial = await request(port, `/api/v1/platform/organizations/${organizationId}/onboarding`, platformToken);
    assert.equal(initial.status, 200, JSON.stringify(initial.body));
    assert.equal(initial.body.data.readiness.status, "IN_PROGRESS");
    assert.equal(initial.body.data.readiness.percent, 43);
    assert.equal(initial.body.data.access.sharedPath, `/login/admin?workspace=${slug}`);
    assert.equal(initial.body.data.subscription.valid, true);
    assert.equal(initial.body.data.subscription.aligned, true);
    assert.equal(initial.body.data.administrator.email, tenantAdminEmail);
    assert.equal(initial.body.data.activeBranches, 0);

    const branchPayload = {
      branchCode: `DR-${suffix.slice(0, 6).toUpperCase()}`,
      branchName: "Main Campus",
      address: "101 Dry Run Road",
      city: "Ghaziabad",
      state: "Uttar Pradesh",
      pincode: "201001",
      phone: "9876543210",
      email: `campus-${suffix}@example.test`,
      managerName: "Dry Run Branch Manager",
      managerEmail,
      openingDate: "2026-04-01",
      isActive: true,
    };
    // Real PostgreSQL race: three simultaneous requests attempt to provision
    // the SAME branch and manager. Serializable retries and DB uniqueness must
    // deliver exactly one committed graph and no duplicate setup/audit records.
    const attempts = await Promise.all(Array.from({ length: 3 }, () =>
      request(port, "/api/v1/admin/branches", tenantToken, {
        method: "POST", body: branchPayload,
      }),
    ));
    const winners = attempts.filter(result => result.status === 201);
    const rejected = attempts.filter(result => result.status === 409);
    assert.equal(winners.length, 1, JSON.stringify(attempts));
    assert.equal(rejected.length, 2, JSON.stringify(attempts));
    for (const rejectedAttempt of rejected) {
      assert.ok(["BRANCH_CODE_EXISTS", "BRANCH_OR_MANAGER_EXISTS", "BRANCH_PROVISIONING_CONFLICT"]
        .includes(rejectedAttempt.body?.error?.code), JSON.stringify(rejectedAttempt.body));
    }
    const branch = winners[0]!;
    branchId = branch.body.data.id;
    managerUserId = branch.body.data.managerUserId;
    assert.ok(managerUserId);
    assert.equal(branch.body.data.branchName, "Main Campus");
    assert.equal(await systemPrisma.branch.count({
      where: { organizationId, branchCode: branchPayload.branchCode },
    }), 1);
    assert.equal(await systemPrisma.user.count({
      where: { organizationId, email: managerEmail, role: Role.BRANCH_ADMIN },
    }), 1);
    assert.equal(await systemPrisma.branchUser.count({
      where: { organizationId, branchId, userId: managerUserId },
    }), 1);
    assert.equal(await systemPrisma.auditLog.count({
      where: { organizationId, action: "BRANCH_CREATED", entityId: branchId },
    }), 1);
    assert.equal(await systemPrisma.auditLog.count({
      where: { organizationId, action: "USER_CREATED", entityId: managerUserId },
    }), 1);
    assert.ok((await systemPrisma.passwordResetToken.count({
      where: { organizationId, userId: managerUserId },
    })) <= 1, "Aborted branch attempts must not issue additional setup tokens");
    console.log("V5_BRANCH_CONCURRENT_SERIALIZABLE_PROVISIONING=PASS");

    await systemPrisma.organization.create({
      data: {
        id: otherOrganizationId,
        slug: otherOrganizationId,
        name: "Other Dry Run Tenant",
        email: `${otherOrganizationId}@example.test`,
        subscriptionStatus: OrganizationSubscriptionStatus.ACTIVE,
      },
    });
    const otherBranch = await systemPrisma.branch.create({
      data: {
        organizationId: otherOrganizationId,
        branchCode: `OT-${suffix.slice(0, 6).toUpperCase()}`,
        branchName: "Other Tenant Campus",
        isActive: true,
      },
    });

    const tenantBranches = await request(port, "/api/v1/admin/branches?limit=100", tenantToken);
    assert.equal(tenantBranches.status, 200, JSON.stringify(tenantBranches.body));
    assert.ok(tenantBranches.body.data.some((item: any) => item.id === branchId));
    assert.ok(!tenantBranches.body.data.some((item: any) => item.id === otherBranch.id), "tenant branch listing leaked a branch from another organization");
    assert.ok(tenantBranches.body.data.every((item: any) => item.id !== otherBranch.id));

    const completed = await request(port, `/api/v1/platform/organizations/${organizationId}/onboarding`, platformToken, {
      method: "PATCH",
      body: {
        dataMigration: "NOT_REQUIRED",
        training: "COMPLETE",
        targetGoLiveDate: "2026-10-01",
        goLiveApproved: true,
        notes: "Automated Step 7 client onboarding dry run.",
      },
    });

    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(completed.body.data.readiness.status, "READY");
    assert.equal(completed.body.data.readiness.readyForGoLive, true);
    assert.equal(completed.body.data.readiness.percent, 100);
    assert.equal(completed.body.data.readiness.completed, 7);
    assert.equal(completed.body.data.readiness.total, 7);
    assert.equal(completed.body.data.activeBranches, 1);
    assert.equal(completed.body.data.onboarding.dataMigration, "NOT_REQUIRED");
    assert.equal(completed.body.data.onboarding.training, "COMPLETE");
    assert.equal(completed.body.data.onboarding.goLiveApproved, true);

    const forbiddenPlatformRead = await request(
      port,
      `/api/v1/platform/organizations/${organizationId}/onboarding`,
      tenantToken,
    );
    assert.equal(forbiddenPlatformRead.status, 403);
    assert.equal(forbiddenPlatformRead.body.error.code, "PLATFORM_ADMIN_REQUIRED");

    assert.equal(await systemPrisma.auditLog.count({
      where: { organizationId, action: "ORGANIZATION_CREATED" },
    }), 1);
    assert.equal(await systemPrisma.auditLog.count({
      where: { organizationId, action: "BRANCH_CREATED", entityId: branchId },
    }), 1);
    assert.equal(await systemPrisma.auditLog.count({
      where: { organizationId, action: "CLIENT_ONBOARDING_UPDATED" },
    }), 1);
    // The existing tenant, branch admin and real JWT authentication are reused.
    // This is an operational acceptance check, not another provisioning test.
    const secondBranch = await systemPrisma.branch.create({
      data: { organizationId: organizationId!, branchCode: "SECOND-" + suffix, branchName: "Second Campus" },
    });
    const teachers = [];
    for (const [index, teacherBranch] of [branchId!, secondBranch.id].entries()) {
      const user = await systemPrisma.user.create({
        data: { organizationId: organizationId!, name: "Synthetic Teacher " + index, email: "teacher-" + index + "-" + suffix + "@example.test", passwordHash: "synthetic-hash-must-not-serialize", role: Role.TEACHER },
      });
      teachers.push(await systemPrisma.teacherProfile.create({
        data: { organizationId: organizationId!, userId: user.id, employeeNo: "SYNTH-" + index + "-" + suffix, branchId: teacherBranch },
      }));
    }
    const managerToken = jwt.sign(
      { userId: managerUserId, role: Role.BRANCH_ADMIN, organizationId },
      env.JWT_ACCESS_SECRET, { expiresIn: "5m" },
    );
    const endpoint = "/api/v1/attendance/teachers/records";
    const makeRecord = (teacherId: string, date: string) => request(port, endpoint, tenantToken, {
      method: "POST", body: { teacherId, date, status: "PRESENT", checkIn: date + "T03:30:00Z", checkOut: date + "T09:30:00Z" },
    });
    const local = await makeRecord(teachers[0]!.id, "2026-12-01");
    const remote = await makeRecord(teachers[1]!.id, "2026-12-02");
    assert.equal(local.status, 201, JSON.stringify(local.body));
    assert.equal(remote.status, 201, JSON.stringify(remote.body));
    const ownList = await request(port, endpoint, managerToken);
    assert.equal(ownList.status, 200);
    assert.deepEqual(ownList.body.data.map((row: any) => row.id), [local.body.data.id]);
    assert.deepEqual(Object.keys(ownList.body.data[0].teacher.user).sort(), ["id", "name"]);
    const allList = await request(port, endpoint, tenantToken);
    assert.equal(allList.status, 200);
    assert.equal(allList.body.data.length, 2);
    assert.doesNotMatch(JSON.stringify(allList.body), /passwordHash|synthetic-hash-must-not-serialize/);
    const rejectedReassignment = await request(port, endpoint + "/" + remote.body.data.id, managerToken, {
      method: "PATCH", body: { teacherId: teachers[0]!.id },
    });
    assert.equal(rejectedReassignment.status, 403);
    const rejectedTime = await request(port, endpoint + "/" + local.body.data.id, managerToken, {
      method: "PATCH", body: { checkOut: "2026-12-01T03:00:00Z" },
    });
    assert.equal(rejectedTime.status, 422);
    assert.equal(rejectedTime.body.error.code, "INVALID_TIMES");
    const correction = await request(port, endpoint + "/" + local.body.data.id, managerToken, {
      method: "PATCH", body: { checkOut: "2026-12-01T10:00:00Z" },
    });
    assert.equal(correction.status, 200);
    const persistedRemote = await systemPrisma.teacherAttendance.findUniqueOrThrow({ where: { id: remote.body.data.id } });
    assert.equal(persistedRemote.teacherId, teachers[1]!.id);
    const persistedLocal = await systemPrisma.teacherAttendance.findUniqueOrThrow({ where: { id: local.body.data.id } });
    assert.equal(persistedLocal.checkOut?.toISOString(), "2026-12-01T10:00:00.000Z");
    console.log("V5_SCHOOL_TEACHER_ATTENDANCE_HTTP_POSTGRES=PASS");
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));

    if (organizationId) {
      await systemPrisma.tenantAccessAudit.deleteMany({ where: { organizationId } });
      await systemPrisma.passwordResetToken.deleteMany({ where: { organizationId } });
      await systemPrisma.branchUser.deleteMany({ where: { organizationId } });
      await systemPrisma.session.deleteMany({ where: { organizationId } });
      await systemPrisma.auditLog.deleteMany({ where: { organizationId } });
      await systemPrisma.teacherAttendance.deleteMany({ where: { organizationId } });
      await systemPrisma.teacherProfile.deleteMany({ where: { organizationId } });
      await systemPrisma.branch.deleteMany({ where: { organizationId } });
      await systemPrisma.saaSSubscription.deleteMany({ where: { organizationId } });
      await systemPrisma.user.deleteMany({ where: { organizationId } });
    }

    await systemPrisma.branch.deleteMany({ where: { organizationId: otherOrganizationId } });
    // Keep the deferred academic-session trigger disabled only inside this
    // single transaction. The previous two separate non-transactional ALTER
    // commands raced with other PostgreSQL integration suites and caused
    // intermittent 23514 "exactly one current academic session" cleanup
    // failures even though no onboarding behavior was failing.
    await systemPrisma.$transaction(async tx => {
      await tx.$executeRawUnsafe('ALTER TABLE "AcademicSession" DISABLE TRIGGER "AcademicSession_exactly_one_current"');
      try {
        if (organizationId) {
          await tx.academicSession.deleteMany({ where: { organizationId } });
          await tx.organization.deleteMany({ where: { id: organizationId } });
        }
        await tx.academicSession.deleteMany({ where: { organizationId: otherOrganizationId } });
        await tx.organization.deleteMany({ where: { id: otherOrganizationId } });
      } finally {
        await tx.$executeRawUnsafe('ALTER TABLE "AcademicSession" ENABLE TRIGGER "AcademicSession_exactly_one_current"');
      }
    });

    if (platformUserId) {
      await systemPrisma.tenantAccessAudit.deleteMany({ where: { userId: platformUserId } });
      await systemPrisma.user.deleteMany({ where: { id: platformUserId } });
    }

    await systemPrisma.saaSPlan.deleteMany({ where: { code: planCode } });
  }
});
