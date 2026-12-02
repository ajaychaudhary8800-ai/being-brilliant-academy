export type StudentImportIssue = { row: number; message: string };
export type StudentImportResult = { createdCount: number; errorCount: number; errors: StudentImportIssue[] };

const safeMessages = new Set([
  "Your subscription plan capacity has been reached",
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
  "You do not have access to this branch", "Select an active branch in this organization",
  "A user already uses this email address", "A teacher already uses this employee number",
  "A user already uses this mobile number", "A unique teacher value already exists",
  "Select each subject only once", "New subject mappings must be active, confirmed and belong to this organization",
  "Select each specialization only once", "New specialization mappings must be active, confirmed and belong to this organization",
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


export const STUDENT_IMPORT_FILE_LIMIT = 500;
export const STUDENT_IMPORT_REQUEST_LIMIT = 50;
export type StudentImportProgress = StudentImportResult & {
  confirmedRows: number;
  totalRows: number;
  uncertainRows: { from: number; to: number } | null;
  unsubmittedRows: { from: number; to: number } | null;
};
type ImportResponse = { ok: boolean; json(): Promise<unknown> };

export function validateStudentImportFile(rows: readonly Record<string, unknown>[]) {
  if (rows.length < 1 || rows.length > STUDENT_IMPORT_FILE_LIMIT) return "Choose an import file with 1–500 student rows.";
  if (rows.some(row => !record(row) || typeof row.password !== "string" || row.password.length < 8 || row.password.length > 128)) {
    return "No students imported. Every row must have an explicit 8–128-character password.";
  }
  return null;
}

/** Sequential bounded requests: never automatically retry an ambiguous write.
 * Row numbers follow parsed import order; they do not contain student data.
 * Only counts and static row issues are retained in the returned progress.
 */
export async function importStudentFile(
  rows: readonly Record<string, unknown>[],
  submit: (rows: readonly Record<string, unknown>[]) => Promise<ImportResponse>,
  onProgress?: (progress: StudentImportProgress) => void,
): Promise<StudentImportProgress> {
  const invalid = validateStudentImportFile(rows);
  if (invalid) throw new Error(invalid);
  const totalRows = rows.length;
  let createdCount = 0, confirmedRows = 0;
  const errors: StudentImportIssue[] = [];
  const snapshot = (uncertainRows: StudentImportProgress["uncertainRows"] = null, unsubmittedRows: StudentImportProgress["unsubmittedRows"] = null): StudentImportProgress => ({
    totalRows, confirmedRows, createdCount, errorCount: errors.length, errors: [...errors], uncertainRows, unsubmittedRows,
  });
  for (let offset = 0; offset < totalRows; offset += STUDENT_IMPORT_REQUEST_LIMIT) {
    const chunk = rows.slice(offset, offset + STUDENT_IMPORT_REQUEST_LIMIT);
    let result: StudentImportResult;
    try {
      const response = await submit(chunk);
      if (!response.ok) throw new Error(invalidResult);
      result = parseStudentImportResult(await response.json(), chunk.length);
    } catch {
      // Even an HTTP error may be a proxy failure after a commit. Do not
      // assert that this request wrote nothing, or submit subsequent chunks.
      const next = offset + chunk.length;
      return snapshot({ from: offset + 2, to: next + 1 }, next < totalRows ? { from: next + 2, to: totalRows + 1 } : null);
    }
    createdCount += result.createdCount;
    confirmedRows += chunk.length;
    errors.push(...result.errors.map(issue => ({ ...issue, row: offset + issue.row })));
    onProgress?.(snapshot());
  }
  return snapshot();
}
