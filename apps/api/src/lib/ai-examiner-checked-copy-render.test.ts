import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkedCopyDisplayText, renderAIExaminerCheckedCopy, type CheckedCopyInput } from "./ai-examiner-checked-copy.js";

function twoPageFixture() {
  const content="0 0 0 rg 40 300 80 12 re f";
  const objects=[
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents 5 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Contents 5 0 R >>",
    "<< /Length "+content.length+" >>\nstream\n"+content+"\nendstream"
  ];
  let pdf="%PDF-1.4\n"; const offsets=[0];
  objects.forEach((body,i)=>{offsets.push(pdf.length);pdf+=(i+1)+" 0 obj\n"+body+"\nendobj\n";});
  const xref=pdf.length;
  pdf+="xref\n0 6\n0000000000 65535 f \n"+offsets.slice(1).map(n=>String(n).padStart(10,"0")+" 00000 n \n").join("")+"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n";
  return Buffer.from(pdf,"ascii");
}

function hasTools(){try{execFileSync("magick",["-version"],{stdio:"ignore"});execFileSync("pdftoppm",["-v"],{stdio:"ignore"});execFileSync("rsvg-convert",["--version"],{stdio:"ignore"});return true;}catch{return false;}}
const toolsAvailable=hasTools();
if(process.env.REQUIRE_CHECKED_COPY_RENDER_TESTS === "1") assert.ok(toolsAvailable, "Mandatory PDF rendering dependencies unavailable");
const base:CheckedCopyInput={
 source:{fileName:"synthetic.pdf",mimeType:"application/pdf",bytes:twoPageFixture()},
 studentName:"Synthetic",examinationName:"Geometry",questions:[],totalMarks:4,maximumMarks:5,evaluationRevision:1,
 annotations:[
  {type:"TICK",approvalState:"APPROVED",anchor:{pageNumber:1,x:.5,y:.2,width:.05,height:.05}},
  {type:"CROSS",approvalState:"APPROVED",anchor:{pageNumber:2,x:.7,y:.4,width:.05,height:.05}},
  {type:"TICK",approvalState:"POSITION_REVIEW_REQUIRED",anchor:{pageNumber:2,x:.2,y:.5,width:.05,height:.05,placementConfidence:.92,evidenceText:"Measured answer line"}},
 ]
};

test("actual rendered PDF red pixels stay on the approved page and within tick/cross boxes",{skip:!toolsAvailable},async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),"checked-copy-geometry-"));
 try{
  const result=await renderAIExaminerCheckedCopy(base);
  assert.equal(result.pageCount,2);
  assert.equal(result.exactHintCount,2);
  const output=path.join(dir,"checked.pdf");writeFileSync(output,result.pdf);
  const prefix=path.join(dir,"page");execFileSync("pdftoppm",["-r","180","-png",output,prefix]);
  for(const [page,box] of [[1,[.5,.2,.05,.05]],[2,[.7,.4,.05,.05]]] as const){
   const png=prefix+"-"+page+".png";
   const pixels=execFileSync("magick",[png,"-colorspace","sRGB","-depth","8","rgb:-"],{maxBuffer:5_000_000});
   const w=1000,h=1000;
   assert.equal(pixels.length,w*h*3);
   let count=0, maxRedDelta=0, darkest=255;
   let strongest=[0,0,0,0,0];
   for(let i=0;i<pixels.length;i+=3){
    const red=pixels[i]!,green=pixels[i+1]!,blue=pixels[i+2]!;
    const delta=Math.min(red-green,red-blue);
    if(delta>maxRedDelta){maxRedDelta=delta;strongest=[red,green,blue,(i/3)%w,Math.floor(i/3/w)];}
    darkest=Math.min(darkest,red,green,blue);
    if(red>120&&red-green>65&&red-blue>65){
     const x=(i/3)%w,y=Math.floor(i/3/w);count++;
     assert.ok(x>=box[0]*w-2&&x<=(box[0]+box[2])*w+2&&y>=box[1]*h-2&&y<=(box[1]+box[3])*h+2,"red pixel outside approved box: "+page+":"+x+","+y);
    }
   }
   assert.ok(count>10,"missing red symbol on page "+page+"; strongest RGB/xy="+strongest.join(",")+"; maxRedDelta="+maxRedDelta+"; darkest="+darkest+"; redCount="+count);
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("approved annotation on nonexistent page fails instead of silently omitting marks",{skip:!toolsAvailable},async()=>{
 await assert.rejects(renderAIExaminerCheckedCopy({...base,annotations:[{type:"CROSS",approvalState:"APPROVED",anchor:{pageNumber:3,x:.2,y:.2,width:.05,height:.05}}]}),/invalid page or bounds/);
});

test("draft PDF displays positioned proposals and comments; approved PDF excludes all unapproved content",{skip:!toolsAvailable},async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),"checked-copy-draft-"));
 const annotations:NonNullable<CheckedCopyInput["annotations"]>=[
  ...base.annotations!,
  {type:"TEXT_COMMENT",content:"Correct this step",approvalState:"AI_DRAFT",anchor:{pageNumber:1,x:.30,y:.40,width:.32,height:.08}},
  {type:"RUBRIC_NOTE",content:"Correct division: x = 15/3: +1/1 — correct step",marks:1,approvalState:"AI_DRAFT",anchor:{pageNumber:1,x:.30,y:.55,width:.09,height:.024}},
  {type:"CROSS",approvalState:"REJECTED",anchor:{pageNumber:1,x:.75,y:.70,width:.05,height:.05}},
  {type:"TEXT_COMMENT",content:"Unplaced",approvalState:"POSITION_REVIEW_REQUIRED",anchor:null},
  {type:"CROSS",approvalState:"POSITION_REVIEW_REQUIRED",anchor:{pageNumber:1,x:.75,y:.50,width:.05,height:.05,placementConfidence:.68,evidenceText:"Provider guessed location"}},
  {type:"TICK",approvalState:"POSITION_REVIEW_REQUIRED",anchor:{pageNumber:2,x:.75,y:.15,width:.05,height:.05,placementConfidence:.92,evidenceText:""}},
  {type:"TICK",approvalState:"AI_DRAFT",anchor:null},
 ];
 const original=JSON.stringify(annotations);
 const approvedBoxes=[[[.5,.2,.05,.05]],[[.7,.4,.05,.05]]];
 const draftBoxes=[[[.5,.2,.05,.05],[.30,.40,.32,.08],[.30,.55,.09,.024]],[[.7,.4,.05,.05],[.2,.5,.05,.05]]];
 try{
  for(const [label,boxes,expectedCount] of [["Draft Preview",draftBoxes,5],["Approved",approvedBoxes,2]] as const){
   const result=await renderAIExaminerCheckedCopy({...base,annotations,renderLabel:label});
   assert.equal(result.pageCount,2);
   assert.equal(result.exactHintCount,expectedCount);
   assert.equal(result.placement,label==="Draft Preview"?"MIXED":"EXACT");
   assert.equal(JSON.stringify(annotations),original,"render must not change approval states or anchors");
   const output=path.join(dir,label+".pdf"),prefix=path.join(dir,label);
   writeFileSync(output,result.pdf);
   execFileSync("pdftoppm",["-r","180","-png",output,prefix]);
   for(const [index,pageBoxes] of boxes.entries()){
    const pixels=execFileSync("magick",[prefix+"-"+(index+1)+".png","-colorspace","sRGB","-depth","8","rgb:-"],{maxBuffer:5_000_000});
    const w=1000,h=1000;
    assert.equal(pixels.length,w*h*3);
    const counts=pageBoxes.map(()=>0);
    for(let i=0;i<pixels.length;i+=3){
     const red=pixels[i]!,green=pixels[i+1]!,blue=pixels[i+2]!;
     if(red<=120||red-green<=65||red-blue<=65)continue;
     const x=(i/3)%w,y=Math.floor(i/3/w);
     const boxIndex=pageBoxes.findIndex(box=>x>=box[0]!*w-2&&x<=(box[0]!+box[2]!)*w+2&&y>=box[1]!*h-2&&y<=(box[1]!+box[3]!)*h+2);
     assert.ok(boxIndex>=0,label+" unexpected red pixel on page "+(index+1)+": "+x+","+y);
     counts[boxIndex]!++;
    }
    counts.forEach((count,boxIndex)=>assert.ok(count>10,label+" missing annotation "+boxIndex+" on page "+(index+1)));
   }
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test("draft preview validates positioned proposals while final render ignores them",{skip:!toolsAvailable},async()=>{
 const annotations:NonNullable<CheckedCopyInput["annotations"]>=[
  {type:"CROSS",approvalState:"POSITION_REVIEW_REQUIRED",anchor:{pageNumber:3,x:.2,y:.2,width:.05,height:.05,placementConfidence:.92,evidenceText:"Measured answer line"}},
 ];
 await assert.rejects(renderAIExaminerCheckedCopy({...base,annotations,renderLabel:"Draft Preview"}),/invalid page or bounds/);
 const approved=await renderAIExaminerCheckedCopy({...base,annotations,renderLabel:"Approved"});
 assert.equal(approved.exactHintCount,0);
});

test("rubric marks never use an equation fraction from the criterion or rationale",()=>{
 const label=(content:string,marks?:number)=>checkedCopyDisplayText({type:"RUBRIC_NOTE",content,marks,approvalState:"AI_DRAFT"});
 assert.equal(label("Correct division: x = 15/3: +1/1 — correct step",1),"✓ 1/1");
 assert.equal(label("Incorrect result: x = 15/3: +0/1 — 6 instead of 5",0),"✕ 0/1");
 assert.equal(label("Partial: +0.5/1 — x = 15/3",.5),"0.5/1");
 assert.equal(label("1/2",1),"1/2");
 assert.equal(label("2/2",2),"✓ 2/2");
 assert.equal(label("Evidence: x = 15/3"),"Evidence: x = 15/3");
 assert.equal(label("Wrong grade: +3/1",3),"Wrong grade: +3/1");
 assert.equal(label("Conflicting grade: +1/1",0),"Conflicting grade: +1/1");
});
