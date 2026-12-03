-- Forward-only function replacement. No billing, license or customer data writes.
-- Keep existing triggers and resource locks; apply the same paid-license eligibility
-- as commercialPolicySnapshot. Unlimited base plans remain unlimited.
CREATE OR REPLACE FUNCTION "saas_commercial_limit_check_fn"()
RETURNS trigger AS $$
DECLARE
  org_id TEXT := NEW."organizationId";
  resource_key TEXT;
  plan_limits JSONB;
  raw_limit TEXT;
  configured_limit NUMERIC;
  purchased_units NUMERIC;
  current_usage BIGINT;
  enforce_limits BOOLEAN;
  org_status TEXT;
  org_end TIMESTAMP(3);
  checked_at TIMESTAMP(3);
BEGIN
  IF TG_TABLE_NAME = 'Branch' THEN
    resource_key := 'branches';
    IF NOT NEW."isActive" THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD."organizationId" = org_id AND OLD."isActive" = NEW."isActive" THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'User' THEN
    resource_key := 'users';
    IF NOT NEW."isActive" THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD."organizationId" = org_id AND OLD."isActive" = NEW."isActive" THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'StudentProfile' THEN
    resource_key := 'students';
    IF NEW."status"::text <> 'ACTIVE' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD."organizationId" = org_id AND OLD."status" = NEW."status" THEN RETURN NEW; END IF;
  ELSE
    RETURN NEW;
  END IF;

  SELECT COALESCE(o."settings" #> '{commercialEntitlements,enforce}', 'false'::jsonb) = 'true'::jsonb
    INTO enforce_limits FROM "Organization" o WHERE o."id" = org_id;
  IF NOT COALESCE(enforce_limits, false) THEN RETURN NEW; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('saas-limit:' || org_id || ':' || resource_key, 0));

  -- Re-read policy after the existing resource lock. Serializable callers
  -- retain their snapshot and must retry any serialization conflicts.
  SELECT COALESCE(o."settings" #> '{commercialEntitlements,enforce}', 'false'::jsonb) = 'true'::jsonb,
         COALESCE(active_plan."limits", fallback_plan."limits", '{}'::jsonb),
         o."subscriptionStatus"::text, o."subscriptionEndsAt"
    INTO enforce_limits, plan_limits, org_status, org_end
  FROM "Organization" o
  LEFT JOIN "SaaSSubscription" subscription ON subscription."organizationId" = o."id"
  LEFT JOIN "SaaSPlan" active_plan ON active_plan."id" = subscription."planId"
  LEFT JOIN "SaaSPlan" fallback_plan ON fallback_plan."code" = o."subscriptionPlan"
  WHERE o."id" = org_id;
  IF NOT COALESCE(enforce_limits, false) THEN RETURN NEW; END IF;

  raw_limit := plan_limits ->> resource_key;
  IF raw_limit IS NULL THEN RETURN NEW; END IF;
  -- Invalid catalog values fail closed; numeric capacities use whole units.
  IF jsonb_typeof(plan_limits -> resource_key) <> 'number' OR raw_limit::numeric < 0 THEN
    RAISE EXCEPTION 'SAAS_PLAN_LIMIT_INVALID' USING ERRCODE = '23514';
  END IF;
  configured_limit := floor(raw_limit::numeric);
  checked_at := clock_timestamp() AT TIME ZONE 'UTC';

  IF org_status = 'ACTIVE' AND org_end > checked_at THEN
    SELECT COALESCE(SUM(license."units"), 0)
      INTO purchased_units
    FROM "SchoolOSAddonLicense" license
    JOIN "SaaSInvoice" invoice ON invoice."id" = license."invoiceId"
      AND invoice."organizationId" = org_id AND invoice."status" = 'PAID'
    LEFT JOIN "SchoolOSPaymentRiskHold" hold ON hold."invoiceId" = invoice."id"
    WHERE license."organizationId" = org_id
      AND license."category" = 'CAPACITY' AND license."code" = resource_key
      AND license."periodStart" <= checked_at AND license."periodEnd" > checked_at
      AND (hold."id" IS NULL OR hold."status" = 'RESOLVED');
    configured_limit := configured_limit + purchased_units;
  END IF;
  IF configured_limit > 9007199254740991 THEN
    RAISE EXCEPTION 'SCHOOLOS_LIMIT_OVERFLOW' USING ERRCODE = '23514';
  END IF;

  IF resource_key = 'branches' THEN
    SELECT COUNT(*) INTO current_usage FROM "Branch" WHERE "organizationId" = org_id AND "isActive" = true;
  ELSIF resource_key = 'users' THEN
    SELECT COUNT(*) INTO current_usage FROM "User" WHERE "organizationId" = org_id AND "isActive" = true;
  ELSE
    SELECT COUNT(*) INTO current_usage FROM "StudentProfile" WHERE "organizationId" = org_id AND "status"::text = 'ACTIVE';
  END IF;

  IF current_usage >= configured_limit THEN
    RAISE EXCEPTION 'SAAS_PLAN_LIMIT_REACHED:%:%', resource_key, configured_limit USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
