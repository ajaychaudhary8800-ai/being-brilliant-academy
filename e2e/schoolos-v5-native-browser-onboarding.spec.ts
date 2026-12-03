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
});
