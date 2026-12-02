import assert from "node:assert/strict";
import test from "node:test";
import { parseCsv, parseTabularFile } from "../apps/web/components/tabular-import.ts";

test("CSV initial credentials retain exact text and leading zeros", () => {
  const rows = parseCsv('name,password\r\nStudent A,"  synthetic pass  "\r\nStudent B,000012345678\r\nStudent C,"synthetic,quote""pass"\r\n');
  assert.deepEqual(rows.map(row => row.password), ["  synthetic pass  ", "000012345678", 'synthetic,quote"pass']);
});

test("password tokens are never inferred as booleans", () => {
  assert.deepEqual(parseCsv("password,name\ntrue,Student A\nFALSE,Student B\n").map(row => row.password), ["true", "FALSE"]);
});

test("empty credential remains missing for server-side rejection", () => {
  assert.deepEqual(parseCsv("name,password\nStudent A,\n"), [{name: "Student A"}]);
});

test("noncredential coercion remains unchanged", () => {
  assert.deepEqual(parseCsv("name,amountPaise,isActive,admissionDate\nStudent A,12000,true,46000\n"), [{name:"Student A",amountPaise:12000,isActive:true,admissionDate:"2025-12-09"}]);
});

test("JSON credentials are not silently modified", async () => {
  const rows = await parseTabularFile(new File(['[{"password":"  synthetic pass  "}]'], "students.json"));
  assert.equal(rows[0].password, "  synthetic pass  ");
});
