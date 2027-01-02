import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type MeasuredLine = { pageNumber:number; x:number; y:number; width:number; height:number; text:string; ocrConfidence?:number };
const run=promisify(execFile);
function decode(s:string) {
 return s.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g,m=>{
 const n=m.slice(1,-1);
 if(n.startsWith("#")){const code=n[1]==="x"?parseInt(n.slice(2),16):Number(n.slice(1));return code>0&&code<=0x10ffff?String.fromCodePoint(code):"";}
 return ({amp:"&",lt:"<",gt:">",quot:'"',apos:"'"} as Record<string,string>)[n]??m;
 });
}
function attr(s:string,k:string){return Number(s.match(new RegExp('\\b'+k+'="([^"]+)"'))?.[1]);}
export function parseMeasuredPdfLines(xml:string):MeasuredLine[]{
 const result:MeasuredLine[]=[];
 let pageNumber=0;
 for(const page of xml.matchAll(/<page\b([^>]*)>([\s\S]*?)<\/page>/g)){
  pageNumber++;
  const pw=attr(page[1]!,"width"),ph=attr(page[1]!,"height");
  if(!(pw>0&&ph>0))continue;
  for(const line of page[2]!.matchAll(/<line\b([^>]*)>([\s\S]*?)<\/line>/g)){
   const text=[...line[2]!.matchAll(/<word\b[^>]*>([\s\S]*?)<\/word>/g)].map(w=>decode(w[1]!)).join(" ");
   const x=attr(line[1]!,"xMin")/pw,y=attr(line[1]!,"yMin")/ph;
   const width=attr(line[1]!,"xMax")/pw-x,height=attr(line[1]!,"yMax")/ph-y;
   if(text&&[x,y,width,height].every(Number.isFinite)&&x>=0&&y>=0&&width>0&&height>0&&x+width<=1&&y+height<=1)
    result.push({pageNumber,x,y,width,height,text});
  }
 }
 return result;
}
// OCR is a proposal only. Retain low-confidence geometry for collision checks,
// but never use uncertain tokens as evidence for positioning.
export function parseOcrTsv(tsv:string,pageNumber:number):MeasuredLine[]{
 const rows=tsv.split(/\r?\n/).slice(1);
 let pw=0,ph=0;
 const groups=new Map<string,{x:number;y:number;r:number;b:number;words:string[];confidence:number}>();
 for(const row of rows){
  const c=row.split("\t");
  const level=Number(c[0]),x=Number(c[6]),y=Number(c[7]),w=Number(c[8]),h=Number(c[9]),confidence=Number(c[10]);
  if(![x,y,w,h].every(Number.isFinite)||x<0||y<0||w<=0||h<=0)continue;
  if(level===1){pw=w;ph=h;continue;}
  const word=c.slice(11).join("\t").trim();
  if(level!==5||!word||!Number.isFinite(confidence)||confidence<0||confidence>100)continue;
  const key=c.slice(1,5).join(":");
  const g=groups.get(key)??{x,y,r:x+w,b:y+h,words:[],confidence:100};
  g.x=Math.min(g.x,x);g.y=Math.min(g.y,y);g.r=Math.max(g.r,x+w);g.b=Math.max(g.b,y+h);
  g.words.push(word);g.confidence=Math.min(g.confidence,confidence);groups.set(key,g);
 }
 if(!(pw>0&&ph>0))return [];
 return [...groups.values()].filter(g=>g.r<=pw&&g.b<=ph).map(g=>({pageNumber,x:g.x/pw,y:g.y/ph,width:(g.r-g.x)/pw,height:(g.b-g.y)/ph,text:g.words.join(" "),ocrConfidence:g.confidence/100}));
}
let ocrBusy=false;
async function measureScannedPdf(file:string,dir:string):Promise<MeasuredLine[]>{
 if(ocrBusy)return [];
 ocrBusy=true;
 try{
  const {stdout}=await run("pdfinfo",[file],{timeout:5000,maxBuffer:128*1024});
  const pages=Number(stdout.match(/^Pages:\s+(\d+)/m)?.[1]);
  // Never silently claim complete OCR on an oversized document.
  if(!Number.isInteger(pages)||pages<1||pages>4)return [];
  const lines:MeasuredLine[]=[];
  const deadline=Date.now()+30000;
  for(let page=1;page<=pages;page++){
   const prefix=path.join(dir,"ocr-"+page);
   const remaining=()=>Math.max(1,Math.min(10000,deadline-Date.now()));
   if(Date.now()>=deadline)return [];
   await run("pdftoppm",["-f",String(page),"-l",String(page),"-scale-to","1800","-png","-singlefile",file,prefix],{timeout:remaining(),maxBuffer:128*1024});
   if(Date.now()>=deadline)return [];
   const result=await run("tesseract",[prefix+".png","stdout","-l","eng","--psm","6","tsv"],{timeout:remaining(),maxBuffer:2*1024*1024,env:{...process.env,OMP_THREAD_LIMIT:"1"}});
   lines.push(...parseOcrTsv(result.stdout,page));
  }
  return lines;
 }catch{return [];}finally{ocrBusy=false;}
}
export async function measurePdfLines(source:{mimeType:string;bytes:Buffer}):Promise<MeasuredLine[]>{
 if(source.mimeType!=="application/pdf"||source.bytes.length>14*1024*1024)return [];
 const dir=await mkdtemp(path.join(os.tmpdir(),"checked-copy-measure-"));
 try{
  const file=path.join(dir,"source.pdf");await writeFile(file,source.bytes);
  const {stdout}=await run("pdftotext",["-f","1","-l","60","-bbox-layout",file,"-"],{timeout:15000,maxBuffer:8*1024*1024});
  const digital=parseMeasuredPdfLines(stdout);
  return digital.length?digital:await measureScannedPdf(file,dir);
 }catch{return [];}finally{await rm(dir,{recursive:true,force:true}).catch(()=>undefined);}
}
export function normalizedMeasuredText(text:string){return text.normalize("NFC").replace(/[−–]/g,"-").replace(/\s+/g,"").toLowerCase();}
export function uniqueMeasuredLine(lines:MeasuredLine[],evidence:string|null|undefined){
 const key=normalizedMeasuredText(evidence??"");
 if(key.length<3)return null;
 const matches=lines.filter(l=>normalizedMeasuredText(l.text)===key);
 if(matches.length!==1)return null;
 const match=matches[0]!;
 return match.ocrConfidence===undefined||match.ocrConfidence>=0.95?match:null;
}
