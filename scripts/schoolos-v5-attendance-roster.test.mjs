import assert from "node:assert/strict";
import test from "node:test";
import { loadAttendanceRoster } from "../apps/web/components/attendance-roster.ts";

const batch = "synthetic-class";
const row = i => ({ id: "profile-" + i, admissionNo: "ADM-" + i, user: { id: "user-" + i, name: "Synthetic " + i, passwordHash: "never-retain" }, batch: { id: batch }, status: "ACTIVE", parentMobile: "never-retain" });
const fixture = (total, transform = value => value) => async query => {
  assert.equal(query.get("batchId"), batch);
  assert.equal(query.get("status"), "ACTIVE");
  assert.equal(query.get("sortBy"), "admissionNo");
  assert.equal(query.get("sortOrder"), "asc");
  assert.equal(query.get("limit"), "100");
  const page = Number(query.get("page"));
  return transform({ data: Array.from({ length: Math.min(100, Math.max(0, total - (page - 1) * 100)) }, (_, i) => row((page - 1) * 100 + i)), meta: { total, page, limit: 100, totalPages: Math.max(1, Math.ceil(total / 100)) } }, page);
};

test("complete 300-student class roster across three pages", async () => {
  const seen = [];
  const result = await loadAttendanceRoster(batch, fixture(300, (value, page) => { seen.push(page); return value; }));
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(result.length, 300);
  assert.equal(new Set(result.map(x => x.user.id)).size, 300);
  assert.equal(result[299].id, "profile-299");
  assert.doesNotMatch(JSON.stringify(result), /passwordHash|parentMobile|never-retain/);
});

test("exact limit, partial final page and empty class", async () => {
  for (const count of [0, 101, 499, 500]) assert.equal((await loadAttendanceRoster(batch, fixture(count))).length, count);
});

test("reject oversized or unselected class", async () => {
  await assert.rejects(loadAttendanceRoster(batch, fixture(501)), /500-student/);
  await assert.rejects(loadAttendanceRoster("", async () => assert.fail("must not fetch")), /Select a class/);
});

test("reject missing, duplicate, wrong-class and inactive records", async () => {
  for (const mutate of [
    value => { value.data.pop(); },
    value => { value.data[1] = value.data[0]; },
    value => { value.data[0].batch.id = "different-class"; },
    value => { value.data[0].status = "INACTIVE"; },
    value => { value.data[1].user.id = value.data[0].user.id; },
  ]) await assert.rejects(loadAttendanceRoster(batch, fixture(300, value => { mutate(value); return value; })), /could not be verified/);
});

test("reject changing page metadata or duplicate records across pages", async () => {
  for (const mutate of [
    value => { value.meta.total = 301; value.meta.totalPages = 4; },
    value => { value.meta.page = 1; },
    value => { value.data[0] = row(0); },
  ]) await assert.rejects(loadAttendanceRoster(batch, fixture(300, (value, page) => { if (page === 2) mutate(value); return value; })), /could not be verified/);
});

test("later page network error never returns a partial roster", async () => {
  await assert.rejects(loadAttendanceRoster(batch, fixture(300, (value, page) => { if (page === 2) throw Error("synthetic network error"); return value; })), /synthetic network error/);
});
