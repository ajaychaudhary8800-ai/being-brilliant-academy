import assert from "node:assert/strict";
import test from "node:test";
import { decideAIExaminerSecondPass, unresolvedSecondPassQuestions } from "./ai-examiner-second-pass.js";

test("high-stakes assessments route every question through second-pass verification", () => {
  const decision = decideAIExaminerSecondPass({
    overallConfidence: 0.98,
    confidenceThreshold: 0.75,
    highStakes: true,
    questions: [
      { questionKey: "Q1", confidence: 0.99, suggestedMarks: 4 },
      { questionKey: "Q2", confidence: 0.97, suggestedMarks: 5 },
    ],
  });
  assert.equal(decision.required, true);
  assert.deepEqual(decision.questionKeys, ["Q1", "Q2"]);
  assert.ok(decision.reasons.includes("HIGH_STAKES_ASSESSMENT"));
});

test("low confidence, flags and scoring errors target affected questions", () => {
  const decision = decideAIExaminerSecondPass({
    overallConfidence: 0.8,
    confidenceThreshold: 0.75,
    questions: [
      { questionKey: "Q1", confidence: 0.9, suggestedMarks: 4 },
      { questionKey: "Q2", confidence: 0.6, suggestedMarks: 3 },
      { questionKey: "Q3", confidence: 0.9, suggestedMarks: 2, flags: ["UNCLEAR_HANDWRITING"] },
      { questionKey: "Q4", confidence: 0.9, suggestedMarks: null, scoringError: { code: "ERR", message: "failed" } },
    ],
  });
  assert.equal(decision.required, true);
  assert.deepEqual(decision.questionKeys, ["Q2", "Q3", "Q4"]);
  assert.ok(decision.reasons.includes("LOW_QUESTION_CONFIDENCE"));
  assert.ok(decision.reasons.includes("QUALITY_FLAG"));
  assert.ok(decision.reasons.includes("SCORING_ERROR"));
  assert.ok(decision.reasons.includes("INCOMPLETE_MARKS"));
});

test("specialized verifier failures and review states force second-pass verification", () => {
  const decision = decideAIExaminerSecondPass({
    overallConfidence: 0.95,
    confidenceThreshold: 0.75,
    questions: [
      {
        questionKey: "Q1",
        confidence: 0.95,
        suggestedMarks: 5,
        specializedEvidence: { reviewRequired: true, checks: [{ status: "PASS" }, { status: "REVIEW" }] },
      },
      {
        questionKey: "Q2",
        confidence: 0.95,
        suggestedMarks: 5,
        specializedEvidence: { reviewRequired: true, checks: [{ status: "FAIL" }] },
      },
    ],
  });
  assert.deepEqual(decision.questionKeys, ["Q1", "Q2"]);
  assert.ok(decision.reasons.includes("SPECIALIZED_CHECK_REVIEW"));
  assert.ok(decision.reasons.includes("SPECIALIZED_CHECK_FAILED"));
});

test("clean non-high-stakes evidence does not require a second pass", () => {
  const decision = decideAIExaminerSecondPass({
    overallConfidence: 0.95,
    confidenceThreshold: 0.75,
    questions: [
      { questionKey: "Q1", confidence: 0.95, suggestedMarks: 5 },
    ],
  });
  assert.equal(decision.required, false);
  assert.deepEqual(decision.reasons, []);
  assert.deepEqual(decision.questionKeys, []);
});

test("invalid confidence values are rejected", () => {
  assert.throws(() => decideAIExaminerSecondPass({
    overallConfidence: 1.1,
    confidenceThreshold: 0.75,
    questions: [],
  }));
  assert.throws(() => decideAIExaminerSecondPass({
    overallConfidence: 0.9,
    confidenceThreshold: -0.1,
    questions: [],
  }));
});


test("unverified evidence links force second-pass verification", () => {
  const decision = decideAIExaminerSecondPass({
    overallConfidence: 0.95,
    confidenceThreshold: 0.75,
    questions: [{
      questionKey: "Q1",
      confidence: 0.95,
      suggestedMarks: 4,
      evidenceAudit: { reviewRequired: true, coverageRate: 0.5 },
    }],
  });
  assert.equal(decision.required, true);
  assert.deepEqual(decision.questionKeys, ["Q1"]);
  assert.ok(decision.reasons.includes("EVIDENCE_LINK_UNVERIFIED"));
});


test("uncertain OMR evidence forces objective questions into second pass", () => {
  const decision = decideAIExaminerSecondPass({
    overallConfidence: 0.98,
    confidenceThreshold: 0.75,
    omrReviewRequired: true,
    omrQuestionKeys: ["Q1", "Q2"],
    questions: [
      { questionKey: "Q1", confidence: 0.98, suggestedMarks: 4 },
      { questionKey: "Q2", confidence: 0.98, suggestedMarks: 4 },
      { questionKey: "Q3", confidence: 0.98, suggestedMarks: 5 },
    ],
  });
  assert.equal(decision.required, true);
  assert.ok(decision.reasons.includes("OMR_SCAN_UNCERTAIN"));
  assert.deepEqual(decision.questionKeys, ["Q1", "Q2"]);
});

test("low overall confidence targets all questions even when individual confidence is high", () => {
  const decision = decideAIExaminerSecondPass({
    overallConfidence: .6, confidenceThreshold: .85,
    questions: [{ questionKey: "Q1", confidence: .99, suggestedMarks: 4 },
      { questionKey: "Q2", confidence: .99, suggestedMarks: 3 }],
  });
  assert.equal(decision.required, true);
  assert.deepEqual(decision.questionKeys, ["Q1", "Q2"]);
});

test("unknown OMR scope and invalid score data cannot bypass second pass", () => {
  const decision = decideAIExaminerSecondPass({
    overallConfidence: .95, confidenceThreshold: .85, omrReviewRequired: true,
    questions: [{ questionKey: "Q1", confidence: .99, suggestedMarks: 4 },
      { questionKey: "Q2", confidence: 1.1, suggestedMarks: -1 }],
  });
  assert.deepEqual(decision.questionKeys, ["Q1", "Q2"]);
  assert.ok(decision.reasons.includes("INCOMPLETE_MARKS"));
  assert.ok(decision.reasons.includes("LOW_QUESTION_CONFIDENCE"));
});

test("failed or unavailable verifier leaves every target unresolved", () => {
  assert.deepEqual([...unresolvedSecondPassQuestions(["Q1","Q2"], [], .85)], ["q1","q2"]);
});

test("only reliable agreement resolves independent verification review", () => {
  const good = { materiallyDiscrepant: false, verifierReviewRequired: false, verifierFlags: [], verifierConfidence: .95 };
  const targets = ["Q1","Q2","Q3","Q4","Q5","Q6","Q7"];
  const results = [
    { ...good, questionKey: "Q1" },
    { ...good, questionKey: "Q2", materiallyDiscrepant: true },
    { ...good, questionKey: "Q3", verifierReviewRequired: true },
    { ...good, questionKey: "Q4", verifierFlags: ["UNCLEAR"] },
    { ...good, questionKey: "Q5", verifierConfidence: .5 },
    { ...good, questionKey: "Q6", verifierConfidence: 1.5 },
  ];
  assert.deepEqual([...unresolvedSecondPassQuestions(targets, results, .85)], ["q2","q3","q4","q5","q6","q7"]);
});
