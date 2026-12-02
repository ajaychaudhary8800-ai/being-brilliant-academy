import { expect, test, type Page } from "@playwright/test";

const localWeb = "http://127.0.0.1:3000";
const localApi = "http://localhost:4000";
test.use({ serviceWorkers: "block", trace: "off", video: "off", screenshot: "off" });
test.skip(process.env.QA_LOCAL_IMPORT_BROWSER !== "1", "Explicit local synthetic browser rehearsal only");

async function syntheticBrowser(page: Page, failSecond: boolean, resource: "students" | "teachers" = "students", partialSecond = false) {
  const idField = resource === "teachers" ? "employeeNo" : "admissionNo";
  const calls: number[] = [];
  let directoryReads = 0;
  const token = "synthetic." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url") + ".not-a-real-signature";
  await page.addInitScript(value => localStorage.setItem("bba.accessToken", value), token);
  await page.context().route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === localWeb) return route.continue();
    if (url.origin !== localApi || !url.pathname.startsWith("/api/v1/")) return route.abort();
    const headers = { "access-control-allow-origin": localWeb, "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST,OPTIONS" };
    const reply = (data: unknown) => route.fulfill({ status: 200, headers, json: data });
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (url.pathname === "/api/v1/auth/me") return reply({ data: { id: "synthetic-admin", name: "Synthetic Administrator", email: "synthetic@example.test", role: "SUPER_ADMIN", organizationId: "synthetic-org" } });
    if (url.pathname === "/api/v1/organization/settings") return reply({ data: { groupLabelType: "SECTION" } });
    if (url.pathname === "/api/v1/organization/entitlements") return reply({ data: { enforcementEnabled: false, entitlements: {} } });
    if (url.pathname === "/api/v1/public/branding") return reply({ data: { name: "Synthetic School", slug: "synthetic-school" } });
    if (url.pathname === "/api/v1/admin/" + resource + "/import" && request.method() === "POST") {
      const rows = request.postDataJSON().rows as Array<Record<string, unknown>>;
      const offset = calls.reduce((sum, count) => sum + count, 0);
      expect(rows.map(row => row[idField])).toEqual(Array.from({ length: rows.length }, (_, i) => "SYNTH-" + (offset + i)));
      expect(rows.every(row => typeof row.password === "string" && row.password.startsWith("synthetic-"))).toBe(true);
      calls.push(rows.length);
      if (failSecond && calls.length === 2) return route.abort("failed");
      if (partialSecond && calls.length === 2) {
        return route.fulfill({ status: 207, headers, json: { data: { createdCount: rows.length - 1, errorCount: 1, errors: [{ row: 2, message: "A teacher already uses this employee number" }] } } });
      }
      return route.fulfill({ status: 201, headers, json: { data: { createdCount: rows.length, errorCount: 0, errors: [] } } });
    }
    if (url.pathname === "/api/v1/admin/" + resource) directoryReads++;
    if (request.method() !== "GET") return route.abort();
    return reply({ data: [], meta: { total: 0, page: 1, limit: 10, totalPages: 1 } });
  });
  await page.goto(localWeb + "/admin/" + resource);
  await expect(page.getByRole("heading", { name: resource === "teachers" ? "Teachers" : "Student Management", exact: true })).toBeVisible();
  await expect.poll(() => directoryReads).toBeGreaterThan(0);
  return { calls, directoryReads: () => directoryReads };
}

function csv(count: number) {
  return Buffer.from("admissionNo,password\n" + Array.from({ length: count }, (_, i) => "SYNTH-" + i + ",synthetic-" + i).join("\n"));
}

test("school single-file import sends six requests and shows confirmed completion", async ({ page, baseURL }) => {
  expect(baseURL).toBe(localWeb);
  const fixture = await syntheticBrowser(page, false);
  await page.locator('input[type="file"][accept=".xlsx,.csv,.json"]').setInputFiles({ name: "synthetic.csv", mimeType: "text/csv", buffer: csv(300) });
  await expect(page.getByText("Confirmed 300/300 rows: imported 300; 0 failed.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Import Students", exact: true })).toBeEnabled();
  expect(fixture.calls).toEqual([50, 50, 50, 50, 50, 50]);
});

test("uncertain import stays visible after directory refresh and never submits remaining rows", async ({ page, baseURL }) => {
  expect(baseURL).toBe(localWeb);
  const fixture = await syntheticBrowser(page, true);
  const before = fixture.directoryReads();
  await page.locator('input[type="file"][accept=".xlsx,.csv,.json"]').setInputFiles({ name: "synthetic.csv", mimeType: "text/csv", buffer: csv(300) });
  await expect(page.getByText("Confirmed 50/300 rows: imported 50; 0 failed.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Import Students", exact: true })).toBeEnabled();
  await expect.poll(fixture.directoryReads).toBeGreaterThan(before);
  await expect(page.getByRole("alert").filter({ hasText: "Rows 52–101 could not be confirmed" })).toContainText("Rows 102–301 were not submitted.");
  await expect(page.getByRole("alert").filter({ hasText: "Rows 52–101 could not be confirmed" })).toContainText("Do not re-import the whole file.");
  expect(fixture.calls).toEqual([50, 50]);
});


function teacherCsv(count: number, invalidLastPassword = false) {
  return Buffer.from("employeeNo,name,email,password,branchId,maxPeriodsPerDay,isActive\n" + Array.from({ length: count }, (_, i) =>
    ["SYNTH-" + i, "Synthetic Teacher " + i, "teacher-" + i + "@example.test", invalidLastPassword && i === count - 1 ? "" : "synthetic-" + i, "synthetic-branch", "6", "true"].join(",")).join("\n"));
}

test("teacher file import displays confirmed failures at original row offsets", async ({ page, baseURL }) => {
  expect(baseURL).toBe(localWeb);
  const fixture = await syntheticBrowser(page, false, "teachers", true);
  await expect(page.getByRole("link", { name: "Import template" })).toHaveAttribute("href", "/client-kit/teachers-import.csv");
  const template = await page.request.get(localWeb + "/client-kit/teachers-import.csv");
  expect(template.ok()).toBe(true);
  expect((await template.text()).trim().split(",")).toEqual(["employeeNo","name","email","password","branchId","mobile","qualification","specialization","maxPeriodsPerDay","maxPeriodsPerWeek","isActive"]);
  await page.locator('input[type="file"][accept=".xlsx,.csv,.json"]').setInputFiles({ name: "synthetic-teachers.csv", mimeType: "text/csv", buffer: teacherCsv(101) });
  await expect(page.getByText("Confirmed 101/101 rows: imported 100; 1 failed.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Import Teachers", exact: true })).toBeEnabled();
  const errors = page.getByRole("region", { name: "Teacher import row errors" });
  await expect(errors.getByRole("row").filter({ hasText: "A teacher already uses this employee number" })).toContainText("52");
  expect(fixture.calls).toEqual([50, 50, 1]);
});

test("teacher import rejects a missing final-row password before any request", async ({ page, baseURL }) => {
  expect(baseURL).toBe(localWeb);
  const fixture = await syntheticBrowser(page, false, "teachers");
  await page.locator('input[type="file"][accept=".xlsx,.csv,.json"]').setInputFiles({ name: "synthetic-invalid.csv", mimeType: "text/csv", buffer: teacherCsv(51, true) });
  await expect(page.getByRole("alert").filter({ hasText: "Every row must have an explicit" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Import Teachers", exact: true })).toBeEnabled();
  expect(fixture.calls).toEqual([]);
});

test("uncertain teacher import warning survives refresh without continuing", async ({ page, baseURL }) => {
  expect(baseURL).toBe(localWeb);
  const fixture = await syntheticBrowser(page, true, "teachers");
  const before = fixture.directoryReads();
  await page.locator('input[type="file"][accept=".xlsx,.csv,.json"]').setInputFiles({ name: "synthetic-teachers.csv", mimeType: "text/csv", buffer: teacherCsv(101) });
  await expect(page.getByText("Confirmed 50/101 rows: imported 50; 0 failed.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Import Teachers", exact: true })).toBeEnabled();
  await expect.poll(fixture.directoryReads).toBeGreaterThan(before);
  await expect(page.getByRole("alert").filter({ hasText: "Rows 52–101 could not be confirmed" })).toContainText("Rows 102–102 were not submitted.");
  expect(fixture.calls).toEqual([50, 50]);
});
