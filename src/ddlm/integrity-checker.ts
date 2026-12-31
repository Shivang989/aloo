import crypto from "crypto";

export interface IntegrityExpectation {
  sha256: string;
  version: number;
  rowCount?: number;
  sizeBytes?: number;
}

export interface IntegrityVerificationResult {
  ok: boolean;
  issues: string[];
  actualSha256: string;
}

export function computeSha256Hex(data: Buffer | Uint8Array | string): string {
  const hash = crypto.createHash("sha256");
  hash.update(data);
  return hash.digest("hex");
}

export function computeCanonicalRecordSha256(record: unknown): string {
  const normalize = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(normalize);
    if (val && typeof val === "object") {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(val as Record<string, unknown>).sort()) {
        sorted[key] = normalize((val as Record<string, unknown>)[key]);
      }
      return sorted;
    }
    return val;
  };
  return computeSha256Hex(JSON.stringify(normalize(record)));
}

export function constantTimeHexEquals(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!/^[a-f0-9]+$/.test(left) || !/^[a-f0-9]+$/.test(right)) return false;
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

export function verifyTransferIntegrity(
  expected: IntegrityExpectation,
  actual: {
    sha256: string;
    version: number;
    rowCount?: number;
    sizeBytes?: number;
  }
): IntegrityVerificationResult {
  const issues: string[] = [];

  if (!constantTimeHexEquals(expected.sha256, actual.sha256)) {
    issues.push(`sha256 mismatch (expected=${expected.sha256.slice(0, 12)}..., actual=${actual.sha256.slice(0, 12)}...)`);
  }
  if (expected.version !== actual.version) {
    issues.push(`version mismatch (expected=${expected.version}, actual=${actual.version})`);
  }
  if (expected.rowCount !== undefined && expected.rowCount !== actual.rowCount) {
    issues.push(`row_count mismatch (expected=${expected.rowCount}, actual=${actual.rowCount})`);
  }
  if (expected.sizeBytes !== undefined && expected.sizeBytes !== actual.sizeBytes) {
    issues.push(`size_bytes mismatch (expected=${expected.sizeBytes}, actual=${actual.sizeBytes})`);
  }

  return {
    ok: issues.length === 0,
    issues,
    actualSha256: actual.sha256,
  };
}
