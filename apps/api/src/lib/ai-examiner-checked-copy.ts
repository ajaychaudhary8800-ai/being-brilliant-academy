import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const RED = "#d11a2a";
const DPI = 180;
const MAX_PAGES = 60;
const MAX_SOURCE_BYTES = 14 * 1024 * 1024;

export type CheckedCopyHint = {
  kind: "TICK" | "CROSS" | "UNDERLINE" | "HIGHLIGHT" | "NOTE";
  pageNumber: number;
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string | null;
};

export type CheckedCopyAnchor = {
  pageNumber: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number | null;
  placementConfidence?: number | null;
  evidenceText?: string | null;
};

export type CheckedCopyPersistedAnnotation = {
  type: "TICK"|"CROSS"|"UNDERLINE"|"CIRCLE"|"RECTANGLE"|"HIGHLIGHT"|"ARROW"|"FREEHAND"|
    "TEXT_COMMENT"|"QUESTION_MARK"|"STEP_MARK"|"QUESTION_SCORE"|"PAGE_SCORE"|"TOTAL_SCORE"|"RUBRIC_NOTE"|"ERROR_LABEL";
  content?: string | null;
  questionKey?: string | null;
  marks?: number | null;
  approvalState: "AI_DRAFT"|"POSITION_REVIEW_REQUIRED"|"APPROVED"|"REJECTED";
  vectorData?: unknown;
  anchor?: CheckedCopyAnchor | null;
};

export type CheckedCopyQuestion = {
  questionKey: string;
  maxMarks: number;
  finalMarks: number;
  teacherComment?: string | null;
  feedback?: string | null;
};

export type CheckedCopyInput = {
  source: { fileName: string; mimeType: string; bytes: Buffer };
  studentName: string;
  examinationName: string;
  questions: CheckedCopyQuestion[];
  diagnostics?: unknown;
  annotations?: CheckedCopyPersistedAnnotation[];
  totalMarks: number;
  maximumMarks: number;
  reviewerName?: string | null;
  evaluationRevision: number;
  checkedCopyRevision?: number;
  renderLabel?: "Approved" | "Draft Preview";
};

export type CheckedCopyRenderResult = {
  pdf: Buffer;
  placement: "EXACT" | "MIXED" | "APPROXIMATE";
  pageCount: number;
  exactHintCount: number;
};

type PageRaster = { sourcePath: string; width: number; height: number };

function clamp(value: number, minimum = 0, maximum = 1) {
  return Math.min(maximum, Math.max(minimum, value));
}

function xml(value: string) {
  return value.replace(/[<>&"']/g, character => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;",
  })[character]!);
}

function compact(value: string | null | undefined, maximum = 120) {
  if (!value) return "";
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maximum ? normalized : normalized.slice(0, maximum - 1).trimEnd() + "…";
}

export function checkedCopyDisplayText(annotation: CheckedCopyPersistedAnnotation) {
  const raw = annotation.content || "";
  // Rubric notes are stored as "criterion: +awarded/max — rationale".
  // A mathematical fraction inside the criterion is not a grading fraction.
  const score = annotation.type === "RUBRIC_NOTE"
    ? (raw.match(/:\s*\+(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)(?=\s*(?:—|$))/) ?? raw.match(/^\s*\+?(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*$/))
    : raw.match(/([+-]?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
  if (annotation.type === "ERROR_LABEL") return "Recheck";
  if (annotation.type === "QUESTION_SCORE" && score) return `${score[1]!.replace(/^\+/, "")}/${score[2]}`;
  if (annotation.type === "PAGE_SCORE" && score) return `${score[1]!.replace(/^\+/, "")}/${score[2]}`;
  if (annotation.type === "TOTAL_SCORE" && score) return `Total ${score[1]!.replace(/^\+/, "")}/${score[2]}`;
  if (annotation.type !== "RUBRIC_NOTE" || !score) return raw;
  const awarded = Number(score[1]), maximum = Number(score[2]);
  if (!Number.isFinite(awarded) || !Number.isFinite(maximum) || maximum <= 0 || awarded < 0 || awarded > maximum ||
      (annotation.marks != null && Math.abs(annotation.marks - awarded) > 1e-8)) return raw;
  const label = `${score[1]}/${score[2]}`;
  return awarded === 0 ? `✕ ${label}` : awarded === maximum ? `✓ ${label}` : label;
}

function wrap(value: string, maxCharacters: number, maxLines: number) {
  const words = value.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const proposed = current ? current + " " + word : word;
    if (proposed.length <= maxCharacters) current = proposed;
    else {
      if (current) lines.push(current);
      current = word;
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}


function teacherPenTextSvg(lines: string[], x: number, y: number, font: number, bold = false) {
  const parts: string[] = [];
  for (const [lineIndex, line] of lines.entries()) {
    let cursor = x;
    const baseY = y + font + lineIndex * (font + 4);
    for (let index = 0; index < line.length; index++) {
      const character = line[index]!;
      if (character === " ") {
        cursor += font * (.30 + ((index + lineIndex) % 3) * .025);
        continue;
      }
      const seed = character.charCodeAt(0) * 17 + index * 29 + lineIndex * 43;
      const jitterX = ((seed % 7) - 3) * font * .007;
      const jitterY = (((seed >> 2) % 7) - 3) * font * .010;
      const rotation = (((seed >> 3) % 9) - 4) * .48;
      const scaleX = 0.94 + ((seed % 5) * .018);
      const scaleY = 0.96 + (((seed >> 1) % 5) * .014);
      const size = font * (0.97 + ((seed % 4) * .012));
      const px = cursor + jitterX, py = baseY + jitterY;
      const advance = font * (/[MW]/.test(character) ? .67 : /[il1]/.test(character) ? .30 : /[0-9]/.test(character) ? .49 : .51);
      const transform = `translate(${px} ${py}) rotate(${rotation}) scale(${scaleX} ${scaleY}) translate(${-px} ${-py})`;
      const weight = bold ? "600" : "500";
      parts.push(`<text x="${px}" y="${py}" fill="${RED}" fill-opacity=".96" font-family="URW Chancery L, cursive, DejaVu Sans" font-style="italic" font-weight="${weight}" font-size="${size}" transform="${transform}">${xml(character)}</text>`);
      parts.push(`<text x="${px + .45}" y="${py + .35}" fill="${RED}" fill-opacity=".13" font-family="URW Chancery L, cursive, DejaVu Sans" font-style="italic" font-weight="${weight}" font-size="${size}" transform="${transform}">${xml(character)}</text>`);
      cursor += advance;
    }
  }
  return parts.join("");
}

async function command(file: string, args: string[]) {
  try {
    return await execFileAsync(file, args, { timeout: 45_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Checked-copy renderer command failed (${file}): ${detail}`);
  }
}

async function dimensions(filePath: string) {
  const { stdout } = await command("magick", ["identify", "-format", "%w %h", filePath]);
  const [width, height] = stdout.trim().split(/\s+/).map(Number);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width! <= 0 || height! <= 0) {
    throw new Error("Unable to determine checked-copy page dimensions");
  }
  return { width: width!, height: height! };
}

function pageNumber(fileName: string) {
  const match = fileName.match(/(\d+)(?=\.[^.]+$)/);
  return match ? Number(match[1]) : 0;
}

async function rasterizeSource(input: CheckedCopyInput["source"], directory: string): Promise<PageRaster[]> {
  if (input.bytes.length > MAX_SOURCE_BYTES) throw new Error("Answer sheet exceeds checked-copy rendering size limit");
  const extension = input.mimeType === "application/pdf" ? ".pdf" : input.mimeType === "image/png" ? ".png" : input.mimeType === "image/webp" ? ".webp" : ".jpg";
  const sourcePath = path.join(directory, "source" + extension);
  await writeFile(sourcePath, input.bytes);
  let pageFiles: string[] = [];
  if (input.mimeType === "application/pdf") {
    const prefix = path.join(directory, "page");
    await command("pdftoppm", ["-png", "-r", String(DPI), "-f", "1", "-l", String(MAX_PAGES), sourcePath, prefix]);
    pageFiles = (await readdir(directory)).filter(name => /^page-\d+\.png$/i.test(name))
      .sort((left, right) => pageNumber(left) - pageNumber(right)).map(name => path.join(directory, name));
  } else if (["image/jpeg","image/png","image/webp"].includes(input.mimeType)) {
    const target = path.join(directory, "page-1.png");
    await command("magick", [sourcePath, "-auto-orient", target]);
    pageFiles = [target];
  } else {
    throw new Error(`Checked-copy rendering does not support ${input.mimeType}`);
  }
  if (!pageFiles.length) throw new Error("Answer sheet produced no renderable pages");
  if (pageFiles.length > MAX_PAGES) throw new Error(`Checked-copy rendering supports at most ${MAX_PAGES} pages`);
  return Promise.all(pageFiles.map(async sourcePath => ({ sourcePath, ...await dimensions(sourcePath) })));
}

export async function inspectAIExaminerCheckedCopySource(source: CheckedCopyInput["source"]) {
  if (source.bytes.length > MAX_SOURCE_BYTES) throw new Error("Answer sheet exceeds checked-copy rendering size limit");
  if (["image/jpeg","image/png","image/webp"].includes(source.mimeType)) return { pageCount: 1 };
  if (source.mimeType !== "application/pdf") throw new Error(`Checked-copy rendering does not support ${source.mimeType}`);
  const directory = await mkdtemp(path.join(os.tmpdir(), "bba-checked-copy-inspect-"));
  try {
    const sourcePath = path.join(directory, "source.pdf");
    await writeFile(sourcePath, source.bytes);
    const { stdout } = await command("pdfinfo", [sourcePath]);
    const match = stdout.match(/^Pages:\s+(\d+)\s*$/mi);
    const pageCount = match ? Number(match[1]) : NaN;
    if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > MAX_PAGES) {
      throw new Error(`Checked-copy rendering supports 1-${MAX_PAGES} pages`);
    }
    return { pageCount };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function renderAIExaminerCheckedCopyPage(source: CheckedCopyInput["source"], requestedPage: number) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bba-checked-copy-preview-"));
  try {
    const pages = await rasterizeSource(source, directory);
    if (!Number.isInteger(requestedPage) || requestedPage < 1 || requestedPage > pages.length) throw new Error("Checked-copy page not found");
    const page = pages[requestedPage - 1]!;
    return { png: await readFile(page.sourcePath), width: page.width, height: page.height, pageCount: pages.length };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function annotationHintsByQuestion(diagnostics: unknown) {
  const result = new Map<string, CheckedCopyHint[]>();
  if (!diagnostics || typeof diagnostics !== "object" || Array.isArray(diagnostics)) return result;
  const questionDiagnostics = (diagnostics as Record<string, unknown>).questionDiagnostics;
  if (!Array.isArray(questionDiagnostics)) return result;
  for (const item of questionDiagnostics) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.questionKey !== "string" || !Array.isArray(record.annotationHints)) continue;
    const hints: CheckedCopyHint[] = [];
    for (const raw of record.annotationHints) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const hint = raw as Record<string, unknown>;
      if (!["TICK","CROSS","UNDERLINE","HIGHLIGHT","NOTE"].includes(String(hint.kind))) continue;
      const p = Number(hint.pageNumber), x = Number(hint.x), y = Number(hint.y), width = Number(hint.width), height = Number(hint.height);
      if (![p,x,y,width,height].every(Number.isFinite) || p < 1) continue;
      hints.push({ kind: hint.kind as CheckedCopyHint["kind"], pageNumber: Math.trunc(p), x: clamp(x), y: clamp(y), width: clamp(width), height: clamp(height), text: typeof hint.text === "string" ? compact(hint.text, 240) : null });
    }
    if (hints.length) result.set(record.questionKey.toLocaleLowerCase("en"), hints);
  }
  return result;
}

function legacyHintSvg(hint: CheckedCopyHint, page: PageRaster) {
  return persistedAnnotationSvg({
    type: hint.kind === "NOTE" ? "TEXT_COMMENT" : hint.kind,
    content: hint.text,
    approvalState: "APPROVED",
    anchor: { pageNumber: hint.pageNumber, x: hint.x, y: hint.y, width: hint.width, height: hint.height, rotation: 0 },
  }, page);
}

function freehandPoints(vectorData: unknown) {
  if (!vectorData || typeof vectorData !== "object" || Array.isArray(vectorData)) return [];
  const points = (vectorData as { points?: unknown }).points;
  if (!Array.isArray(points)) return [];
  return points.flatMap(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const x = Number((raw as { x?: unknown }).x), y = Number((raw as { y?: unknown }).y);
    return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1 ? [{ x, y }] : [];
  });
}

function persistedAnnotationSvg(annotation: CheckedCopyPersistedAnnotation, page: PageRaster) {
  const anchor = annotation.anchor;
  if (!anchor) return "";
  const x = anchor.x * page.width, y = anchor.y * page.height;
  const width = anchor.width * page.width, height = anchor.height * page.height;
  const rotation = Number(anchor.rotation ?? 0);
  const stroke = Math.max(3, Math.round(page.width / 430));
  const centerX = x + width / 2, centerY = y + height / 2;
  const rotateOpen = rotation ? `<g transform="rotate(${rotation} ${centerX} ${centerY})">` : "<g>";
  const close = "</g>";

  if (annotation.type === "FREEHAND") {
    const points = freehandPoints(annotation.vectorData);
    if (points.length < 2) return "";
    const d = points.map((point, index) => `${index ? "L" : "M"} ${point.x * page.width} ${point.y * page.height}`).join(" ");
    return `<path d="${d}" fill="none" stroke="${RED}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  if (annotation.type === "HIGHLIGHT") return `${rotateOpen}<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="6" fill="${RED}" fill-opacity=".13" stroke="${RED}" stroke-opacity=".55" stroke-width="${stroke}"/>${close}`;
  if (annotation.type === "UNDERLINE") return `${rotateOpen}<path d="M ${x} ${y + height} C ${x + width * .23} ${y + height - stroke*.5}, ${x + width * .61} ${y + height + stroke*2.1}, ${x + width} ${y + height + stroke*.35}" fill="none" stroke="${RED}" stroke-width="${stroke}" stroke-linecap="round"/><path d="M ${x+2} ${y + height + 1.2} C ${x + width * .31} ${y + height}, ${x + width * .67} ${y + height + stroke*1.5}, ${x + width-2} ${y + height + stroke*.1}" fill="none" stroke="${RED}" stroke-opacity=".16" stroke-width="${Math.max(1,stroke*.55)}" stroke-linecap="round"/>${close}`;
  if (annotation.type === "CIRCLE") return `${rotateOpen}<ellipse cx="${centerX}" cy="${centerY}" rx="${width / 2}" ry="${height / 2}" fill="none" stroke="${RED}" stroke-width="${stroke}"/>${close}`;
  if (annotation.type === "RECTANGLE") return `${rotateOpen}<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="5" fill="none" stroke="${RED}" stroke-width="${stroke}"/>${close}`;
  if (annotation.type === "ARROW") {
    const x2 = x + width, y2 = y + height;
    return `${rotateOpen}<defs><marker id="arrowhead" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto"><path d="M0,0 L8,3 L0,6 Z" fill="${RED}"/></marker></defs><path d="M ${x} ${y} L ${x2} ${y2}" fill="none" stroke="${RED}" stroke-width="${stroke}" marker-end="url(#arrowhead)"/>${close}`;
  }
  if (annotation.type === "CROSS" || annotation.type === "TICK") {
    // Fit the complete stroke, including round caps, inside the approved box.
    const size = Math.min(width, height, page.width * .035);
    const pen = Math.min(stroke + 1, size * .12);
    const span = size - 2 * pen;
    const left = centerX - span / 2, top = centerY - span / 2;
    const right = left + span, bottom = top + span;
    const d = annotation.type === "CROSS"
      ? `M ${left} ${top} L ${right} ${bottom} M ${right} ${top} L ${left} ${bottom}`
      : `M ${left} ${top + span*.58} L ${left + span*.32} ${bottom} L ${right} ${top}`;
    return `${rotateOpen}<path d="${d}" fill="none" stroke="${RED}" stroke-width="${pen}" stroke-linecap="round" stroke-linejoin="round"/>${close}`;
  }
  const fallback = annotation.type === "QUESTION_MARK" ? "?" : annotation.type === "STEP_MARK" ? "+1" : checkedCopyDisplayText(annotation);
  const text = compact(fallback, 100);
  if (!text) return "";
  // Scale text to the approved rectangle rather than painting beyond it.
  const lines = wrap(text, 42, 3);
  const longest = Math.max(1, ...lines.map(line => line.length));
  // Compact rubric fractions consist of narrow numeric glyphs; reserve a
  // conservative extra margin but avoid shrinking them like a prose comment.
  const compactRubric=annotation.type==="RUBRIC_NOTE"&&lines.length===1&&/^(?:[✓✕] )?-?\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(lines[0]!);
  const widthUnits=compactRubric?longest*.62+1.6:longest*.8+2;
  const font = Math.min(page.width * .025, width / widthUnits, height / (lines.length * 1.35 + .5));
  return `${rotateOpen}${teacherPenTextSvg(lines, x + font*.3, y + font*.15, font, ["QUESTION_SCORE","PAGE_SCORE","TOTAL_SCORE"].includes(annotation.type))}${close}`;
}

function marginCallout(question: CheckedCopyQuestion, page: PageRaster, slot: number) {
  const boxWidth = page.width * .34, boxHeight = Math.max(100, page.height * .09);
  const x = page.width - boxWidth - page.width * .025, y = page.height * .09 + slot * (boxHeight + page.height * .015);
  const font = Math.max(20, page.width * .021), final = `${question.questionKey}: ${question.finalMarks}/${question.maxMarks}`;
  const note = compact(question.teacherComment || (question.finalMarks < question.maxMarks ? question.feedback : ""), 130);
  const lines = wrap(note, 40, 2);
  return `<g transform="rotate(${slot % 2 ? 1 : -1} ${x + boxWidth / 2} ${y + boxHeight / 2})"><rect x="${x}" y="${y}" width="${boxWidth}" height="${boxHeight}" rx="14" fill="white" fill-opacity=".82" stroke="${RED}" stroke-width="3"/><text x="${x + 18}" y="${y + 42}" fill="${RED}" font-family="DejaVu Sans" font-style="italic" font-weight="700" font-size="${font}">${xml(final)}</text>${lines.map((line,index)=>`<text x="${x+18}" y="${y+73+index*(font+2)}" fill="${RED}" font-family="DejaVu Sans" font-style="italic" font-size="${font*.75}">${xml(line)}</text>`).join("")}</g>`;
}

// Draft previews display positioned proposals without changing persisted approval state.
function visibleAnnotation(input:CheckedCopyInput,annotation:CheckedCopyPersistedAnnotation){
  return annotation.approvalState==="APPROVED" ||
    (input.renderLabel==="Draft Preview" && !!annotation.anchor &&
      (annotation.approvalState==="AI_DRAFT" ||
       (annotation.approvalState==="POSITION_REVIEW_REQUIRED" &&
        annotation.anchor.placementConfidence===.92 && !!annotation.anchor.evidenceText?.trim())));
}

function overlaySvg(input: CheckedCopyInput, page: PageRaster, pageIndex: number, pages: PageRaster[], hintsByQuestion: Map<string, CheckedCopyHint[]>) {
  const elements: string[] = [];
  let exactOnPage = 0;
  if (input.annotations) {
    const rows = input.annotations.filter(annotation => visibleAnnotation(input,annotation) && annotation.anchor?.pageNumber === pageIndex + 1);
    exactOnPage = rows.length;
    elements.push(...rows.filter(annotation => annotation.type !== "TICK" && annotation.type !== "CROSS").map(annotation => persistedAnnotationSvg(annotation, page)));
  } else {
    input.questions.forEach((question, questionIndex) => {
      const hints = (hintsByQuestion.get(question.questionKey.toLocaleLowerCase("en")) ?? []).filter(hint => hint.pageNumber === pageIndex + 1);
      if (hints.length) {
        exactOnPage += hints.length;
        elements.push(...hints.map(hint => legacyHintSvg(hint, page)));
        const first = hints[0]!;
        const x = Math.min(page.width * .82, clamp(first.x + first.width + .01) * page.width), y = Math.max(34, clamp(first.y) * page.height);
        elements.push(`<text x="${x}" y="${y}" fill="${RED}" font-family="DejaVu Sans" font-style="italic" font-weight="700" font-size="${Math.max(23,page.width*.023)}">${xml(question.questionKey)} ${question.finalMarks}/${question.maxMarks}</text>`);
      } else if (Math.min(questionIndex, pages.length - 1) === pageIndex) {
        elements.push(marginCallout(question, page, questionIndex % 6));
      }
    });
    if (pageIndex === pages.length - 1) {
      const x=page.width*.7,y=page.height*.035,width=page.width*.27,height=page.height*.065;
      elements.push(`<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="18" fill="white" fill-opacity=".9" stroke="${RED}" stroke-width="5"/><text x="${x+18}" y="${y+height*.67}" fill="${RED}" font-family="DejaVu Sans" font-style="italic" font-weight="700" font-size="${Math.max(27,page.width*.03)}">Total ${input.totalMarks}/${input.maximumMarks}</text>`);
    }
  }

  const revision = input.checkedCopyRevision ? ` • checked-copy revision ${input.checkedCopyRevision}` : "";
  const omitted=input.renderLabel==="Draft Preview"?(input.annotations??[]).filter(row=>row.approvalState!=="REJECTED"&&!visibleAnnotation(input,row)).length:0;
  const footer = `Ranpal AI Examiner • Checked Copy • ${input.renderLabel ?? "Approved"} • evaluation revision ${input.evaluationRevision}${revision}${omitted? ` • ${omitted} unverified omitted`:""}`;
  elements.push(`<rect x="0" y="${page.height-38}" width="${page.width}" height="38" fill="white" fill-opacity=".86"/><text x="18" y="${page.height-12}" fill="#5b6472" font-family="DejaVu Sans" font-size="${Math.max(14,page.width*.012)}">${xml(footer)}</text>`);
  return { svg:`<svg xmlns="http://www.w3.org/2000/svg" width="${page.width}" height="${page.height}" viewBox="0 0 ${page.width} ${page.height}"><g>${elements.join("")}</g></svg>`, exactOnPage };
}

type JpegPage = { bytes: Buffer; width: number; height: number };
function makePdfObject(id: number, body: Buffer | string) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "binary");
  return Buffer.concat([Buffer.from(`${id} 0 obj\n`, "binary"), payload, Buffer.from("\nendobj\n", "binary")]);
}
function pdfFromJpegs(pages: JpegPage[]) {
  const objectCount=2+pages.length*3, objects=new Array<Buffer>(objectCount+1), pageIds=pages.map((_,i)=>3+i*3);
  objects[1]=makePdfObject(1,"<< /Type /Catalog /Pages 2 0 R >>");
  objects[2]=makePdfObject(2,`<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map(id=>`${id} 0 R`).join(" ")}] >>`);
  pages.forEach((page,index)=>{
    const pageId=3+index*3,imageId=pageId+1,contentId=pageId+2,widthPoints=page.width*72/DPI,heightPoints=page.height*72/DPI;
    const content=`q\n${widthPoints.toFixed(3)} 0 0 ${heightPoints.toFixed(3)} 0 0 cm\n/Im0 Do\nQ\n`;
    objects[pageId]=makePdfObject(pageId,`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${widthPoints.toFixed(3)} ${heightPoints.toFixed(3)}] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects[imageId]=makePdfObject(imageId,Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.bytes.length} >>\nstream\n`,"binary"),page.bytes,Buffer.from("\nendstream","binary")]));
    objects[contentId]=makePdfObject(contentId,`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`);
  });
  const header=Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n","binary"),chunks:Buffer[]=[header],offsets=new Array<number>(objectCount+1).fill(0);
  let position=header.length;
  for(let id=1;id<=objectCount;id++){offsets[id]=position;chunks.push(objects[id]!);position+=objects[id]!.length;}
  const xrefOffset=position;
  chunks.push(Buffer.from([`xref\n0 ${objectCount+1}\n`,"0000000000 65535 f \n",...offsets.slice(1).map(offset=>`${String(offset).padStart(10,"0")} 00000 n \n`),`trailer\n<< /Size ${objectCount+1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`].join(""),"binary"));
  return Buffer.concat(chunks);
}

export async function renderAIExaminerCheckedCopy(input: CheckedCopyInput): Promise<CheckedCopyRenderResult> {
  const directory=await mkdtemp(path.join(os.tmpdir(),"bba-checked-copy-"));
  try {
    const pages=await rasterizeSource(input.source,directory), hintsByQuestion=annotationHintsByQuestion(input.diagnostics);
    for (const annotation of input.annotations ?? []) {
      if (!visibleAnnotation(input,annotation)) continue;
      const anchor = annotation.anchor;
      if (!anchor || !Number.isInteger(anchor.pageNumber) || anchor.pageNumber < 1 || anchor.pageNumber > pages.length ||
          ![anchor.x, anchor.y, anchor.width, anchor.height, anchor.rotation ?? 0].every(Number.isFinite) ||
          anchor.x < 0 || anchor.y < 0 || anchor.width <= 0 || anchor.height <= 0 ||
          anchor.x + anchor.width > 1.000000001 || anchor.y + anchor.height > 1.000000001) {
        throw new Error("Approved checked-copy annotation has invalid page or bounds");
      }
    }
    let exactHintCount=0; const rendered:JpegPage[]=[];
    for(const [index,page] of pages.entries()){
      const overlay=overlaySvg(input,page,index,pages,hintsByQuestion); exactHintCount+=overlay.exactOnPage;
      const overlayPath=path.join(directory,`overlay-${index+1}.svg`),outputPath=path.join(directory,`checked-${String(index+1).padStart(3,"0")}.jpg`);
      await writeFile(overlayPath,overlay.svg,"utf8");
      const overlayRasterPath=path.join(directory,`overlay-${index+1}.png`);
      // Use the same explicit SVG delegate in CI and the API image. ImageMagick's
      // implicit SVG backend can misplace transformed text at the page origin.
      await command("rsvg-convert",["--output",overlayRasterPath,overlayPath]);
      // Explicitly draw approved pen marks on the raster overlay rather than relying
      // on SVG path delegate support for these critical grading symbols.
      const marks=(input.annotations ?? []).filter(a=>visibleAnnotation(input,a) && a.anchor?.pageNumber===index+1 && (a.type==="TICK" || a.type==="CROSS"));
      for (const mark of marks) {
        const a=mark.anchor!;
        const w=a.width*page.width,h=a.height*page.height,cx=(a.x+a.width/2)*page.width,cy=(a.y+a.height/2)*page.height;
        const size=Math.min(w,h,page.width*.035),pen=Math.min(Math.max(3,Math.round(page.width/430))+1,size*.12),span=size-2*pen;
        const angle=(a.rotation??0)*Math.PI/180;
        const point=(x:number,y:number)=>[cx+x*Math.cos(angle)-y*Math.sin(angle),cy+x*Math.sin(angle)+y*Math.cos(angle)].join(",");
        const l=-span/2,t=-span/2,r=span/2,b=span/2;
        const draw=mark.type==="CROSS"
          ? `line ${point(l,t)} ${point(r,b)} line ${point(r,t)} ${point(l,b)}`
          : `polyline ${point(l,t+span*.58)} ${point(l+span*.32,b)} ${point(r,t)}`;
        await command("magick",[overlayRasterPath,"-fill","none","-stroke",RED,"-strokewidth",String(pen),"-draw",draw,"PNG32:"+overlayRasterPath]);
      }
      // Force source into RGB before compositing; JPEG must contain three components
      // because the PDF image dictionary declares DeviceRGB.
      await command("magick",[page.sourcePath,"-colorspace","sRGB","-type","TrueColor",overlayRasterPath,"-compose","over","-composite","-alpha","remove","-alpha","off","-colorspace","sRGB","-type","TrueColor","-strip","-quality","92",outputPath]);
      rendered.push({bytes:await readFile(outputPath),width:page.width,height:page.height});
    }
    // Unplaced active proposals are omitted visually, but still count toward
    // draft placement completeness. Final metadata remains approved-only.
    const placementRows=input.annotations?.filter(annotation=>input.renderLabel==="Draft Preview"
      ? annotation.approvalState!=="REJECTED" : annotation.approvalState==="APPROVED")??[];
    const placement=input.annotations
      ? (placementRows.length && placementRows.every(annotation=>annotation.anchor&&visibleAnnotation(input,annotation)) ? "EXACT" : placementRows.some(annotation=>annotation.anchor&&visibleAnnotation(input,annotation)) ? "MIXED" : "APPROXIMATE")
      : exactHintCount===0 ? "APPROXIMATE" : "MIXED";
    return {pdf:pdfFromJpegs(rendered),placement,pageCount:pages.length,exactHintCount};
  } finally {
    await rm(directory,{recursive:true,force:true}).catch(()=>undefined);
  }
}
