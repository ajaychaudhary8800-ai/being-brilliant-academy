import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Ranpal AI Examiner owns versioned rubrics, queued evaluation and human review", async () => {
  const [schema,migration,route,server,policy,engine,worker,recoveryWorker,page,review,sidebar,workflow,adminPage,teacherPage] = await Promise.all([
    readFile(new URL("../../prisma/schema.prisma", import.meta.url), "utf8"),
    readFile(new URL("../../prisma/migrations/20260927150000_ai_examiner_foundation/migration.sql", import.meta.url), "utf8"),
    readFile(new URL("ai-examiner.ts", import.meta.url), "utf8"),
    readFile(new URL("../server.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/ai-examiner-policy.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/ai-examiner-engine.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/ai-examiner-worker.ts", import.meta.url), "utf8"),
    readFile(new URL("../lib/ai-examiner-checked-copy-retry-worker.ts", import.meta.url), "utf8"),
    readFile(new URL("../../../web/components/ai-examiner-foundation.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../../web/components/ai-examiner-review.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../../web/components/sidebar.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../../web/components/examination-workflow.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../../web/app/admin/ai-examiner/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../../web/app/teacher/ai-examiner/page.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(schema, /model AIExaminerRubric/);
  assert.match(schema, /model AIExaminerEvaluation/);
  assert.match(schema, /model AIExaminerQuestionEvaluation/);
  assert.match(schema, /@@unique\(\[examinationId, version\]\)/);
  assert.match(schema, /@@unique\(\[answerSheetId, revision\]\)/);
  assert.match(schema, /reviewRequired\s+Boolean\s+@default\(true\)/);

  assert.match(migration, /CREATE TYPE "AIExaminerRubricStatus"/);
  assert.match(migration, /CREATE TYPE "AIExaminerEvaluationStatus"/);
  assert.match(migration, /CREATE TABLE "AIExaminerRubric"/);
  assert.match(migration, /CREATE TABLE "AIExaminerEvaluation"/);
  assert.match(migration, /CREATE TABLE "AIExaminerQuestionEvaluation"/);

  assert.match(route, /\/examinations\/:examinationId\/readiness/);
  assert.match(route, /\/examinations\/:examinationId\/rubric/);
  assert.match(route, /\/rubrics\/:rubricId\/activate/);
  assert.match(route, /\/answer-sheets\/:answerSheetId\/evaluations/);
  assert.match(route, /requireCommercialFeature\("examinations"\)/);
  assert.match(route, /evaluationExecutionAvailable: aiExaminerProviderConfigured\(\)/);
  assert.match(route, /providerConfigured: aiExaminerProviderConfigured\(\)/);
  assert.match(route, /\/answer-sheets\/:answerSheetId\/evaluate/);
  assert.match(route, /\/evaluations\/:evaluationId\/approve/);
  assert.match(route, /AI_CHECKED_COPY_FINAL_MARKS_SYNCED/);
  assert.match(route, /AIExaminerAnnotationType\.QUESTION_SCORE/);
  assert.match(route, /AIExaminerAnnotationApprovalState\.POSITION_REVIEW_REQUIRED/);
  assert.match(route, /finalizeAIExaminerCheckedCopyIfReady/);
  assert.match(route, /EXCEPTIONS_REMAIN/);
  assert.match(route, /AI_CHECKED_COPY_POST_FINALIZE_RETRY_REQUIRED/);

  assert.match(policy, /AI_EXAMINER_RUBRIC_MARKS_MISMATCH/);
  assert.match(policy, /AI_EXAMINER_ACTIVE_RUBRIC_REQUIRED/);
  assert.match(policy, /aiExaminerConfidenceNeedsReview/);
  assert.match(engine, /POSSIBLE_PROMPT_INJECTION/);
  assert.match(engine, /validateAIExaminerResultAgainstRubric/);
  assert.match(engine, /response_format: \{ type: "json_object" \}/);
  assert.match(worker, /AIExaminerEvaluationStatus\.REVIEW_REQUIRED/);
  assert.match(worker, /processQueuedAIExaminerEvaluations/);
  assert.match(worker, /ensureAIExaminerCheckedCopyDraft/);
  assert.match(worker, /AI_CHECKED_COPY_AUTO_DRAFT_FAILED/);
  assert.match(worker, /checkedCopyAutoDraft/);
  assert.match(recoveryWorker, /processAIExaminerCheckedCopyRetries/);
  assert.match(recoveryWorker, /AI_CHECKED_COPY_AUTO_RECOVERY_SUCCEEDED/);
  assert.match(recoveryWorker, /AI_CHECKED_COPY_AUTO_RECOVERY_FAILED/);
  assert.match(recoveryWorker, /checkedCopyRecoveryDecision/);
  assert.match(recoveryWorker, /AIExaminerCheckedCopyRevisionStatus\.RENDERED/);
  assert.match(recoveryWorker, /AIExaminerCheckedCopyRevisionStatus\.PUBLISHED/);
  assert.match(recoveryWorker, /renderedAt: \{ gt: failure\.createdAt \}/);
  assert.match(recoveryWorker, /publishedAt: \{ gt: failure\.createdAt \}/);
  assert.match(recoveryWorker, /finalizeAIExaminerCheckedCopyIfReady/);
  assert.match(server, /processAIExaminerCheckedCopyRetries\(5\)/);

  assert.match(server, /import aiExaminer from "\.\/routes\/ai-examiner\.js"/);
  assert.match(server, /app\.use\("\/api\/v1\/ai-examiner", aiExaminer\)/);

  assert.match(page, /RANPAL AI EXAMINER/);
  assert.match(page, /Marking Rubric/);
  assert.match(page, /General evaluation instructions/);
  assert.match(page, /Model answer \/ solution/);
  assert.match(page, /Activate Draft/);
  assert.match(page, /AI evaluation window/);
  assert.match(page, /AI execution:/);
  assert.match(page, /evaluationExecutionAvailable/);
  assert.match(page, /Start AI Evaluation/);
  assert.match(page, /Review AI Marks/);
  assert.match(review, /Approve & Finalize/);
  assert.match(review, /Review AI Red-Pen Draft/);
  assert.match(review, /checked-copy\/draft/);
  assert.match(review, /redPenExceptions/);
  assert.match(review, /Review Red-Pen Exceptions/);
  assert.match(review, /automatically approved and rendered/);
  assert.match(review, /Teacher attention required/);
  assert.match(sidebar, /Ranpal AI Examiner/);
  assert.match(sidebar, /\/admin\/ai-examiner/);
  assert.match(workflow, /\/teacher\/ai-examiner/);
  assert.match(adminPage, /SUPER_ADMIN/);
  assert.match(adminPage, /BRANCH_ADMIN/);
  assert.match(teacherPage, /TEACHER/);
});

test("AI document compatibility is checked before queue creation and shown in readiness", async () => {
  const route = await readFile(new URL("ai-examiner.ts", import.meta.url), "utf8");
  const readiness = route.slice(route.indexOf("function readiness("), route.indexOf("function readiness(") + 4000);
  assert.match(readiness, /aiExaminerDocumentBlocker\(exam\.questionPaper\.mimeType/);
  assert.match(readiness, /if \(documentBlocker\) blockers\.push\(documentBlocker\)/);
  const start = route.indexOf('router.post("/answer-sheets/:answerSheetId/evaluate"');
  assert.ok(start >= 0);
  const evaluate = route.slice(start, route.indexOf('router.get("/evaluations/:evaluationId"', start));
  const queue = evaluate.indexOf("const queued = await prisma.$transaction");
  const paper = evaluate.indexOf('assertAIExaminerDocumentCompatible(exam.questionPaper!.mimeType');
  const answer = evaluate.indexOf('assertAIExaminerDocumentCompatible(sheet.mimeType');
  assert.ok(paper >= 0 && answer >= 0 && queue > paper && queue > answer);
});
