export type AIExaminerVerificationReason =
  | "HIGH_STAKES_ASSESSMENT"
  | "LOW_OVERALL_CONFIDENCE"
  | "LOW_QUESTION_CONFIDENCE"
  | "QUALITY_FLAG"
  | "SCORING_ERROR"
  | "SPECIALIZED_CHECK_FAILED"
  | "SPECIALIZED_CHECK_REVIEW"
  | "EVIDENCE_LINK_UNVERIFIED"
  | "OMR_SCAN_UNCERTAIN"
  | "INCOMPLETE_MARKS";

export type AIExaminerSecondPassQuestion = {
  questionKey: string;
  confidence: number;
  suggestedMarks: number | null;
  flags?: string[];
  scoringError?: { code: string; message: string } | null;
  specializedEvidence?: {
    checks?: Array<{ status?: string }>;
    reviewRequired?: boolean;
  } | null;
  evidenceAudit?: {
    reviewRequired?: boolean;
    coverageRate?: number;
  } | null;
};

export type AIExaminerSecondPassDecision = {
  required: boolean;
  reasons: AIExaminerVerificationReason[];
  questionKeys: string[];
  confidenceThreshold: number;
  highStakes: boolean;
};

export function decideAIExaminerSecondPass(input: {
  overallConfidence: number;
  questions: AIExaminerSecondPassQuestion[];
  confidenceThreshold: number;
  highStakes?: boolean;
  omrReviewRequired?: boolean;
  omrQuestionKeys?: string[];
}): AIExaminerSecondPassDecision {
  const threshold = input.confidenceThreshold;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new Error("AI Examiner second-pass confidence threshold must be between 0 and 1");
  }
  if (!Number.isFinite(input.overallConfidence) || input.overallConfidence < 0 || input.overallConfidence > 1) {
    throw new Error("AI Examiner overall confidence must be between 0 and 1");
  }

  const reasons = new Set<AIExaminerVerificationReason>();
  const questionKeys = new Set<string>();
  const highStakes = Boolean(input.highStakes);

  if (highStakes) reasons.add("HIGH_STAKES_ASSESSMENT");
  if (input.overallConfidence < threshold) reasons.add("LOW_OVERALL_CONFIDENCE");
  if (input.omrReviewRequired) {
    reasons.add("OMR_SCAN_UNCERTAIN");
    for (const key of input.omrQuestionKeys ?? []) if (key.trim()) questionKeys.add(key);
  }

  for (const question of input.questions) {
    let include = highStakes || input.overallConfidence < threshold ||
      (Boolean(input.omrReviewRequired) && !(input.omrQuestionKeys?.some(key => key.trim())));

    if (!Number.isFinite(question.confidence) || question.confidence < threshold || question.confidence > 1) {
      reasons.add("LOW_QUESTION_CONFIDENCE");
      include = true;
    }
    if (question.suggestedMarks == null || !Number.isFinite(question.suggestedMarks) || question.suggestedMarks < 0) {
      reasons.add("INCOMPLETE_MARKS");
      include = true;
    }
    if ((question.flags?.length ?? 0) > 0) {
      reasons.add("QUALITY_FLAG");
      include = true;
    }
    if (question.scoringError) {
      reasons.add("SCORING_ERROR");
      include = true;
    }

    const checks = question.specializedEvidence?.checks ?? [];
    if (checks.some(check => check.status === "FAIL")) {
      reasons.add("SPECIALIZED_CHECK_FAILED");
      include = true;
    }
    if (
      question.specializedEvidence?.reviewRequired ||
      checks.some(check => check.status === "REVIEW")
    ) {
      reasons.add("SPECIALIZED_CHECK_REVIEW");
      include = true;
    }
    if (
      question.evidenceAudit?.reviewRequired ||
      (question.evidenceAudit?.coverageRate != null && question.evidenceAudit.coverageRate < 1)
    ) {
      reasons.add("EVIDENCE_LINK_UNVERIFIED");
      include = true;
    }

    if (include) questionKeys.add(question.questionKey);
  }

  return {
    required: reasons.size > 0,
    reasons: [...reasons],
    questionKeys: [...questionKeys],
    confidenceThreshold: threshold,
    highStakes,
  };
}

export function unresolvedSecondPassQuestions(
  targets: string[],
  comparisons: Array<{ questionKey: string; materiallyDiscrepant: boolean; verifierReviewRequired: boolean; verifierFlags: string[]; verifierConfidence: number | null }>,
  confidenceThreshold: number,
) {
  const unresolved = new Set(targets.map(key => key.toLocaleLowerCase("en")));
  for (const comparison of comparisons) {
    if (!comparison.materiallyDiscrepant && !comparison.verifierReviewRequired &&
        comparison.verifierFlags.length === 0 && comparison.verifierConfidence != null &&
        Number.isFinite(comparison.verifierConfidence) && comparison.verifierConfidence >= confidenceThreshold &&
        comparison.verifierConfidence <= 1) {
      unresolved.delete(comparison.questionKey.toLocaleLowerCase("en"));
    }
  }
  return unresolved;
}
