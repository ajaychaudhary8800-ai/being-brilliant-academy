import { MasterReviewStatus, MasterStatus, Prisma, Role } from "@prisma/client";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { AppError } from "../lib/http.js";
import { isCoaching } from "../lib/coaching-academic-policy.js";
import { logger } from "../lib/logger.js";
import { prisma, systemPrisma } from "../lib/prisma.js";
import { assertAdmissionCommercialCapacity } from "../lib/saas-commercial.js";
import { deleteObject } from "../lib/storage.js";
import { planTeacherSubjectSync, type TeacherSubjectSyncPlan } from "../lib/teacher-subject-sync.js";
import { parseTeacherPhotoLocation } from "../lib/teacher-photo.js";
import { allow, requireAuth, type AuthRequest } from "../middleware/auth.js";
import { assertCanChangeUserRole, managedUserBranchIds } from "../lib/user-administration-policy.js";
import { issueAccountSetup } from "../lib/account-setup.js";
import { branchCodeConflict, isBranchCodeConflict } from "../lib/branch-uniqueness.js";
import { validateExistingBranchManagerAssignment } from "../lib/branch-manager-assignment.js";
import { retrySerializableWrite } from "../lib/serializable-retry.js";

const router = Router();
router.use(requireAuth, allow(Role.SUPER_ADMIN, Role.BRANCH_ADMIN));

const studentSelect = {
  id: true,
  admissionNo: true,
  fatherName: true,
  className: true,
  academicSession: true,
  academicSessionId: true,
  user: { select: { id: true, name: true, email: true, phone: true, avatarUrl: true, isActive: true } },
  branch: { select: { id: true, branchName: true } },
  batch: { select: { id: true, name: true, code: true, academicSession: true, academicSessionId: true, branch: { select: { id: true, branchName: true } }, course: { select: { id: true, title: true } } } },
} as const;

const studentInput = z.object({
  admissionNo: z.string().trim().min(3).max(40),
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(128).optional(),
  fatherName: z.string().trim().min(2).max(100),
  className: z.string().trim().min(2).max(50),
  branchId: z.string().cuid(),
  batchId: z.string().cuid().nullable().optional(),
  mobile: z.string().trim().min(7).max(20).nullable().optional(),
  photoUrl: z.string().url().nullable().optional(),
  isActive: z.boolean().optional(),
});

const studentQuery = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  search: z.string().trim().optional(),
  branchId: z.string().cuid().optional(),
  className: z.string().trim().optional(),
  status: z.enum(["active", "inactive"]).optional(),
  sortBy: z.enum(["admissionNo", "name", "className", "createdAt"]).default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
});

async function branchScope(req: AuthRequest) {
  if (req.auth!.role !== Role.BRANCH_ADMIN) return null;
  const assignments = await prisma.branchUser.findMany({ where: { organizationId: req.auth!.organizationId, userId: req.auth!.userId }, select: { branchId: true } });
  return assignments.map((item) => item.branchId);
}

async function requireBranchAccess(req: AuthRequest, branchId: string) {
  const allowed = await branchScope(req);
  if (allowed && !allowed.includes(branchId)) throw new AppError(403, "BRANCH_FORBIDDEN", "You do not have access to this branch");
}

async function requireValidTeacherBranch(req: AuthRequest, branchId: string) {
  await requireBranchAccess(req, branchId);
  const branch = await prisma.branch.findFirst({ where: { organizationId: req.auth!.organizationId, id: branchId, isActive: true }, select: { id: true } });
  if (!branch) throw new AppError(422, "INVALID_TEACHER_BRANCH", "Select an active branch in this organization");
}

function branchWithLegacyLabels<T extends { id: string; branchName: string; branchCode?: string; users?: Array<{ user: { id: string; email: string } }> }>(branch: T) {
  const { users, ...rest } = branch;
  return {
    ...rest,
    name: branch.branchName,
    ...(branch.branchCode ? { code: branch.branchCode } : {}),
    managerEmail: users?.[0]?.user.email ?? null,
    managerUserId: users?.[0]?.user.id ?? null,
  };
}
function studentWithLegacyBranch<T extends { branch: { id: string; branchName: string } }>(student: T) {
  return { ...student, branch: branchWithLegacyLabels(student.branch) };
}
function teacherWithLegacyBranch<T extends { branch: { id: string; branchName: string; branchCode: string } }>(teacher: T) {
  return { ...teacher, branch: branchWithLegacyLabels(teacher.branch) };
}

router.get("/overview", async (req: AuthRequest, res) => {
  if (req.auth!.role === Role.BRANCH_ADMIN) {
    const assigned = await branchScope(req) ?? [];
    // A branch admin must never receive other branches' dashboard aggregates.
    // Empty assignments fail closed to zero counts. Invoices are tenant-wide
    // (no authoritative branchId), so cross-branch revenue is withheld instead
    // of presenting either the tenant-wide amount or a misleading guessed sum.
    const inAssignedBranches = { in: assigned };
    const [students, courses, activeEnrollments, totalBranches, activeBranches] = await Promise.all([
      prisma.studentProfile.count({ where: { branchId: inAssignedBranches } }),
      prisma.course.count({ where: { branchId: inAssignedBranches } }),
      prisma.enrollment.count({ where: {
        status: "ACTIVE",
        user: { studentProfile: { is: { branchId: inAssignedBranches } } },
      } }),
      prisma.branch.count({ where: { id: inAssignedBranches } }),
      prisma.branch.count({ where: { id: inAssignedBranches, isActive: true } }),
    ]);
    return res.json({ data: {
      students, courses, activeEnrollments, revenuePaise: null,
      revenueScope: "WITHHELD_BRANCH", totalBranches, activeBranches,
      inactiveBranches: totalBranches - activeBranches,
    } });
  }
  const [students, courses, paid, active, totalBranches, activeBranches] = await Promise.all([
    prisma.user.count({ where: { role: Role.STUDENT } }),
    prisma.course.count(),
    prisma.invoice.aggregate({ where: { status: "PAID" }, _sum: { amount: true } }),
    prisma.enrollment.count({ where: { status: "ACTIVE" } }),
    prisma.branch.count(),
    prisma.branch.count({ where: { isActive: true } }),
  ]);
  res.json({ data: { students, courses, activeEnrollments: active, revenuePaise: paid._sum.amount ?? 0, totalBranches, activeBranches, inactiveBranches: totalBranches - activeBranches } });
});

const managedUserSelect = {
  id: true,
  name: true,
  email: true,
  role: true,
  isActive: true,
  createdAt: true,
  branchAssignments: { select: { branchId: true } },
  studentProfile: { select: { branchId: true } },
  teacherProfile: { select: { branchId: true } },
  employee: { select: { branchId: true } },
  parentChildren: { select: { student: { select: { branchId: true } } } },
} as const;

router.get("/users", async (req: AuthRequest, res) => {
  const branches = await branchScope(req);
  const where = branches ? {
    OR: [
      { branchAssignments: { some: { branchId: { in: branches } } } },
      { studentProfile: { branchId: { in: branches } } },
      { teacherProfile: { branchId: { in: branches } } },
      { employee: { branchId: { in: branches } } },
      { parentChildren: { some: { student: { branchId: { in: branches } } } } },
    ],
  } : {};
  const data = await prisma.user.findMany({ where, select: managedUserSelect, orderBy: { createdAt: "desc" }, take: 100 });
  res.json({ data });
});

router.patch("/users/:id/role", async (req: AuthRequest, res) => {
  const role = z.object({ role: z.nativeEnum(Role) }).parse(req.body).role;
  const target = await prisma.user.findUnique({ where: { id: String(req.params.id) }, select: managedUserSelect });
  if (!target) throw new AppError(404, "USER_NOT_FOUND", "User not found");
  const actorBranches = await branchScope(req) ?? [];
  const administrator = { id: req.auth!.userId, role: req.auth!.role, branchIds: actorBranches };
  const managedTarget = {
    id: target.id,
    role: target.role,
    isActive: target.isActive,
    branchIds: managedUserBranchIds(target),
    hasStudentProfile: Boolean(target.studentProfile),
    hasTeacherProfile: Boolean(target.teacherProfile),
    hasEmployeeProfile: Boolean(target.employee),
    hasParentLinks: target.parentChildren.length > 0,
  };
  if (target.role === role) {
    // Idempotence is not an authorization bypass: verify branch scope,
    // protected role and target status before acknowledging this user.
    assertCanChangeUserRole(administrator, managedTarget, role, 0);
    return res.json({ data: { id: target.id, role: target.role } });
  }
  const data = await prisma.$transaction(async tx => {
    const activeSuperAdministrators = await tx.user.count({ where: { role: Role.SUPER_ADMIN, isActive: true } });
    assertCanChangeUserRole(administrator, managedTarget, role, activeSuperAdministrators);
    const changed = await tx.user.updateMany({ where: { id: target.id, role: target.role, isActive: true }, data: { role } });
    if (changed.count !== 1) throw new AppError(409, "USER_ROLE_CHANGED", "The user role changed; reload and try again");
    const revoked = await tx.session.deleteMany({ where: { userId: target.id } });
    await tx.auditLog.create({
      data: {
        actorId: req.auth!.userId,
        action: "USER_ROLE_CHANGED",
        entity: "User",
        entityId: target.id,
        metadata: { previousRole: target.role, nextRole: role, revokedSessions: revoked.count },
      },
    });
    return { id: target.id, role };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  res.json({ data });
});

const branchSelect = { id: true, branchCode: true, branchName: true, address: true, city: true, state: true, pincode: true, phone: true, email: true, managerName: true, openingDate: true, isActive: true, createdAt: true, updatedAt: true, users: { where: { user: { role: Role.BRANCH_ADMIN, isActive: true } }, select: { user: { select: { id: true, email: true } } }, take: 1 }, _count: { select: { students: true, teachers: true, batches: true } } } as const;
const branchInput = z.object({ branchCode: z.string().trim().min(2).max(30).regex(/^[A-Z0-9-]+$/i, "Use letters, numbers and hyphens only"), branchName: z.string().trim().min(2).max(120), address: z.string().trim().min(5).max(500), city: z.string().trim().min(2).max(80), state: z.string().trim().min(2).max(80), pincode: z.string().trim().regex(/^\d{6}$/, "Enter a valid 6-digit pincode"), phone: z.string().trim().regex(/^\+?[0-9 -]{7,20}$/, "Enter a valid phone number"), email: z.string().trim().toLowerCase().email(), managerName: z.string().trim().min(2).max(100), openingDate: z.coerce.date(), isActive: z.boolean().optional() });
// A branch may be configured before a human manager is appointed. This must
// be explicit; the default path retains atomic manager-account provisioning.
const branchCreateInput = branchInput.omit({ managerName: true }).extend({
  managerName: z.string().trim().min(2).max(100).optional(),
  managerEmail: z.string().trim().toLowerCase().email().optional(),
  deferManagerProvisioning: z.boolean().default(false),
}).superRefine((value, ctx) => {
  if (value.deferManagerProvisioning) {
    if (value.managerName || value.managerEmail) ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ["managerEmail"],
      message: "Manager details must be blank when provisioning is deferred",
    });
    return;
  }
  if (!value.managerName) ctx.addIssue({
    code: z.ZodIssueCode.custom, path: ["managerName"],
    message: "Branch manager name is required",
  });
  if (!value.managerEmail) ctx.addIssue({
    code: z.ZodIssueCode.custom, path: ["managerEmail"],
    message: "Branch manager login email is required",
  });
});
const branchQuery = z.object({ page: z.coerce.number().int().positive().default(1), limit: z.coerce.number().int().min(1).max(100).default(10), search: z.string().trim().optional(), status: z.enum(["active", "inactive"]).optional(), sortBy: z.enum(["branchCode", "branchName", "city", "createdAt", "openingDate"]).default("createdAt"), sortOrder: z.enum(["asc", "desc"]).default("desc") });

router.get("/branches", async (req: AuthRequest, res) => {
  const query = branchQuery.parse(req.query); const allowed = await branchScope(req);
  const where = { ...(allowed ? { id: { in: allowed } } : {}), ...(query.status ? { isActive: query.status === "active" } : {}), ...(query.search ? { OR: [{ branchName: { contains: query.search, mode: "insensitive" as const } }, { branchCode: { contains: query.search, mode: "insensitive" as const } }, { city: { contains: query.search, mode: "insensitive" as const } }] } : {}) };
  const [total, data] = await prisma.$transaction([prisma.branch.count({ where }), prisma.branch.findMany({ where, skip: (query.page - 1) * query.limit, take: query.limit, orderBy: { [query.sortBy]: query.sortOrder }, select: branchSelect })]);
  res.json({ data: data.map(branchWithLegacyLabels), meta: { total, page: query.page, limit: query.limit, totalPages: Math.max(1, Math.ceil(total / query.limit)) } });
});
router.get("/branches/:id", async (req: AuthRequest, res) => { const data = await prisma.branch.findUnique({ where: { id: String(req.params.id) }, select: branchSelect }); if (!data) throw new AppError(404, "BRANCH_NOT_FOUND", "Branch not found"); await requireBranchAccess(req, data.id); res.json({ data: branchWithLegacyLabels(data) }); });
router.post("/branches", async (req: AuthRequest, res) => {
  if (req.auth!.role !== Role.SUPER_ADMIN) throw new AppError(403, "SUPER_ADMIN_REQUIRED", "Only a Super Admin can create a branch");
  const input = branchCreateInput.parse(req.body), { managerEmail, deferManagerProvisioning, ...branchData } = input;
  // Precompute secrets outside the serializable transaction: no external
  // side effects are ever retried. Manager eligibility is checked *inside*
  // each attempt so a P2034 retry cannot reuse a stale account snapshot.
  const passwordHash = managerEmail ? await bcrypt.hash(crypto.randomBytes(32).toString("base64url"), 12) : null;
  try {
    const provisioned = await retrySerializableWrite(() => prisma.$transaction(async tx => {
      const existingManager = managerEmail ? await tx.user.findFirst({
        where: { email: managerEmail },
        select: { id: true, organizationId: true, name: true, email: true, role: true, isActive: true },
      }) : null;
      if (existingManager && (existingManager.organizationId !== req.auth!.organizationId ||
          existingManager.role !== Role.BRANCH_ADMIN)) {
        throw new AppError(409, "MANAGER_EMAIL_EXISTS", "Manager email already belongs to another account");
      }
      if (existingManager && !existingManager.isActive) {
        throw new AppError(409, "MANAGER_ACCOUNT_INACTIVE", "The manager account is inactive and cannot manage a new branch");
      }
      await assertAdmissionCommercialCapacity(tx, req.auth!.organizationId, { users: !deferManagerProvisioning && !existingManager ? 1 : 0, students: 0, branches: branchData.isActive === false ? 0 : 1 });
      const created = await tx.branch.create({
        data: { ...branchData, organizationId: req.auth!.organizationId, isActive: branchData.isActive ?? true },
        select: { id: true },
      });
      if (deferManagerProvisioning) {
        await tx.auditLog.create({
          data: {
            organizationId: req.auth!.organizationId, actorId: req.auth!.userId,
            action: "BRANCH_CREATED", entity: "Branch", entityId: created.id,
            metadata: { managerProvisioningDeferred: true },
          },
        });
        return { branchId: created.id, manager: null, managerCreated: false, managerDeferred: true };
      }
      const manager = existingManager ?? await tx.user.create({
        data: {
          organizationId: req.auth!.organizationId,
          name: branchData.managerName!,
          email: managerEmail!,
          passwordHash: passwordHash!,
          role: Role.BRANCH_ADMIN,
          isActive: true,
        },
        select: { id: true, organizationId: true, name: true, email: true, role: true, isActive: true },
      });
      await tx.branchUser.upsert({
        where: { branchId_userId: { branchId: created.id, userId: manager.id } },
        create: { organizationId: req.auth!.organizationId, branchId: created.id, userId: manager.id },
        update: { organizationId: req.auth!.organizationId },
      });
      if (!existingManager) await tx.auditLog.create({
        data: { organizationId: req.auth!.organizationId, actorId: req.auth!.userId, action: "USER_CREATED", entity: "User", entityId: manager.id, metadata: { role: Role.BRANCH_ADMIN, branchId: created.id } },
      });
      await tx.auditLog.create({
        data: { organizationId: req.auth!.organizationId, actorId: req.auth!.userId, action: "BRANCH_CREATED", entity: "Branch", entityId: created.id, metadata: { managerUserId: manager.id, managerEmail } },
      });
      return { branchId: created.id, manager, managerCreated: !existingManager, managerDeferred: false };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), { conflictCode: "BRANCH_PROVISIONING_CONFLICT" });
    let setup: unknown = provisioned.managerDeferred
      ? { skipped: true, reason: "MANAGER_PROVISIONING_DEFERRED" }
      : provisioned.managerCreated ? null : { skipped: true, reason: "EXISTING_MANAGER_ACCOUNT" };
    if (provisioned.managerCreated && provisioned.manager) {
      try {
        setup = await issueAccountSetup(provisioned.manager);
        await prisma.auditLog.create({
          data: { organizationId: req.auth!.organizationId, actorId: req.auth!.userId, action: "PASSWORD_RESET_REQUESTED", entity: "User", entityId: provisioned.manager.id, metadata: { role: Role.BRANCH_ADMIN, branchId: provisioned.branchId, delivery: (setup as any)?.skipped ? "SKIPPED" : "SENT" } },
        });
      } catch { setup = { skipped: true, reason: "EMAIL_DELIVERY_FAILED" }; }
    }
    const data = await prisma.branch.findFirst({ where: { organizationId: req.auth!.organizationId, id: provisioned.branchId }, select: branchSelect });
    if (!data) throw new AppError(500, "BRANCH_PROVISIONING_FAILED", "Branch was created but could not be reloaded");
    res.status(201).json({ data: { ...branchWithLegacyLabels(data), setup } });
  } catch (error) {
    if (isBranchCodeConflict(error)) throw branchCodeConflict();
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new AppError(409, "BRANCH_OR_MANAGER_EXISTS", "Manager account already exists");
    throw error;
  }
});
// Appoint a manager to an existing branch that was created with
// deferManagerProvisioning. Never change an existing manager implicitly or
// convert existing student/teacher/admin roles to BRANCH_ADMIN.
const existingBranchManagerInput = z.object({
  managerName: z.string().trim().min(2).max(100),
  managerEmail: z.string().trim().toLowerCase().email(),
}).strict();

router.post("/branches/:id/manager", async (req: AuthRequest, res) => {
  if (req.auth!.role !== Role.SUPER_ADMIN)
    throw new AppError(403, "SUPER_ADMIN_REQUIRED", "Only a Super Admin can appoint a branch manager");
  const branchId = z.string().cuid().parse(req.params.id);
  const { managerName, managerEmail } = existingBranchManagerInput.parse(req.body);
  // Generate the initial unguessable credential outside the retryable
  // transaction. New managers must use the emailed one-time setup link.
  const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("base64url"), 12);
  const result = await retrySerializableWrite(() => prisma.$transaction(async tx => {
    // Serialize competing manager appointments on the authoritative branch
    // row. Two requests with DIFFERENT manager emails must never both attach
    // their accounts to the same manager-deferred branch.
    await tx.$queryRaw`SELECT "id" FROM "Branch" WHERE "id" = ${branchId} AND "organizationId" = ${req.auth!.organizationId} FOR UPDATE`;
    const branch = await tx.branch.findFirst({
      where: { id: branchId, organizationId: req.auth!.organizationId },
      select: { id: true, organizationId: true, isActive: true },
    });
    const users = branch ? await tx.branchUser.findMany({
      where: { branchId, organizationId: req.auth!.organizationId },
      include: { user: { select: { id: true, organizationId: true, email: true, role: true, isActive: true } } },
    }) : [];
    const currentManagers = users.filter(row => row.user.role === Role.BRANCH_ADMIN).map(row => row.user);
    // The email is globally unique in the deployed schema, so inspect even
    // users in another tenant and reject collisions without exposing them.
    const candidate = await tx.user.findFirst({
      where: { email: managerEmail },
      select: { id: true, organizationId: true, email: true, role: true, isActive: true },
    });
    const decision = validateExistingBranchManagerAssignment({
      organizationId: req.auth!.organizationId, branch, requestedEmail: managerEmail,
      currentManagers, candidate,
    });
    if (decision === "ALREADY_ASSIGNED") {
      return { manager: currentManagers[0]!, managerCreated: false, alreadyAssigned: true };
    }
    if (decision === "CREATE_NEW") await assertAdmissionCommercialCapacity(tx, req.auth!.organizationId, { users: 1, students: 0 });
    const manager = decision === "ASSIGN_EXISTING" ? candidate! : await tx.user.create({
      data: {
        organizationId: req.auth!.organizationId,
        name: managerName,
        email: managerEmail,
        passwordHash,
        role: Role.BRANCH_ADMIN,
        isActive: true,
      },
      select: { id: true, organizationId: true, email: true, role: true, isActive: true },
    });
    await tx.branchUser.create({
      data: { organizationId: req.auth!.organizationId, branchId, userId: manager.id },
    });
    await tx.branch.update({
      where: { id: branchId }, data: { managerName },
    });
    await tx.auditLog.create({
      data: {
        organizationId: req.auth!.organizationId,
        actorId: req.auth!.userId,
        action: "BRANCH_MANAGER_APPOINTED",
        entity: "Branch",
        entityId: branchId,
        metadata: { managerUserId: manager.id, managerCreated: decision === "CREATE_NEW" },
      },
    });
    return { manager, managerCreated: decision === "CREATE_NEW", alreadyAssigned: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), { conflictCode: "BRANCH_MANAGER_APPOINTMENT_CONFLICT" })
    .catch(error => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")
        throw new AppError(409, "MANAGER_ACCOUNT_CONFLICT", "Branch manager account or assignment changed concurrently");
      throw error;
    });
  let setup: unknown = result.alreadyAssigned
    ? { skipped: true, reason: "ALREADY_ASSIGNED" }
    : result.managerCreated ? null : { skipped: true, reason: "EXISTING_MANAGER_ACCOUNT" };
  if (result.managerCreated) {
    try {
      setup = await issueAccountSetup({
        id: result.manager.id, organizationId: req.auth!.organizationId,
        email: result.manager.email, name: managerName,
      });
    } catch {
      setup = { skipped: true, reason: "EMAIL_DELIVERY_FAILED" };
    }
  }
  const branch = await prisma.branch.findFirst({
    where: { id: branchId, organizationId: req.auth!.organizationId },
    select: branchSelect,
  });
  if (!branch) throw new AppError(500, "BRANCH_MANAGER_APPOINTMENT_FAILED", "Branch manager appointed but branch reload failed");
  res.status(result.alreadyAssigned ? 200 : 201).json({
    data: { ...branchWithLegacyLabels(branch), managerCreated: result.managerCreated, managerAlreadyAssigned: result.alreadyAssigned, setup },
  });
});

async function updateBranchWithCapacity(req: AuthRequest, input: Partial<z.infer<typeof branchInput>>) {
  const organizationId = req.auth!.organizationId, id = String(req.params.id);
  return retrySerializableWrite(() => prisma.$transaction(async tx => {
    const existing = await tx.branch.findFirst({ where: { organizationId, id }, select: { id: true, isActive: true } });
    if (!existing) throw new AppError(404, "BRANCH_NOT_FOUND", "Branch not found");
    if (req.auth!.role === Role.BRANCH_ADMIN && !await tx.branchUser.findFirst({ where: { organizationId, userId: req.auth!.userId, branchId: existing.id }, select: { branchId: true } })) throw new AppError(403, "BRANCH_FORBIDDEN", "You do not have access to this branch");
    if (input.isActive === true && !existing.isActive) await assertAdmissionCommercialCapacity(tx, organizationId, { users: 0, students: 0, branches: 1 });
    return tx.branch.update({ where: { id: existing.id, organizationId }, data: input, select: branchSelect });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), { conflictCode: "BRANCH_UPDATE_CONFLICT" });
}
router.put("/branches/:id", async (req: AuthRequest, res) => {
  const input = branchInput.partial().parse(req.body);
  try {
    const data = await updateBranchWithCapacity(req, input);
    res.json({ data: branchWithLegacyLabels(data) });
  } catch (error) {
    if (isBranchCodeConflict(error)) throw branchCodeConflict();
    throw error;
  }
});
router.patch("/branches/:id/status", async (req: AuthRequest, res) => {
  const input = z.object({ isActive: z.boolean() }).parse(req.body);
  const data = await updateBranchWithCapacity(req, input);
  res.json({ data: branchWithLegacyLabels(data) });
});

router.delete("/branches/:id", async (req: AuthRequest, res) => { const existing = await prisma.branch.findUnique({ where: { id: String(req.params.id) }, select: { id: true, _count: { select: { students: true, teachers: true, batches: true, teacherAllocations: true } } } }); if (!existing) throw new AppError(404, "BRANCH_NOT_FOUND", "Branch not found"); await requireBranchAccess(req, existing.id); if (existing._count.students || existing._count.teachers || existing._count.batches || existing._count.teacherAllocations) throw new AppError(409, "BRANCH_IN_USE", "Move students, teachers, batches and teacher allocations before deleting this branch"); await prisma.branch.delete({ where: { id: existing.id } }); res.status(204).send(); });

router.get("/students", async (req: AuthRequest, res) => {
  const query = studentQuery.parse(req.query);
  const allowed = await branchScope(req);
  if (query.branchId) await requireBranchAccess(req, query.branchId);
  const where = {
    ...(allowed ? { branchId: { in: allowed } } : {}),
    ...(query.branchId ? { branchId: query.branchId } : {}),
    ...(query.className ? { className: query.className } : {}),
    ...(query.status ? { user: { isActive: query.status === "active" } } : {}),
    ...(query.search ? { OR: [
      { admissionNo: { contains: query.search, mode: "insensitive" as const } },
      { fatherName: { contains: query.search, mode: "insensitive" as const } },
      { user: { name: { contains: query.search, mode: "insensitive" as const } } },
      { user: { phone: { contains: query.search, mode: "insensitive" as const } } },
    ] } : {}),
  };
  const orderBy = query.sortBy === "name" ? { user: { name: query.sortOrder } } : { [query.sortBy]: query.sortOrder };
  const [total, data] = await prisma.$transaction([
    prisma.studentProfile.count({ where }),
    prisma.studentProfile.findMany({ where, skip: (query.page - 1) * query.limit, take: query.limit, orderBy, select: studentSelect }),
  ]);
  res.json({ data: data.map(studentWithLegacyBranch), meta: { total, page: query.page, limit: query.limit, totalPages: Math.max(1, Math.ceil(total / query.limit)) } });
});

router.get("/students/:id", async (req: AuthRequest, res) => {
  const data = await prisma.studentProfile.findUnique({ where: { id: String(req.params.id) }, select: studentSelect });
  if (!data) throw new AppError(404, "STUDENT_NOT_FOUND", "Student not found");
  await requireBranchAccess(req, data.branch.id);
  res.json({ data: studentWithLegacyBranch(data) });
});

router.post("/students", async (req: AuthRequest, res) => {
  const input = studentInput.extend({ password: z.string().min(8).max(128) }).parse(req.body);
  await requireBranchAccess(req, input.branchId);
  if (input.batchId) { const batch = await prisma.batch.findUnique({ where: { id: input.batchId }, select: { branchId: true } }); if (!batch || batch.branchId !== input.branchId) throw new AppError(422, "INVALID_BATCH", "Select a batch from the selected branch"); }
  const data = await prisma.studentProfile.create({ data: { admissionNo: input.admissionNo, fatherName: input.fatherName, className: input.className, branch: { connect: { id: input.branchId } }, ...(input.batchId ? { batch: { connect: { id: input.batchId } } } : {}), user: { create: { name: input.name, email: input.email, phone: input.mobile ?? null, avatarUrl: input.photoUrl ?? null, passwordHash: await bcrypt.hash(input.password, 12), role: Role.STUDENT, isActive: input.isActive ?? true } } } as any, select: studentSelect });
  res.status(201).json({ data: studentWithLegacyBranch(data) });
});

router.patch("/students/:id", async (req: AuthRequest, res) => {
  const input = studentInput.partial().parse(req.body);
  const existing = await prisma.studentProfile.findUnique({ where: { id: String(req.params.id) }, select: { id: true, branchId: true, userId: true } });
  if (!existing) throw new AppError(404, "STUDENT_NOT_FOUND", "Student not found");
  await requireBranchAccess(req, existing.branchId);
  if (input.branchId) await requireBranchAccess(req, input.branchId);
  const branchId = input.branchId ?? existing.branchId;
  if (input.batchId) { const batch = await prisma.batch.findUnique({ where: { id: input.batchId }, select: { branchId: true } }); if (!batch || batch.branchId !== branchId) throw new AppError(422, "INVALID_BATCH", "Select a batch from the selected branch"); }
  const data = await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: existing.userId }, data: { ...(input.name ? { name: input.name } : {}), ...(input.email ? { email: input.email } : {}), ...(input.mobile !== undefined ? { phone: input.mobile } : {}), ...(input.photoUrl !== undefined ? { avatarUrl: input.photoUrl } : {}), ...(input.isActive !== undefined ? { isActive: input.isActive } : {}), ...(input.password ? { passwordHash: await bcrypt.hash(input.password, 12) } : {}) } });
    return tx.studentProfile.update({ where: { id: existing.id }, data: { ...(input.admissionNo ? { admissionNo: input.admissionNo } : {}), ...(input.fatherName ? { fatherName: input.fatherName } : {}), ...(input.className ? { className: input.className } : {}), ...(input.branchId ? { branchId: input.branchId } : {}), ...(input.batchId !== undefined ? { batchId: input.batchId } : {}) } as any, select: studentSelect });
  });
  res.json({ data: studentWithLegacyBranch(data) });
});

router.patch("/students/:id/status", async (req: AuthRequest, res) => {
  const { isActive } = z.object({ isActive: z.boolean() }).parse(req.body);
  const student = await prisma.studentProfile.findUnique({ where: { id: String(req.params.id) }, select: { userId: true, branchId: true } });
  if (!student) throw new AppError(404, "STUDENT_NOT_FOUND", "Student not found");
  await requireBranchAccess(req, student.branchId);
  await prisma.user.update({ where: { id: student.userId }, data: { isActive } });
  res.status(204).send();
});

router.delete("/students/:id", async (req: AuthRequest, res) => {
  const student = await prisma.studentProfile.findUnique({ where: { id: String(req.params.id) }, select: { id: true, userId: true, branchId: true } });
  if (!student) throw new AppError(404, "STUDENT_NOT_FOUND", "Student not found");
  await requireBranchAccess(req, student.branchId);
  await prisma.$transaction([prisma.studentProfile.delete({ where: { id: student.id } }), prisma.user.delete({ where: { id: student.userId } })]);
  res.status(204).send();
});

const teacherSelect = { id: true, employeeNo: true, qualification: true, specialization: true, maxPeriodsPerDay: true, maxPeriodsPerWeek: true, subjects: { select: { subject: { select: { id: true, name: true, code: true, status: true, legacyReviewStatus: true } } }, orderBy: { subject: { name: "asc" as const } } }, specializationsNormalized: { select: { specialization: { select: { id: true, name: true, code: true, status: true, legacyReviewStatus: true } } }, orderBy: { specialization: { name: "asc" as const } } }, user: { select: { id: true, name: true, email: true, phone: true, avatarUrl: true, isActive: true } }, branch: { select: { id: true, branchName: true, branchCode: true } } } as const;
const teacherPhotoReference = z.union([z.string().url(), z.string().regex(/^\/api\/v1\/teacher-photos\/[A-Za-z0-9_-]{1,100}\/[0-9a-f-]{36}\.(?:jpg|png|webp)$/, "Invalid teacher photo reference")]);
const teacherInput = z.object({ employeeNo: z.string().trim().min(3).max(40), name: z.string().trim().min(2).max(100), email: z.string().trim().toLowerCase().email(), password: z.string().min(8).max(128).optional(), mobile: z.string().trim().min(7).max(20).nullable().optional(), photoUrl: teacherPhotoReference.nullable().optional(), qualification: z.string().trim().max(150).nullable().optional(), specialization: z.string().trim().max(150).nullable().optional(), branchId: z.string().cuid(), subjectIds: z.array(z.string().cuid()).max(100).optional(), specializationIds: z.array(z.string().cuid()).max(100).optional(), maxPeriodsPerDay: z.number().int().min(1).max(50).nullable().optional(), maxPeriodsPerWeek: z.number().int().min(1).max(300).nullable().optional(), isActive: z.boolean().optional() });
const teacherQuery = z.object({ page: z.coerce.number().int().positive().default(1), limit: z.coerce.number().int().min(1).max(100).default(10), search: z.string().trim().optional(), branchId: z.string().cuid().optional(), specialization: z.string().trim().optional(), status: z.enum(["active", "inactive"]).optional(), sortBy: z.enum(["employeeNo", "name", "specialization", "createdAt"]).default("createdAt"), sortOrder: z.enum(["asc", "desc"]).default("desc") });

function teacherDuplicateError(error: unknown) {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") return null;
  const target = Array.isArray(error.meta?.target) ? error.meta.target.join(" ") : String(error.meta?.target ?? "");
  if (target.includes("email")) return new AppError(409, "TEACHER_EMAIL_EXISTS", "A user already uses this email address");
  if (target.includes("employeeNo")) return new AppError(409, "TEACHER_EMPLOYEE_NO_EXISTS", "A teacher already uses this employee number");
  if (target.includes("phone")) return new AppError(409, "TEACHER_MOBILE_EXISTS", "A user already uses this mobile number");
  return new AppError(409, "DUPLICATE_TEACHER", "A unique teacher value already exists");
}

function requireTeacherPhotoAccess(req: AuthRequest, photoUrl: string | null | undefined) {
  if (!photoUrl) return;
  let pathname = photoUrl;
  try { if (/^https?:\/\//i.test(photoUrl)) pathname = new URL(photoUrl).pathname; } catch { return; }
  if (pathname.startsWith("/api/v1/teacher-photos/") && !parseTeacherPhotoLocation(pathname, req.auth!.organizationId)) throw new AppError(422, "INVALID_PHOTO_REFERENCE", "Teacher photo does not belong to this organization");
}

async function deleteUnusedTeacherPhoto(organizationId: string, photoUrl: string | null) {
  if (!photoUrl) return;
  const location = parseTeacherPhotoLocation(photoUrl, organizationId);
  if (!location) return;
  const references = await prisma.user.count({ where: { organizationId, avatarUrl: photoUrl } });
  if (!references) await deleteObject(location.key);
}

async function validateTeacherSubjects(subjectIds: string[] | undefined, teacherId?: string) {
  if (subjectIds === undefined) return undefined;
  if (new Set(subjectIds).size !== subjectIds.length) throw new AppError(422, "DUPLICATE_SUBJECT_SELECTION", "Select each subject only once");
  const [subjects, existingLinks] = await Promise.all([
    prisma.subject.findMany({ where: { id: { in: subjectIds } }, select: { id: true, status: true, legacyReviewStatus: true } }),
    teacherId ? prisma.teacherSubject.findMany({ where: { teacherId, subjectId: { in: subjectIds } }, select: { subjectId: true } }) : Promise.resolve([]),
  ]);
  const existingSubjectIds = new Set(existingLinks.map(link => link.subjectId));
  if (subjects.length !== subjectIds.length || subjects.some(subject => !existingSubjectIds.has(subject.id) && (subject.status !== "ACTIVE" || subject.legacyReviewStatus !== "CONFIRMED"))) throw new AppError(422, "INVALID_SUBJECT_SELECTION", "New subject mappings must be active, confirmed and belong to this organization");
  return subjectIds;
}

async function validateTeacherSpecializations(specializationIds: string[] | undefined, teacherId?: string) {
  if (specializationIds === undefined) return undefined;
  if (new Set(specializationIds).size !== specializationIds.length) throw new AppError(422, "DUPLICATE_SPECIALIZATION_SELECTION", "Select each specialization only once");
  const [specializations, existingLinks] = await Promise.all([
    prisma.specialization.findMany({ where: { id: { in: specializationIds } }, select: { id: true, status: true, legacyReviewStatus: true } }),
    teacherId ? prisma.teacherSpecialization.findMany({ where: { teacherId, specializationId: { in: specializationIds } }, select: { specializationId: true } }) : Promise.resolve([]),
  ]);
  const existingIds = new Set(existingLinks.map(link => link.specializationId));
  if (specializations.length !== specializationIds.length || specializations.some(item => !existingIds.has(item.id) && (item.status !== MasterStatus.ACTIVE || item.legacyReviewStatus !== MasterReviewStatus.CONFIRMED))) throw new AppError(422, "INVALID_SPECIALIZATION_SELECTION", "New specialization mappings must be active, confirmed and belong to this organization");
  return specializationIds;
}

router.get("/teachers", async (req: AuthRequest, res) => {
  const query = teacherQuery.parse(req.query); const allowed = await branchScope(req); if (query.branchId) await requireBranchAccess(req, query.branchId);
  const filters = [...(query.specialization ? [{ OR: [{ specialization: query.specialization }, { specializationsNormalized: { some: { specialization: { name: { equals: query.specialization, mode: "insensitive" as const } } } } }] }] : []), ...(query.search ? [{ OR: [{ employeeNo: { contains: query.search, mode: "insensitive" as const } }, { specialization: { contains: query.search, mode: "insensitive" as const } }, { specializationsNormalized: { some: { specialization: { name: { contains: query.search, mode: "insensitive" as const } } } } }, { user: { name: { contains: query.search, mode: "insensitive" as const } } }, { user: { phone: { contains: query.search, mode: "insensitive" as const } } }] }] : [])];
  const where = { ...(allowed ? { branchId: { in: allowed } } : {}), ...(query.branchId ? { branchId: query.branchId } : {}), ...(query.status ? { user: { isActive: query.status === "active" } } : {}), ...(filters.length ? { AND: filters } : {}) };
  const orderBy = query.sortBy === "name" ? { user: { name: query.sortOrder } } : { [query.sortBy]: query.sortOrder };
  const [total, data] = await prisma.$transaction([prisma.teacherProfile.count({ where }), prisma.teacherProfile.findMany({ where, skip: (query.page - 1) * query.limit, take: query.limit, orderBy, select: teacherSelect })]);
  res.json({ data: data.map(teacherWithLegacyBranch), meta: { total, page: query.page, limit: query.limit, totalPages: Math.max(1, Math.ceil(total / query.limit)) } });
});
router.get("/teachers/assignable", async (req: AuthRequest, res) => {
  const { branchId } = z.object({ branchId: z.string().cuid() }).parse(req.query);
  await requireValidTeacherBranch(req, branchId);
  const org = await prisma.organization.findUnique({ where: { id: req.auth!.organizationId }, select: { groupLabelType: true } });
  const data = await prisma.teacherProfile.findMany({
    where: { organizationId: req.auth!.organizationId, user: { isActive: true, role: Role.TEACHER }, ...(!isCoaching(org?.groupLabelType) ? { branchId } : {}) },
    select: { id: true, employeeNo: true, branchId: true, user: { select: { name: true } } },
    orderBy: { user: { name: "asc" } }, take: 500,
  });
  res.json({ data });
});
router.get("/teachers/:id", async (req: AuthRequest, res) => { const data = await prisma.teacherProfile.findUnique({ where: { id: String(req.params.id) }, select: teacherSelect }); if (!data) throw new AppError(404, "TEACHER_NOT_FOUND", "Teacher not found"); await requireBranchAccess(req, data.branch.id); res.json({ data: teacherWithLegacyBranch(data) }); });
const teacherCreateInput = teacherInput.extend({ password: z.string().min(8).max(128) });
async function createTeacher(req: AuthRequest, input: z.infer<typeof teacherCreateInput>) {
  requireTeacherPhotoAccess(req, input.photoUrl); await requireValidTeacherBranch(req, input.branchId); const [subjectIds, specializationIds, passwordHash] = await Promise.all([validateTeacherSubjects(input.subjectIds), validateTeacherSpecializations(input.specializationIds), bcrypt.hash(input.password, 12)]);
  let data;
  try {
    data = await retrySerializableWrite(() => systemPrisma.$transaction(async tx => {
      const organizationId = req.auth!.organizationId;
      if (req.auth!.role === Role.BRANCH_ADMIN && !await tx.branchUser.findFirst({ where: { organizationId, userId: req.auth!.userId, branchId: input.branchId }, select: { branchId: true } })) throw new AppError(403, "BRANCH_FORBIDDEN", "You do not have access to this branch");
      if (!await tx.branch.findFirst({ where: { organizationId, id: input.branchId, isActive: true }, select: { id: true } })) throw new AppError(422, "INVALID_TEACHER_BRANCH", "Select an active branch in this organization");
      if (input.isActive !== false) await assertAdmissionCommercialCapacity(tx, organizationId, { users: 1, students: 0 });
      const user = await tx.user.create({ data: { organizationId, name: input.name, email: input.email, passwordHash, phone: input.mobile ?? null, avatarUrl: input.photoUrl ?? null, isActive: input.isActive ?? true, role: Role.TEACHER }, select: { id: true } });
      const teacher = await tx.teacherProfile.create({ data: { organizationId, userId: user.id, employeeNo: input.employeeNo, qualification: input.qualification ?? null, specialization: input.specialization ?? null, maxPeriodsPerDay: input.maxPeriodsPerDay ?? null, maxPeriodsPerWeek: input.maxPeriodsPerWeek ?? null, branchId: input.branchId }, select: { id: true } });
      if (subjectIds?.length) await tx.teacherSubject.createMany({ data: subjectIds.map(subjectId => ({ organizationId: req.auth!.organizationId, teacherId: teacher.id, subjectId })), skipDuplicates: true });
      if (specializationIds?.length) await tx.teacherSpecialization.createMany({ data: specializationIds.map(specializationId => ({ organizationId: req.auth!.organizationId, teacherId: teacher.id, specializationId })), skipDuplicates: true });
      return tx.teacherProfile.findUniqueOrThrow({ where: { id: teacher.id }, select: teacherSelect });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
  } catch (error) { throw teacherDuplicateError(error) ?? error; }
  return teacherWithLegacyBranch(data);
}

router.post("/teachers", async (req: AuthRequest, res) => {
  res.status(201).json({ data: await createTeacher(req, teacherCreateInput.parse(req.body)) });
});

// Keep the same authorization, tenant-scoped writes, relation checks and
// transactional account/profile creation as individual teacher admissions.
const teacherImportMessages: Readonly<Record<string, string>> = {
  PLAN_LIMIT_REACHED: "Your subscription plan capacity has been reached",
  BRANCH_FORBIDDEN: "You do not have access to this branch",
  INVALID_TEACHER_BRANCH: "Select an active branch in this organization",
  TEACHER_EMAIL_EXISTS: "A user already uses this email address",
  TEACHER_EMPLOYEE_NO_EXISTS: "A teacher already uses this employee number",
  TEACHER_MOBILE_EXISTS: "A user already uses this mobile number",
  DUPLICATE_TEACHER: "A unique teacher value already exists",
  DUPLICATE_SUBJECT_SELECTION: "Select each subject only once",
  INVALID_SUBJECT_SELECTION: "New subject mappings must be active, confirmed and belong to this organization",
  DUPLICATE_SPECIALIZATION_SELECTION: "Select each specialization only once",
  INVALID_SPECIALIZATION_SELECTION: "New specialization mappings must be active, confirmed and belong to this organization",
};
router.post("/teachers/import", async (req: AuthRequest, res) => {
  // Images are deliberately omitted from credential-bearing import files.
  const rows = z.object({ rows: z.array(teacherCreateInput.omit({ photoUrl: true }).strict()).min(1).max(50) }).strict().parse(req.body).rows;
  let createdCount = 0;
  const errors: Array<{ row: number; message: string }> = [];
  for (const [index, row] of rows.entries()) {
    try {
      await createTeacher(req, row);
      createdCount++;
    } catch (error) {
      const known = error instanceof AppError ? error : teacherDuplicateError(error);
      const message = known && known.status < 500 && Object.hasOwn(teacherImportMessages, known.code)
        ? teacherImportMessages[known.code]
        : "Unable to import this row; contact support";
      errors.push({ row: index + 2, message });
    }
  }
  res.status(errors.length ? 207 : 201).json({ data: { createdCount, errorCount: errors.length, errors } });
});
router.patch("/teachers/:id", async (req: AuthRequest, res) => {
  const input = teacherInput.partial().parse(req.body); requireTeacherPhotoAccess(req, input.photoUrl);
  const existing = await prisma.teacherProfile.findUnique({ where: { id: String(req.params.id) }, select: { id: true, userId: true, branchId: true, user: { select: { avatarUrl: true } } } });
  if (!existing) throw new AppError(404, "TEACHER_NOT_FOUND", "Teacher not found");
  await requireBranchAccess(req, existing.branchId); if (input.branchId && input.branchId !== existing.branchId) await requireValidTeacherBranch(req, input.branchId); const [subjectIds, specializationIds] = await Promise.all([validateTeacherSubjects(input.subjectIds, existing.id), validateTeacherSpecializations(input.specializationIds, existing.id)]);
  let subjectSync: TeacherSubjectSyncPlan | undefined;
  if (subjectIds !== undefined) {
    const existingSubjectIds = (await prisma.teacherSubject.findMany({ where: { teacherId: existing.id }, select: { subjectId: true } })).map(row => row.subjectId);
    subjectSync = planTeacherSubjectSync(existingSubjectIds, subjectIds);
    if (subjectSync.removeSubjectIds.length) {
      const activeSubjectIds = (await prisma.teacherAllocation.findMany({ where: { teacherId: existing.id, status: "ACTIVE", subjectId: { in: subjectSync.removeSubjectIds } }, select: { subjectId: true }, distinct: ["subjectId"] })).map(row => row.subjectId);
      subjectSync = planTeacherSubjectSync(existingSubjectIds, subjectIds, activeSubjectIds);
      if (subjectSync.blockedSubjectIds.length) throw new AppError(409, "TEACHER_SUBJECT_IN_USE", "Deactivate active teacher allocations before removing their subject mapping");
    }
  }
  let data;
  try { data = await retrySerializableWrite(() => prisma.$transaction(async tx => {
    const organizationId = req.auth!.organizationId;
    const current = await tx.teacherProfile.findFirst({ where: { organizationId, id: existing.id }, select: { userId: true, branchId: true, user: { select: { isActive: true } } } });
    if (!current) throw new AppError(404, "TEACHER_NOT_FOUND", "Teacher not found");
    if (current.branchId !== existing.branchId || current.userId !== existing.userId) throw new AppError(409, "TEACHER_RECORD_CHANGED", "Teacher record changed; reload and try again");
    if (req.auth!.role === Role.BRANCH_ADMIN && !await tx.branchUser.findFirst({ where: { organizationId, userId: req.auth!.userId, branchId: current.branchId }, select: { branchId: true } })) throw new AppError(403, "BRANCH_FORBIDDEN", "You do not have access to this branch");
    if (input.branchId && input.branchId !== current.branchId) {
      if (req.auth!.role === Role.BRANCH_ADMIN && !await tx.branchUser.findFirst({ where: { organizationId, userId: req.auth!.userId, branchId: input.branchId }, select: { branchId: true } })) throw new AppError(403, "BRANCH_FORBIDDEN", "You do not have access to this branch");
      if (!await tx.branch.findFirst({ where: { organizationId, id: input.branchId, isActive: true }, select: { id: true } })) throw new AppError(422, "INVALID_TEACHER_BRANCH", "Select an active branch in this organization");
    }
    if (input.isActive === true && !current.user.isActive) await assertAdmissionCommercialCapacity(tx, organizationId, { users: 1, students: 0 });
    await tx.user.update({ where: { id: existing.userId }, data: { ...(input.name ? { name: input.name } : {}), ...(input.email ? { email: input.email } : {}), ...(input.mobile !== undefined ? { phone: input.mobile } : {}), ...(input.photoUrl !== undefined ? { avatarUrl: input.photoUrl } : {}), ...(input.isActive !== undefined ? { isActive: input.isActive } : {}), ...(input.password ? { passwordHash: await bcrypt.hash(input.password, 12) } : {}) } });
    if (subjectIds !== undefined && subjectSync) {
      if (subjectSync.removeSubjectIds.length) await tx.teacherSubject.deleteMany({ where: { teacherId: existing.id, subjectId: { in: subjectSync.removeSubjectIds } } });
      if (subjectIds.length) await tx.teacherSubject.createMany({ data: subjectIds.map(subjectId => ({ organizationId: req.auth!.organizationId, teacherId: existing.id, subjectId })), skipDuplicates: true });
      await tx.auditLog.create({ data: { organizationId: req.auth!.organizationId, actorId: req.auth!.userId, action: "SUBJECTS_UPDATED", entity: "TeacherProfile", entityId: existing.id, metadata: { subjectIds, removedSubjectIds: subjectSync.removeSubjectIds } } });
    }
    if (specializationIds) { await tx.teacherSpecialization.deleteMany({ where: { teacherId: existing.id, specializationId: { notIn: specializationIds } } }); if (specializationIds.length) await tx.teacherSpecialization.createMany({ data: specializationIds.map(specializationId => ({ organizationId: req.auth!.organizationId, teacherId: existing.id, specializationId })), skipDuplicates: true }); }
    return tx.teacherProfile.update({ where: { id: existing.id }, data: { ...(input.employeeNo ? { employeeNo: input.employeeNo } : {}), ...(input.qualification !== undefined ? { qualification: input.qualification } : {}), ...(input.specialization !== undefined ? { specialization: input.specialization } : {}), ...(input.maxPeriodsPerDay !== undefined ? { maxPeriodsPerDay: input.maxPeriodsPerDay } : {}), ...(input.maxPeriodsPerWeek !== undefined ? { maxPeriodsPerWeek: input.maxPeriodsPerWeek } : {}), ...(input.branchId ? { branchId: input.branchId } : {}) }, select: teacherSelect });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })); } catch (error) { throw teacherDuplicateError(error) ?? error; }
  if (input.photoUrl !== undefined && input.photoUrl !== existing.user.avatarUrl) await deleteUnusedTeacherPhoto(req.auth!.organizationId, existing.user.avatarUrl).catch(error => logger.warn({ err: error, teacherId: existing.id }, "Unable to remove replaced teacher photo"));
  res.json({ data: teacherWithLegacyBranch(data) });
});
router.patch("/teachers/:id/status", async (req: AuthRequest, res) => {
  const { isActive } = z.object({ isActive: z.boolean() }).parse(req.body);
  const organizationId = req.auth!.organizationId;
  await retrySerializableWrite(() => prisma.$transaction(async tx => {
    const teacher = await tx.teacherProfile.findFirst({ where: { organizationId, id: String(req.params.id) }, select: { userId: true, branchId: true, user: { select: { isActive: true } } } });
    if (!teacher) throw new AppError(404, "TEACHER_NOT_FOUND", "Teacher not found");
    if (req.auth!.role === Role.BRANCH_ADMIN && !await tx.branchUser.findFirst({ where: { organizationId, userId: req.auth!.userId, branchId: teacher.branchId }, select: { branchId: true } })) throw new AppError(403, "BRANCH_FORBIDDEN", "You do not have access to this branch");
    if (isActive && !teacher.user.isActive) await assertAdmissionCommercialCapacity(tx, organizationId, { users: 1, students: 0 });
    await tx.user.update({ where: { id: teacher.userId, organizationId }, data: { isActive } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
  res.status(204).send();
});
router.delete("/teachers/:id", async (req: AuthRequest, res) => { const teacher = await prisma.teacherProfile.findUnique({ where: { id: String(req.params.id) }, select: { id: true, userId: true, branchId: true, user: { select: { avatarUrl: true } }, _count: { select: { allocations: true, duties: true, substitutionsAsOriginal: true, substitutionsAsSubstitute: true, timetables: true, homeworks: true, examinations: true } } } }); if (!teacher) throw new AppError(404, "TEACHER_NOT_FOUND", "Teacher not found"); await requireBranchAccess(req, teacher.branchId); if (Object.values(teacher._count).some(Boolean)) throw new AppError(409, "TEACHER_HAS_ACADEMIC_HISTORY", "Deactivate this teacher; academic schedules, allocations, duties or substitutions reference the profile"); await prisma.$transaction([prisma.teacherProfile.delete({ where: { id: teacher.id } }), prisma.user.delete({ where: { id: teacher.userId } })]); await deleteUnusedTeacherPhoto(req.auth!.organizationId, teacher.user.avatarUrl).catch(error => logger.warn({ err: error, teacherId: teacher.id }, "Unable to remove deleted teacher photo")); res.status(204).send(); });

export default router;
