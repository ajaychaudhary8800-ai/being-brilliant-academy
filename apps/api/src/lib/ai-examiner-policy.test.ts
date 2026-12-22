import assert from "node:assert/strict";
import test from "node:test";
import { AIExaminerEvaluationStatus, AIExaminerRubricStatus, ExaminationStatus } from "@prisma/client";
import { AppError } from "./http.js";
import {
  aiExaminerDocumentBlocker,
  assertAIExaminerDocumentCompatible,
  aiExaminerConfidenceNeedsReview,
  aiExaminerLifecycleBlocker,
  assertAIExaminerEvaluationReady,
  assertAIExaminerEvidenceMutable,
  assertAIExaminerReviewable,
  assertAIExaminerRubricActivatable,
} from "./ai-examiner-policy.js";

function expectCode(fn: () => void, code: string) {
  assert.throws(fn, (error: unknown) => error instanceof AppError && error.code === code);
}

test("AI Examiner rubric activation requires a draft rubric with exact examination marks", () => {
  assert.doesNotThrow(() => assertAIExaminerRubricActivatable({
    status: AIExaminerRubricStatus.DRAFT,
    examinationStatus: ExaminationStatus.DRAFT,
    maximumMarks: 70,
    rubricMaximumMarks: 70,
  }));
  expectCode(() => assertAIExaminerRubricActivatable({
    status: AIExaminerRubricStatus.ACTIVE,
    examinationStatus: ExaminationStatus.DRAFT,
    maximumMarks: 70,
    rubricMaximumMarks: 70,
  }), "AI_EXAMINER_RUBRIC_NOT_DRAFT");
  expectCode(() => assertAIExaminerRubricActivatable({
    status: AIExaminerRubricStatus.DRAFT,
    examinationStatus: ExaminationStatus.DRAFT,
    maximumMarks: 70,
    rubricMaximumMarks: 69,
  }), "AI_EXAMINER_RUBRIC_MARKS_MISMATCH");
});

test("AI Examiner lifecycle readiness distinguishes pending, completed and closed examinations", () => {
  assert.equal(aiExaminerLifecycleBlocker(ExaminationStatus.DRAFT), "Complete the examination before AI evaluation");
  assert.equal(aiExaminerLifecycleBlocker(ExaminationStatus.SCHEDULED), "Complete the examination before AI evaluation");
  assert.equal(aiExaminerLifecycleBlocker(ExaminationStatus.COMPLETED), null);
  assert.equal(aiExaminerLifecycleBlocker(ExaminationStatus.RESULTS_PUBLISHED), "Results are published; new AI evaluations are closed");
  assert.equal(aiExaminerLifecycleBlocker(ExaminationStatus.ARCHIVED), "Archived examinations cannot start AI evaluation");
});

test("AI Examiner evaluation requires completed exam, paper, active rubric and unfinalized answer", () => {
  assert.doesNotThrow(() => assertAIExaminerEvaluationReady({
    examinationStatus: ExaminationStatus.COMPLETED,
    questionPaperPublished: true,
    rubricStatus: AIExaminerRubricStatus.ACTIVE,
    finalizedAt: null,
  }));
  expectCode(() => assertAIExaminerEvaluationReady({
    examinationStatus: ExaminationStatus.SCHEDULED,
    questionPaperPublished: true,
    rubricStatus: AIExaminerRubricStatus.ACTIVE,
    finalizedAt: null,
  }), "AI_EXAMINER_EXAM_NOT_COMPLETED");
  expectCode(() => assertAIExaminerEvaluationReady({
    examinationStatus: ExaminationStatus.COMPLETED,
    questionPaperPublished: false,
    rubricStatus: AIExaminerRubricStatus.ACTIVE,
    finalizedAt: null,
  }), "AI_EXAMINER_QUESTION_PAPER_REQUIRED");
  expectCode(() => assertAIExaminerEvaluationReady({
    examinationStatus: ExaminationStatus.COMPLETED,
    questionPaperPublished: true,
    rubricStatus: AIExaminerRubricStatus.DRAFT,
    finalizedAt: null,
  }), "AI_EXAMINER_ACTIVE_RUBRIC_REQUIRED");
});

test("AI Examiner low confidence always requires human review", () => {
  assert.equal(aiExaminerConfidenceNeedsReview(null), true);
  assert.equal(aiExaminerConfidenceNeedsReview(0.74), true);
  assert.equal(aiExaminerConfidenceNeedsReview(0.75), false);
});

test("AI Examiner review is limited to completed AI suggestions", () => {
  assert.doesNotThrow(() => assertAIExaminerReviewable(AIExaminerEvaluationStatus.REVIEW_REQUIRED));
  assert.doesNotThrow(() => assertAIExaminerReviewable(AIExaminerEvaluationStatus.APPROVED));
  expectCode(() => assertAIExaminerReviewable(AIExaminerEvaluationStatus.PROCESSING), "AI_EXAMINER_REVIEW_UNAVAILABLE");
});

test("AI Examiner oral/practical evidence is immutable after finalized grading", () => {
  assert.doesNotThrow(() => assertAIExaminerEvidenceMutable(null));
  expectCode(() => assertAIExaminerEvidenceMutable(new Date("2026-10-31T10:00:00.000Z")), "AI_EXAMINER_EVIDENCE_FINALIZED");
  // No persisted finalizedAt field must never silently mean the sheet is mutable.
  expectCode(() => assertAIExaminerEvidenceMutable(undefined as unknown as Date | null), "AI_EXAMINER_EVIDENCE_FINALIZED");
});

test("AI document preflight rejects Word and provider-incompatible PDF before queuing", () => {
  for (const mime of ["application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/octet-stream"]) {
    assert.match(aiExaminerDocumentBlocker(mime, "RESPONSES", "Question paper") ?? "", /Convert to PDF/);
    expectCode(() => assertAIExaminerDocumentCompatible(mime, "RESPONSES", "Question paper"), "AI_EXAMINER_UNSUPPORTED_DOCUMENT");
  }
  for (const mime of ["application/pdf", "image/jpeg", "image/png", "image/webp"]) {
    assert.equal(aiExaminerDocumentBlocker(mime, "RESPONSES", "Answer sheet"), null);
  }
  assert.match(aiExaminerDocumentBlocker("application/pdf", "CHAT_COMPLETIONS", "Answer sheet") ?? "", /Responses API/);
  expectCode(() => assertAIExaminerDocumentCompatible("application/pdf", "CHAT_COMPLETIONS", "Answer sheet"), "AI_EXAMINER_UNSUPPORTED_DOCUMENT");
  for (const mime of ["image/jpeg", "image/png", "image/webp"]) {
    assert.equal(aiExaminerDocumentBlocker(mime, "CHAT_COMPLETIONS", "Answer sheet"), null);
  }
});
