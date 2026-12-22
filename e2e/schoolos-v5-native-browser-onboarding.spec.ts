import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block", trace: "off", screenshot: "off", video: "off" });
test.skip(process.env.QA_NATIVE_BROWSER !== "1", "Requires disposable CI browser database");

const web = "http://127.0.0.1:3000";
const api = "http://localhost:4000";
const csv = (rows: Record<string, string>[]) => Buffer.from([
  Object.keys(rows[0]!).join(","),
  ...rows.map(row => Object.values(row).map(value => '"' + value.replaceAll('"', '""') + '"').join(",")),
].join("\n"));

test("native school browser login and imports persist through the real API", async ({ page, context, baseURL }) => {
  expect(baseURL).toBe(web);
  const path = process.env.QA_NATIVE_FIXTURE_FILE;
  if (!path) throw new Error("Missing isolated browser fixture");
  const f = JSON.parse(await readFile(path, "utf8"));
  // No mocked responses, JWT injection, external providers, or staging access.
  await context.route("**/*", route => {
    const origin = new URL(route.request().url()).origin;
    return origin === web || origin === api ? route.continue() : route.abort();
  });
  await page.goto(web + "/login/admin?workspace=" + encodeURIComponent(f.slug));
  await page.getByLabel("Workspace").fill(f.slug);
  await page.getByLabel("Email address").fill(f.adminEmail);
  await page.locator('input[autocomplete="current-password"]').fill(f.adminPassword);
  const login = page.waitForResponse(r => r.url() === api + "/api/v1/auth/login" && r.request().method() === "POST");
  await page.getByRole("button", { name: "Sign in to Admin Portal" }).click();
  expect((await login).status()).toBe(200);
  await page.waitForURL("**/admin");
  await page.goto(web + "/admin/students");
  await expect(page.getByRole("heading", { name: "Student Management", exact: true })).toBeVisible();
  const rows = f.students.map((s: Record<string, string>, i: number) => ({
    admissionNo: s.admissionNo, rollNo: String(i + 1), name: s.name, email: s.email, password: s.password,
    gender: "OTHER", dateOfBirth: "2015-01-01", fatherName: "Synthetic Parent", motherName: "Synthetic Parent",
    parentMobile: "9999999999", address: "Synthetic address", branchId: f.branchId, batchId: f.batchId,
    academicSession: f.academicSession, admissionDate: f.admissionDate,
  }));
  const studentResponse = page.waitForResponse(r => r.url() === api + "/api/v1/admin/students/import" && r.request().method() === "POST");
  await page.locator('input[type="file"][accept=".xlsx,.csv,.json"]').setInputFiles({ name: "synthetic-students.csv", mimeType: "text/csv", buffer: csv(rows) });
  expect((await studentResponse).status()).toBe(201);
  await expect(page.getByText("Confirmed 2/2 rows: imported 2; 0 failed.", { exact: true })).toBeVisible();
  await page.reload();
  for (const s of f.students) await expect(page.getByText(s.name, { exact: true })).toBeVisible();

  await page.goto(web + "/admin/teachers");
  await expect(page.getByRole("heading", { name: "Teachers", exact: true })).toBeVisible();
  const teacherResponse = page.waitForResponse(r => r.url() === api + "/api/v1/admin/teachers/import" && r.request().method() === "POST");
  await page.locator('input[type="file"][accept=".xlsx,.csv,.json"]').setInputFiles({ name: "synthetic-teachers.csv", mimeType: "text/csv", buffer: csv([{ ...f.teacher, branchId: f.branchId, isActive: "true" }]) });
  expect((await teacherResponse).status()).toBe(201);
  await expect(page.getByText("Confirmed 1/1 rows: imported 1; 0 failed.", { exact: true })).toBeVisible();
  const teacherReadback = page.waitForResponse(r => r.url().startsWith(api + "/api/v1/admin/teachers?") && r.request().method() === "GET");
  await page.reload();
  const persistedTeachers = await teacherReadback;
  expect(persistedTeachers.status()).toBe(200);
  const listed = (await persistedTeachers.json()).data;
  expect(listed.some((teacher: any) => teacher.employeeNo === f.teacher.employeeNo && teacher.user.name === f.teacher.name && teacher.user.email === f.teacher.email)).toBe(true);
  // The name and email share a cell, so match the row identity rather than
  // exact text on a cell containing two distinct values.
  const teacherRow = page.getByRole("row").filter({ has: page.getByRole("cell", { name: f.teacher.employeeNo, exact: true }) });
  await expect(teacherRow).toHaveCount(1);
  await expect(teacherRow).toBeVisible();
  await expect(teacherRow).toContainText(f.teacher.name);
  await expect(teacherRow).toContainText(f.teacher.email);

  // Exercise real HTTP authorization using only the disposable CI fixture.
  const request = page.request;
  const sessions: Array<{accessToken:string;refreshToken:string}> = [];
  async function loginAs(email:string,password:string,portal:string, organization:string = f.slug) {
    const response = await request.post(api + "/api/v1/auth/login", {data:{email,password,portal,organization}});
    expect(response.status()).toBe(200);
    const session = (await response.json()).data;
    sessions.push(session);
    return {Authorization:"Bearer "+session.accessToken};
  }
  try {
    const admin = await loginAs(f.adminEmail,f.adminPassword,"admin");
    const student = await loginAs(f.students[0].email,f.students[0].password,"student");
    const teacher = await loginAs(f.teacher.email,f.teacher.password,"teacher");
    const me = await request.get(api+"/api/v1/auth/me",{headers:student});
    expect(me.status()).toBe(200);
    const studentId = (await me.json()).data.id;
    const url = api+"/api/v1/attendance";
    const body = {studentId,batchId:f.batchId,date:f.admissionDate,status:"PRESENT"};
    expect((await request.post(url,{headers:student,data:body})).status()).toBe(403);
    expect((await request.post(url,{headers:teacher,data:body})).status()).toBe(403);
    const created = await request.post(url,{headers:admin,data:body});
    expect(created.status()).toBe(201);
    const id = (await created.json()).data.id;
    try {
      expect((await request.post(url,{headers:admin,data:body})).status()).toBe(409);
      const corrected = await request.patch(url+"/"+id,{headers:admin,data:{status:"LATE"}});
      expect(corrected.status()).toBe(200);
      expect((await corrected.json()).data.status).toBe("LATE");
      const own = await request.get(url,{headers:student});
      expect(own.status()).toBe(200);
      expect((await own.json()).data.some((row:any)=>row.id===id&&row.status==="LATE")).toBe(true);
      expect((await request.delete(url+"/"+id,{headers:student})).status()).toBe(403);
    } finally {
      expect((await request.delete(url+"/"+id,{headers:admin})).status()).toBe(204);
    }
    const after = await request.get(url,{headers:student});
    expect(after.status()).toBe(200);
    expect((await after.json()).data.some((row:any)=>row.id===id)).toBe(false);
    // Assign the imported teacher as class teacher using the real admin API.
    const assignedTeacher = listed.find((item:any)=>item.employeeNo===f.teacher.employeeNo);
    expect(assignedTeacher?.id).toBeTruthy();
    const batchUrl = api+"/api/v1/admin/batches/"+f.batchId;
    const assignment = await request.patch(batchUrl,{headers:admin,data:{teacherId:assignedTeacher.id}});
    expect(assignment.status()).toBe(200);
    try {
      const allowed = await request.post(url,{headers:teacher,data:{...body,teacherId:assignedTeacher.id}});
      expect(allowed.status()).toBe(201);
      const teacherRecord = (await allowed.json()).data.id;
      try {
        const foreign = await loginAs(f.foreign.email,f.foreign.password,"admin",f.foreign.slug);
        const foreignMe = await request.get(api+"/api/v1/auth/me",{headers:foreign});
        expect(foreignMe.status()).toBe(200);
        expect((await foreignMe.json()).data.organizationId).toBe(f.foreign.organizationId);
        const foreignRead = await request.get(url,{headers:foreign});
        expect(foreignRead.status()).toBe(200);
        expect((await foreignRead.json()).data.some((row:any)=>row.id===teacherRecord)).toBe(false);
        expect((await request.patch(url+"/"+teacherRecord,{headers:foreign,data:{status:"ABSENT"}})).status()).toBe(404);
        expect((await request.delete(url+"/"+teacherRecord,{headers:foreign})).status()).toBe(404);
        expect((await request.post(url,{headers:foreign,data:body})).status()).toBe(422);
        expect((await request.get(batchUrl,{headers:foreign})).status()).toBe(404);
        console.log("V5_SYNTHETIC_CROSS_TENANT_ATTENDANCE=PASS");
        const read = await request.get(url,{headers:teacher});
        expect(read.status()).toBe(200);
        expect((await read.json()).data.some((row:any)=>row.id===teacherRecord)).toBe(true);
        const correction = await request.patch(url+"/"+teacherRecord,{headers:teacher,data:{status:"LATE"}});
        expect(correction.status()).toBe(200);
        expect((await correction.json()).data.status).toBe("LATE");
        const secondStudent = await loginAs(f.students[1].email,f.students[1].password,"student");
        const other = await request.get(url,{headers:secondStudent});
        expect(other.status()).toBe(200);
        expect((await other.json()).data.some((row:any)=>row.id===teacherRecord)).toBe(false);
      } finally {
        expect((await request.delete(url+"/"+teacherRecord,{headers:admin})).status()).toBe(204);
      }
    } finally {
      // Fixture database is discarded by CI; retain the assigned teacher because
      // an active school section cannot be patched back to an empty class teacher.
    }
    console.log("V5_SYNTHETIC_ASSIGNED_TEACHER_AND_STUDENT_ISOLATION=PASS");
    console.log("V5_SYNTHETIC_ATTENDANCE_ROLE_ACCEPTANCE=PASS");
    // Independent BATCH-mode institution: teacher belongs to another branch.
    const c = f.coaching;
    const coachAdmin = await loginAs(c.email,c.password,"admin",c.slug);
    const coachTeacher = await loginAs(c.teacherEmail,c.teacherPassword,"teacher",c.slug);
    const coachBody = {studentId:c.studentId,batchId:c.batchId,date:c.date,status:"PRESENT",teacherId:c.teacherId};
    expect((await request.post(url,{headers:coachTeacher,data:coachBody})).status()).toBe(403);
    const allocations = api+"/api/v1/admin/teacher-allocations";
    const allocation = {academicSessionId:c.academicSessionId,branchId:c.branchId,courseId:c.courseId,batchId:c.batchId,teacherId:c.teacherId,subjectId:c.subjectId,weeklyPeriods:4,effectiveFrom:c.date,status:"ACTIVE"};
    const createdAllocation = await request.post(allocations,{headers:coachAdmin,data:allocation});
    expect(createdAllocation.status()).toBe(201);
    const allocationId = (await createdAllocation.json()).data.id;
    try {
      expect((await request.post(allocations,{headers:coachAdmin,data:allocation})).status()).toBe(409);
      const coachAttendance = await request.post(url,{headers:coachTeacher,data:coachBody});
      expect(coachAttendance.status()).toBe(201);
      const coachId = (await coachAttendance.json()).data.id;
      try {
        const read = await request.get(url+"?batchId="+c.batchId,{headers:coachTeacher});
        expect(read.status()).toBe(200);
        expect((await read.json()).data.some((row:any)=>row.id===coachId)).toBe(true);
        expect((await request.patch(url+"/"+coachId,{headers:coachTeacher,data:{status:"LATE"}})).status()).toBe(200);
        expect((await request.patch(allocations+"/"+allocationId+"/deactivate",{headers:coachAdmin})).status()).toBe(200);
        expect((await request.patch(url+"/"+coachId,{headers:coachTeacher,data:{status:"ABSENT"}})).status()).toBe(403);
      } finally {
        expect((await request.delete(url+"/"+coachId,{headers:coachAdmin})).status()).toBe(204);
      }
      // Keep the allocation ACTIVE but end it before the requested attendance date.
      // The attendance date remains the known-valid enrollment date.
      const expired = new Date(Date.parse(c.date)-86400000).toISOString().slice(0,10);
      const expiredAllocation = await request.put(allocations+"/"+allocationId,{headers:coachAdmin,data:{...allocation,effectiveFrom:expired,effectiveTo:expired}});
      expect(expiredAllocation.status()).toBe(200);
      expect((await expiredAllocation.json()).data.status).toBe("ACTIVE");
      expect((await request.post(url,{headers:coachTeacher,data:coachBody})).status()).toBe(403);
      expect((await request.get(url+"?batchId="+c.batchId,{headers:coachTeacher})).status()).toBe(403);
      console.log("V5_SYNTHETIC_COACHING_EXPIRED_ALLOCATION_DENIAL=PASS");
      const future = new Date(Date.parse(c.date)+86400000).toISOString().slice(0,10);
      expect((await request.put(allocations+"/"+allocationId,{headers:coachAdmin,data:{...allocation,effectiveFrom:future,effectiveTo:null}})).status()).toBe(200);
      expect((await request.post(url,{headers:coachTeacher,data:coachBody})).status()).toBe(403);
    } finally {
      expect((await request.patch(allocations+"/"+allocationId+"/deactivate",{headers:coachAdmin})).status()).toBe(200);
      expect((await request.delete(allocations+"/"+allocationId,{headers:coachAdmin})).status()).toBe(204);
    }
    console.log("V5_SYNTHETIC_COACHING_CROSS_BRANCH_ALLOCATION_ACCEPTANCE=PASS");
  } finally {
    for(const session of sessions) {
      expect((await request.post(api+"/api/v1/auth/logout",{data:{refreshToken:session.refreshToken}})).status()).toBe(204);
    }
  }
});
