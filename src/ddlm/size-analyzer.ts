export interface SizeMeasurement {
  bytes: number;
  classification: "small" | "medium" | "large";
  estimatedRows?: number;
}

export interface SizeThresholds {
  smallMaxBytes: number;
  largeMinBytes: number;
}

export const DEFAULT_SIZE_THRESHOLDS: SizeThresholds = {
  smallMaxBytes: 16 * 1024, // 16 KiB
  largeMinBytes: 256 * 1024, // 256 KiB
};

export function measurePayloadBytes(payload: unknown): number {
  if (payload === null || payload === undefined) return 0;
  if (Buffer.isBuffer(payload)) return payload.byteLength;
  if (payload instanceof Uint8Array) return payload.byteLength;
  if (typeof payload === "string") return Buffer.byteLength(payload, "utf8");
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

export function classifySize(
  bytes: number,
  thresholds: SizeThresholds = DEFAULT_SIZE_THRESHOLDS
): "small" | "medium" | "large" {
  if (bytes >= thresholds.largeMinBytes) return "large";
  if (bytes <= thresholds.smallMaxBytes) return "small";
  return "medium";
}

export function analyzePayloadSize(
  payload: unknown,
  thresholds: SizeThresholds = DEFAULT_SIZE_THRESHOLDS
): SizeMeasurement {
  const bytes = Math.max(0, measurePayloadBytes(payload));
  return {
    bytes,
    classification: classifySize(bytes, thresholds),
  };
}

export function estimateDatasetSize(
  rowCount: number,
  avgRowBytes: number,
  thresholds: SizeThresholds = DEFAULT_SIZE_THRESHOLDS
): SizeMeasurement {
  const safeRows = Math.max(0, Math.floor(rowCount));
  const safeAvg = Math.max(0, avgRowBytes);
  const bytes = Math.ceil(safeRows * safeAvg);
  return {
    bytes,
    classification: classifySize(bytes, thresholds),
    estimatedRows: safeRows,
  };
}
