/**
 * HTML datetime-local carries no time zone. The signed Order Form field is
 * explicitly UTC so its real timestamp survives upload in every browser zone.
 * Other commercial document categories retain their existing date semantics.
 */
export function commercialEvidenceSignedAt(documentType: string, value: string, now = new Date()): string | undefined {
  if (documentType !== "SIGNED_ORDER_FORM") return value || undefined;
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?$/.exec(value);
  if (!parts) throw new Error("Enter the actual Order Form signing date and time (UTC).");
  const expected = `${parts[1]}:${parts[2] ?? "00"}.000Z`;
  const signedAt = new Date(expected);
  if (!Number.isFinite(signedAt.getTime()) || signedAt.toISOString() !== expected) {
    throw new Error("Enter a valid Order Form signing date and time (UTC).");
  }
  if (signedAt > now) throw new Error("Order Form signing time cannot be in the future.");
  return expected;
}
