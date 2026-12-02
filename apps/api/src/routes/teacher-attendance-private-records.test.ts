import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./attendance.ts", import.meta.url), "utf8");
const endpoint = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test("teacher attendance directory does not serialize complete user or branch objects", () => {
  const get = endpoint('router.get("/teachers/records"', 'router.post("/teachers/records"');
  assert.match(get, /user:\{select:\{id:true,name:true\}\}/);
  assert.match(get, /branch:\{select:\{id:true,branchName:true,branchCode:true\}\}/);
  assert.doesNotMatch(get, /user:true|branch:true|passwordHash/);
  assert.match(get, /ids\?\{teacher:\{branchId:\{in:ids\}\}\}/);
});

test("teacher attendance correction authorizes old teacher before any reassignment", () => {
  const patch = endpoint('router.patch("/teachers/records/:id"', 'router.delete("/teachers/records/:id"');
  assert.match(patch, /organizationId:req\.auth!\.organizationId/);
  const old = patch.indexOf("await teacherAccess(req,old.teacherId)");
  const replacement = patch.indexOf("await teacherAccess(req,data.teacherId)");
  const write = patch.indexOf("prisma.teacherAttendance.update");
  assert.ok(old >= 0 && replacement > old && write > replacement);
  assert.match(patch, /checkIn:data\.checkIn===undefined\?old\.checkIn:data\.checkIn/);
  assert.match(patch, /checkOut:data\.checkOut===undefined\?old\.checkOut:data\.checkOut/);
});

test("teacher authorization lookup explicitly binds the organization", () => {
  const access = endpoint("async function teacherAccess", "const teacherInput");
  assert.match(access, /teacherProfile\.findFirst\(\{where:\{id:teacherId,organizationId:req\.auth!\.organizationId\}/);
  assert.match(access, /ids&&!ids\.includes\(teacher\.branchId\)/);
});
