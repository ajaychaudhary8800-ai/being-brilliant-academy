export type AttendanceRosterStudent = {
  id: string;
  admissionNo: string;
  user: { id: string; name: string };
  batch: { id: string } | null;
};

export const attendanceBulkLimit = 500;
const pageSize = 100;
const invalidRoster = "Class roster could not be verified. Reload before marking attendance.";
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export async function loadAttendanceRoster(
  batchId: string,
  getPage: (query: URLSearchParams) => Promise<unknown>,
): Promise<AttendanceRosterStudent[]> {
  if (!batchId) throw new Error("Select a class before marking attendance.");
  const roster: AttendanceRosterStudent[] = [];
  const profiles = new Set<string>(), users = new Set<string>();
  let expectedTotal: number | undefined;
  for (let page = 1; page <= Math.ceil(attendanceBulkLimit / pageSize); page++) {
    const payload = await getPage(new URLSearchParams({
      batchId, status: "ACTIVE", page: String(page), limit: String(pageSize),
      sortBy: "admissionNo", sortOrder: "asc",
    }));
    if (!isRecord(payload) || !Array.isArray(payload.data) || !isRecord(payload.meta)) throw new Error(invalidRoster);
    const { total, totalPages, limit } = payload.meta;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) throw new Error(invalidRoster);
    if (total > attendanceBulkLimit) throw new Error("This class exceeds the 500-student bulk attendance limit. Use individual attendance until the class is split or the limit is extended.");
    if (payload.meta.page !== page || limit !== pageSize || totalPages !== Math.max(1, Math.ceil(total / pageSize)) ||
      (expectedTotal !== undefined && expectedTotal !== total) || payload.data.length !== Math.min(pageSize, Math.max(0, total - (page - 1) * pageSize))) throw new Error(invalidRoster);
    expectedTotal = total;
    for (const item of payload.data) {
      if (!isRecord(item) || !isText(item.id) || !isText(item.admissionNo) ||
        !isRecord(item.user) || !isText(item.user.id) || !isText(item.user.name) ||
        !isRecord(item.batch) || item.batch.id !== batchId || item.status !== "ACTIVE" ||
        profiles.has(item.id) || users.has(item.user.id)) throw new Error(invalidRoster);
      profiles.add(item.id); users.add(item.user.id);
      roster.push({ id: item.id, admissionNo: item.admissionNo, user: { id: item.user.id, name: item.user.name }, batch: { id: batchId } });
    }
    if (roster.length === total) return roster;
  }
  throw new Error(invalidRoster);
}
