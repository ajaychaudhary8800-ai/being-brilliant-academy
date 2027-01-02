import assert from "node:assert/strict";
import test from "node:test";
import { autoPlaceCheckedCopyAnnotations, buildAIExaminerCheckedCopyDraft, measuredCheckedCopyPlacements, checkedCopyPatchApprovalState } from "./ai-examiner-checked-copy-state.js";

test("checked-copy rubric notes anchor only when localized evidence is available", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: {
      questionDiagnostics: [{
        questionKey: "Q1",
        annotationHints: [{
          kind: "UNDERLINE",
          pageNumber: 1,
          x: 0.2,
          y: 0.3,
          width: 0.25,
          height: 0.04,
          text: "I1 = 3.0 A and I2 = 2.0 A",
        }],
      }],
    },
    questions: [{
      questionKey: "Q1",
      maxMarks: 10,
      finalMarks: 7.5,
      confidence: 0.92,
      feedback: "Recheck simultaneous-equation solution.",
      rubricBreakdown: [
        {
          criterion: "Simultaneous equation solution",
          maxMarks: 2,
          awardedMarks: 0,
          rationale: "The reported currents do not satisfy both equations.",
          evidenceText: "I1 = 3.0 A and I2 = 2.0 A",
        },
        {
          criterion: "Correct unit",
          maxMarks: 0.5,
          awardedMarks: 0,
          rationale: "Unit evidence is missing.",
          evidenceText: "unit missing",
        },
      ],
    }],
    totalMarks: 7.5,
    maximumMarks: 10,
    sourcePageCount: 1,
  });

  const localized = draft.find(row => row.type === "RUBRIC_NOTE" && row.rubricCriterion === "Simultaneous equation solution");
  assert.ok(localized);
  assert.equal(localized.approvalState, "POSITION_REVIEW_REQUIRED");
  assert.equal(localized.anchor?.pageNumber, 1);
  assert.equal(localized.sourceEvidence, "I1 = 3.0 A and I2 = 2.0 A");
  assert.equal(localized.marks, 0);

  const uncertain = draft.find(row => row.type === "RUBRIC_NOTE" && row.rubricCriterion === "Correct unit");
  assert.ok(uncertain);
  assert.equal(uncertain.approvalState, "POSITION_REVIEW_REQUIRED");
  assert.equal(uncertain.anchor?.pageNumber, 1);
  assert.equal(uncertain.anchor?.placementConfidence, 0.68);
  assert.equal(uncertain.sourceEvidence, "unit missing");
});

test("checked-copy rubric rows never invent coordinates when diagnostics contain no location", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: {},
    questions: [{
      questionKey: "Q2",
      maxMarks: 5,
      finalMarks: 4,
      rubricBreakdown: [{
        criterion: "Method",
        maxMarks: 2,
        awardedMarks: 1,
        rationale: "Method is partially correct.",
        evidenceText: "substitution",
      }],
    }],
    totalMarks: 4,
    maximumMarks: 5,
  });
  const note = draft.find(row => row.type === "RUBRIC_NOTE");
  assert.ok(note);
  assert.equal(note.approvalState, "POSITION_REVIEW_REQUIRED");
  assert.equal(note.anchor, null);
});


test("checked-copy draft auto-places total score when source page count is known", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: {},
    questions: [{
      questionKey: "Q1",
      maxMarks: 2,
      finalMarks: 2,
      rubricBreakdown: [],
    }],
    totalMarks: 2,
    maximumMarks: 2,
    sourcePageCount: 3,
  });
  const total = draft.find(row => row.type === "TOTAL_SCORE");
  assert.ok(total);
  assert.equal(total.approvalState, "AI_DRAFT");
  assert.equal(total.anchor?.pageNumber, 3);
  assert.ok((total.anchor?.placementConfidence ?? 0) >= 0.9);
});

test("auto-place resolves existing unpositioned annotations from question hints without approving them", () => {
  const placements = autoPlaceCheckedCopyAnnotations({
    diagnostics: {
      questionDiagnostics: [{
        questionKey: "Q2",
        annotationHints: [{
          kind: "UNDERLINE",
          pageNumber: 2,
          x: 0.3,
          y: 0.4,
          width: 0.25,
          height: 0.04,
          text: "I1 = 3.0 A and I2 = 2.0 A",
        }],
      }],
    },
    sourcePageCount: 2,
    annotations: [
      {
        id: "rubric-1",
        questionKey: "Q2",
        type: "RUBRIC_NOTE",
        sourceEvidence: "different evidence wording",
        approvalState: "POSITION_REVIEW_REQUIRED",
        anchor: null,
      },
      {
        id: "total-1",
        questionKey: null,
        type: "TOTAL_SCORE",
        sourceEvidence: null,
        approvalState: "POSITION_REVIEW_REQUIRED",
        anchor: null,
      },
    ],
  });
  assert.equal(placements.length, 2);
  const rubric = placements.find(row => row.id === "rubric-1");
  assert.ok(rubric);
  assert.equal(rubric.anchor.pageNumber, 2);
  assert.equal(rubric.anchor.placementConfidence, 0.68);
  const total = placements.find(row => row.id === "total-1");
  assert.ok(total);
  assert.equal(total.anchor.pageNumber, 2);
});


test("auto-place uses trusted same-question anchors for legacy revisions without diagnostic hints", () => {
  const placements = autoPlaceCheckedCopyAnnotations({
    diagnostics: {},
    sourcePageCount: 2,
    annotations: [
      {
        id: "q1-score",
        questionKey: "Q1",
        type: "QUESTION_SCORE",
        sourceEvidence: null,
        approvalState: "APPROVED",
        anchor: { pageNumber: 1, x: 0.75, y: 0.12, width: 0.13, height: 0.04 },
      },
      {
        id: "q1-rubric-unplaced",
        questionKey: "Q1",
        type: "RUBRIC_NOTE",
        sourceEvidence: "Power calculation evidence",
        approvalState: "POSITION_REVIEW_REQUIRED",
        anchor: null,
      },
    ],
  });
  assert.equal(placements.length, 1);
  assert.equal(placements[0]!.id, "q1-rubric-unplaced");
  assert.equal(placements[0]!.anchor.pageNumber, 1);
  assert.equal(placements[0]!.anchor.placementConfidence, 0.55);
});


test("fresh checked-copy draft places question score beside the last visible evidence region", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: {
      questionDiagnostics: [{
        questionKey: "Q2",
        annotationHints: [
          { kind: "TICK", pageNumber: 1, x: 0.20, y: 0.15, width: 0.20, height: 0.04, text: "first step" },
          { kind: "UNDERLINE", pageNumber: 2, x: 0.42, y: 0.70, width: 0.22, height: 0.04, text: "final current = 1.0 A" },
        ],
      }],
    },
    questions: [{
      questionKey: "Q2",
      maxMarks: 10,
      finalMarks: 7.5,
      confidence: 0.93,
      rubricBreakdown: [],
    }],
    totalMarks: 7.5,
    maximumMarks: 10,
    sourcePageCount: 2,
  });
  const score = draft.find(row => row.type === "QUESTION_SCORE");
  assert.ok(score);
  assert.equal(score.anchor?.pageNumber, 2);
  assert.equal(score.approvalState, "POSITION_REVIEW_REQUIRED");
  assert.ok((score.anchor?.placementConfidence ?? 0) < 0.8);
});

test("fresh checked-copy draft uses NOTE as a locator without rendering duplicate note text", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: {
      questionDiagnostics: [{
        questionKey: "Q1",
        annotationHints: [
          { kind: "NOTE", pageNumber: 1, x: 0.30, y: 0.50, width: 0.20, height: 0.05, text: "sign error here" },
        ],
      }],
    },
    questions: [{
      questionKey: "Q1",
      maxMarks: 5,
      finalMarks: 3,
      confidence: 0.94,
      feedback: "Recheck the sign.",
      rubricBreakdown: [],
    }],
    totalMarks: 3,
    maximumMarks: 5,
    sourcePageCount: 1,
  });
  assert.equal(draft.filter(row => row.type === "TEXT_COMMENT").length, 0);
  const correction = draft.find(row => row.type === "ERROR_LABEL");
  assert.ok(correction);
  assert.equal(correction.anchor?.pageNumber, 1);
  assert.equal(correction.approvalState, "POSITION_REVIEW_REQUIRED");
  assert.ok((correction.anchor?.placementConfidence ?? 0) < 0.8);
});


test("fresh checked-copy draft routes low-confidence visual hints to teacher position review", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: {
      questionDiagnostics: [{
        questionKey: "Q3",
        annotationHints: [
          { kind: "TICK", pageNumber: 1, x: 0.20, y: 0.25, width: 0.18, height: 0.04, text: "visible but uncertain" },
        ],
      }],
    },
    questions: [{
      questionKey: "Q3",
      maxMarks: 4,
      finalMarks: 2,
      confidence: 0.61,
      rubricBreakdown: [],
    }],
    totalMarks: 2,
    maximumMarks: 4,
    sourcePageCount: 1,
  });
  const direct = draft.find(row => row.type === "TICK");
  assert.ok(direct);
  assert.equal(direct.approvalState, "POSITION_REVIEW_REQUIRED");
  assert.equal(direct.anchor?.placementConfidence, 0.68);
});

test("fresh checked-copy draft ignores provider hints outside the actual answer-sheet page count", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: {
      questionDiagnostics: [{
        questionKey: "Q4",
        annotationHints: [
          { kind: "UNDERLINE", pageNumber: 5, x: 0.25, y: 0.30, width: 0.20, height: 0.04, text: "impossible page" },
        ],
      }],
    },
    questions: [{
      questionKey: "Q4",
      maxMarks: 3,
      finalMarks: 2,
      confidence: 0.95,
      rubricBreakdown: [],
    }],
    totalMarks: 2,
    maximumMarks: 3,
    sourcePageCount: 2,
  });
  assert.equal(draft.filter(row => row.type === "UNDERLINE").length, 0);
  const score = draft.find(row => row.type === "QUESTION_SCORE");
  assert.ok(score);
  assert.equal(score.approvalState, "POSITION_REVIEW_REQUIRED");
  assert.equal(score.anchor, null);
});

test("auto-place never uses diagnostic hints beyond the source page count", () => {
  const placements = autoPlaceCheckedCopyAnnotations({
    diagnostics: {
      questionDiagnostics: [{
        questionKey: "Q5",
        annotationHints: [
          { kind: "NOTE", pageNumber: 4, x: 0.20, y: 0.30, width: 0.20, height: 0.05, text: "outside source" },
        ],
      }],
    },
    sourcePageCount: 2,
    annotations: [{
      id: "q5-score",
      questionKey: "Q5",
      type: "QUESTION_SCORE",
      sourceEvidence: null,
      approvalState: "POSITION_REVIEW_REQUIRED",
      anchor: null,
    }],
  });
  assert.equal(placements.length, 0);
});

test("high grading confidence does not approve misleading or overlapping red-pen positions", () => {
  const hints = [
    { kind: "TICK", pageNumber: 1, x: .10, y: .20, width: .18, height: .03, text: "x = 15/3" },
    { kind: "CROSS", pageNumber: 1, x: .10, y: .24, width: .12, height: .03, text: "x = 6" },
  ];
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: { questionDiagnostics: [{ questionKey: "Q1", annotationHints: hints }] },
    questions: [{ questionKey: "Q1", maxMarks: 5, finalMarks: 4, confidence: .95, feedback: "Final answer should be x = 5." }],
    totalMarks: 4, maximumMarks: 5, sourcePageCount: 1,
  });
  for (const kind of ["TICK", "CROSS"] as const) {
    const row = draft.find(a => a.type === kind)!;
    assert.equal(row.approvalState, "POSITION_REVIEW_REQUIRED");
    assert.ok(row.anchor);
    const anchor = row.anchor!;
    assert.ok((anchor.placementConfidence ?? 1) < .8);
    for (const hint of hints) {
      assert.ok(anchor.x >= hint.x + hint.width || anchor.x + anchor.width <= hint.x || anchor.y >= hint.y + hint.height || anchor.y + anchor.height <= hint.y);
    }
  }
  assert.equal(draft.find(a => a.type === "TOTAL_SCORE")?.marks, 4);
});

test("auto-placement does not propagate unapproved or out-of-page legacy anchors", () => {
  for (const [approvalState, pageNumber] of [
    ["AI_DRAFT", 1], ["POSITION_REVIEW_REQUIRED", 1], ["APPROVED", 3],
  ] as const) {
    const placements = autoPlaceCheckedCopyAnnotations({
      diagnostics: {}, sourcePageCount: 2,
      annotations: [
        { id: "seed", questionKey: "Q1", type: "QUESTION_SCORE", approvalState,
          anchor: { pageNumber, x: .4, y: .4, width: .1, height: .04 } },
        { id: "target", questionKey: "Q1", type: "RUBRIC_NOTE",
          approvalState: "POSITION_REVIEW_REQUIRED", anchor: null },
      ],
    });
    assert.equal(placements.length, 0, approvalState + ":" + pageNumber);
  }
});

test("fractional and excessive diagnostic page numbers cannot become valid page anchors", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: { questionDiagnostics: [{ questionKey: "Q1", annotationHints:
      [1.5, 1001].map(pageNumber => ({ kind: "UNDERLINE", pageNumber, x: .2, y: .3, width: .2, height: .04 })) }] },
    questions: [{ questionKey: "Q1", maxMarks: 2, finalMarks: 1 }],
    totalMarks: 1, maximumMarks: 2, sourcePageCount: 2,
  });
  assert.equal(draft.filter(row => row.type === "UNDERLINE").length, 0);
  assert.equal(draft.find(row => row.type === "QUESTION_SCORE")?.anchor, null);
});

test("unique exact evidence takes precedence over an earlier substring on another page", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: { questionDiagnostics: [{ questionKey: "Q1", annotationHints: [
      { kind: "NOTE", pageNumber: 1, x: .3, y: .3, width: .2, height: .04, text: "current = 2 A in the first branch" },
      { kind: "NOTE", pageNumber: 2, x: .3, y: .3, width: .2, height: .04, text: "current = 2 A" },
    ] }] },
    questions: [{ questionKey: "Q1", maxMarks: 2, finalMarks: 1, rubricBreakdown: [
      { criterion: "Current", maxMarks: 2, awardedMarks: 1, rationale: "", evidenceText: "current = 2 A" },
    ] }],
    totalMarks: 1, maximumMarks: 2, sourcePageCount: 2,
  });
  const note = draft.find(row => row.type === "RUBRIC_NOTE")!;
  assert.equal(note.anchor?.pageNumber, 2);
  assert.equal(note.approvalState, "POSITION_REVIEW_REQUIRED");
});

test("ambiguous repeated evidence stays provisional and does not override ordinal placement", () => {
  const draft = buildAIExaminerCheckedCopyDraft({
    diagnostics: { questionDiagnostics: [{ questionKey: "Q1", annotationHints: [
      { kind: "NOTE", pageNumber: 1, x: .3, y: .3, width: .2, height: .04, text: "different answer region" },
      { kind: "NOTE", pageNumber: 2, x: .3, y: .3, width: .2, height: .04, text: "current = 2 A" },
      { kind: "NOTE", pageNumber: 3, x: .3, y: .3, width: .2, height: .04, text: "current = 2 A" },
    ] }] },
    questions: [{ questionKey: "Q1", maxMarks: 2, finalMarks: 1, rubricBreakdown: [
      { criterion: "Current", maxMarks: 2, awardedMarks: 1, rationale: "", evidenceText: "current = 2 A" },
    ] }],
    totalMarks: 1, maximumMarks: 2, sourcePageCount: 3,
  });
  const note = draft.find(row => row.type === "RUBRIC_NOTE")!;
  assert.equal(note.anchor?.pageNumber, 1);
  assert.equal(note.approvalState, "POSITION_REVIEW_REQUIRED");
  assert.ok((note.anchor?.placementConfidence ?? 0) < .8);
});

test("crowded annotation placement searches nearby slots without overlap or rotation", () => {
  const hints = [{ kind: "NOTE", pageNumber: 1, x: .4, y: .45, width: .2, height: .04, text: "localized answer evidence" }];
  const placements = autoPlaceCheckedCopyAnnotations({
    diagnostics: { questionDiagnostics: [{ questionKey: "Q1", annotationHints: hints }] },
    sourcePageCount: 1,
    annotations: Array.from({ length: 12 }, (_, index) => ({
      id: String(index), questionKey: "Q1", type: "RUBRIC_NOTE" as const,
      sourceEvidence: "localized answer evidence", approvalState: "POSITION_REVIEW_REQUIRED" as const, anchor: null,
    })),
  });
  assert.ok(placements.length >= 8);
  const occupied = [...hints.map(h => ({ ...h })), ...placements.map(p => p.anchor)];
  for (const { anchor } of placements) {
    assert.equal(anchor.rotation, 0);
    assert.ok(anchor.x >= 0 && anchor.y >= 0 && anchor.x + anchor.width <= 1 && anchor.y + anchor.height <= 1);
    assert.ok((anchor.placementConfidence ?? 1) < .8);
    for (const other of occupied) {
      if (other === anchor || other.pageNumber !== anchor.pageNumber) continue;
      assert.ok(anchor.x >= other.x + other.width || anchor.x + anchor.width <= other.x ||
        anchor.y >= other.y + other.height || anchor.y + anchor.height <= other.y);
    }
  }
});

test("fully occupied page leaves a rubric annotation unresolved instead of forcing overlap", () => {
  const placements = autoPlaceCheckedCopyAnnotations({
    diagnostics: { questionDiagnostics: [{ questionKey: "Q1", annotationHints: [
      { kind: "NOTE", pageNumber: 1, x: .4, y: .45, width: .2, height: .04 },
    ] }] }, sourcePageCount: 1,
    annotations: [
      { id: "occupied", questionKey: null, type: "RECTANGLE", approvalState: "APPROVED",
        anchor: { pageNumber: 1, x: 0, y: 0, width: 1, height: 1 } },
      { id: "target", questionKey: "Q1", type: "RUBRIC_NOTE", approvalState: "POSITION_REVIEW_REQUIRED", anchor: null },
    ],
  });
  assert.equal(placements.length, 0);
});

test("measured correction moves from distant provisional position to free space immediately below the wrong step", () => {
  const wrong = { pageNumber:1, x:.10, y:.30, width:.10, height:.012, text:"x = 6" };
  const nextLine = { pageNumber:1, x:.10, y:.44, width:.30, height:.012, text:"Next question" };
  const blocker = {pageNumber:1,x:.22,y:.28,width:.56,height:.08};
  const old = {pageNumber:1,x:.26,y:.49,width:.18,height:.04};
  const placements=measuredCheckedCopyPlacements({
    lines:[wrong,nextLine],sourcePageCount:1,
    annotations:[
      {id:"cross",questionKey:"Q1",type:"CROSS",authorType:"TEACHER",approvalState:"APPROVED",sourceEvidence:"x = 6",anchor:{pageNumber:1,x:.204,y:.295,width:.014,height:.024}},
      {id:"score-block",questionKey:"Q1",type:"QUESTION_SCORE",authorType:"TEACHER",approvalState:"APPROVED",anchor:blocker},
      {id:"comment",questionKey:"Q1",type:"ERROR_LABEL",authorType:"AI",approvalState:"POSITION_REVIEW_REQUIRED",sourceEvidence:null,anchor:old},
    ],
  });
  assert.equal(placements.length,1);
  assert.equal(placements[0]!.id,"comment");
  const a=placements[0]!.anchor;
  assert.equal(a.evidenceText,"x = 6");
  assert.equal(a.placementConfidence,.92);
  assert.equal(a.pageNumber,1);
  assert.ok(a.y>=wrong.y+wrong.height+.012);
  assert.ok(a.y+a.height<=nextLine.y-.008);
  assert.ok(a.x<=wrong.x+.02);
  assert.ok(a.y>=blocker.y+blocker.height+.008);
  assert.equal(old.y,.49,"original proposal remains unchanged until persisted");
});

test("measured correction stays unresolved when the wrong step is ambiguous", () => {
  const lines=[
    {pageNumber:1,x:.1,y:.3,width:.1,height:.02,text:"x = 6"},
    {pageNumber:1,x:.1,y:.5,width:.1,height:.02,text:"x = 7"},
  ];
  const placements=measuredCheckedCopyPlacements({lines,sourcePageCount:1,annotations:[
    ...lines.map((line,index)=>({id:"cross"+index,questionKey:"Q1",type:"CROSS" as const,authorType:"TEACHER" as const,approvalState:"APPROVED" as const,sourceEvidence:line.text,anchor:null})),
    {id:"comment",questionKey:"Q1",type:"ERROR_LABEL",authorType:"AI",approvalState:"POSITION_REVIEW_REQUIRED",sourceEvidence:null,anchor:null},
  ]});
  assert.equal(placements.length,0);
});

test("measured single-line rubric marks remain adjacent on closely spaced answer steps", () => {
  const lines=[
    {pageNumber:1,x:.1,y:.30,width:.1,height:.014,text:"3x = 15"},
    {pageNumber:1,x:.1,y:.334,width:.1,height:.014,text:"x = 15/3"},
  ];
  const placements=measuredCheckedCopyPlacements({lines,sourcePageCount:1,annotations:[
    ...lines.map((line,index)=>({id:"tick"+index,questionKey:"Q1",type:"TICK" as const,authorType:"TEACHER" as const,approvalState:"APPROVED" as const,sourceEvidence:line.text,anchor:{pageNumber:1,x:.212,y:line.y-.005,width:.024,height:.024}})),
    ...lines.map((line,index)=>({id:"rubric"+index,questionKey:"Q1",type:"RUBRIC_NOTE" as const,authorType:"AI" as const,approvalState:"POSITION_REVIEW_REQUIRED" as const,sourceEvidence:line.text,anchor:null})),
  ]});
  assert.equal(placements.length,2);
  const [a,b]=placements.map(p=>p.anchor);
  assert.ok(a&&b);
  assert.ok(Math.abs(a.x-b.x)<.001);
  assert.ok(a.x>=.244&&a.x<.28);
  assert.ok(a.y+a.height+.008<=b.y);
});

test("text-only edits cannot clear a placement exception or opt in to page approval",()=>{
 const existing={current:"POSITION_REVIEW_REQUIRED" as const,hasAnchor:true,anchorProvided:false};
 assert.equal(checkedCopyPatchApprovalState(existing),"POSITION_REVIEW_REQUIRED");
 assert.equal(checkedCopyPatchApprovalState({...existing,requested:"AI_DRAFT"}),"POSITION_REVIEW_REQUIRED");
 assert.equal(checkedCopyPatchApprovalState({...existing,anchorProvided:true}),"AI_DRAFT");
 assert.equal(checkedCopyPatchApprovalState({...existing,requested:"APPROVED"}),"POSITION_REVIEW_REQUIRED");
 assert.equal(checkedCopyPatchApprovalState({...existing,requested:"APPROVED",sourceMatched:true}),"APPROVED");
 assert.equal(checkedCopyPatchApprovalState({...existing,requested:"APPROVED",anchorProvided:true}),"AI_DRAFT");
 assert.equal(checkedCopyPatchApprovalState({...existing,current:"APPROVED",anchorProvided:true}),"AI_DRAFT");
 assert.equal(checkedCopyPatchApprovalState({...existing,current:"AI_DRAFT",requested:"APPROVED"}),"APPROVED");
 assert.equal(checkedCopyPatchApprovalState({...existing,hasAnchor:false,requested:"APPROVED"}),"POSITION_REVIEW_REQUIRED");
 assert.equal(checkedCopyPatchApprovalState({...existing,hasAnchor:false,requested:"REJECTED"}),"REJECTED");
 assert.equal(checkedCopyPatchApprovalState({...existing,current:"AI_DRAFT"}),"AI_DRAFT");
});
