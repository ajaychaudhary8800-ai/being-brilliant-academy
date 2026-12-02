// Minimal dependency-free PDF for fee receipts and collection reports.
// Repeat the heading and retain every row instead of silently truncating at 44.
// The existing Helvetica-based renderer is retained; full Unicode font support
// is outside this change. The collection spreadsheet remains the Unicode export.
const rowsPerPage = 36;
const maxLineLength = 100;
function escapeText(value: string) {
  return value.replace(/[\r\n\t]/g, " ").replace(/[()\\]/g, "\\$&");
}
function wrapLine(value: string) {
  const text = value.replace(/[\r\n\t]/g, " ");
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += maxLineLength) chunks.push(text.slice(i, i + maxLineLength));
  return chunks.length ? chunks : [""];
}
export function renderFeePdf(title: string, lines: readonly string[]) {
  const flattened = lines.flatMap(wrapLine);
  const pages: string[][] = [];
  for (let index = 0; index < flattened.length; index += rowsPerPage) pages.push(flattened.slice(index, index + rowsPerPage));
  if (!pages.length) pages.push([]);
  const fontObject = 3 + pages.length * 2;
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", ""];
  const pageRefs: string[] = [];
  pages.forEach((page, index) => {
    const heading = escapeText(title + " (" + (index + 1) + "/" + pages.length + ")");
    const content = [
      "BT /F1 12 Tf 30 565 Td (" + heading + ") Tj ET",
      ...page.map((line, row) => "BT /F1 8 Tf 30 " + (535 - row * 14) + " Td (" + escapeText(line) + ") Tj ET"),
    ].join("\n");
    const contentObject = objects.length + 1;
    objects.push("<< /Length " + Buffer.byteLength(content) + " >>\nstream\n" + content + "\nendstream");
    const pageObject = objects.length + 1;
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 " + fontObject + " 0 R >> >> /Contents " + contentObject + " 0 R >>");
    pageRefs.push(pageObject + " 0 R");
  });
  objects[1] = "<< /Type /Pages /Kids [" + pageRefs.join(" ") + "] /Count " + pages.length + " >>";
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
  });
  const xref = Buffer.byteLength(pdf);
  pdf += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
  pdf += offsets.slice(1).map(offset => String(offset).padStart(10, "0") + " 00000 n ").join("\n");
  pdf += "\ntrailer << /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF";
  return Buffer.from(pdf);
}
