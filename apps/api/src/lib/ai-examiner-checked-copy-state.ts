import { uniqueMeasuredLine, type MeasuredLine } from "./ai-examiner-measured-pdf.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  AIExaminerAnnotationApprovalState,
  AIExaminerAnnotationAuthorType,
  AIExaminerAnnotationType,
} from "@prisma/client";

export const checkedCopyAnchorSchema = z.object({
  pageNumber: z.coerce.number().int().min(1).max(1000),
  x: z.coerce.number().min(0).max(1),
  y: z.coerce.number().min(0).max(1),
  width: z.coerce.number().min(0).max(1),
  height: z.coerce.number().min(0).max(1),
  rotation: z.coerce.number().min(-360).max(360).default(0),
  placementConfidence: z.coerce.number().min(0).max(1).nullable().optional(),
  evidenceText: z.string().trim().max(4000).nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.x + value.width > 1.000001) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["width"], message: "Anchor extends beyond page width" });
  if (value.y + value.height > 1.000001) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["height"], message: "Anchor extends beyond page height" });
});

export const checkedCopyAnnotationTypeSchema = z.enum([
  "TICK","CROSS","UNDERLINE","CIRCLE","RECTANGLE","HIGHLIGHT","ARROW","FREEHAND",
  "TEXT_COMMENT","QUESTION_MARK","STEP_MARK","QUESTION_SCORE","PAGE_SCORE","TOTAL_SCORE",
  "RUBRIC_NOTE","ERROR_LABEL",
]);

export const CHECKED_COPY_AUTO_APPROVE_PLACEMENT_CONFIDENCE = 0.8;
// Provider hints are not measured source-page geometry. Grading confidence and
// textual agreement cannot establish physical placement accuracy.
export const CHECKED_COPY_UNVERIFIED_PLACEMENT_CONFIDENCE = 0.68;
export function requiresHumanCheckedCopyPlacement(type: AIExaminerAnnotationType) {
  return type !== "TOTAL_SCORE";
}


// Editing annotation text is not evidence that the existing location is correct.
// An explicit teacher approval remains a separate review decision.
export function checkedCopyPatchApprovalState(input: {
  current: AIExaminerAnnotationApprovalState;
  requested?: AIExaminerAnnotationApprovalState;
  hasAnchor: boolean;
  anchorProvided: boolean;
  sourceMatched?: boolean;
}): AIExaminerAnnotationApprovalState {
  if (input.requested==="REJECTED") return "REJECTED";
  if (!input.hasAnchor) return "POSITION_REVIEW_REQUIRED";
  if (input.requested==="POSITION_REVIEW_REQUIRED") return input.requested;
  // Moving a mark always requires a fresh review, even when previously approved.
  if (input.anchorProvided) return "AI_DRAFT";
  if (input.current==="POSITION_REVIEW_REQUIRED") {
    return input.requested==="APPROVED" && input.sourceMatched ? "APPROVED" : "POSITION_REVIEW_REQUIRED";
  }
  return input.requested ?? input.current;
}

function placementState(anchor: z.infer<typeof checkedCopyAnchorSchema> | null) {
  const confidence = anchor?.placementConfidence ?? 0;
  return anchor && confidence >= CHECKED_COPY_AUTO_APPROVE_PLACEMENT_CONFIDENCE
    ? ("AI_DRAFT" as const)
    : ("POSITION_REVIEW_REQUIRED" as const);
}

export const checkedCopyVectorDataSchema = z.object({
  points: z.array(z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })).min(2).max(5000),
}).passthrough();

export type CheckedCopyDraftAnnotation = {
  questionKey: string | null;
  rubricCriterion: string | null;
  type: AIExaminerAnnotationType;
  content: string | null;
  marks: number | null;
  confidence: number | null;
  sourceEvidence: string | null;
  vectorData: unknown | null;
  authorType: AIExaminerAnnotationAuthorType;
  approvalState: AIExaminerAnnotationApprovalState;
  sortOrder: number;
  anchor: z.infer<typeof checkedCopyAnchorSchema> | null;
};

type Hint = {
  kind: "TICK" | "CROSS" | "UNDERLINE" | "HIGHLIGHT" | "NOTE";
  pageNumber: number;
  x: number; y: number; width: number; height: number;
  text?: string | null;
};

function clamp(value: number, min = 0, max = 1) {
  return Math.max(min, Math.min(max, value));
}

function concise(value: string | null | undefined, maximum = 140) {
  const normalized = value?.replace(/\s+/g, " ").trim() ?? "";
  return normalized.length <= maximum ? normalized : normalized.slice(0, maximum - 1).trimEnd() + "…";
}

type RubricBreakdownRow = {
  criterion: string;
  maxMarks: number;
  awardedMarks: number;
  rationale: string;
  evidenceText: string | null;
};

function rubricRows(value: unknown): RubricBreakdownRow[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const row = raw as Record<string, unknown>;
    const criterion = typeof row.criterion === "string" ? concise(row.criterion, 1000) : "";
    const rationale = typeof row.rationale === "string" ? concise(row.rationale, 2000) : "";
    const evidenceText = typeof row.evidenceText === "string" ? concise(row.evidenceText, 2000) : null;
    const maxMarks = Number(row.maxMarks);
    const awardedMarks = Number(row.awardedMarks);
    if (!criterion || !Number.isFinite(maxMarks) || !Number.isFinite(awardedMarks) || maxMarks < 0 || awardedMarks < 0) return [];
    return [{ criterion, maxMarks, awardedMarks, rationale, evidenceText }];
  });
}

function normalizedEvidence(value: string | null | undefined) {
  return value?.replace(/\s+/g, " ").trim().toLocaleLowerCase("en") ?? "";
}

function evidenceHint(hints: Hint[], evidenceText: string | null) {
  const evidence = normalizedEvidence(evidenceText);
  if (!evidence) return null;
  // Prefer a unique exact match over substring matches. Short fragments and
  // repeated evidence cannot distinguish separate locations on a page.
  const exact = hints.filter(hint => normalizedEvidence(hint.text) === evidence);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1 || evidence.length < 8) return null;
  const partial = hints.filter(hint => {
    const text = normalizedEvidence(hint.text);
    return text.length >= 8 && (text.includes(evidence) || evidence.includes(text));
  });
  return partial.length === 1 ? partial[0]! : null;
}

function lastVisibleHint(hints: Hint[]) {
  return [...hints].sort((left, right) =>
    right.pageNumber - left.pageNumber ||
    (right.y + right.height) - (left.y + left.height) ||
    (right.x + right.width) - (left.x + left.width)
  )[0] ?? null;
}

function correctionHint(hints: Hint[]) {
  const priority: Hint["kind"][] = ["NOTE", "CROSS", "HIGHLIGHT", "UNDERLINE", "TICK"];
  for (const kind of priority) {
    const candidates = hints.filter(hint => hint.kind === kind);
    const candidate = lastVisibleHint(candidates);
    if (candidate) return candidate;
  }
  return lastVisibleHint(hints);
}

export function sha256Buffer(value: Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

export function checkedCopyHintsFromDiagnostics(diagnostics: unknown) {
  const byQuestion = new Map<string, Hint[]>();
  if (!diagnostics || typeof diagnostics !== "object" || Array.isArray(diagnostics)) return byQuestion;
  const rows = (diagnostics as Record<string, unknown>).questionDiagnostics;
  if (!Array.isArray(rows)) return byQuestion;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    if (typeof record.questionKey !== "string" || !Array.isArray(record.annotationHints)) continue;
    const hints: Hint[] = [];
    for (const raw of record.annotationHints) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const hint = raw as Record<string, unknown>;
      const kind = String(hint.kind);
      if (!["TICK","CROSS","UNDERLINE","HIGHLIGHT","NOTE"].includes(kind)) continue;
      const pageNumber = Number(hint.pageNumber);
      const x = Number(hint.x), y = Number(hint.y), width = Number(hint.width), height = Number(hint.height);
      if (![pageNumber,x,y,width,height].every(Number.isFinite) || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > 1000) continue;
      if (x < 0 || y < 0 || width <= 0.002 || height <= 0.002 || x + width > 1.000001 || y + height > 1.000001) continue;
      hints.push({ kind: kind as Hint["kind"], pageNumber: Math.trunc(pageNumber), x, y, width, height, text: typeof hint.text === "string" ? concise(hint.text, 300) : null });
    }
    if (hints.length) byQuestion.set(record.questionKey.toLocaleLowerCase("en"), hints);
  }
  return byQuestion;
}

function hintType(kind: Hint["kind"]): AIExaminerAnnotationType {
  return kind === "NOTE" ? "TEXT_COMMENT" : kind;
}

type OccupiedAnchor = { pageNumber: number; x: number; y: number; width: number; height: number };

function placementSize(type: AIExaminerAnnotationType): [number, number] {
  if (type === "TICK" || type === "CROSS") return [0.024, 0.024];
  if (type === "RUBRIC_NOTE") return [0.09, 0.035];
  if (type === "ERROR_LABEL") return [0.18, 0.04];
  if (type === "QUESTION_SCORE") return [0.13, 0.04];
  if (type === "TOTAL_SCORE") return [0.19, 0.05];
  return [0.12, 0.04];
}

function collides(candidate: OccupiedAnchor, occupied: OccupiedAnchor[]) {
  const padding = 0.008;
  return occupied.some(row => row.pageNumber === candidate.pageNumber &&
    candidate.x < row.x + row.width + padding &&
    candidate.x + candidate.width + padding > row.x &&
    candidate.y < row.y + row.height + padding &&
    candidate.y + candidate.height + padding > row.y);
}

function placeNearHint(
  hint: Hint,
  type: AIExaminerAnnotationType,
  occupied: OccupiedAnchor[],
  placementConfidence: number,
  evidenceText: string | null,
  ordinal = 0,
) {
  const [width, height] = placementSize(type);
  const besideOnly = type === "TICK" || type === "CROSS";
  const candidates = [
    { x: hint.x + hint.width + 0.012, y: hint.y },
    { x: hint.x - width - 0.012, y: hint.y },
    ...(!besideOnly ? [
    { x: hint.x, y: hint.y + hint.height + 0.008 },
    { x: hint.x, y: hint.y - height - 0.008 },
    { x: 0.82 - width, y: hint.y + ordinal * (height + 0.012) },
    { x: 0.05, y: hint.y + ordinal * (height + 0.012) },
    // Search nearby free slots on the same page, alternating above and below.
    ...Array.from({ length: 4 }, (_, index) => index + 1).flatMap(step =>
      [1, -1].flatMap(direction => [hint.x + hint.width + 0.012, hint.x - width - 0.012].map(x => ({
        x, y: hint.y + direction * step * (height + 0.012),
      })))), 
    ] : []),
  ];
  for (const candidate of candidates) {
    if (candidate.x < 0 || candidate.x + width > 1 || candidate.y < 0 || candidate.y + height > 1) continue;
    const row = {
      pageNumber: hint.pageNumber,
      x: clamp(candidate.x, 0, 1 - width),
      y: clamp(candidate.y, 0, 1 - height),
      width,
      height,
    };
    if (!collides(row, occupied)) {
      occupied.push(row);
      return checkedCopyAnchorSchema.parse({
        ...row,
        rotation: 0,
        placementConfidence: Math.min(placementConfidence, CHECKED_COPY_UNVERIFIED_PLACEMENT_CONFIDENCE),
        evidenceText,
      });
    }
  }
  return null;
}

function placeTotalScore(sourcePageCount: number, occupied: OccupiedAnchor[]) {
  const [width, height] = placementSize("TOTAL_SCORE");
  for (let step = 0; step < 8; step++) {
    const row = {
      pageNumber: Math.max(1, sourcePageCount),
      x: 0.94 - width,
      y: clamp(0.9 - step * (height + 0.018), 0.55, 1 - height),
      width,
      height,
    };
    if (!collides(row, occupied)) {
      occupied.push(row);
      return checkedCopyAnchorSchema.parse({
        ...row,
        rotation: 0,
        placementConfidence: 0.9,
        evidenceText: null,
      });
    }
  }
  return null;
}

// Measured source geometry is distinct from provider-estimated coordinates.
// Only uniquely matched evidence may move a previously positioned AI mark.
// Keep teacher review mandatory; measured position does not prove grading accuracy.
export function measuredCheckedCopyPlacements(input: {
  lines: MeasuredLine[];
  diagnostics?: unknown;
  sourcePageCount: number;
  annotations: Array<{
    id: string;
    type: AIExaminerAnnotationType;
    questionKey: string | null;
    sourceEvidence?: string | null;
    authorType?: AIExaminerAnnotationAuthorType;
    approvalState: AIExaminerAnnotationApprovalState;
    anchor?: OccupiedAnchor | null;
  }>;
}) {
  const lines=input.lines.filter(line=>line.pageNumber<=input.sourcePageCount);
  const eligible=(row:typeof input.annotations[number])=>row.authorType==="AI" &&
    (row.approvalState==="AI_DRAFT" || row.approvalState==="POSITION_REVIEW_REQUIRED") &&
    ["TICK","CROSS","RUBRIC_NOTE","ERROR_LABEL","QUESTION_SCORE","TEXT_COMMENT"].includes(row.type);
  const hints=checkedCopyHintsFromDiagnostics(input.diagnostics);
  const matches=new Map<string,MeasuredLine>();
  // Use exact source matches, not provider geometry, to locate the question end
  // and correction step. A unique wrong step is required for correction comments.
  for(const row of input.annotations){
    if(!eligible(row)||!row.questionKey)continue;
    let line=uniqueMeasuredLine(lines,row.sourceEvidence);
    const questionRows=input.annotations.filter(a=>a.questionKey===row.questionKey&&a.approvalState!=="REJECTED");
    const questionHints=hints.get(row.questionKey.toLocaleLowerCase("en"))??[];
    if(!line && (row.type==="ERROR_LABEL"||row.type==="TEXT_COMMENT")){
      const wrong=[...new Set(questionRows.filter(a=>a.type==="CROSS").map(a=>uniqueMeasuredLine(lines,a.sourceEvidence)).filter((a):a is MeasuredLine=>!!a))];
      if(wrong.length===1)line=wrong[0]!;
    }
    if(!line && row.type==="QUESTION_SCORE"){
      const evidence=[...questionRows.filter(a=>a.type==="TICK"||a.type==="CROSS").map(a=>a.sourceEvidence),...questionHints.filter(h=>h.kind==="TICK"||h.kind==="CROSS").map(h=>h.text)];
      const measured=evidence.map(e=>uniqueMeasuredLine(lines,e)).filter((a):a is MeasuredLine=>!!a);
      if(measured.length)line=measured.sort((a,b)=>b.pageNumber-a.pageNumber||b.y-a.y)[0]!;
    }
    if(line)matches.set(row.id,line);
  }
  const occupied:OccupiedAnchor[]=[...lines,...input.annotations.filter(row=>row.approvalState!=="REJECTED"&&row.anchor).map(row=>row.anchor!)];
  const placements:Array<{id:string;anchor:z.infer<typeof checkedCopyAnchorSchema>}>= [];
  // Prioritize grading symbols before rubric labels.
  const ordered=[...input.annotations].sort((a,b)=>Number(!["TICK","CROSS"].includes(a.type))-Number(!["TICK","CROSS"].includes(b.type)));
  for(const row of ordered){
    const line=matches.get(row.id);
    if(!line)continue;
    if(row.anchor){const old=occupied.indexOf(row.anchor);if(old>=0)occupied.splice(old,1);}
    const [width,defaultHeight]=placementSize(row.type);
    // Single-line rubric scores need no tall text box. Keep neighboring rows
    // independent while retaining the same collision padding and review gate.
    const height=row.type==="RUBRIC_NOTE"?0.024:defaultHeight;
    const y=line.y+(line.height-height)/2;
    const symbol=row.type==="TICK"||row.type==="CROSS";
    const right=line.x+line.width+.012;
    const left=line.x-width-.012;
    const correction=row.type==="ERROR_LABEL"||row.type==="TEXT_COMMENT";
    const candidates=[right,...(!symbol?Array.from({length:correction?10:24},(_,i)=>right+(i+1)*.012):[]),left];
    const nearby=candidates.map(x=>({pageNumber:line.pageNumber,x,y,width,height}));
    if(correction){
      // A centered cross/rubric box can extend below the measured text. Search
      // nearby free space below the exact wrong step, but never across another
      // source line or beyond a bounded local distance.
      const lineBottom=line.y+line.height;
      const nextLineY=lines.filter(other=>other.pageNumber===line.pageNumber&&other.y>=lineBottom)
        .reduce((nearest,other)=>Math.min(nearest,other.y-.008),1);
      for(const offset of [.012,.024,.036,.048,.060]){
        const belowY=lineBottom+offset;
        if(belowY+height>Math.min(nextLineY,lineBottom+.10))continue;
        for(const x of [line.x,...Array.from({length:12},(_,i)=>line.x+(i+1)*.012)]){
          nearby.push({pageNumber:line.pageNumber,x,y:belowY,width,height});
        }
      }
      // If the area below is occupied, continue to the right on the same line
      // rather than keeping a distant provider-estimated correction location.
      for(let x=right+11*.012;x+width<=1;x+=.012){
        nearby.push({pageNumber:line.pageNumber,x,y,width,height});
      }
    }
    const candidate=nearby
      .find(a=>a.x>=0&&a.y>=0&&a.x+a.width<=1&&a.y+a.height<=1&&!collides(a,occupied));
    if(!candidate){
      if(row.anchor)occupied.push(row.anchor);
      continue;
    }
    occupied.push(candidate);
    placements.push({id:row.id,anchor:checkedCopyAnchorSchema.parse({...candidate,rotation:0,placementConfidence:0.92,evidenceText:line.text})});
  }
  return placements;
}

export function autoPlaceCheckedCopyAnnotations(input: {
  diagnostics: unknown;
  sourcePageCount: number;
  annotations: Array<{
    id: string;
    questionKey: string | null;
    type: AIExaminerAnnotationType;
    sourceEvidence?: string | null;
    approvalState: AIExaminerAnnotationApprovalState;
    anchor?: OccupiedAnchor | null;
  }>;
}) {
  const hintsByQuestion = checkedCopyHintsFromDiagnostics(input.diagnostics);
  const occupied: OccupiedAnchor[] = input.annotations
    .filter(row => row.approvalState !== "REJECTED" && row.anchor)
    .map(row => ({ ...row.anchor! }));

  // Older evaluation revisions may predate diagnostic annotation hints. In that case,
  // reuse trusted, already-positioned annotations for the same question as low-confidence
  // spatial seeds rather than forcing the teacher to place every remaining rubric mark.
  occupied.push(...[...hintsByQuestion.values()].flat().filter(hint => hint.pageNumber <= input.sourcePageCount));
  const seededHintsByQuestion = new Map<string, Hint[]>();
  for (const row of input.annotations) {
    if (row.approvalState !== "APPROVED" || !row.questionKey || !row.anchor) continue;
    if (!checkedCopyAnchorSchema.safeParse(row.anchor).success || row.anchor.pageNumber > input.sourcePageCount) continue;
    const key = row.questionKey.toLocaleLowerCase("en");
    const existing = seededHintsByQuestion.get(key) ?? [];
    existing.push({
      kind: "NOTE",
      pageNumber: row.anchor.pageNumber,
      x: row.anchor.x,
      y: row.anchor.y,
      width: row.anchor.width,
      height: row.anchor.height,
      text: row.sourceEvidence ?? null,
    });
    seededHintsByQuestion.set(key, existing);
  }

  const ordinals = new Map<string, number>();
  const placements: Array<{ id: string; anchor: z.infer<typeof checkedCopyAnchorSchema> }> = [];

  for (const annotation of input.annotations) {
    if (annotation.approvalState === "REJECTED" || annotation.anchor) continue;
    if (annotation.type === "TOTAL_SCORE") {
      const anchor = placeTotalScore(input.sourcePageCount, occupied);
      if (anchor) placements.push({ id: annotation.id, anchor });
      continue;
    }
    if (!annotation.questionKey) continue;
    const key = annotation.questionKey.toLocaleLowerCase("en");
    const diagnosticHints = (hintsByQuestion.get(key) ?? []).filter(hint => hint.pageNumber <= input.sourcePageCount);
    const seededHints = seededHintsByQuestion.get(key) ?? [];
    const hints = diagnosticHints.length ? diagnosticHints : seededHints;
    if (!hints.length) continue;

    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    const exact = diagnosticHints.length ? evidenceHint(diagnosticHints, annotation.sourceEvidence ?? null) : null;
    const hint = exact ?? hints[Math.min(ordinal, hints.length - 1)] ?? hints[0]!;
    const anchor = placeNearHint(
      hint,
      annotation.type,
      occupied,
      exact ? 0.92 : diagnosticHints.length ? 0.68 : 0.55,
      annotation.sourceEvidence ?? hint.text ?? null,
      ordinal,
    );
    if (anchor) placements.push({ id: annotation.id, anchor });
  }
  return placements;
}

export function buildAIExaminerCheckedCopyDraft(input: {
  diagnostics: unknown;
  questions: Array<{
    questionKey: string;
    maxMarks: number;
    finalMarks: number;
    confidence?: number | null;
    teacherComment?: string | null;
    feedback?: string | null;
    rubricBreakdown?: unknown;
  }>;
  totalMarks: number;
  maximumMarks: number;
  sourcePageCount?: number;
}) {
  const hintsByQuestion = checkedCopyHintsFromDiagnostics(input.diagnostics);
  const annotations: CheckedCopyDraftAnnotation[] = [];
  const occupied: OccupiedAnchor[] = [...hintsByQuestion.values()].flat()
    .filter(hint => !input.sourcePageCount || hint.pageNumber <= input.sourcePageCount)
    .map(({ pageNumber, x, y, width, height }) => ({ pageNumber, x, y, width, height }));
  let order = 0;

  for (const question of input.questions) {
    const key = question.questionKey.toLocaleLowerCase("en");
    const hints = (hintsByQuestion.get(key) ?? []).filter(hint => !input.sourcePageCount || hint.pageNumber <= input.sourcePageCount);
    for (const hint of hints) {
      // NOTE hints are semantic locators for rubric/error comments. Rendering them directly
      // duplicates the teacher comment and makes a fresh AI-checked copy unnecessarily noisy.
      if (hint.kind === "NOTE") continue;
      const positionConfidence = CHECKED_COPY_UNVERIFIED_PLACEMENT_CONFIDENCE;
      const directAnchor = hint.kind === "TICK" || hint.kind === "CROSS"
        ? placeNearHint(hint, hintType(hint.kind), occupied, positionConfidence, hint.text ?? null)
        : checkedCopyAnchorSchema.parse({
          pageNumber: hint.pageNumber, x: hint.x, y: hint.y, width: hint.width, height: hint.height,
          rotation: 0, placementConfidence: positionConfidence, evidenceText: hint.text ?? null,
        });
      annotations.push({
        questionKey: question.questionKey,
        rubricCriterion: null,
        type: hintType(hint.kind),
        content: hint.text ?? null,
        marks: null,
        confidence: question.confidence ?? null,
        sourceEvidence: hint.text ?? null,
        vectorData: null,
        authorType: "AI",
        approvalState: placementState(directAnchor),
        sortOrder: order++,
        anchor: directAnchor,
      });
    }

    let rubricOrdinal = 0;
    for (const criterion of rubricRows(question.rubricBreakdown)) {
      const matchedHint = evidenceHint(hints, criterion.evidenceText);
      const fallbackHint = matchedHint ?? hints[Math.min(rubricOrdinal, hints.length - 1)] ?? null;
      const inferredAnchor = fallbackHint ? placeNearHint(
        fallbackHint,
        "RUBRIC_NOTE",
        occupied,
        matchedHint ? 0.92 : 0.68,
        criterion.evidenceText ?? fallbackHint.text ?? null,
        rubricOrdinal,
      ) : null;
      rubricOrdinal += 1;
      const content = concise(
        `${criterion.criterion}: +${criterion.awardedMarks}/${criterion.maxMarks}${criterion.rationale ? ` — ${criterion.rationale}` : ""}`,
        300,
      );
      annotations.push({
        questionKey: question.questionKey,
        rubricCriterion: criterion.criterion,
        type: "RUBRIC_NOTE",
        content,
        marks: criterion.awardedMarks,
        confidence: question.confidence ?? null,
        sourceEvidence: criterion.evidenceText,
        vectorData: null,
        authorType: "AI",
        approvalState: placementState(inferredAnchor),
        sortOrder: order++,
        anchor: inferredAnchor,
      });
    }

    const firstHint = hints[0] ?? null;
    const scoreHint = lastVisibleHint(hints);
    const questionScoreAnchor = scoreHint ? placeNearHint(scoreHint, "QUESTION_SCORE", occupied, 0.86, scoreHint.text ?? null, 0) : null;
    annotations.push({
      questionKey: question.questionKey,
      rubricCriterion: null,
      type: "QUESTION_SCORE",
      content: `${question.questionKey}: ${question.finalMarks}/${question.maxMarks}`,
      marks: question.finalMarks,
      confidence: question.confidence ?? null,
      sourceEvidence: null,
      vectorData: null,
      authorType: "AI",
      approvalState: placementState(questionScoreAnchor),
      sortOrder: order++,
      anchor: questionScoreAnchor,
    });

    const note = concise(question.teacherComment || (question.finalMarks < question.maxMarks ? question.feedback : null));
    if (note) {
      const noteHint = question.finalMarks < question.maxMarks ? correctionHint(hints) : (hints.find(hint => hint.kind === "NOTE") ?? firstHint);
      const explicitCorrection = Boolean(noteHint && ["NOTE","CROSS","HIGHLIGHT"].includes(noteHint.kind));
      const noteAnchor = noteHint ? placeNearHint(noteHint, question.finalMarks < question.maxMarks ? "ERROR_LABEL" : "TEXT_COMMENT", occupied, explicitCorrection ? 0.88 : 0.66, noteHint.text ?? null, 1) : null;
      annotations.push({
        questionKey: question.questionKey,
        rubricCriterion: null,
        type: question.finalMarks < question.maxMarks ? "ERROR_LABEL" : "TEXT_COMMENT",
        content: note,
        marks: null,
        confidence: question.confidence ?? null,
        sourceEvidence: null,
        vectorData: null,
        authorType: "AI",
        approvalState: placementState(noteAnchor),
        sortOrder: order++,
        anchor: noteAnchor,
      });
    }
  }

  const totalAnchor = input.sourcePageCount ? placeTotalScore(input.sourcePageCount, occupied) : null;
  annotations.push({
    questionKey: null,
    rubricCriterion: null,
    type: "TOTAL_SCORE",
    content: `Total = ${input.totalMarks}/${input.maximumMarks}`,
    marks: input.totalMarks,
    confidence: null,
    sourceEvidence: null,
    vectorData: null,
    authorType: "SYSTEM",
    approvalState: placementState(totalAnchor),
    sortOrder: order++,
    anchor: totalAnchor,
  });

  return annotations;
}

export function assertCheckedCopyApprovalReady(input: {
  annotations: Array<{
    type: AIExaminerAnnotationType;
    questionKey: string | null;
    content: string | null;
    marks: unknown;
    approvalState: AIExaminerAnnotationApprovalState;
    anchor: unknown | null;
  }>;
  questions: Array<{ questionKey: string; finalMarks: number }>;
  totalMarks: number;
}) {
  const active = input.annotations.filter(annotation => annotation.approvalState !== "REJECTED");
  const unpositioned = active.filter(annotation => annotation.approvalState === "POSITION_REVIEW_REQUIRED" || !annotation.anchor);
  if (unpositioned.length) {
    throw new Error(`POSITION_REVIEW_REQUIRED:${unpositioned.length}`);
  }

  const scores = new Map(active.filter(row => row.type === "QUESTION_SCORE" && row.questionKey).map(row => [row.questionKey!.toLocaleLowerCase("en"), Number(row.marks)]));
  for (const question of input.questions) {
    const displayed = scores.get(question.questionKey.toLocaleLowerCase("en"));
    if (displayed == null || !Number.isFinite(displayed) || Math.abs(displayed - question.finalMarks) > 0.001) {
      throw new Error(`QUESTION_SCORE_MISMATCH:${question.questionKey}`);
    }
  }
  const totals = active.filter(row => row.type === "TOTAL_SCORE");
  if (totals.length !== 1 || !Number.isFinite(Number(totals[0]!.marks)) || Math.abs(Number(totals[0]!.marks) - input.totalMarks) > 0.001) {
    throw new Error("TOTAL_SCORE_MISMATCH");
  }
}
