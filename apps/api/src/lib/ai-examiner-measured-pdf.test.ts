import assert from "node:assert/strict";
import test from "node:test";
import {parseMeasuredPdfLines,uniqueMeasuredLine,type MeasuredLine} from "./ai-examiner-measured-pdf.js";
import {measuredCheckedCopyPlacements} from "./ai-examiner-checked-copy-state.js";
const lines:MeasuredLine[]=[
 {pageNumber:1,x:.12,y:.22,width:.24,height:.025,text:"2x = 10"},
 {pageNumber:2,x:.12,y:.40,width:.18,height:.025,text:"x = 6"},
 {pageNumber:2,x:.12,y:.50,width:.18,height:.025,text:"x = 5"}
];
test("measured PDF line coordinates retain page identity and decode entities",()=>{
 const xml='<page width="400" height="800"><line xMin="40" yMin="80" xMax="120" yMax="100"><word>x</word><word>&lt;</word><word>6</word></line></page><page width="200" height="400"><line xMin="20" yMin="40" xMax="60" yMax="50"><word>x=5</word></line></page>';
 const parsed=parseMeasuredPdfLines(xml);
 assert.equal(parsed.length,2);
 assert.equal(parsed[0]!.text,"x < 6");
 assert.equal(parsed[1]!.pageNumber,2);
 assert.ok(Math.abs(parsed[1]!.x-.1)<1e-9);
});
test("mathematical evidence must match uniquely, never substitute a different answer",()=>{
 assert.equal(uniqueMeasuredLine(lines,"x=6")?.text,"x = 6");
 assert.equal(uniqueMeasuredLine(lines,"x=7"),null);
 assert.equal(uniqueMeasuredLine([...lines,{...lines[1]!,pageNumber:1}],"x=6"),null);
});
test("relocate an unapproved incorrect-answer cross to the measured page without moving teacher annotations",()=>{
 const old={pageNumber:1,x:.7,y:.8,width:.024,height:.024};
 const placements=measuredCheckedCopyPlacements({lines,sourcePageCount:2,annotations:[
 {id:"cross",type:"CROSS",questionKey:"1",sourceEvidence:"x=6",authorType:"AI",approvalState:"POSITION_REVIEW_REQUIRED",anchor:old},
 {id:"approved",type:"TICK",questionKey:"1",sourceEvidence:"2x=10",authorType:"AI",approvalState:"APPROVED",anchor:old},
 {id:"teacher",type:"TICK",questionKey:"1",sourceEvidence:"x=5",authorType:"TEACHER",approvalState:"POSITION_REVIEW_REQUIRED",anchor:old},
 {id:"rejected",type:"TICK",questionKey:"1",sourceEvidence:"x=5",authorType:"AI",approvalState:"REJECTED"},
 {id:"unknown",type:"TICK",questionKey:"1",sourceEvidence:"x=7",authorType:"AI",approvalState:"POSITION_REVIEW_REQUIRED"}
 ]});
 assert.deepEqual(placements.map(p=>p.id),["cross"]);
 assert.equal(placements[0]!.anchor.pageNumber,2);
 assert.ok(placements[0]!.anchor.x>.30);
 assert.ok(Math.abs(placements[0]!.anchor.y-.4005)<1e-8);
});
test("a blocked left and right measured placement must not be forced into text",()=>{
 const line={pageNumber:1,x:.005,y:.4,width:.99,height:.025,text:"x=6"};
 assert.deepEqual(measuredCheckedCopyPlacements({lines:[line],sourcePageCount:1,annotations:[
 {id:"cross",type:"CROSS",questionKey:"1",sourceEvidence:"x=6",authorType:"AI",approvalState:"POSITION_REVIEW_REQUIRED"}
 ]}),[]);
});
