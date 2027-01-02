import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
const guard = "SCHOOLOS_COLLECTIONS_DISABLED";
function before(source: string, start: string, boundary: string) {
  const a = source.indexOf(start);
  const b = source.indexOf(boundary, a);
  const c = source.indexOf(guard, a);
  assert.ok(a >= 0 && c > a && b > c, start);
}
test("restricted launch denies new online orders before provider or ledger access", async () => {
  const [legacy, contract, institution, admin, portal, config, compose, manual] = await Promise.all([
    read("./payments.ts"), read("./schoolos-contract-checkout.ts"),
    read("../lib/institution-payments.ts"), read("./institution-payments.ts"),
    read("./portals.ts"), read("../config.ts"),
    read("../../../../docker-compose.schoolos-v5-staging.yml"), read("./admin-fees.ts"),
  ]);
  before(legacy, 'router.post("/razorpay/order"', "client.orders.create");
  before(contract, 'router.post("/organization/subscription/contracted-checkout"', "systemPrisma.schoolOSQuotation.findUnique");
  before(institution, "export async function createInstitutionFeeCheckout", "await gatewayForOrganization");
  before(admin, 'router.patch("/organization/payment-gateway/status"', "institutionPaymentGateway.findUnique");
  assert.match(admin, /isEnabled && env\.SCHOOLOS_RESTRICTED_CORE_LAUNCH/);
  assert.match(portal, /enabled: !env\.SCHOOLOS_RESTRICTED_CORE_LAUNCH/);
  assert.match(config, /SCHOOLOS_RESTRICTED_CORE_LAUNCH: z\.enum\(\["true", "false"\]\)/);
  assert.ok(compose.includes("SCHOOLOS_RESTRICTED_CORE_LAUNCH:"));
  assert.ok(!manual.includes("SCHOOLOS_RESTRICTED_CORE_LAUNCH"));
  assert.ok(!legacy.slice(legacy.indexOf('router.post("/razorpay/webhook"')).includes(guard));
  assert.ok(!institution.slice(institution.indexOf("export async function processInstitutionRazorpayWebhook")).includes(guard));
});

test("restricted mode disables AI routes and background work, not core routing", async () => {
  const server = await read("../server.ts");
  assert.match(server, /if \(env\.SCHOOLOS_RESTRICTED_CORE_LAUNCH\) return res\.status\(403\)/);
  assert.match(server, /if \(env\.SCHOOLOS_RESTRICTED_CORE_LAUNCH \|\| aiExaminerWorkerRunning\) return;/);
  assert.ok(server.includes('app.use("/api/v1/exam-workflow", examinationWorkflow);'));
  assert.ok(server.includes('app.use("/api/v1/admin", onlyPaths(["/lms"], adminLms));'));
});
