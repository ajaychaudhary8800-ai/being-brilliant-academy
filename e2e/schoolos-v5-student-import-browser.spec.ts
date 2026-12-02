import { expect, test, type Page } from "@playwright/test";

const localWeb = "http://127.0.0.1:3000";
const localApi = "http://localhost:4000";
test.use({ serviceWorkers: "block", trace: "off", video: "off", screenshot: "off" });
test.skip(process.env.QA_LOCAL_IMPORT_BROWSER !== "1", "Explicit local synthetic browser rehearsal only");

async function syntheticBrowser(page: Page, failSecond: boolean) {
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
    if (url.pathname === "/api/v1/admin/students/import" && request.method() === "POST") {
      const rows = request.postDataJSON().rows as Array<{ admissionNo: string; password: string }>;
      const offset = calls.reduce((sum, count) => sum + count, 0);
      expect(rows.map(row => row.admissionNo)).toEqual(Array.from({ length: rows.length }, (_, i) => "SYNTH-" + (offset + i)));
      expect(rows.every(row => typeof row.password === "string" && row.password.startsWith("synthetic-"))).toBe(true);
      calls.push(rows.length);
      if (failSecond && calls.length === 2) return route.abort("failed");
      return route.fulfill({ status: 201, headers, json: { data: { createdCount: rows.length, errorCount: 0, errors: [] } } });
    }
    if (url.pathname === "/api/v1/admin/students") directoryReads++;
    if (request.method() !== "GET") return route.abort();
    return reply({ data: [], meta: { total: 0, page: 1, limit: 10, totalPages: 1 } });
  });
  await page.goto(localWeb + "/admin/students");
  await expect(page.getByRole("heading", { name: "Student Management", exact: true })).toBeVisible();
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
