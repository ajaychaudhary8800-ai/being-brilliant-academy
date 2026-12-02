import assert from "node:assert/strict";
import test from "node:test";
import { renderFeePdf } from "./fee-pdf.js";

test("collection export retains all 300 unique receipt rows", () => {
  const rows = Array.from({ length: 300 }, (_, i) => "Synthetic receipt " + String(i + 1).padStart(3, "0"));
  const pdf = renderFeePdf("Collections", rows).toString("utf8");
  assert.match(pdf, /\/Count 9\b/);
  for (const row of rows) assert.equal(pdf.split("(" + row + ") Tj ET").length, 2, row);
  assert.match(pdf, /Collections \\?\(9\/9\\?\)/);
});

test("empty and single receipt exports remain valid one-page documents", () => {
  for (const rows of [[], ["Receipt: SYNTHETIC"]]) {
    const buffer = renderFeePdf("Receipt", rows);
    const text = buffer.toString("utf8");
    assert.match(text, /^%PDF-1\.4\n/);
    assert.match(text, /\/Count 1\b/);
    const start = Number(text.match(/startxref\n(\d+)\n%%EOF$/)?.[1]);
    assert.equal(buffer.subarray(start, start + 4).toString(), "xref");
    const entries = text.slice(text.indexOf("xref\n")).split("\n").slice(3, 8);
    entries.forEach((entry, index) => {
      const offset = Number(entry.slice(0, 10));
      assert.equal(buffer.subarray(offset, offset + 7).toString(), (index + 1) + " 0 obj");
    });
  }
});

test("long rows retain trailing text and escape PDF literal controls", () => {
  const pdf = renderFeePdf("Receipt", ["A".repeat(100) + "end (reference) \\ value\nnext"]).toString("utf8");
  assert.ok(pdf.includes("end \\(reference\\) \\\\ value next"));
  assert.ok(pdf.includes("A".repeat(100)));
});
