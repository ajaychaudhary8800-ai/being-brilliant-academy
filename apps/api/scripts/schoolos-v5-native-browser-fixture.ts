import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import bcrypt from "bcryptjs";
import { prisma as db } from "../src/lib/prisma.js";

type Fixture = {
  organizationId: string; slug: string; adminEmail: string; adminPassword: string;
  coaching: { organizationId:string; slug:string; email:string; password:string; teacherEmail:string; teacherPassword:string; teacherId:string; studentId:string; branchId:string; courseId:string; batchId:string; academicSessionId:string; subjectId:string; date:string };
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
    assert.equal(await db.session.count({where:{organizationId:f.coaching.organizationId}}),0);
    assert.equal(await db.attendance.count({where:{organizationId:f.coaching.organizationId}}),0);
    assert.equal(await db.teacherAllocation.count({where:{organizationId:f.coaching.organizationId}}),0);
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
    const coachingSlug = "browser-coaching-" + suffix;
    const coachingEmail = "coaching-admin-" + suffix + "@example.test";
    const coachingPassword = crypto.randomUUID(), teacherPassword = crypto.randomUUID();
    const teacherEmail = "coaching-teacher-" + suffix + "@example.test";
    const coachingOrg = await tx.organization.create({ data: {
      slug: coachingSlug, name:"Synthetic Coaching", email:coachingEmail, groupLabelType:"BATCH",
      timezone:"Asia/Kolkata", subscriptionStatus:"ACTIVE", subscriptionPlan:"ENTERPRISE",
      subscriptionEndsAt:new Date(Date.now()+30*86400000), settings:{},
    } });
    const oid = coachingOrg.id;
    const cs = await tx.academicSession.findFirstOrThrow({where:{organizationId:oid,isCurrent:true,isArchived:false}});
    const ca = await tx.user.create({data:{organizationId:oid,name:"Coaching Admin",email:coachingEmail,passwordHash:await bcrypt.hash(coachingPassword,12),role:"SUPER_ADMIN",emailVerifiedAt:now}});
    const home = await tx.branch.create({data:{organizationId:oid,branchCode:"COACH-HOME",branchName:"Coaching Home"}});
    const target = await tx.branch.create({data:{organizationId:oid,branchCode:"COACH-TARGET",branchName:"Coaching Target"}});
    const cc = await tx.course.create({data:{organizationId:oid,branchId:target.id,title:"Coaching Grade 8",slug:coachingSlug+"-8",courseCode:"COACH-"+suffix,fullDescription:"Synthetic coaching acceptance",regularPricePaise:0}});
    const cb = await tx.batch.create({data:{organizationId:oid,branchId:target.id,courseId:cc.id,code:"COACH-"+suffix,name:"Grade 8 Batch",academicSession:cs.name,academicSessionId:cs.id,startsAt:cs.startsAt,capacity:10}});
    const tu = await tx.user.create({data:{organizationId:oid,name:"Coaching Teacher",email:teacherEmail,passwordHash:await bcrypt.hash(teacherPassword,12),role:"TEACHER",emailVerifiedAt:now}});
    const tp = await tx.teacherProfile.create({data:{organizationId:oid,userId:tu.id,employeeNo:"COACH-T-"+suffix,branchId:home.id}});
    const su = await tx.user.create({data:{organizationId:oid,name:"Coaching Student",email:"coaching-student-"+suffix+"@example.test",passwordHash:await bcrypt.hash(crypto.randomUUID(),12),role:"STUDENT",emailVerifiedAt:now}});
    const sp = await tx.studentProfile.create({data:{organizationId:oid,userId:su.id,admissionNo:"COACH-S-"+suffix,rollNo:"1",gender:"OTHER",dateOfBirth:new Date("2015-01-01"),fatherName:"Synthetic Parent",motherName:"Synthetic Parent",className:"8",coachingGrade:8,parentMobile:"9999999999",address:"Synthetic address",branchId:target.id,batchId:cb.id,academicSession:cs.name,academicSessionId:cs.id,admissionDate:cs.startsAt}});
    await tx.studentAcademicEnrollment.create({data:{organizationId:oid,studentId:sp.id,academicSessionId:cs.id,branchId:target.id,courseId:cc.id,batchId:cb.id,rollNo:"1",source:"IMPORT",effectiveFrom:cs.startsAt,createdById:ca.id}});
    const subject = await tx.subject.create({data:{organizationId:oid,name:"Mathematics",code:"COACH-MATH"}});
    await tx.teacherSubject.create({data:{organizationId:oid,teacherId:tp.id,subjectId:subject.id}});
    await tx.courseSubject.create({data:{organizationId:oid,courseId:cc.id,subjectId:subject.id}});
    return {
      coaching:{organizationId:oid,slug:coachingSlug,email:coachingEmail,password:coachingPassword,teacherEmail,teacherPassword,teacherId:tp.id,studentId:su.id,branchId:target.id,courseId:cc.id,batchId:cb.id,academicSessionId:cs.id,subjectId:subject.id,date:cs.startsAt.toISOString().slice(0,10)},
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
