import crypto from "node:crypto";
import { OrganizationSubscriptionStatus, Prisma, Role, SaaSBillingCycle, SaaSInvoiceStatus } from "@prisma/client";
import Razorpay from "razorpay";
import { Router } from "express";
import { z } from "zod";
import { env } from "../config.js";
import { AppError } from "../lib/http.js";
import { systemPrisma } from "../lib/prisma.js";
import { assertCommercialPlanFitsUsage } from "../lib/saas-commercial.js";
import { validateSchoolOSBaseQuoteCheckout } from "../lib/schoolos-contract-payment-policy.js";
import { validateSchoolOSAddonCheckout } from "../lib/schoolos-addon-checkout-policy.js";
import { assertSchoolOSNewTermDoesNotOverlap } from "../lib/schoolos-renewal-policy.js";
import { assertSchoolOSRenewalSource, readSchoolOSRenewalContext } from "../lib/schoolos-renewal-quote-policy.js";
import { requireAuth, type AuthRequest } from "../middleware/auth.js";

const router = Router();
router.use(requireAuth);
const checkoutInput = z.object({ quoteId: z.string().min(2).max(100) }).strict();

const addYear = (start: Date) => {
  const end = new Date(start);
  end.setUTCFullYear(end.getUTCFullYear() + 1);
  return end;
};

router.get("/organization/subscription/contracted-quotes", async (req: AuthRequest, res) => {
  if (req.auth?.role !== Role.SUPER_ADMIN || req.auth.homeOrganizationId !== req.auth.organizationId || req.auth.organizationId === "org_default")
    throw new AppError(403, "TENANT_BILLING_ADMIN_REQUIRED", "Tenant administrator required");
  const quotes = await systemPrisma.schoolOSQuotation.findMany({
    where: { organizationId: req.auth.organizationId, status: { in: ["CONTRACTED", "PAYMENT_PENDING", "PAID"] } },
    orderBy: { createdAt: "desc" }, take: 25,
    select: { id: true, quoteNo: true, status: true, planCode: true, billingCycle: true,
      totalPaise: true, validUntil: true,
      checkoutInvoice: { select: { id: true, status: true, providerOrderId: true, dueAt: true } } },
  });
  res.json({ data: quotes });
});

router.post("/organization/subscription/contracted-checkout", async (req: AuthRequest, res) => {
  if (req.auth?.role !== Role.SUPER_ADMIN || req.auth.homeOrganizationId !== req.auth.organizationId || req.auth.organizationId === "org_default")
    throw new AppError(403, "TENANT_BILLING_ADMIN_REQUIRED", "Customer tenant administrator required");
  if (env.SCHOOLOS_RESTRICTED_CORE_LAUNCH) throw new AppError(409, "SCHOOLOS_COLLECTIONS_DISABLED", "Online collections are disabled for the restricted launch");
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET)
    throw new AppError(503, "PAYMENT_UNAVAILABLE", "Razorpay checkout has not been configured");
  const { quoteId } = checkoutInput.parse(req.body);
  const organizationId = req.auth.organizationId;
  const initialQuote = await systemPrisma.schoolOSQuotation.findUnique({
    where: { id: quoteId }, select: { organizationId: true, planCode: true },
  });
  if (!initialQuote || initialQuote.organizationId !== organizationId)
    throw new AppError(404, "SCHOOLOS_QUOTE_NOT_FOUND", "No contracted quotation for this organization");
  const capacityPlan = await systemPrisma.saaSPlan.findUnique({ where: { code: initialQuote.planCode } });
  if (!capacityPlan) throw new AppError(404, "SAAS_PLAN_NOT_FOUND", "Plan is unavailable");
  await assertCommercialPlanFitsUsage(organizationId, capacityPlan.limits);

  const invoice = await systemPrisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtext(${"schoolos-organization-checkout:" + organizationId}))`;
    await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtext(${"schoolos-quote-checkout:" + quoteId}))`;
    const quote = await tx.schoolOSQuotation.findUnique({
      where: { id: quoteId }, include: { contractDocument: { include: { lead: { select: { wonOrganizationId: true } } } } },
    });
    if (!quote || quote.organizationId !== organizationId)
      throw new AppError(404, "SCHOOLOS_QUOTE_NOT_FOUND", "No quotation for this organization");
    const [plan, organization, existing] = await Promise.all([
      tx.saaSPlan.findUnique({ where: { code: quote.planCode } }),
      tx.organization.findUnique({ where: { id: organizationId } }),
      tx.saaSInvoice.findUnique({ where: { schoolOSQuoteId: quoteId } }),
    ]);
    if (!organization || organization.deletedAt || !organization.isActive)
      throw new AppError(409, "SCHOOLOS_CUSTOMER_NOT_ACTIVE", "Customer organization is not active");
    if (existing?.organizationId !== undefined && existing.organizationId !== organizationId)
      throw new AppError(409, "SCHOOLOS_INVOICE_TENANT_MISMATCH", "Existing invoice belongs to a different tenant");
    if (existing?.providerOrderId && quote.status !== "PAYMENT_PENDING")
      throw new AppError(409, "SCHOOLOS_QUOTE_STATE_CONFLICT", "Payment order state is incomplete; manual reconciliation required");
    const hasAddons = Array.isArray(quote.items) && quote.items.length > 0;
    const rateIds = hasAddons
      ? (quote.pricingSnapshot && typeof quote.pricingSnapshot === "object" && !Array.isArray(quote.pricingSnapshot)
        ? (quote.pricingSnapshot as Record<string, unknown>).addonRateSnapshot : null)
      : null;
    const approvedRateIds = Array.isArray(rateIds)
      ? rateIds.map(raw => raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>).rateId : null).filter((v): v is string => typeof v === "string")
      : [];
    const approvedRates = hasAddons ? await tx.schoolOSAddonRate.findMany({ where: { id: { in: approvedRateIds } } }) : [];
    const addon = hasAddons
      ? validateSchoolOSAddonCheckout(quote, plan, quote.contractDocument, organizationId,
          approvedRates, new Date(), Boolean(existing?.providerOrderId)) : null;
    const amount = addon ?? validateSchoolOSBaseQuoteCheckout(
      quote, plan, quote.contractDocument, organizationId, new Date(), Boolean(existing?.providerOrderId),
    );
    const invoiceBasis = addon ? "SIGNED_ANNUAL_BASE_PLUS_ADDONS" : "SIGNED_ANNUAL_BASE_PLAN";
    if (!existing) {
      const otherUnpaid = await tx.saaSInvoice.findFirst({
        // An overdue signed order remains capable of receiving a late provider capture.
        // Never start another contracted checkout while that older order is unresolved.
        where: { organizationId, schoolOSQuoteId: { not: null },
          status: { in: [SaaSInvoiceStatus.OPEN, SaaSInvoiceStatus.OVERDUE] } },
        select: { id: true, invoiceNo: true },
      });
      if (otherUnpaid) throw new AppError(409, "SCHOOLOS_TENANT_CHECKOUT_PENDING", "Another signed quote has an open payment invoice; reconcile it before a new quote checkout");
    }
    if (existing) {
      if (existing.status === SaaSInvoiceStatus.PAID)
        throw new AppError(409, "SCHOOLOS_QUOTE_ALREADY_PAID", "This contracted quotation is already paid");
      if (existing.status !== SaaSInvoiceStatus.OPEN || !existing.providerOrderId)
        throw new AppError(409, "SCHOOLOS_CHECKOUT_RECONCILIATION_REQUIRED", "A prior order attempt requires manual reconciliation before retry");
      if (existing.planId !== plan!.id || existing.totalPaise !== amount.totalPaise || existing.currency !== "INR"
        || (existing.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
          ? (existing.metadata as Record<string, unknown>).basis : null) !== invoiceBasis
        || !existing.dueAt || existing.dueAt.getTime() <= Date.now())
        throw new AppError(409, "SCHOOLOS_INVOICE_CHANGED", "Linked invoice has expired or changed");
      return existing;
    }

    const currentPlan = await tx.saaSPlan.findUnique({ where: { code: organization.subscriptionPlan } });
    if (!currentPlan)
      throw new AppError(409, "SCHOOLOS_EXISTING_PLAN_MISSING", "Cannot prepare an upgrade while the tenant's existing plan is unresolved");
    const subscription = await tx.saaSSubscription.upsert({
      where: { organizationId },
      create: {
        organizationId, planId: currentPlan.id,
        status: organization.subscriptionStatus || OrganizationSubscriptionStatus.TRIAL,
        billingCycle: SaaSBillingCycle.ANNUAL,
      },
      update: {},
    });
    const periodStart = new Date();
    const periodEnd = addYear(periodStart);
    const renewal = readSchoolOSRenewalContext(quote.pricingSnapshot);
    if (renewal) {
      const [renewalSource, latestPaid] = await Promise.all([
        tx.saaSInvoice.findUnique({where:{id:renewal.sourceInvoiceId},
          select:{id:true,organizationId:true,status:true,schoolOSQuoteId:true,periodEnd:true,
            schoolOSPaymentRiskHold:{select:{status:true}}}}),
        tx.saaSInvoice.findFirst({where:{organizationId,status:SaaSInvoiceStatus.PAID},
          orderBy:[{periodEnd:"desc"},{createdAt:"desc"}],select:{id:true}}),
      ]);
      assertSchoolOSRenewalSource(renewalSource, organizationId, latestPaid?.id ?? null,
        renewal.sourcePeriodEnd, periodStart);
    }
    // Reject overlapping paid SaaS terms. No implied mid-period upgrade, early
    // renewal, unused credit transfer, or duplicate annual charge is authorized.
    // The existing invoice's same-quote idempotency return occurs above.
    const paidTerms = await tx.saaSInvoice.findMany({
      where: { organizationId, status: SaaSInvoiceStatus.PAID,
        periodStart: { lt: periodEnd }, periodEnd: { gt: periodStart } },
      select: { id: true, periodStart: true, periodEnd: true, status: true, schoolOSQuoteId: true },
    });
    assertSchoolOSNewTermDoesNotOverlap(paidTerms,periodStart,periodEnd);
    const invoiceNo = `SOI-${Date.now()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    return tx.saaSInvoice.create({
      data: {
        organizationId, subscriptionId: subscription.id, planId: plan!.id,
        schoolOSQuoteId: quoteId, invoiceNo, checkoutKey: `schoolos:${quoteId}`,
        amountPaise: amount.baseAmountPaise + (addon?.addonsAmountPaise ?? 0), taxPaise: amount.taxPaise, totalPaise: amount.totalPaise,
        currency: "INR", status: SaaSInvoiceStatus.OPEN,
        periodStart, periodEnd, dueAt: new Date(periodStart.getTime() + 24 * 60 * 60 * 1000),
        provider: "RAZORPAY",
        metadata: { quoteId, quoteNo: quote.quoteNo, basis: invoiceBasis, billingCycle: "ANNUAL",
          addonLines: addon?.lines ?? [] } as Prisma.InputJsonValue,
      },
    });
  });

  if (invoice.providerOrderId) {
    return res.json({
      data: { reused: true, quoteId, invoiceId: invoice.id, keyId: env.RAZORPAY_KEY_ID,
        order: { id: invoice.providerOrderId, amount: invoice.totalPaise, currency: invoice.currency, receipt: invoice.invoiceNo } },
    });
  }

  // Intentionally fail closed on network/DB errors: if Razorpay created an order but the
  // response was lost, no second order is issued until operations reconcile the first.
  const razorpay = new Razorpay({ key_id: env.RAZORPAY_KEY_ID, key_secret: env.RAZORPAY_KEY_SECRET });
  const order = await razorpay.orders.create({
    amount: invoice.totalPaise, currency: "INR", receipt: invoice.invoiceNo.slice(0, 40),
    notes: { organizationId, invoiceId: invoice.id, quoteId },
  });
  await systemPrisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtext(${"schoolos-quote-checkout:" + quoteId}))`;
    const saved = await tx.saaSInvoice.updateMany({
      where: { id: invoice.id, organizationId, status: SaaSInvoiceStatus.OPEN, providerOrderId: null },
      data: { providerOrderId: order.id },
    });
    if (saved.count !== 1)
      throw new AppError(409, "SCHOOLOS_INVOICE_ORDER_CONFLICT", "Payment order requires reconciliation");
    const quote = await tx.schoolOSQuotation.updateMany({
      where: { id: quoteId, organizationId, status: "CONTRACTED" },
      data: { status: "PAYMENT_PENDING", version: { increment: 1 } },
    });
    if (quote.count !== 1)
      throw new AppError(409, "SCHOOLOS_QUOTE_STATE_CONFLICT", "Quoted purchase state changed");
    const current = await tx.schoolOSQuotation.findUniqueOrThrow({ where: { id: quoteId } });
    await tx.schoolOSQuotationRevision.create({
      data: { quoteId, version: current.version, action: "CHECKOUT_ORDER_CREATED", actorId: req.auth!.userId,
        snapshot: { invoiceId: invoice.id, providerOrderId: order.id, totalPaise: invoice.totalPaise } as Prisma.InputJsonValue },
    });
    await tx.auditLog.create({
      data: { organizationId, actorId: req.auth!.userId, action: "SCHOOLOS_CONTRACT_CHECKOUT_CREATED",
        entity: "SaaSInvoice", entityId: invoice.id,
        metadata: { quoteId, providerOrderId: order.id, totalPaise: invoice.totalPaise } },
    });
  });
  res.status(201).json({ data: { reused: false, quoteId, invoiceId: invoice.id, keyId: env.RAZORPAY_KEY_ID, order } });
});

export default router;
