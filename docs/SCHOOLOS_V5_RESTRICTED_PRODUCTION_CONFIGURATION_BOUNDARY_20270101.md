# Restricted production configuration boundary — 1 January 2027

**Status: draft execution plan; production HOLD.** This file does not authorize
deployment, secret movement, credential rotation, external provider calls or live
database migrations. The previous exact V5 runtime candidate
`7ff227f9413ee349eb711dd36272eeef61e3b6a7` passed isolated production-checkpoint
startup and 29/29 restricted runtime tests. This subsequent entrypoint-only code
delta needs its own exact-head CI, deployment review and focused protected-file
startup acceptance. No Prisma migration, API feature route, application
business logic, Dockerfile, lockfile or staging Compose change is proposed.

## Owner-reported production source inventory

- Ordinary LiveKit settings are complete; recording storage is not configured.
  Do not invent recording credentials or reuse staging's recording account.
- Platform Razorpay mode is TEST, its three credentials are absent, no
  institution gateway lifecycle review was indicated by the aggregate inventory,
  and the payment-encryption-key continuity input passed.
- The production API has an AI Examiner provider group which must be omitted
  from the restricted V5 configuration.
- Existing production web, PostgreSQL, Redis, backup and nginx metadata each
  contain 12 nonempty API-exclusive settings, including JWT, commercial
  document Vault, AI, LiveKit, SMTP and metrics settings. This is a
  trust-boundary exposure, not proof of misuse.
- Production backup AWS credential input is complete; the backup destination
  metadata passed. Do not copy staging backup credentials.
- A proposed production-only private secret directory is not yet created.
  The provided transcript starts at Vault key format; collect the omitted
  initial DB/Redis/JWT/volume/aggregate evidence before approving a cutover.

## Separate production layout (not an executable Compose file)

Never use `docker-compose.schoolos-v5-staging.yml` for BBA production.
Its external volumes and bind sources are hard-pinned to V5 staging. The
production project is `a12qn5lrzafn8oomc5g3sdp8`; preserve these observed
existing named volumes, after fresh pre-cutover identity review:

- `a12qn5lrzafn8oomc5g3sdp8_postgres-data`
- `a12qn5lrzafn8oomc5g3sdp8_redis-data`
- `a12qn5lrzafn8oomc5g3sdp8_app-storage`
- `a12qn5lrzafn8oomc5g3sdp8_backups`

Proposed host files under a distinct root-owned private directory
`/etc/schoolos/v5-production/`, mode 0700 (files 0600), mounted read-only:

| File role | Consumer | Contents |
| --- | --- | --- |
| app | API only | Existing production JWT access/refresh, SMTP password and commercial Vault encryption key; existing metrics token as an optional protected key; existing payment encryption key only if needed |
| media | API only | Existing production native LiveKit URL/key/secret, optional recording prefix; omit all recording storage settings if not configured |
| backup AWS credential file | Backup only | Existing production backup account access details, preserving production destination and recovery scope |

The app and media container paths must be the exact loader-supported paths;
their source files must not be staging paths. Do not mount the Razorpay
protected file on a restricted deployment when no collection credentials
are configured. Do not use empty or synthetic keys as substitutes for
continuity-sensitive production secrets.

## Fail-closed production profile

- Set `SCHOOLOS_RESTRICTED_CORE_LAUNCH=true`.
- Omit both general-AI provider settings, all AI Examiner provider/model
  groups, and every metered-usage tenant allowlist; set all four paid-video
  flags false.
- Keep platform Razorpay TEST with all three credentials absent. Existing
  institution gateway verification/refund/reconciliation routes require their
  own later provider acceptance if configured; do not enable them.
- Preserve ordinary LiveKit native-room capability; recording is not certified
  or enabled by supplying the native group.
- Stage production protected files only with explicit owner authorization and
  literal, values-free parity checks. Preserve original key custody and verify
  Vault decrypt continuity; do not rotate the Vault key blindly.
- Remove API-exclusive settings from Coolify's shared application environment
  before the approved production rollout. Empty Compose masks do not remove
  previously retained global settings. No global metrics token for the new
  production profile; stage may retain its current legacy API-local metric
  setting until independently reconciled.
- Audit running and stopped project containers and credential-bearing metadata
  after rollout, including one-shot migration, without printing values.
  Restrict old artifact access. Any JWT, LiveKit, SMTP, metrics or AI credential
  rotation must be coordinated against actual usage, monitoring and rollback;
  do not revoke shared credentials blindly. Retain approved encrypted rollback
  custody and distinguish historical exposure from an actual compromise.

## Required sequencing

1. Exact PR-head CI then review the limited delta. Verify existing staging
   recording file completeness before any approved staging refresh.
2. Verify the actual production-specific Compose plan, secret-file permissions,
   role-exclusive settings, no cross-project mounts/namespaces, exact reviewed
   candidate digests and preserved database/Redis/storage/R2 scope.
3. Test the exact new image's protected-file loader with synthetic native-only
   and full-recording profiles, no live credentials or provider calls. Reuse
   unchanged schema and prior rollback rehearsal evidence with explicit
   delta review; do not claim new-image identity at the previous rehearsal.
4. Obtain remaining accountable security/operations, real BBA institutional
   acceptance and finance/legal records; retain explicit restricted scope.
5. Freeze a fresh production checkpoint before a separate owner-authorized
   cutover, verify rollback inputs and maintenance/rollback procedure, then
   execute production migration/rollout only under distinct written GO.
   Do not run V4 against a post-V5 database as a rollback shortcut.

Commercial paid AI, online collections and metered video are not accepted
by this plan. The previously noted signed provider webhook routing issue
must be remediated and verified before enabling metered video.
