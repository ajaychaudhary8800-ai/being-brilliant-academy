import assert from "node:assert/strict";
import test from "node:test";
import {parseMeasuredPdfLines,parseOcrTsv,uniqueMeasuredLine,type MeasuredLine} from "./ai-examiner-measured-pdf.js";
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

test("OCR uses minimum token confidence and rejects uncertain math",()=>{
 const header="level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
 const page="1\t1\t0\t0\t0\t0\t0\t0\t1000\t2000\t-1\t";
 const word=(n:number,x:number,conf:number,t:string)=>[5,1,1,1,1,n,x,200,30,40,conf,t].join("\t");
 const low=parseOcrTsv([header,page,word(1,100,99,"x"),word(2,140,94,"="),word(3,180,99,"6")].join("\n"),2);
 assert.equal(low.length,1);
 assert.equal(low[0]!.ocrConfidence,.94);
 assert.equal(uniqueMeasuredLine(low,"x=6"),null);
 const high=parseOcrTsv([header,page,word(1,100,99,"x"),word(2,140,95,"="),word(3,180,99,"6")].join("\n"),2);
 assert.equal(uniqueMeasuredLine(high,"x=6")?.pageNumber,2);
 assert.equal(uniqueMeasuredLine([...high,...low],"x=6"),null);
});
test("OCR malformed page geometry fails closed",()=>{
 assert.deepEqual(parseOcrTsv("header\n5\t1\t1\t1\t1\t1\t100\t200\t30\t40\t99\tx=6",1),[]);
});

test("correction follows unique wrong step and rubric shares its matched answer row",()=>{
 const lines:MeasuredLine[]=[{pageNumber:1,x:.1,y:.3,width:.15,height:.025,text:"x=6"},{pageNumber:1,x:.1,y:.2,width:.15,height:.025,text:"3x=15"}];
 const common={questionKey:"Q1",authorType:"AI",approvalState:"POSITION_REVIEW_REQUIRED"} as const;
 const placements=measuredCheckedCopyPlacements({lines,sourcePageCount:1,annotations:[
 {...common,id:"cross",type:"CROSS",sourceEvidence:"x=6"},
 {...common,id:"rubric",type:"RUBRIC_NOTE",sourceEvidence:"3x=15"},
 {...common,id:"correction",type:"ERROR_LABEL"}
 ]});
 assert.equal(placements.length,3);
 for(const [id,y] of [["cross",.3125],["rubric",.2125],["correction",.3125]] as const){
  const a=placements.find(p=>p.id===id)!.anchor;
  assert.ok(Math.abs(a.y+a.height/2-y)<1e-8);
 }
});
test("ambiguous incorrect steps do not locate a correction comment",()=>{
 const common={questionKey:"Q1",authorType:"AI",approvalState:"POSITION_REVIEW_REQUIRED"} as const;
 const placements=measuredCheckedCopyPlacements({lines,sourcePageCount:2,annotations:[
 {...common,id:"a",type:"CROSS",sourceEvidence:"x=6"},
 {...common,id:"b",type:"CROSS",sourceEvidence:"x=5"},
 {...common,id:"comment",type:"ERROR_LABEL"}
 ]});
 assert.ok(!placements.some(p=>p.id==="comment"));
});
