import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type MeasuredLine = { pageNumber:number; x:number; y:number; width:number; height:number; text:string };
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
export async function measurePdfLines(source:{mimeType:string;bytes:Buffer}):Promise<MeasuredLine[]>{
 if(source.mimeType!=="application/pdf"||source.bytes.length>14*1024*1024)return [];
 const dir=await mkdtemp(path.join(os.tmpdir(),"checked-copy-measure-"));
 try{
  const file=path.join(dir,"source.pdf");await writeFile(file,source.bytes);
  const {stdout}=await run("pdftotext",["-f","1","-l","60","-bbox-layout",file,"-"],{timeout:15000,maxBuffer:8*1024*1024});
  return parseMeasuredPdfLines(stdout);
 }catch{return [];}finally{await rm(dir,{recursive:true,force:true}).catch(()=>undefined);}
}
export function normalizedMeasuredText(text:string){return text.normalize("NFC").replace(/[−–]/g,"-").replace(/\s+/g,"").toLowerCase();}
export function uniqueMeasuredLine(lines:MeasuredLine[],evidence:string|null|undefined){
 const key=normalizedMeasuredText(evidence??"");
 if(key.length<3)return null;
 const matches=lines.filter(l=>normalizedMeasuredText(l.text)===key);
 return matches.length===1?matches[0]!:null;
}
