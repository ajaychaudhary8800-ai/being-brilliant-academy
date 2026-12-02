export type StudentImportIssue = { row: number; message: string };
export type StudentImportResult = { createdCount: number; errorCount: number; errors: StudentImportIssue[] };

const safeMessages = new Set([
  "Admission number already exists", "Email already exists", "Aadhaar number already exists",
  "Student mobile number is already assigned to another account; leave it blank if the student has no personal number",
  "A unique student value already exists", "Branch access denied", "Batch not found",
  "Student branch must match the selected batch", "Student session must match the selected batch",
  "Archived academic sessions cannot receive new placements",
  "The selected batch must have a course before students can be placed in it",
  "The selected batch is at full capacity", "Student photo does not belong to this organization",
  "The academic placement changed; reload and try again", "Student already has an active academic enrollment",
  "The academic placement conflicts with another active enrollment",
  "Class level selection is available only in coaching mode", "Select the student's actual class level",
  "Student class level is not permitted for this coaching batch",
  "Unable to import this row; contact support",
]);
const fallback = "Unable to import this row; contact support";
const invalidResult = "Import result could not be confirmed. Check student records before retrying.";
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

// Retain only counts, submitted row numbers and known non-personal messages.
// Never retain the API's created student records or arbitrary error text in UI state.
export function parseStudentImportResult(value: unknown, submittedRows: number): StudentImportResult {
  if (!record(value) || !record(value.data) || !Number.isInteger(submittedRows) || submittedRows < 1 || submittedRows > 500) throw new Error(invalidResult);
  const data = value.data;
  if (!count(data.createdCount) || !count(data.errorCount) || data.createdCount + data.errorCount !== submittedRows || !Array.isArray(data.errors) || data.errors.length !== data.errorCount) throw new Error(invalidResult);
  const seen = new Set<number>();
  const errors = data.errors.map((issue: unknown) => {
    if (!record(issue) || !count(issue.row) || issue.row < 2 || issue.row > submittedRows + 1 || seen.has(issue.row)) throw new Error(invalidResult);
    seen.add(issue.row);
    return { row: issue.row, message: typeof issue.message === "string" && safeMessages.has(issue.message) ? issue.message : fallback };
  });
  return { createdCount: data.createdCount, errorCount: data.errorCount, errors };
}
