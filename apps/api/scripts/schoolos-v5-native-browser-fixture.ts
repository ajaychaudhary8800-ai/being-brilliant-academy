import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import bcrypt from "bcryptjs";
import { prisma as db } from "../src/lib/prisma.js";

type Fixture = {
  organizationId: string; slug: string; adminEmail: string; adminPassword: string;
  foreign: { organizationId: string; slug: string; email: string; password: string };
  branchId: string; batchId: string; academicSession: string; admissionDate: string;
  students: Array<{ admissionNo: string; name: string; email: string; password: string }>;
  teacher: { employeeNo: string; name: string; email: string; password: string };
};

async function main() {
  // This script is intentionally CI-only, never a general tenant seeder.
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.QA_NATIVE_BROWSER, "1");
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "localhost");
  assert.equal(url.port, "5432");
  assert.equal(url.pathname, "/bba_browser_test");
  const file = process.env.QA_NATIVE_FIXTURE_FILE;
  assert.ok(file);
  if (process.argv[2] === "verify") {
    const f = JSON.parse(await readFile(file, "utf8")) as Fixture;
    const students = await db.studentProfile.findMany({ where: { organizationId: f.organizationId }, include: { user: true } });
    assert.equal(students.length, f.students.length);
    for (const expected of f.students) {
      const record = students.find(row => row.admissionNo === expected.admissionNo);
      assert.ok(record);
      assert.equal(record.branchId, f.branchId);
      assert.equal(record.batchId, f.batchId);
      assert.equal(record.status, "ACTIVE");
      assert.equal(record.user.email, expected.email);
      assert.ok(await bcrypt.compare(expected.password, record.user.passwordHash));
    }
    assert.equal(await db.studentAcademicEnrollment.count({ where: { organizationId: f.organizationId, batchId: f.batchId, status: "ACTIVE", source: "IMPORT" } }), f.students.length);
    const teacher = await db.teacherProfile.findFirstOrThrow({ where: { organizationId: f.organizationId, employeeNo: f.teacher.employeeNo }, include: { user: true } });
    assert.equal(teacher.branchId, f.branchId);
    assert.equal(teacher.user.email, f.teacher.email);
    assert.ok(await bcrypt.compare(f.teacher.password, teacher.user.passwordHash));
    assert.equal(await db.teacherProfile.count({ where: { organizationId: f.organizationId } }), 1);
    assert.equal(await db.session.count({ where: { organizationId: f.organizationId } }), 1);
    assert.equal(await db.session.count({ where: { organizationId: f.foreign.organizationId } }), 0);
    assert.equal(await db.attendance.count({ where: { organizationId: f.foreign.organizationId } }), 0);
    assert.equal(await db.attendance.count({ where: { organizationId: f.organizationId } }), 0);
    console.log("V5_NATIVE_BROWSER_IMPORTED_DATABASE_RECORDS=PASS");
    return;
  }
  assert.equal(process.argv[2], "seed");
  const suffix = crypto.randomUUID().slice(0, 8);
  const slug = "browser-school-" + suffix;
  const adminEmail = "admin-" + suffix + "@example.test", adminPassword = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(adminPassword, 12);
  const now = new Date();
  const fixture = await db.$transaction(async tx => {
    const organization = await tx.organization.create({ data: {
      slug, name: "Synthetic Browser School", email: adminEmail, groupLabelType: "SECTION",
      timezone: "Asia/Kolkata", subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE",
      subscriptionEndsAt: new Date(Date.now() + 30 * 86400000), settings: {},
    } });
    const organizationId = organization.id;
    // Organization insertion already creates the current academic session via
    // the canonical database trigger. Reuse that authoritative record.
    const session = await tx.academicSession.findFirstOrThrow({ where: { organizationId, isCurrent: true, isArchived: false } });
    const academicSession = session.name, start = session.startsAt;
    await tx.user.create({ data: { organizationId, name: "Synthetic Browser Admin", email: adminEmail, passwordHash, role: "SUPER_ADMIN", emailVerifiedAt: now } });
    const branch = await tx.branch.create({ data: { organizationId, branchCode: "NATIVE", branchName: "Synthetic Campus" } });
    const course = await tx.course.create({ data: { organizationId, branchId: branch.id, title: "Class 8", slug: slug + "-class-8", courseCode: "NATIVE-" + suffix, fullDescription: "Synthetic local browser acceptance", regularPricePaise: 0 } });
    const batch = await tx.batch.create({ data: { organizationId, branchId: branch.id, courseId: course.id, code: "NATIVE-" + suffix, name: "Class 8 A", academicSession, academicSessionId: session.id, startsAt: start, capacity: 10 } });
    const foreignSlug = "browser-foreign-" + suffix;
    const foreignEmail = "foreign-" + suffix + "@example.test";
    const foreignPassword = crypto.randomUUID();
    const foreignOrg = await tx.organization.create({ data: {
      slug: foreignSlug, name: "Synthetic Foreign School", email: foreignEmail,
      groupLabelType: "SECTION", subscriptionStatus: "ACTIVE", subscriptionPlan: "ENTERPRISE",
      subscriptionEndsAt: new Date(Date.now() + 30 * 86400000), settings: {},
    } });
    await tx.user.create({ data: { organizationId: foreignOrg.id, name: "Synthetic Foreign Admin",
      email: foreignEmail, passwordHash: await bcrypt.hash(foreignPassword, 12),
      role: "SUPER_ADMIN", emailVerifiedAt: now } });
    return {
      foreign: { organizationId: foreignOrg.id, slug: foreignSlug, email: foreignEmail, password: foreignPassword },
      organizationId, slug, adminEmail, adminPassword, branchId: branch.id, batchId: batch.id, academicSession, admissionDate: start.toISOString().slice(0, 10),
      students: [1,2].map(i => ({ admissionNo: "NATIVE-" + i, name: "Native Student " + i, email: "student-" + suffix + "-" + i + "@example.test", password: crypto.randomUUID() })),
      teacher: { employeeNo: "NATIVE-T1", name: "Native Teacher", email: "teacher-" + suffix + "@example.test", password: crypto.randomUUID() },
    } satisfies Fixture;
  });
  await writeFile(file, JSON.stringify(fixture), { mode: 0o600, flag: "wx" });
  console.log("V5_NATIVE_BROWSER_FIXTURE=READY");
}
main().catch(() => { console.error("V5_NATIVE_BROWSER_FIXTURE_OR_VERIFICATION=FAIL"); process.exitCode = 1; }).finally(() => db.$disconnect());
