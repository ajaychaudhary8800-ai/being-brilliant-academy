# Step 7 — Client Onboarding Dry Run

This document records the repeatable synthetic dry run used to validate the complete SaaS client onboarding path before a real paying client is onboarded.

## Automated dry-run scenario

The PostgreSQL integration test at `apps/api/src/integration/client-onboarding-dry-run.integration.test.ts` runs only against the dedicated local integration database created by CI.

It validates the following sequence:

1. A platform Super Admin provisions a new synthetic tenant through the production organization-provisioning API.
2. The selected active SaaS plan is attached and the organization/subscription ledger is aligned.
3. Commercial entitlement enforcement is enabled by the normal provisioning flow.
4. The tenant Super Admin is created and activated without requiring a real email provider.
5. The onboarding snapshot starts in `IN_PROGRESS` and exposes the tenant shared login path.
6. The tenant Super Admin creates a real branch/campus through the production branch API.
7. The branch manager account is provisioned; email delivery may safely be skipped in CI.
8. A second tenant and branch are created as isolation controls.
9. The first tenant's branch listing is verified not to expose the second tenant's branch.
10. Data migration is marked `NOT_REQUIRED` for the synthetic no-legacy-data scenario.
11. Client training is marked `COMPLETE`.
12. Go-live approval and target go-live date are recorded through the onboarding API.
13. The computed onboarding state reaches `READY / 100%` with all 7 readiness checks complete.
14. A tenant administrator is verified unable to call the platform-only onboarding endpoint.
15. Audit evidence is verified for organization creation, branch creation, and onboarding completion.
16. All synthetic records are removed after the test.

## Readiness checks proved

The dry run proves the platform's required onboarding checks:

- Organization active.
- Subscription valid and ledger aligned.
- Tenant Super Admin activated.
- At least one active branch/campus.
- Migration complete or not required.
- Training complete or not required.
- Go-live approved.

## School teacher attendance acceptance extension

The test now also creates two synthetic teachers at two campuses of the provisioned tenant, records their attendance over authenticated HTTP using the attendance and leave-enforcement routers, and checks that a branch administrator sees only their assigned campus. It asserts that nested user responses expose only ID and name, an attempt to reassign an out-of-scope attendance record is denied, a partial time correction cannot create checkout-before-checkin, and an authorized correction persists in PostgreSQL. Fixture cleanup removes teacher attendance and teacher profiles before removing branches. These are synthetic API/database checks, not a live school UAT or browser acceptance. Evidence must come from successful exact-head CI; a committed test alone is not acceptance.

## 300-student school operational acceptance extension

After the existing synthetic onboarding and teacher-attendance checks, the same isolated tenant is switched to SECTION mode. The integration-only plan permits 350 users and 500 students; it is not a proposed commercial rate or entitlement change. Six sections of 50 students are prepared, then the actual bulk-admission API is called once per section with distinct synthetic accounts and generated initial credentials. The test verifies 300 persisted student profiles, 300 active IMPORT enrollments, class roster retrieval, 300 actual attendance writes (294 present, 6 absent), rejection of a replay, and complete three-page institutional student enumeration. It then creates one student fee, records a synthetic partial cash collection and checks the ledger balance and institution-local daily collection report.

The six bounded import requests exercise real bcrypt hashing and avoid assuming a single 300-row HTTP request can complete within every proxy timeout. The test timeout is 420 seconds to accommodate this deliberately expanded workload. The test runs only with the existing local integration database guard. Fixture cleanup removes dependent attendance, fee/payment and enrollment data before profiles, sections and teachers.

This is a synthetic authenticated HTTP/PostgreSQL rehearsal; it does not establish full production routing, browser workflows, actual school approval, 300-row single-upload latency, real payment settlement or the private rollback/release gates. Record a PASS only from successful exact-head CI.

## What remains external

This dry run intentionally does not pretend to prove infrastructure outside the application database:

- Client-controlled DNS changes.
- TLS issuance for a real custom domain.
- Real SMTP inbox delivery.
- Real Razorpay payment settlement.
- Off-site backup and isolated disaster-recovery restore.

Those items require their respective production integrations. Step 5 remains the control for off-site backup and disaster recovery.

## Release use

The dry-run test is part of the normal API test command and therefore runs in the protected CI `verify` job with `RUN_POSTGRES_INTEGRATION=1`. A failed onboarding transition, cross-tenant leak, authorization regression, migration failure, typecheck failure, build failure, or container failure blocks merge.
