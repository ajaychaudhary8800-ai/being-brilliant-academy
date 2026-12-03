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
import { prisma, systemPrisma } from "../lib/prisma.js";
import { tenantContext } from "../lib/tenant-context.js";
import { assertAdmissionCommercialCapacity, commercialAccessSnapshot } from "../lib/saas-commercial.js";
import admin from "../routes/admin.js";
import adminStudents from "../routes/admin-students.js";
import adminFees from "../routes/admin-fees.js";
import { onlyPaths } from "../lib/scoped-router.js";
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

test("real PostgreSQL completes the full client onboarding dry run to READY / 100%", { skip: !enabled, timeout: 420_000 }, async () => {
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
        limits: { branches: 2, users: 350, students: 500 },
        isActive: true,
      },
    });

    const application = express();
    application.use(express.json());
    application.use("/api/v1", organizationProvisioning);
    application.use("/api/v1/attendance", attendanceLeaveEnforcement);
    application.use("/api/v1/attendance", attendance);
    application.use("/api/v1/admin", onlyPaths(["/fees"], adminFees));
    application.use("/api/v1/admin", adminStudents);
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

    // A legacy tenant with enforcement enabled but no SaaSSubscription must
    // read the global plan by code inside its own scoped transaction.
    await systemPrisma.organization.update({ where: { id: otherOrganizationId }, data: { subscriptionPlan: planCode, settings: { commercialEntitlements: { enforce: true } } } });
    await tenantContext.run({ organizationId: otherOrganizationId, userId: platformUser.id, role: Role.SUPER_ADMIN }, () => prisma.$transaction(async tx => {
      const snapshot = await commercialAccessSnapshot(otherOrganizationId, tx);
      assert.equal(snapshot.enforcementEnabled, true);
      assert.equal(snapshot.subscription, null);
      assert.equal(snapshot.plan?.code, planCode);
      assert.equal(snapshot.usage.branches, 1);
      await assertAdmissionCommercialCapacity(tx, otherOrganizationId, { users: 0, students: 0, branches: 1 });
    }));
    console.log("V5_SCHOOL_SCOPED_FALLBACK_PLAN_HTTP_POSTGRES=PASS");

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

    // Exercise the actual admission/import, attendance and collection routes
    // against the provisioned synthetic tenant rather than mocking persistence.
    await systemPrisma.organization.update({ where: { id: organizationId! }, data: { groupLabelType: "SECTION" } });
    const schoolSession = await systemPrisma.academicSession.findFirstOrThrow({ where: { organizationId, isCurrent: true } });
    const schoolAdminToken = jwt.sign({ userId: tenantAdminId, role: Role.SUPER_ADMIN, organizationId }, env.JWT_ACCESS_SECRET, { expiresIn: "10m" });
    const schoolManagerToken = jwt.sign({ userId: managerUserId, role: Role.BRANCH_ADMIN, organizationId }, env.JWT_ACCESS_SECRET, { expiresIn: "10m" });
    const attendanceDate = schoolSession.startsAt.toISOString().slice(0, 10);
    const sections: Array<{ id: string; courseId: string; studentIds: string[]; userIds: string[] }> = [];
    for (let section = 0; section < 6; section++) {
      const course = await systemPrisma.course.create({ data: {
        organizationId: organizationId!, branchId: branchId!, title: "Class " + (section + 6),
        slug: slug + "-class-" + section, courseCode: "SCH-" + suffix + "-" + section,
        fullDescription: "Synthetic school acceptance", regularPricePaise: 0,
      } });
      const batch: { id: string } = await systemPrisma.batch.create({ data: {
        organizationId: organizationId!, branchId: branchId!, courseId: course.id,
        name: course.title + " A", code: "SCH-" + suffix + "-" + section,
        academicSession: schoolSession.name, academicSessionId: schoolSession.id,
        startsAt: schoolSession.startsAt, capacity: 50, teacherId: teachers[0]!.id,
      } });
      const rows: Array<{ admissionNo: string; rollNo: string; name: string; gender: string; dateOfBirth: string; fatherName: string; motherName: string; parentMobile: string; email: string; password: string; address: string; branchId: string | undefined; batchId: string; academicSession: string; admissionDate: string }> = Array.from({ length: 50 }, (_, i) => {
        const index = section * 50 + i + 1;
        return {
          admissionNo: "SCH-" + suffix + "-" + String(index).padStart(3, "0"),
          rollNo: String(i + 1), name: "Synthetic Student " + index, gender: "OTHER",
          dateOfBirth: "2015-01-01", fatherName: "Synthetic Parent", motherName: "Synthetic Parent",
          parentMobile: "9999999999", email: "school-" + suffix + "-" + index + "@example.test",
          password: crypto.randomUUID(), address: "Synthetic address",
          branchId, batchId: batch.id, academicSession: schoolSession.name, admissionDate: attendanceDate,
        };
      });
      const imported = await request(port, "/api/v1/admin/students/import", schoolAdminToken, { method: "POST", body: { rows } });
      assert.equal(imported.status, 201, "section import must succeed");
      assert.equal(imported.body.data.createdCount, 50);
      assert.equal(imported.body.data.errorCount, 0);
      const roster = await request(port, "/api/v1/admin/students?" + new URLSearchParams({ batchId: batch.id, status: "ACTIVE", limit: "100", page: "1", sortBy: "admissionNo", sortOrder: "asc" }), schoolManagerToken);
      assert.equal(roster.status, 200);
      assert.equal(roster.body.meta.total, 50);
      assert.equal(roster.body.data.length, 50);
      const studentIds = roster.body.data.map((row: any) => row.id as string);
      const userIds = roster.body.data.map((row: any) => row.user.id as string);
      assert.equal(new Set(userIds).size, 50);
      assert.deepEqual(roster.body.data.map((row: any) => row.admissionNo), rows.map(row => row.admissionNo.toUpperCase()));
      sections.push({ id: batch.id, courseId: course.id, studentIds, userIds });
      const marked = await request(port, "/api/v1/attendance/bulk", schoolManagerToken, { method: "POST", body: {
        batchId: batch.id, date: attendanceDate, records: userIds.map((studentId: string, i: number) => ({ studentId, status: i === 0 ? "ABSENT" : "PRESENT" })),
      } });
      assert.equal(marked.status, 201, "section bulk attendance must succeed");
      assert.equal(marked.body.data.length, 50);
      if (section === 0) {
        const replay = await request(port, "/api/v1/attendance/bulk", schoolManagerToken, { method: "POST", body: { batchId: batch.id, date: attendanceDate, records: [{ studentId: userIds[0], status: "PRESENT" }] } });
        assert.equal(replay.status, 409);
      }
    }
    assert.equal(await systemPrisma.studentProfile.count({ where: { organizationId } }), 300);
    assert.equal(await systemPrisma.studentAcademicEnrollment.count({ where: { organizationId, status: "ACTIVE", source: "IMPORT" } }), 300);
    assert.equal(await systemPrisma.attendance.count({ where: { organizationId } }), 300);
    assert.equal(await systemPrisma.attendance.count({ where: { organizationId, status: "PRESENT" } }), 294);
    assert.equal(await systemPrisma.attendance.count({ where: { organizationId, status: "ABSENT" } }), 6);
    const allUserIds: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const listed = await request(port, "/api/v1/admin/students?" + new URLSearchParams({ status: "ACTIVE", limit: "100", page: String(page), sortBy: "admissionNo", sortOrder: "asc" }), schoolManagerToken);
      assert.equal(listed.status, 200);
      assert.equal(listed.body.meta.total, 300);
      assert.equal(listed.body.meta.totalPages, 3);
      assert.equal(listed.body.data.length, 100);
      allUserIds.push(...listed.body.data.map((row: any) => row.user.id));
    }
    assert.deepEqual(new Set(allUserIds), new Set(sections.flatMap(section => section.userIds)));
    assert.equal(allUserIds.length, 300);
    console.log("V5_SCHOOL_300_STUDENT_IMPORT_ATTENDANCE_HTTP_POSTGRES=PASS");

    // Use one actual student fee and a cash collection as a representative
    // financial workflow. No provider network or real payment is involved.
    const first = sections[0]!;
    const fee = await request(port, "/api/v1/admin/fees", schoolManagerToken, { method: "POST", body: {
      studentId: first.studentIds[0], branchId, batchId: first.id, courseId: first.courseId,
      feeHead: "Synthetic Tuition", totalPaise: 100000, dueDate: attendanceDate,
    } });
    assert.equal(fee.status, 201);
    const payment = await request(port, "/api/v1/admin/fees/" + fee.body.data.id + "/collect", schoolManagerToken, { method: "POST", body: {
      amountPaise: 40000, paymentDate: attendanceDate + "T12:00", paymentMode: "CASH",
      transactionId: "SCHOOL-SYNTH-" + suffix,
    } });
    assert.equal(payment.status, 201);
    const ledger = await request(port, "/api/v1/admin/fees/student/" + first.studentIds[0] + "/ledger", schoolManagerToken);
    assert.equal(ledger.status, 200);
    assert.equal(ledger.body.data.length, 1);
    assert.equal(ledger.body.data[0].amountPaidPaise, 40000);
    assert.equal(ledger.body.data[0].balancePaise, 60000);
    assert.equal(ledger.body.data[0].status, "PARTIAL");
    assert.equal(ledger.body.data[0].payments.length, 1);
    const report = await request(port, "/api/v1/admin/fees/reports?" + new URLSearchParams({ from: attendanceDate, to: attendanceDate, branchId: branchId! }), schoolManagerToken);
    assert.equal(report.status, 200);
    assert.equal(report.body.data.grossCollectedPaise, 40000);
    assert.equal(report.body.data.netEffectiveCollectionPaise, 40000);
    console.log("V5_SCHOOL_FEE_COLLECTION_HTTP_POSTGRES=PASS");

    // Reuse the paid fee to check institution-calendar export and the
    // historical ledger after a real academic transfer to another campus.
    const receipt = ledger.body.data[0].payments[0].receiptNumber as string;
    assert.ok(receipt);
    const exportCollection = (token: string, requestedBranch: string, format: "excel" | "pdf", date = attendanceDate) =>
      fetch("http://127.0.0.1:" + port + "/api/v1/admin/fees/export?" + new URLSearchParams({ from: date, to: date, branchId: requestedBranch, format }), {
        headers: { Authorization: "Bearer " + token },
      });
    for (const format of ["excel", "pdf"] as const) {
      const exportResponse = await exportCollection(schoolManagerToken, branchId!, format);
      assert.equal(exportResponse.status, 200);
      assert.match(exportResponse.headers.get("content-type") ?? "", format === "pdf" ? /application\/pdf/ : /application\/vnd\.ms-excel/);
      const exported = await exportResponse.text();
      assert.ok(exported.includes(receipt), "same-day export must include the actual collected receipt");
      assert.ok(exported.includes(attendanceDate), "export must show the institution calendar date");
    }
    const deniedExport = await exportCollection(schoolManagerToken, secondBranch.id, "excel");
    assert.equal(deniedExport.status, 403);
    const tomorrow = new Date(schoolSession.startsAt.getTime() + 86400000).toISOString().slice(0, 10);
    const excluded = await exportCollection(schoolManagerToken, branchId!, "excel", tomorrow);
    assert.equal(excluded.status, 200);
    assert.ok(!(await excluded.text()).includes(receipt), "another day's export must exclude the receipt");

    const destinationUser = await systemPrisma.user.create({
      data: { organizationId: organizationId!, role: Role.BRANCH_ADMIN, name: "Synthetic Destination Manager", email: "destination-manager-" + suffix + "@example.test", passwordHash: "integration-only-invalid-login" },
    });
    await systemPrisma.branchUser.create({ data: { organizationId: organizationId!, branchId: secondBranch.id, userId: destinationUser.id } });
    const destinationToken = jwt.sign({ userId: destinationUser.id, role: Role.BRANCH_ADMIN, organizationId }, env.JWT_ACCESS_SECRET, { expiresIn: "10m" });
    const destinationCourse = await systemPrisma.course.create({ data: {
      organizationId: organizationId!, branchId: secondBranch.id, title: "Class 6", slug: slug + "-destination",
      courseCode: "SCH-DEST-" + suffix, fullDescription: "Synthetic transfer acceptance", regularPricePaise: 0,
    } });
    const destinationBatch: { id: string } = await systemPrisma.batch.create({ data: {
      organizationId: organizationId!, branchId: secondBranch.id, courseId: destinationCourse.id,
      name: "Class 6 B", code: "SCH-DEST-" + suffix, academicSession: schoolSession.name,
      academicSessionId: schoolSession.id, startsAt: schoolSession.startsAt, capacity: 50, teacherId: teachers[1]!.id,
    } });
    const studentId = first.studentIds[0]!;
    const transfer = await request(port, "/api/v1/admin/students/" + studentId + "/academic-transitions", schoolAdminToken, { method: "POST", body: {
      type: "TRANSFERRED", targetBatchId: destinationBatch.id, effectiveDate: tomorrow, rollNo: "1", reason: "Synthetic school branch transfer",
    } });
    assert.equal(transfer.status, 201, JSON.stringify(transfer.body));
    const destinationFee = await request(port, "/api/v1/admin/fees", destinationToken, { method: "POST", body: {
      studentId, branchId: secondBranch.id, batchId: destinationBatch.id, courseId: destinationCourse.id,
      feeHead: "Synthetic Destination Tuition", totalPaise: 50000, dueDate: tomorrow,
    } });
    assert.equal(destinationFee.status, 201, JSON.stringify(destinationFee.body));
    const ledgerPath = "/api/v1/admin/fees/student/" + studentId + "/ledger";
    const destinationLedger = await request(port, ledgerPath, destinationToken);
    assert.equal(destinationLedger.status, 200);
    assert.deepEqual(destinationLedger.body.data.map((row: any) => row.id), [destinationFee.body.data.id]);
    assert.ok(!JSON.stringify(destinationLedger.body).includes(receipt), "destination manager must not receive historical branch receipts");
    const fullLedger = await request(port, ledgerPath, schoolAdminToken);
    assert.equal(fullLedger.status, 200);
    assert.deepEqual(new Set(fullLedger.body.data.map((row: any) => row.id)), new Set([fee.body.data.id, destinationFee.body.data.id]));
    const sourceLedger = await request(port, ledgerPath, schoolManagerToken);
    assert.equal(sourceLedger.status, 403, "source-only manager cannot access the current student ledger");
    const persistedFee = await systemPrisma.fee.findUniqueOrThrow({ where: { id: fee.body.data.id } });
    assert.equal(persistedFee.branchId, branchId, "transfer must not rewrite historical fee ownership");
    assert.equal(persistedFee.amountPaidPaise, 40000);
    console.log("V5_SCHOOL_FEE_EXPORT_AND_TRANSFER_SCOPE_HTTP_POSTGRES=PASS");
    // Actual teacher import: entire malformed request rejected before writes;
    // valid branch row succeeds; foreign branch and duplicate rows fail safely.
    const teacherImportPath = "/api/v1/admin/teachers/import";
    const teacherRow = (index: number, targetBranch = branchId!) => ({
      employeeNo: "IMPORT-" + suffix + "-" + index,
      name: "Synthetic Imported Teacher " + index,
      email: "import-teacher-" + suffix + "-" + index + "@example.test",
      password: crypto.randomUUID(),
      branchId: targetBranch,
      qualification: "Synthetic qualification",
      maxPeriodsPerDay: 6,
      isActive: true,
    });
    const validTeacher = teacherRow(1);
    const invalidTeacher = { ...teacherRow(2), password: "" };
    const rejectedTeacherImport = await request(port, teacherImportPath, schoolManagerToken, { method: "POST", body: { rows: [validTeacher, invalidTeacher] } });
    assert.equal(rejectedTeacherImport.status, 422);
    assert.equal(await systemPrisma.user.count({ where: { organizationId, email: validTeacher.email } }), 0);
    const deniedTeacher = teacherRow(3, secondBranch.id);
    const mixedTeacherImport = await request(port, teacherImportPath, schoolManagerToken, { method: "POST", body: { rows: [validTeacher, deniedTeacher, validTeacher] } });
    assert.equal(mixedTeacherImport.status, 207);
    assert.equal(mixedTeacherImport.body.data.createdCount, 1);
    assert.equal(mixedTeacherImport.body.data.errorCount, 2);
    assert.deepEqual(mixedTeacherImport.body.data.errors.map((row: any) => row.row), [3, 4]);
    assert.equal(mixedTeacherImport.body.data.errors[0].message, "You do not have access to this branch");
    assert.doesNotMatch(JSON.stringify(mixedTeacherImport.body), /passwordHash|@example.test/);
    assert.equal(await systemPrisma.user.count({ where: { organizationId, email: deniedTeacher.email } }), 0);
    const importedTeacher = await systemPrisma.teacherProfile.findFirstOrThrow({ where: { organizationId, employeeNo: validTeacher.employeeNo }, include: { user: true } });
    assert.equal(importedTeacher.branchId, branchId);
    assert.equal(importedTeacher.user.role, Role.TEACHER);
    assert.equal(importedTeacher.maxPeriodsPerDay, 6);
    assert.notEqual(importedTeacher.user.passwordHash, validTeacher.password);
    assert.match(importedTeacher.user.passwordHash ?? "", /^\$2[aby]\$/);
    const adminImport = await request(port, teacherImportPath, schoolAdminToken, { method: "POST", body: { rows: [deniedTeacher] } });
    assert.equal(adminImport.status, 201);
    assert.equal(adminImport.body.data.createdCount, 1);
    assert.equal(await systemPrisma.teacherProfile.count({ where: { organizationId, employeeNo: { startsWith: "IMPORT-" + suffix } } }), 2);
    const forbiddenTeacherToken = jwt.sign({ userId: importedTeacher.userId, role: Role.TEACHER, organizationId }, env.JWT_ACCESS_SECRET, { expiresIn: "5m" });
    const forbiddenImport = await request(port, teacherImportPath, forbiddenTeacherToken, { method: "POST", body: { rows: [teacherRow(4)] } });
    assert.equal(forbiddenImport.status, 403);
    console.log("V5_SCHOOL_TEACHER_IMPORT_HTTP_POSTGRES=PASS");

    // Preserve the existing active-user and active-student accounting.
    // Only this synthetic tenant's plan/settings are modified for the test.
    const activeUsers = await systemPrisma.user.count({ where: { organizationId, isActive: true } });
    const activeStudents = await systemPrisma.studentProfile.count({ where: { organizationId, status: "ACTIVE" } });
    const currentOrg = await systemPrisma.organization.findUniqueOrThrow({ where: { id: organizationId! }, select: { settings: true } });
    const currentSettings = (currentOrg.settings && typeof currentOrg.settings === "object" && !Array.isArray(currentOrg.settings) ? currentOrg.settings : {}) as Record<string, any>;
    await systemPrisma.organization.update({ where: { id: organizationId! }, data: { settings: { ...currentSettings, commercialEntitlements: { enforce: true } } } });
    await systemPrisma.saaSPlan.update({ where: { code: planCode }, data: { limits: { branches: 2, users: activeUsers + 1, students: activeStudents } } });
    const overStudent = {
      admissionNo: "QUOTA-" + suffix, rollNo: "99", name: "Synthetic Capacity Student",
      gender: "OTHER", dateOfBirth: "2015-01-01", fatherName: "Synthetic Parent", motherName: "Synthetic Parent",
      parentMobile: "9999999999", email: "quota-student-" + suffix + "@example.test", password: crypto.randomUUID(),
      address: "Synthetic address", branchId: secondBranch.id, batchId: destinationBatch.id,
      academicSession: schoolSession.name, admissionDate: tomorrow,
    };
    const deniedStudent = await request(port, "/api/v1/admin/students", schoolAdminToken, { method: "POST", body: overStudent });
    assert.equal(deniedStudent.status, 409, JSON.stringify(deniedStudent.body));
    assert.equal(deniedStudent.body.error.code, "PLAN_LIMIT_REACHED");
    const deniedStudentImport = await request(port, "/api/v1/admin/students/import", schoolAdminToken, { method: "POST", body: { rows: [overStudent] } });
    assert.equal(deniedStudentImport.status, 207);
    assert.equal(deniedStudentImport.body.data.createdCount, 0);
    assert.equal(deniedStudentImport.body.data.errors[0].message, "Your subscription plan capacity has been reached");
    assert.equal(await systemPrisma.user.count({ where: { organizationId, email: overStudent.email } }), 0);
    const contenders = [teacherRow(10), teacherRow(11, secondBranch.id)];
    const competing = await Promise.all(contenders.map(row => request(port, "/api/v1/admin/teachers", schoolAdminToken, { method: "POST", body: row })));
    assert.deepEqual(competing.map(row => row.status).sort(), [201, 409]);
    assert.equal(competing.find(row => row.status === 409)?.body.error.code, "PLAN_LIMIT_REACHED");
    assert.equal(await systemPrisma.user.count({ where: { organizationId, isActive: true } }), activeUsers + 1);
    const blockedTeacher = teacherRow(12);
    const inactiveTeacher = { ...teacherRow(13), isActive: false };
    const atLimit = await request(port, teacherImportPath, schoolAdminToken, { method: "POST", body: { rows: [blockedTeacher, inactiveTeacher] } });
    assert.equal(atLimit.status, 207);
    assert.equal(atLimit.body.data.createdCount, 1);
    assert.equal(atLimit.body.data.errors[0].message, "Your subscription plan capacity has been reached");
    assert.equal(await systemPrisma.user.count({ where: { organizationId, email: blockedTeacher.email } }), 0);
    assert.equal((await systemPrisma.user.findFirstOrThrow({ where: { organizationId, email: inactiveTeacher.email } })).isActive, false);
    assert.equal(await systemPrisma.user.count({ where: { organizationId, isActive: true } }), activeUsers + 1);
    console.log("V5_SCHOOL_ADMISSION_COMMERCIAL_CAPACITY_HTTP_POSTGRES=PASS");
    const inactiveTeacherProfile = await systemPrisma.teacherProfile.findFirstOrThrow({ where: { organizationId, employeeNo: inactiveTeacher.employeeNo } });
    const inactiveTeacherPath = "/api/v1/admin/teachers/" + inactiveTeacherProfile.id;
    for (const path of [inactiveTeacherPath, inactiveTeacherPath + "/status"]) {
      const denied = await request(port, path, schoolAdminToken, { method: "PATCH", body: { isActive: true } });
      assert.equal(denied.status, 409);
      assert.equal(denied.body.error.code, "PLAN_LIMIT_REACHED");
    }
    assert.equal((await systemPrisma.user.findUniqueOrThrow({ where: { id: inactiveTeacherProfile.userId } })).isActive, false);
    // Free a slot, then allow exactly one teacher reactivation. Repeated
    // activation at the limit must not consume another slot.
    const activeTeacher = await systemPrisma.teacherProfile.findFirstOrThrow({ where: { organizationId, employeeNo: { in: contenders.map(row => row.employeeNo) } } });
    assert.equal((await request(port, "/api/v1/admin/teachers/" + activeTeacher.id + "/status", schoolAdminToken, { method: "PATCH", body: { isActive: false } })).status, 204);
    assert.equal((await request(port, inactiveTeacherPath, schoolAdminToken, { method: "PATCH", body: { isActive: true } })).status, 200);
    assert.equal((await request(port, inactiveTeacherPath + "/status", schoolAdminToken, { method: "PATCH", body: { isActive: true } })).status, 204);
    // Create a controlled inactive student with the same valid admission
    // tuple as the previously blocked admission. Active usage is unchanged.
    const inactiveStudentResponse = await request(port, "/api/v1/admin/students", schoolAdminToken, { method: "POST", body: { ...overStudent, status: "INACTIVE" } });
    assert.equal(inactiveStudentResponse.status, 201, JSON.stringify(inactiveStudentResponse.body));
    const inactiveStudentId = inactiveStudentResponse.body.data.id;
    const inactiveStudentPath = "/api/v1/admin/students/" + inactiveStudentId;
    for (const path of [inactiveStudentPath, inactiveStudentPath + "/status"]) {
      const denied = await request(port, path, schoolAdminToken, { method: "PATCH", body: { status: "ACTIVE" } });
      assert.equal(denied.status, 409);
      assert.equal(denied.body.error.code, "PLAN_LIMIT_REACHED");
    }
    const inactiveStudentRecord = await systemPrisma.studentProfile.findUniqueOrThrow({ where: { id: inactiveStudentId }, include: { user: true } });
    assert.equal(inactiveStudentRecord.status, "INACTIVE");
    assert.equal(inactiveStudentRecord.user.isActive, false);
    assert.equal((await request(port, "/api/v1/admin/students/" + studentId + "/status", schoolAdminToken, { method: "PATCH", body: { status: "INACTIVE" } })).status, 200);
    assert.equal((await request(port, inactiveStudentPath + "/status", schoolAdminToken, { method: "PATCH", body: { status: "ACTIVE" } })).status, 200);
    assert.equal((await request(port, inactiveStudentPath, schoolAdminToken, { method: "PATCH", body: { status: "ACTIVE" } })).status, 200);
    assert.equal(await systemPrisma.user.count({ where: { organizationId, isActive: true } }), activeUsers + 1);
    assert.equal(await systemPrisma.studentProfile.count({ where: { organizationId, status: "ACTIVE" } }), activeStudents);
    console.log("V5_SCHOOL_REACTIVATION_COMMERCIAL_CAPACITY_HTTP_POSTGRES=PASS");

    // This fixture owns two active branches and has no free active-user
    // capacity. Exercise deferred setup without sending real setup emails.
    const branchAdmission = {
      branchCode: "CAPACITY-" + suffix, branchName: "Synthetic Capacity Branch",
      address: "Synthetic test address", city: "Test City", state: "Test State",
      pincode: "201001", phone: "9999999999", email: "branch-capacity-" + suffix + "@example.test",
      openingDate: tomorrow, deferManagerProvisioning: true,
    };
    const branchDenied = await request(port, "/api/v1/admin/branches", schoolAdminToken, { method: "POST", body: branchAdmission });
    assert.equal(branchDenied.status, 409, JSON.stringify(branchDenied.body));
    assert.equal(branchDenied.body.error.code, "PLAN_LIMIT_REACHED");
    assert.equal(await systemPrisma.branch.count({ where: { organizationId, branchCode: branchAdmission.branchCode } }), 0);
    const dormantBranch = await request(port, "/api/v1/admin/branches", schoolAdminToken, { method: "POST", body: { ...branchAdmission, isActive: false } });
    assert.equal(dormantBranch.status, 201, JSON.stringify(dormantBranch.body));
    const dormantBranchPath = "/api/v1/admin/branches/" + dormantBranch.body.data.id;
    for (const [method, path] of [["PUT", dormantBranchPath], ["PATCH", dormantBranchPath + "/status"]] as const) {
      const denied = await request(port, path, schoolAdminToken, { method, body: { isActive: true } });
      assert.equal(denied.status, 409);
      assert.equal(denied.body.error.code, "PLAN_LIMIT_REACHED");
    }
    assert.equal((await systemPrisma.branch.findUniqueOrThrow({ where: { id: dormantBranch.body.data.id } })).isActive, false);
    // Raise only the isolated fixture plan's branch limit. The branch slot
    // is now available, but the new manager would exceed active-user capacity.
    await systemPrisma.saaSPlan.update({ where: { code: planCode }, data: { limits: { branches: 3, users: activeUsers + 1, students: activeStudents } } });
    const newManager = { managerName: "Synthetic New Manager", managerEmail: "capacity-manager-" + suffix + "@example.test" };
    const atomicDenied = await request(port, "/api/v1/admin/branches", schoolAdminToken, { method: "POST", body: { ...branchAdmission, branchCode: "ATOMIC-" + suffix, deferManagerProvisioning: false, ...newManager } });
    assert.equal(atomicDenied.status, 409);
    assert.equal(atomicDenied.body.error.code, "PLAN_LIMIT_REACHED");
    assert.equal(await systemPrisma.branch.count({ where: { organizationId, branchCode: "ATOMIC-" + suffix } }), 0);
    assert.equal(await systemPrisma.user.count({ where: { organizationId, email: newManager.managerEmail } }), 0);
    assert.equal((await request(port, dormantBranchPath + "/status", schoolAdminToken, { method: "PATCH", body: { isActive: true } })).status, 200);
    const appointment = await request(port, dormantBranchPath + "/manager", schoolAdminToken, { method: "POST", body: newManager });
    assert.equal(appointment.status, 409, JSON.stringify(appointment.body));
    assert.equal(appointment.body.error.code, "PLAN_LIMIT_REACHED");
    assert.equal(await systemPrisma.user.count({ where: { organizationId, email: newManager.managerEmail } }), 0);
    assert.equal((await request(port, dormantBranchPath, schoolAdminToken, { method: "PUT", body: { isActive: true } })).status, 200);
    assert.equal(await systemPrisma.branch.count({ where: { organizationId, isActive: true } }), 3);
    console.log("V5_SCHOOL_BRANCH_COMMERCIAL_CAPACITY_HTTP_POSTGRES=PASS");

    // Direct DB writes must honor the same paid capacity as the HTTP
    // policy. All fabricated invoice/license/risk rows are rolled back in
    // this synthetic transaction; they are NOT provider settlement evidence.
    const rollbackPaidFixture = new Error("ROLLBACK_SYNTHETIC_PAID_CAPACITY_FIXTURE");
    await assert.rejects(systemPrisma.$transaction(async tx => {
      const organizationIdForTest = organizationId!;
      const subscription = await tx.saaSSubscription.findUniqueOrThrow({ where: { organizationId: organizationIdForTest } });
      const now = Date.now(), past = new Date(now - 86400000), future = new Date(now + 86400000);
      const invoiceWithLicense = async (tag: string, start: Date, end: Date) => {
        const quote = await tx.schoolOSQuotation.create({ data: {
          quoteNo: "SYNTH-CAP-" + suffix + "-" + tag, organizationId: organizationIdForTest,
          clientName: "Synthetic capacity fixture", planCode, billingCycle: "ANNUAL", status: "PAID",
          validUntil: future, pricingSnapshot: {}, subtotalPaise: 100, taxRateBps: 0, taxPaise: 0,
          totalPaise: 100, createdBy: platformUser.id, updatedBy: platformUser.id,
        } });
        const invoice = await tx.saaSInvoice.create({ data: {
          organizationId: organizationIdForTest, subscriptionId: subscription.id, planId: subscription.planId,
          invoiceNo: "SYNTH-CAP-" + suffix + "-" + tag, amountPaise: 100, totalPaise: 100, status: "PAID",
          schoolOSQuoteId: quote.id, periodStart: start, periodEnd: end,
        } });
        await tx.schoolOSAddonLicense.createMany({ data: ["branches", "users", "students"].map(code => ({
          organizationId: organizationIdForTest, invoiceId: invoice.id, quoteId: quote.id,
          category: "CAPACITY", code, units: 1, periodStart: start, periodEnd: end,
        })) });
        return invoice;
      };
      const invoice = await invoiceWithLicense("current", past, future);
      await invoiceWithLicense("expired", new Date(now - 172800000), past);
      await invoiceWithLicense("future", future, new Date(now + 172800000));
      const assertLimit = async (expected: number | null) => {
        const snapshot = await commercialAccessSnapshot(organizationIdForTest, tx);
        assert.equal(snapshot.plan?.limits.branches, expected);
        const increment = expected === 4 ? 1 : 0;
        assert.equal(snapshot.plan?.limits.users, activeUsers + 1 + increment);
        assert.equal(snapshot.plan?.limits.students, activeStudents + increment);
      };
      const writeBranch = (tag: string) => tx.branch.create({ data: {
        organizationId: organizationIdForTest, branchCode: "PAID-" + suffix + "-" + tag,
        branchName: "Synthetic paid capacity", isActive: true,
      } });
      async function expectDatabaseLimit(write: () => Promise<unknown>) {
        await tx.$executeRawUnsafe("SAVEPOINT schoolos_capacity_expected_rejection");
        try {
          await assert.rejects(write, /SAAS_PLAN_LIMIT_REACHED/);
        } finally {
          await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT schoolos_capacity_expected_rejection");
          await tx.$executeRawUnsafe("RELEASE SAVEPOINT schoolos_capacity_expected_rejection");
        }
      }
      await assertLimit(4);
      const inactive = await tx.studentProfile.findUniqueOrThrow({ where: { id: studentId }, select: { id: true, status: true, userId: true, user: { select: { isActive: true } } } });
      assert.equal(inactive.status, "INACTIVE");
      assert.equal(inactive.user.isActive, false);
      const activateUser = () => tx.user.update({ where: { id: inactive.userId }, data: { isActive: true } });
      const activateStudent = () => tx.studentProfile.update({ where: { id: inactive.id }, data: { status: "ACTIVE" } });
      const deactivateExtraStudent = async () => {
        await tx.studentProfile.update({ where: { id: inactive.id }, data: { status: "INACTIVE" } });
        await tx.user.update({ where: { id: inactive.userId }, data: { isActive: false } });
      };
      await activateUser();
      await activateStudent();
      assert.equal(await tx.user.count({ where: { organizationId: organizationIdForTest, isActive: true } }), activeUsers + 2);
      assert.equal(await tx.studentProfile.count({ where: { organizationId: organizationIdForTest, status: "ACTIVE" } }), activeStudents + 1);
      await expectDatabaseLimit(() => tx.user.create({ data: {
        organizationId: organizationIdForTest, email: "over-paid-capacity-" + suffix + "@example.test",
        name: "Synthetic over-capacity accountant", role: Role.ACCOUNTANT, passwordHash: "integration-only",
      } }));
      await deactivateExtraStudent();
      const extraBranch = await writeBranch("eligible");
      await expectDatabaseLimit(() => writeBranch("over-limit"));
      await tx.branch.update({ where: { id: extraBranch.id }, data: { isActive: false } });
      const activate = () => tx.branch.update({ where: { id: extraBranch.id }, data: { isActive: true } });
      const hold = await tx.schoolOSPaymentRiskHold.create({ data: {
        invoiceId: invoice.id, organizationId: organizationIdForTest, status: "ACTIVE",
        firstEventType: "payment.dispute.created", latestEventType: "payment.dispute.created",
        firstEventKey: "synthetic-" + suffix, latestEventKey: "synthetic-" + suffix,
      } });
      await assertLimit(3);
      await expectDatabaseLimit(activate);
      await expectDatabaseLimit(activateUser);
      await expectDatabaseLimit(activateStudent);
      await tx.schoolOSPaymentRiskHold.update({ where: { id: hold.id }, data: {
        status: "RESOLVED", resolvedAt: new Date(), resolvedBy: "synthetic-reviewer",
        resolutionReference: "synthetic-only-evidence",
      } });
      await assertLimit(4);
      await activate();
      await activateUser();
      await activateStudent();
      await deactivateExtraStudent();
      await tx.branch.update({ where: { id: extraBranch.id }, data: { isActive: false } });
      await tx.organization.update({ where: { id: organizationIdForTest }, data: { subscriptionEndsAt: past } });
      await assertLimit(3);
      await expectDatabaseLimit(activate);
      await expectDatabaseLimit(activateUser);
      await expectDatabaseLimit(activateStudent);
      await tx.organization.update({ where: { id: organizationIdForTest }, data: { subscriptionEndsAt: future } });
      await tx.saaSInvoice.update({ where: { id: invoice.id }, data: { status: "VOID" } });
      await assertLimit(3);
      await expectDatabaseLimit(activate);
      await expectDatabaseLimit(activateUser);
      await expectDatabaseLimit(activateStudent);
      await tx.saaSPlan.update({ where: { id: subscription.planId }, data: { limits: { branches: null, users: activeUsers + 1, students: activeStudents } } });
      await assertLimit(null);
      await activate();
      await tx.saaSPlan.update({ where: { id: subscription.planId }, data: { limits: { branches: null, users: null, students: null } } });
      const unlimited = await commercialAccessSnapshot(organizationIdForTest, tx);
      assert.equal(unlimited.plan?.limits.users, null);
      assert.equal(unlimited.plan?.limits.students, null);
      await activateUser();
      await activateStudent();
      await deactivateExtraStudent();
      assert.equal(await tx.branch.count({ where: { organizationId: organizationIdForTest, isActive: true } }), 4);
      throw rollbackPaidFixture;
    }, { timeout: 30_000 }), error => error === rollbackPaidFixture);
    assert.equal(await systemPrisma.branch.count({ where: { organizationId, isActive: true } }), 3);
    assert.equal(await systemPrisma.schoolOSAddonLicense.count({ where: { organizationId } }), 0);
    assert.equal(await systemPrisma.user.count({ where: { organizationId, isActive: true } }), activeUsers + 1);
    assert.equal(await systemPrisma.studentProfile.count({ where: { organizationId, status: "ACTIVE" } }), activeStudents);
    console.log("V5_SCHOOL_PAID_CAPACITY_DB_POLICY_PARITY=PASS");
    console.log("V5_SCHOOL_PAID_CAPACITY_ALL_RESOURCES_POSTGRES=PASS");
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));

    if (organizationId) {
      await systemPrisma.tenantAccessAudit.deleteMany({ where: { organizationId } });
      await systemPrisma.passwordResetToken.deleteMany({ where: { organizationId } });
      await systemPrisma.branchUser.deleteMany({ where: { organizationId } });
      await systemPrisma.session.deleteMany({ where: { organizationId } });
      await systemPrisma.auditLog.deleteMany({ where: { organizationId } });
      await systemPrisma.attendance.deleteMany({ where: { organizationId } });
      await systemPrisma.feePayment.deleteMany({ where: { organizationId } });
      await systemPrisma.fee.deleteMany({ where: { organizationId } });
      await systemPrisma.$transaction(async tx => {
        // Same isolated-test-only immutable history cleanup used by the
        // existing academic placement integration suite.
        await tx.$executeRawUnsafe('ALTER TABLE "StudentAcademicTransition" DISABLE TRIGGER "StudentAcademicTransition_immutable"');
        await tx.studentAcademicTransition.deleteMany({ where: { organizationId } });
        await tx.$executeRawUnsafe('ALTER TABLE "StudentAcademicTransition" ENABLE TRIGGER "StudentAcademicTransition_immutable"');
      });
      await systemPrisma.studentAcademicEnrollment.deleteMany({ where: { organizationId } });
      await systemPrisma.studentProfile.deleteMany({ where: { organizationId } });
      await systemPrisma.batch.deleteMany({ where: { organizationId } });
      await systemPrisma.course.deleteMany({ where: { organizationId } });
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
