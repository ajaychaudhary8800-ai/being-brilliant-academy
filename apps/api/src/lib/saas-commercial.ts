import { OrganizationSubscriptionStatus, Prisma, Role, SaaSPaymentStatus } from "@prisma/client";
import { AppError } from "./http.js";
import { systemPrisma } from "./prisma.js";
import { readSchoolOSFeatureOverrides, schoolOSFeatureAccess, schoolOSEffectiveOverrideLists, schoolOSResolvedFeatures } from "./schoolos-feature-policy.js";
import { validateSchoolOSAddonCheckout, type SchoolOSApprovedAddonLine } from "./schoolos-addon-checkout-policy.js";
import { applySchoolOSPaidAddonSettlement } from "./schoolos-addon-settlement.js";
import { assertSchoolOSRenewalSource, readSchoolOSRenewalContext } from "./schoolos-renewal-quote-policy.js";
import { assertSchoolOSCaptureOrganizationEligible } from "./schoolos-capture-org-policy.js";

type JsonRecord = Record<string, unknown>;
type CapturedPayment = { id: string; order_id: string; amount: number; currency: string };

const record = (value: unknown): JsonRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};

const booleanMap = (value: unknown): Record<string, boolean> =>
  Object.fromEntries(Object.entries(record(value)).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));

const limitMap = (value: unknown): Record<string, number | null> => {
  const limits: Record<string, number | null> = {};
  for (const [key, raw] of Object.entries(record(value))) {
    if (raw === null) limits[key] = null;
    else if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) limits[key] = Math.floor(raw);
  }
  return limits;
};

// Narrow the read surface and explicitly declare the returned payload. This
// prevents the generated Prisma transaction/client types from recursively
// expanding through every downstream inferred commercial-policy consumer.
type CommercialReadDb = Pick<Prisma.TransactionClient, "organization" | "saaSPlan" | "schoolOSAddonLicense" | "branch" | "user" | "studentProfile">;
type CommercialOrganization = Prisma.OrganizationGetPayload<{ select: { id: true; subscriptionPlan: true; subscriptionStatus: true; settings: true; trialEndsAt: true; subscriptionEndsAt: true } }>;
type CommercialSubscription = Prisma.SaaSSubscriptionGetPayload<{ include: { plan: true } }>;
type CommercialPlan = Pick<Prisma.SaaSPlanGetPayload<{}>, "id" | "code" | "name" | "currency" | "monthlyPricePaise" | "annualPricePaise" | "trialDays" | "taxRateBps"> & { entitlements: Record<string, boolean>; limits: Record<string, number | null> };
type CommercialPolicy = {
  organization: CommercialOrganization;
  subscription: CommercialSubscription | null;
  plan: CommercialPlan | null;
  enforcementEnabled: boolean;
  paidAddons: Prisma.SchoolOSAddonLicenseGetPayload<{ select: { category: true; code: true; units: true } }>[];
  featureOverrides: ReturnType<typeof readSchoolOSFeatureOverrides>;
};
type CommercialAccess = CommercialPolicy & { usage: { branches: number; users: number; students: number } };

async function commercialPolicySnapshot(organizationId: string, db: CommercialReadDb = systemPrisma): Promise<CommercialPolicy> {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: {
      id: true,
      subscriptionPlan: true,
      subscriptionStatus: true,
      settings: true,
      trialEndsAt: true,
      subscriptionEndsAt: true,
      saasSubscription: { include: { plan: true } },
    },
  });
  if (!organization) throw new AppError(404, "ORGANIZATION_NOT_FOUND", "Organization not found");

  const { saasSubscription: subscription, ...organizationRecord } = organization;
  const fallbackPlan = subscription || !organization.subscriptionPlan ? null : await db.saaSPlan.findUnique({ where: { code: organization.subscriptionPlan } });
  const plan = subscription?.plan ?? fallbackPlan;
  const commercialSettings = record(record(organization.settings).commercialEntitlements);
  const enforcementEnabled = commercialSettings.enforce === true;
  const entitlements = booleanMap(plan?.entitlements);
  const limits = limitMap(plan?.limits);
  const now = new Date();
  // Add-ons are immutable payment-derived licenses, not writable tenant settings.
  // Subscription cancellation/expiry and invoice reversals immediately revoke them.
  const paidAddons = organization.subscriptionStatus === OrganizationSubscriptionStatus.ACTIVE &&
    organization.subscriptionEndsAt && organization.subscriptionEndsAt.getTime() > now.getTime()
    ? await db.schoolOSAddonLicense.findMany({
        where: { organizationId, periodStart: { lte: now }, periodEnd: { gt: now },
          invoice: { status: "PAID", organizationId, OR: [
            { schoolOSPaymentRiskHold: { is: null } },
            { schoolOSPaymentRiskHold: { is: { status: "RESOLVED" } } },
          ] } },
        select: { category: true, code: true, units: true },
      })
    : [];
  for (const license of paidAddons) {
    if (license.category === "MODULE") entitlements[license.code] = true;
    if (license.category === "CAPACITY" && ["students","users","branches"].includes(license.code)) {
      const base = limits[license.code];
      if (base !== null && base !== undefined) {
        const increased = base + license.units;
        if (!Number.isSafeInteger(increased)) throw new AppError(409, "SCHOOLOS_LIMIT_OVERFLOW", "Purchased capacity exceeds safe limit");
        limits[license.code] = increased;
      }
    }
  }
  const featureOverrides = readSchoolOSFeatureOverrides(commercialSettings.featureOverrides);

  return {
    organization: organizationRecord,
    subscription,
    plan: plan ? {
      id: plan.id,
      code: plan.code,
      name: plan.name,
      currency: plan.currency,
      monthlyPricePaise: plan.monthlyPricePaise,
      annualPricePaise: plan.annualPricePaise,
      trialDays: plan.trialDays,
      taxRateBps: plan.taxRateBps,
      entitlements,
      limits,
    } : null,
    enforcementEnabled,
    paidAddons,
    featureOverrides,
  };
}

export async function commercialEntitlementSnapshot(organizationId: string) {
  const policy = await commercialPolicySnapshot(organizationId);
  return {
    enforcementEnabled: policy.enforcementEnabled,
    planCode: policy.plan?.code ?? policy.organization.subscriptionPlan,
    entitlements: policy.plan?.entitlements ?? {},
    ...schoolOSEffectiveOverrideLists(policy.featureOverrides),
    effectiveFeatures: schoolOSResolvedFeatures(policy.plan?.entitlements ?? {}, policy.enforcementEnabled, policy.featureOverrides),
  };
}

export async function commercialAccessSnapshot(organizationId: string, db: CommercialReadDb = systemPrisma): Promise<CommercialAccess> {
  const policy = await commercialPolicySnapshot(organizationId, db);
  const [branches, users, students] = await Promise.all([
    db.branch.count({ where: { organizationId, isActive: true } }),
    db.user.count({ where: { organizationId, isActive: true } }),
    db.studentProfile.count({ where: { organizationId, status: "ACTIVE" } }),
  ]);
  return { ...policy, usage: { branches, users, students } };
}

export async function commercialFeatureEnabled(organizationId: string, feature: string) {
  const policy = await commercialPolicySnapshot(organizationId);
  return schoolOSFeatureAccess(policy.plan?.entitlements ?? {}, policy.enforcementEnabled, policy.featureOverrides, feature).enabled;
}

export async function assertFeatureEntitled(organizationId: string, feature: string) {
  const policy = await commercialPolicySnapshot(organizationId);
  const decision = schoolOSFeatureAccess(policy.plan?.entitlements ?? {}, policy.enforcementEnabled, policy.featureOverrides, feature);
  if (decision.enabled) return policy;
  throw new AppError(403, "PLAN_FEATURE_REQUIRED", `Your subscription plan does not include ${feature} or platform access has been disabled`);
}

export async function assertCommercialPlanFitsUsage(organizationId: string, limitsValue: unknown) {
  const limits = limitMap(limitsValue);
  const [branches, users, students] = await Promise.all([
    systemPrisma.branch.count({ where: { organizationId, isActive: true } }),
    systemPrisma.user.count({ where: { organizationId, isActive: true } }),
    systemPrisma.studentProfile.count({ where: { organizationId, status: "ACTIVE" } }),
  ]);
  const usage = { branches, users, students };
  for (const key of ["branches", "users", "students"] as const) {
    const limit = limits[key];
    if (limit !== null && limit !== undefined && usage[key] > limit) {
      throw new AppError(409, "PLAN_LIMIT_BELOW_USAGE", `The selected plan allows ${limit} ${key}, but this organization currently uses ${usage[key]}`);
    }
  }
  return usage;
}

export async function assertWithinCommercialLimit(
  organizationId: string,
  limitKey: "branches" | "users" | "students",
  increment = 1,
) {
  const snapshot = await commercialAccessSnapshot(organizationId);
  if (!snapshot.enforcementEnabled) return snapshot;
  const limit = snapshot.plan?.limits[limitKey];
  if (limit === null || limit === undefined) return snapshot;
  if (snapshot.usage[limitKey] + increment <= limit) return snapshot;
  throw new AppError(409, "PLAN_LIMIT_REACHED", `Your subscription plan limit for ${limitKey} has been reached`);
}

/** Capacity guard. Call using the same tenant-scoped, explicitly
 * tenant-bound Serializable transaction that performs the account or branch write.
 * Existing inactive identities do not consume an active capacity slot.
 * All student and teacher writers using this guard share the active user
 * predicate; PostgreSQL SSI rejects conflicting concurrent admissions.
 * Other usage-changing paths need their own migration before full coverage.
 */
export async function assertAdmissionCommercialCapacity(
  tx: Prisma.TransactionClient,
  organizationId: string,
  increments: { users: 0 | 1; students: 0 | 1; branches?: 0 | 1 },
) {
  if (!increments.users && !increments.students && !increments.branches) return;
  // Read enforcement in the same transaction before touching global
  // catalog or counting capacity. Legacy non-enforced tenants retain
  // their previous admission behavior without expensive quota reads.
  const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
  if (!organization) throw new AppError(404, "ORGANIZATION_NOT_FOUND", "Organization not found");
  if (record(record(organization.settings).commercialEntitlements).enforce !== true) return;
  const snapshot = await commercialAccessSnapshot(organizationId, tx);
  if (!snapshot.enforcementEnabled) return;
  for (const key of ["users", "students", "branches"] as const) {
    const increment = increments[key] ?? 0;
    if (!increment) continue;
    const limit = snapshot.plan?.limits[key];
    if (limit !== null && limit !== undefined && snapshot.usage[key] + increment > limit) {
      throw new AppError(409, "PLAN_LIMIT_REACHED", "Your subscription plan capacity has been reached");
    }
  }
}

export async function captureSaaSRazorpayPayment(payment: CapturedPayment, event: unknown) {
  const existingInvoice = await systemPrisma.saaSInvoice.findUnique({
    where: { providerOrderId: payment.order_id },
    select: { id: true },
  });
  if (!existingInvoice) return false;

  const eventKey = `payment.captured:${payment.id}`;
  try {
    await systemPrisma.$transaction(async tx => {
      // Lock the provider ORDER before reading invoice/payment state. Concurrent
      // identical signed callbacks must observe the first committed settlement
      // as PAID, not both read OPEN and race through quote validation. This
      // order lock also prevents legacy non-quoted SaaS double-settlement.
      await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtext(${"schoolos-capture-order:" + payment.order_id}))`;
      const invoice = await tx.saaSInvoice.findUnique({
        where: { providerOrderId: payment.order_id },
        include: { subscription: true, plan: true },
      });
      if (!invoice) return;
      if (invoice.status === "PAID") {
        // A paid order is NOT evidence that every subsequent payment ID is its
        // capture. Reject a second/different capture for finance review rather
        // than silently acknowledging a potential duplicate charge.
        const settled = await tx.saaSPayment.findUnique({
          where: { providerPaymentId: payment.id },
          select: { invoiceId: true, organizationId: true, provider: true,
            status: true, amountPaise: true, currency: true },
        });
        if (!settled || settled.invoiceId !== invoice.id ||
            settled.organizationId !== invoice.organizationId ||
            settled.provider !== "RAZORPAY" ||
            (settled.status !== SaaSPaymentStatus.CAPTURED && settled.status !== SaaSPaymentStatus.REFUNDED) ||
            settled.amountPaise !== payment.amount ||
            settled.currency !== payment.currency.toUpperCase() ||
            invoice.totalPaise !== payment.amount ||
            invoice.currency.toUpperCase() !== payment.currency.toUpperCase()) {
          throw new AppError(409, "SCHOOLOS_CAPTURE_REPLAY_CONFLICT",
            "Paid provider order has conflicting capture evidence; finance reconciliation required");
        }
        return;
      }
      // A valid provider signature proves origin, not permission to revive a
      // voided or unissued invoice. Preserve the capture for provider-side
      // reconciliation; do not grant entitlements or rewrite financial state.
      if (invoice.status !== "OPEN" && invoice.status !== "OVERDUE") {
        throw new AppError(409, "SCHOOLOS_CAPTURE_INVOICE_STATE_CONFLICT",
          "Captured payment references an invoice that is not collectible; finance reconciliation required");
      }
      if (payment.amount !== invoice.totalPaise || payment.currency.toUpperCase() !== invoice.currency.toUpperCase()) {
        throw new AppError(422, "PAYMENT_MISMATCH", "Captured SaaS payment does not match the subscription invoice");
      }

      let quotedSettings: Prisma.InputJsonValue | undefined;
      let settledAddonLines: SchoolOSApprovedAddonLine[] | null = null;
      if (invoice.schoolOSQuoteId) {
        // Provider authenticity cannot reactivate a fully elapsed annual term.
        // Keep a late actual charge for manual provider reconciliation rather
        // than marking an expired contract PAID or granting access. The PAID
        // replay branch above remains idempotent even after normal expiry.
        const settlementTime = Date.now();
        if (invoice.periodStart.getTime() >= invoice.periodEnd.getTime() ||
            invoice.periodEnd.getTime() <= settlementTime)
          throw new AppError(409, "SCHOOLOS_CAPTURE_TERM_EXPIRED",
            "Captured funds reference an expired or invalid contracted term; finance reconciliation required");
        // A valid signed capture is not consent to activate a future annual
        // term today. It remains payable only when the quoted term has begun.
        if (invoice.periodStart.getTime() > settlementTime)
          throw new AppError(409, "SCHOOLOS_CAPTURE_TERM_NOT_STARTED",
            "Captured funds reference an annual term that has not started; finance reconciliation required");
        // Captured payments against a term already covered by a different PAID
        // invoice go to finance reconciliation, never overwrite the live plan.
        await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtext(${"schoolos-renewal-settlement:"+invoice.organizationId}))`;
        const alreadyPaid = await tx.saaSInvoice.findFirst({
          where: { organizationId: invoice.organizationId, status: "PAID",
            id: { not: invoice.id },
            periodStart: { lt: invoice.periodEnd }, periodEnd: { gt: invoice.periodStart } },
          select: { id: true },
        });
        if (alreadyPaid)
          throw new AppError(409,"SCHOOLOS_RENEWAL_CAPTURE_OVERLAP",
            "Captured payment overlaps an earlier paid term and requires finance reconciliation");
        const quote = await tx.schoolOSQuotation.findUnique({
          where: { id: invoice.schoolOSQuoteId },
          include: { contractDocument: { include: { lead: { select: { wonOrganizationId: true } } } } },
        });
        if (!quote || quote.organizationId !== invoice.organizationId || quote.status !== "PAYMENT_PENDING"
          || quote.planCode !== invoice.plan.code || quote.totalPaise !== invoice.totalPaise
          || quote.billingCycle !== "ANNUAL" || quote.contractDocumentId === null) {
          throw new AppError(409, "SCHOOLOS_QUOTE_SETTLEMENT_CONFLICT", "Quoted invoice or contracted subscription does not match the captured payment");
        }
        const renewal = readSchoolOSRenewalContext(quote.pricingSnapshot);
        if (renewal) {
          const [renewalSource, latestPaid] = await Promise.all([
            tx.saaSInvoice.findUnique({where:{id:renewal.sourceInvoiceId},
              select:{id:true,organizationId:true,status:true,schoolOSQuoteId:true,periodEnd:true,
                schoolOSPaymentRiskHold:{select:{status:true}}}}),
            tx.saaSInvoice.findFirst({where:{organizationId:invoice.organizationId,status:"PAID"},
              orderBy:[{periodEnd:"desc"},{createdAt:"desc"}],select:{id:true}}),
          ]);
          assertSchoolOSRenewalSource(renewalSource, invoice.organizationId, latestPaid?.id ?? null,
            renewal.sourcePeriodEnd, invoice.periodStart);
        }
        const signed = await tx.saaSCommercialDocument.findUnique({
          where: { id: quote.contractDocumentId }, select: { verificationStatus: true, archivedAt: true, documentReference: true },
        });
        if (!signed || signed.archivedAt || signed.verificationStatus !== "VERIFIED"
          || signed.documentReference !== quote.quoteNo) {
          throw new AppError(409, "SCHOOLOS_CONTRACT_SETTLEMENT_BLOCKED", "Signed contract is no longer verified; payment requires finance reconciliation");
        }
        const invoiceMeta = record(invoice.metadata);
        const hasItems = Array.isArray(quote.items) && quote.items.length > 0;
        if (hasItems) {
          if (invoiceMeta.basis !== "SIGNED_ANNUAL_BASE_PLUS_ADDONS")
            throw new AppError(409, "SCHOOLOS_ADDON_INVOICE_BASIS_MISMATCH", "Add-on payment invoice basis is missing");
          const priceSnapshot = record(quote.pricingSnapshot);
          const rateSnapshot = priceSnapshot.addonRateSnapshot;
          const rateIds = Array.isArray(rateSnapshot) ? rateSnapshot.map(x=>record(x).rateId).filter((x):x is string=>typeof x==="string") : [];
          const approvedRates = await tx.schoolOSAddonRate.findMany({where:{id:{in:rateIds}}});
          const verified = validateSchoolOSAddonCheckout(quote, invoice.plan, quote.contractDocument,
            invoice.organizationId, approvedRates, new Date(), true);
          if (invoice.amountPaise !== verified.baseAmountPaise + verified.addonsAmountPaise
             || invoice.taxPaise !== verified.taxPaise || invoice.totalPaise !== verified.totalPaise)
            throw new AppError(409,"SCHOOLOS_ADDON_CAPTURE_AMOUNT_MISMATCH","Paid invoice differs from signed finance approved amount");
          settledAddonLines = verified.lines;
        } else if (invoiceMeta.basis === "SIGNED_ANNUAL_BASE_PLUS_ADDONS") {
          throw new AppError(409,"SCHOOLOS_ADDON_EMPTY_INVOICE","Add-on invoice has no add-on lines");
        }
        // Lock tenant settings against concurrent platform licensing edits.
        await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtext(${"schoolos-features:" + invoice.organizationId}))`;
        const [org, sourceSubscription] = await Promise.all([
          tx.organization.findUnique({ where: { id: invoice.organizationId }, select: {
            settings: true, isActive: true, deletedAt: true, subscriptionStatus: true,
          } }),
          tx.saaSSubscription.findUnique({ where: { id: invoice.subscriptionId }, select: {
            organizationId: true, status: true,
          } }),
        ]);
        if (!org || !sourceSubscription)
          throw new AppError(409, "SCHOOLOS_CAPTURE_ORGANIZATION_UNAVAILABLE",
            "Signed payment references missing subscription or customer; finance reconciliation required");
        // The provider may capture an order after staff have administratively
        // suspended/deactivated the institution. That cannot override a safety
        // hold or activate a foreign subscription. Evaluate after settlement
        // and platform licensing locks, before any ledger/entitlement mutation.
        assertSchoolOSCaptureOrganizationEligible({
          invoiceOrganizationId: invoice.organizationId,
          subscriptionOrganizationId: sourceSubscription.organizationId,
          organizationStatus: org.subscriptionStatus,
          subscriptionStatus: sourceSubscription.status,
          isActive: org.isActive,
          deletedAt: org.deletedAt,
        });
        const settings = record(org.settings);
        const commercial = record(settings.commercialEntitlements);
        quotedSettings = { ...settings, commercialEntitlements: { ...commercial, enforce: true } } as Prisma.InputJsonValue;
      }

      const priorEvent = await tx.saaSWebhookEvent.findUnique({
        where: { provider_eventKey: { provider: "RAZORPAY", eventKey } },
      });
      // A processed capture event with an unpaid invoice is inconsistent:
      // it must not be treated as a successful settlement replay.
      if (priorEvent?.processedAt)
        throw new AppError(409, "SCHOOLOS_CAPTURE_REPLAY_CONFLICT",
          "Processed capture evidence refers to an unpaid invoice");

      const earlierPayment = await tx.saaSPayment.findUnique({
        where: { providerPaymentId: payment.id },
        select: { invoiceId: true },
      });
      if (earlierPayment)
        throw new AppError(409, "SCHOOLOS_CAPTURE_PAYMENT_ID_REUSED",
          "Provider payment ID already has a ledger entry; finance reconciliation required");

      await tx.saaSWebhookEvent.upsert({
        where: { provider_eventKey: { provider: "RAZORPAY", eventKey } },
        create: {
          provider: "RAZORPAY",
          eventKey,
          eventType: "payment.captured",
          payload: event as Prisma.InputJsonValue,
        },
        update: { payload: event as Prisma.InputJsonValue },
      });

      const now = new Date();
      await tx.saaSPayment.create({
        data: {
          organizationId: invoice.organizationId,
          invoiceId: invoice.id,
          provider: "RAZORPAY",
          providerPaymentId: payment.id,
          amountPaise: payment.amount,
          currency: payment.currency.toUpperCase(),
          status: SaaSPaymentStatus.CAPTURED,
          capturedAt: now,
          raw: event as Prisma.InputJsonValue,
        },
      });
      await tx.saaSInvoice.update({
        where: { id: invoice.id },
        data: { status: "PAID", paidAt: now },
      });
      await tx.saaSSubscription.update({
        where: { id: invoice.subscriptionId },
        data: {
          planId: invoice.planId,
          status: OrganizationSubscriptionStatus.ACTIVE,
          currentPeriodStart: invoice.periodStart,
          currentPeriodEnd: invoice.periodEnd,
          cancelAtPeriodEnd: false,
          provider: "RAZORPAY",
        },
      });
      await tx.organization.update({
        where: { id: invoice.organizationId },
        data: {
          subscriptionStatus: OrganizationSubscriptionStatus.ACTIVE,
          subscriptionPlan: invoice.plan.code,
          trialEndsAt: null,
          subscriptionEndsAt: invoice.periodEnd,
          isActive: true,
          ...(quotedSettings === undefined ? {} : { settings: quotedSettings }),
        },
      });
      if (invoice.schoolOSQuoteId) {
        const paid = await tx.schoolOSQuotation.updateMany({
          where: { id: invoice.schoolOSQuoteId, organizationId: invoice.organizationId, status: "PAYMENT_PENDING" },
          data: { status: "PAID", version: { increment: 1 } },
        });
        if (paid.count !== 1) throw new AppError(409, "SCHOOLOS_QUOTE_SETTLEMENT_CONFLICT", "Unable to atomically record the paid quotation");
        const settledQuote = await tx.schoolOSQuotation.findUniqueOrThrow({ where: { id: invoice.schoolOSQuoteId } });
        await tx.schoolOSQuotationRevision.create({
          data: { quoteId: settledQuote.id, version: settledQuote.version, action: "VERIFIED_PAYMENT_CAPTURED",
            actorId: "RAZORPAY_WEBHOOK", snapshot: { invoiceId: invoice.id, providerOrderId: payment.order_id,
              providerPaymentId: payment.id, paidAmountPaise: payment.amount, currency: payment.currency,
              activatedPlanCode: invoice.plan.code, periodEnd: invoice.periodEnd.toISOString() } as Prisma.InputJsonValue },
        });
        await tx.auditLog.create({
          data: { organizationId: invoice.organizationId, action: "SCHOOLOS_CONTRACT_PAYMENT_CAPTURED",
            entity: "SchoolOSQuotation", entityId: settledQuote.id,
            metadata: { invoiceId: invoice.id, paymentId: payment.id, totalPaise: payment.amount, planCode: invoice.plan.code } },
        });
      }
      if (invoice.schoolOSQuoteId && settledAddonLines) {
        await applySchoolOSPaidAddonSettlement(tx, {
          organizationId: invoice.organizationId, invoiceId: invoice.id,
          quoteId: invoice.schoolOSQuoteId, periodStart: invoice.periodStart, periodEnd: invoice.periodEnd,
          totalPaise: invoice.totalPaise, lines: settledAddonLines,
        });
      }
      await tx.auditLog.create({
        data: {
          organizationId: invoice.organizationId,
          action: "SAAS_SUBSCRIPTION_PAYMENT_CAPTURED",
          entity: "SaaSInvoice",
          entityId: invoice.id,
          metadata: {
            provider: "RAZORPAY",
            providerPaymentId: payment.id,
            amountPaise: payment.amount,
            planCode: invoice.plan.code,
            periodEnd: invoice.periodEnd.toISOString(),
          },
        },
      });
      await tx.saaSWebhookEvent.update({
        where: { provider_eventKey: { provider: "RAZORPAY", eventKey } },
        data: { processedAt: now },
      });
    });
    return true;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      // Concurrent delivery can legitimately insert this receipt first. A
      // collided provider ID belonging to *another* tenant/order is NEVER
      // proof of successful settlement.
      const [captured, paid] = await Promise.all([
        systemPrisma.saaSPayment.findUnique({ where: { providerPaymentId: payment.id } }),
        systemPrisma.saaSInvoice.findUnique({ where: { id: existingInvoice.id } }),
      ]);
      if (captured?.status === SaaSPaymentStatus.CAPTURED &&
          captured.provider === "RAZORPAY" &&
          captured.invoiceId === existingInvoice.id &&
          captured.organizationId === paid?.organizationId &&
          captured.amountPaise === payment.amount &&
          captured.currency === payment.currency.toUpperCase() &&
          paid?.status === "PAID" && paid.providerOrderId === payment.order_id &&
          paid.totalPaise === payment.amount &&
          paid.currency.toUpperCase() === payment.currency.toUpperCase()) return true;
    }
    throw error;
  }
}


async function queueSaaSBillingNotice(input: {
  organizationId: string;
  sourceEntityId: string;
  title: string;
  body: string;
  priority?: "NORMAL" | "HIGH" | "URGENT";
}) {
  return systemPrisma.$transaction(async tx => {
    const lockKey = `saas-billing-notice:${input.organizationId}:${input.sourceEntityId}`;
    await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtext(${lockKey}))`;
    const existing = await tx.notification.findFirst({
      where: {
        organizationId: input.organizationId,
        sourceModule: "SAAS_BILLING",
        sourceEntityId: input.sourceEntityId,
      },
      select: { id: true },
    });
    if (existing) return 0;

    const admins = await tx.user.findMany({
      where: { organizationId: input.organizationId, role: Role.SUPER_ADMIN, isActive: true },
      select: { id: true },
    });
    for (const admin of admins) {
      const notification = await tx.notification.create({
        data: {
          organizationId: input.organizationId,
          userId: admin.id,
          title: input.title,
          body: input.body,
          category: "BILLING",
          sourceModule: "SAAS_BILLING",
          sourceEntityId: input.sourceEntityId,
          actionUrl: "/admin/subscription",
          priority: input.priority ?? "HIGH",
          channels: ["IN_APP", "EMAIL"],
        },
      });
      await tx.notificationDelivery.create({
        data: {
          organizationId: input.organizationId,
          notificationId: notification.id,
          channel: "EMAIL",
          status: "QUEUED",
        },
      });
    }
    return admins.length;
  });
}

export async function reconcileSaaSLifecycle(now = new Date()) {
  const overdue = await systemPrisma.saaSInvoice.updateMany({
    where: { status: "OPEN", dueAt: { lt: now } },
    data: { status: "OVERDUE" },
  });

  const expiring = await systemPrisma.saaSSubscription.findMany({
    where: {
      status: OrganizationSubscriptionStatus.ACTIVE,
      currentPeriodEnd: { lte: now },
    },
    select: { id: true, organizationId: true, cancelAtPeriodEnd: true },
    take: 500,
  });

  let pastDue = 0, cancelled = 0;
  for (const subscription of expiring) {
    const nextStatus = subscription.cancelAtPeriodEnd
      ? OrganizationSubscriptionStatus.CANCELLED
      : OrganizationSubscriptionStatus.PAST_DUE;
    const changed = await systemPrisma.$transaction(async tx => {
      const updated = await tx.saaSSubscription.updateMany({
        where: { id: subscription.id, status: OrganizationSubscriptionStatus.ACTIVE, currentPeriodEnd: { lte: now } },
        data: { status: nextStatus },
      });
      if (!updated.count) return false;
      await tx.organization.update({
        where: { id: subscription.organizationId },
        data: { subscriptionStatus: nextStatus },
      });
      await tx.auditLog.create({
        data: {
          organizationId: subscription.organizationId,
          action: nextStatus === OrganizationSubscriptionStatus.CANCELLED ? "SAAS_SUBSCRIPTION_CANCELLED" : "SAAS_SUBSCRIPTION_PAST_DUE",
          entity: "SaaSSubscription",
          entityId: subscription.id,
          metadata: { reconciledAt: now.toISOString() },
        },
      });
      return true;
    });
    if (changed && nextStatus === OrganizationSubscriptionStatus.CANCELLED) cancelled++;
    else if (changed) pastDue++;
  }

  const expiredTrials = await systemPrisma.organization.findMany({
    where: {
      subscriptionStatus: OrganizationSubscriptionStatus.TRIAL,
      trialEndsAt: { lte: now },
      isActive: true,
      deletedAt: null,
    },
    select: { id: true },
    take: 500,
  });
  let expiredTrialsPastDue = 0;
  for (const organization of expiredTrials) {
    const changed = await systemPrisma.$transaction(async tx => {
      const updated = await tx.organization.updateMany({
        where: { id: organization.id, subscriptionStatus: OrganizationSubscriptionStatus.TRIAL, trialEndsAt: { lte: now } },
        data: { subscriptionStatus: OrganizationSubscriptionStatus.PAST_DUE },
      });
      if (!updated.count) return false;
      await tx.saaSSubscription.updateMany({
        where: { organizationId: organization.id, status: OrganizationSubscriptionStatus.TRIAL },
        data: { status: OrganizationSubscriptionStatus.PAST_DUE },
      });
      await tx.auditLog.create({
        data: {
          organizationId: organization.id,
          action: "SAAS_TRIAL_EXPIRED",
          entity: "Organization",
          entityId: organization.id,
          metadata: { reconciledAt: now.toISOString() },
        },
      });
      return true;
    });
    if (changed) expiredTrialsPastDue++;
  }


  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  const oneDay = 24 * 60 * 60 * 1000;
  let renewalRemindersQueued = 0;

  const upcoming = await systemPrisma.saaSSubscription.findMany({
    where: {
      status: OrganizationSubscriptionStatus.ACTIVE,
      currentPeriodEnd: { gt: now, lte: new Date(now.getTime() + sevenDays) },
    },
    select: {
      id: true,
      organizationId: true,
      currentPeriodEnd: true,
      cancelAtPeriodEnd: true,
      plan: { select: { name: true } },
    },
    take: 500,
  });
  for (const subscription of upcoming) {
    if (!subscription.currentPeriodEnd) continue;
    const remaining = subscription.currentPeriodEnd.getTime() - now.getTime();
    const window = remaining <= oneDay ? "1D" : "7D";
    const ending = subscription.currentPeriodEnd.toISOString().slice(0, 10);
    renewalRemindersQueued += await queueSaaSBillingNotice({
      organizationId: subscription.organizationId,
      sourceEntityId: `${subscription.id}:renewal:${window}:${subscription.currentPeriodEnd.toISOString()}`,
      title: subscription.cancelAtPeriodEnd ? "Subscription scheduled to end" : "Subscription renewal due soon",
      body: subscription.cancelAtPeriodEnd
        ? `Your ${subscription.plan.name} subscription is scheduled to end on ${ending}. You can keep the subscription active from Subscription & Billing before the period ends.`
        : `Your ${subscription.plan.name} subscription period ends on ${ending}. Open Subscription & Billing to review the plan and complete renewal.`,
      priority: remaining <= oneDay ? "URGENT" : "HIGH",
    });
  }

  const pastDueSubscriptions = await systemPrisma.saaSSubscription.findMany({
    where: {
      status: OrganizationSubscriptionStatus.PAST_DUE,
      currentPeriodEnd: { lte: now },
    },
    select: {
      id: true,
      organizationId: true,
      currentPeriodEnd: true,
      plan: { select: { name: true } },
    },
    take: 500,
  });
  for (const subscription of pastDueSubscriptions) {
    const periodEnd = subscription.currentPeriodEnd?.toISOString() ?? "unknown";
    renewalRemindersQueued += await queueSaaSBillingNotice({
      organizationId: subscription.organizationId,
      sourceEntityId: `${subscription.id}:past-due:${periodEnd}`,
      title: "Subscription payment required",
      body: `Your ${subscription.plan.name} subscription has expired. Billing-only recovery access remains available so an organization Super Admin can renew the subscription.`,
      priority: "URGENT",
    });
  }

  const expiredTrialOrganizations = await systemPrisma.organization.findMany({
    where: {
      subscriptionStatus: OrganizationSubscriptionStatus.PAST_DUE,
      trialEndsAt: { lte: now },
      subscriptionEndsAt: null,
      isActive: true,
      deletedAt: null,
    },
    select: { id: true, trialEndsAt: true },
    take: 500,
  });
  for (const organization of expiredTrialOrganizations) {
    if (!organization.trialEndsAt) continue;
    renewalRemindersQueued += await queueSaaSBillingNotice({
      organizationId: organization.id,
      sourceEntityId: `trial-expired:${organization.id}:${organization.trialEndsAt.toISOString()}`,
      title: "Trial expired",
      body: "Your SaaS trial has ended. Billing-only recovery access remains available so an organization Super Admin can choose a plan and activate the subscription.",
      priority: "URGENT",
    });
  }

  return { overdueInvoices: overdue.count, pastDue, cancelled, expiredTrialsPastDue, renewalRemindersQueued };
}
