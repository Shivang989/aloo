import crypto from "crypto";
import { Readable } from "stream";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { CircuitBreaker } from "../../resilience/circuit-breaker";

export interface SeaweedFsConfig {
  s3Endpoint: string;
  filerUrl: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}

export interface SeaweedS3ClientLike {
  send(command: unknown): Promise<any>;
  destroy?(): void;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface UploadedObjectReceipt {
  storageLocation: string;
  bucket: string;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  version: number;
}

export interface ObjectHeadInfo {
  exists: boolean;
  contentLength?: number;
  contentType?: string;
  sha256?: string;
}

export interface ObjectStreamResult {
  stream: NodeJS.ReadableStream;
  contentLength?: number;
  contentType?: string;
  etag?: string;
}

export class SeaweedFsUnavailableError extends Error {
  constructor(reason: string) {
    super(`SeaweedFS Parent unavailable (${reason})`);
    this.name = "SeaweedFsUnavailableError";
  }
}

function sanitizeSegment(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..")) {
    throw new Error(`Invalid SeaweedFS path segment for ${label}: "${raw}"`);
  }
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned) {
    throw new Error(`Empty sanitized SeaweedFS path segment for ${label}`);
  }
  return cleaned;
}

export function buildObjectStoragePath(params: {
  ownerType: string;
  ownerId: string;
  objectId: string;
  version: number;
}): string {
  if (!Number.isInteger(params.version) || params.version < 1) {
    throw new Error(`Invalid object version: ${params.version}`);
  }
  const ownerType = sanitizeSegment(params.ownerType, "ownerType");
  const ownerId = sanitizeSegment(params.ownerId, "ownerId");
  const objectId = sanitizeSegment(params.objectId, "objectId");
  return `objects/${ownerType}/${ownerId}/${objectId}/v${params.version}`;
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === "NotFound" ||
    e.name === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  );
}

export class SeaweedFsParentClient {
  public readonly bucket: string;
  private readonly filerUrl: string;
  private readonly s3: SeaweedS3ClientLike;
  private readonly fetchImpl: FetchLike;
  private readonly circuit: CircuitBreaker;
  private state: "connected" | "degraded" | "uninitialized" = "uninitialized";

  constructor(
    cfg: SeaweedFsConfig,
    deps: { s3Client?: SeaweedS3ClientLike; fetchImpl?: FetchLike } = {}
  ) {
    if (!cfg.bucket.trim()) {
      throw new Error("SeaweedFsParentClient requires a non-empty bucket.");
    }
    this.bucket = cfg.bucket.trim();
    this.filerUrl = cfg.filerUrl.trim().replace(/\/+$/, "");
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
    this.circuit = new CircuitBreaker({
      name: "seaweedfs_parent",
      failureThreshold: 3,
      resetTimeoutMs: 15_000,
      maxHalfOpenProbes: 1,
    });
    this.s3 =
      deps.s3Client ??
      (new S3Client({
        endpoint: cfg.s3Endpoint.trim(),
        region: cfg.region ?? "us-east-1",
        forcePathStyle: true,
        credentials: {
          accessKeyId: cfg.accessKeyId,
          secretAccessKey: cfg.secretAccessKey,
        },
      }) as unknown as SeaweedS3ClientLike);
  }

  public getHealthSnapshot(): {
    state: "connected" | "degraded" | "uninitialized";
    bucket: string;
    circuit: ReturnType<CircuitBreaker["getSnapshot"]>;
  } {
    return {
      state: this.state,
      bucket: this.bucket,
      circuit: this.circuit.getSnapshot(),
    };
  }

  private async runWithCircuit<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.circuit.tryAcquireProbe()) {
      this.state = "degraded";
      throw new SeaweedFsUnavailableError("circuit_open");
    }
    try {
      const value = await fn();
      this.circuit.recordSuccess();
      this.state = "connected";
      return value;
    } catch (err) {
      this.circuit.recordFailure(err);
      this.state = "degraded";
      throw err;
    }
  }

  public async putObject(params: {
    ownerType: string;
    ownerId: string;
    objectId: string;
    version: number;
    body: Buffer | Uint8Array;
    contentType?: string;
  }): Promise<UploadedObjectReceipt> {
    const buf = Buffer.isBuffer(params.body) ? params.body : Buffer.from(params.body);
    const storageLocation = buildObjectStoragePath(params);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const contentType = params.contentType?.trim() || "application/octet-stream";

    await this.runWithCircuit(() =>
      this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: storageLocation,
          Body: buf,
          ContentType: contentType,
          Metadata: {
            sha256,
            owner_type: params.ownerType,
            owner_id: params.ownerId,
            version: String(params.version),
          },
        })
      )
    );

    return {
      storageLocation,
      bucket: this.bucket,
      sizeBytes: buf.byteLength,
      sha256,
      contentType,
      version: params.version,
    };
  }

  public async headObject(storageLocation: string): Promise<ObjectHeadInfo> {
    if (!this.circuit.tryAcquireProbe()) {
      this.state = "degraded";
      throw new SeaweedFsUnavailableError("circuit_open");
    }
    try {
      const res = await this.s3.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: storageLocation })
      );
      this.circuit.recordSuccess();
      this.state = "connected";
      return {
        exists: true,
        contentLength:
          typeof res?.ContentLength === "number" ? res.ContentLength : undefined,
        contentType:
          typeof res?.ContentType === "string" ? res.ContentType : undefined,
        sha256:
          typeof res?.Metadata?.sha256 === "string" ? res.Metadata.sha256 : undefined,
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        this.circuit.recordSuccess();
        this.state = "connected";
        return { exists: false };
      }
      this.circuit.recordFailure(err);
      this.state = "degraded";
      throw err;
    }
  }

  public async getObjectStream(storageLocation: string): Promise<ObjectStreamResult> {
    const res = await this.runWithCircuit(() =>
      this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: storageLocation }))
    );

    const body = res?.Body;
    let stream: NodeJS.ReadableStream;
    if (body && typeof body.pipe === "function") {
      stream = body as NodeJS.ReadableStream;
    } else if (body && typeof body.transformToByteArray === "function") {
      const bytes = (await body.transformToByteArray()) as Uint8Array;
      stream = Readable.from([Buffer.from(bytes)]);
    } else if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
      stream = Readable.from([Buffer.from(body)]);
    } else {
      throw new Error(`SeaweedFS returned unsupported stream body for key=${storageLocation}`);
    }

    return {
      stream,
      contentLength:
        typeof res?.ContentLength === "number" ? res.ContentLength : undefined,
      contentType:
        typeof res?.ContentType === "string" ? res.ContentType : undefined,
      etag: typeof res?.ETag === "string" ? res.ETag : undefined,
    };
  }

  public async deleteObject(storageLocation: string): Promise<void> {
    await this.runWithCircuit(() =>
      this.s3.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: storageLocation })
      )
    );
  }

  // Filer HTTP adapter helpers (for direct streaming & directory inspection)
  private normalizeFilerPath(rawPath: string): string {
    const parts = rawPath
      .split("/")
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    for (const part of parts) {
      if (part === "." || part === ".." || part.includes("..")) {
        throw new Error(`Invalid SeaweedFS Filer path: "${rawPath}"`);
      }
    }
    return `/${parts.join("/")}`;
  }

  public async filerPing(): Promise<boolean> {
    if (!this.filerUrl) return false;
    try {
      const res = await this.fetchImpl(`${this.filerUrl}/?pretty=yes`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  public async filerList(dirPath: string): Promise<Array<{ FullPath: string; FileSize?: number }>> {
    if (!this.filerUrl) {
      throw new SeaweedFsUnavailableError("filer_url_unconfigured");
    }
    const cleanPath = this.normalizeFilerPath(dirPath);
    const res = await this.runWithCircuit(() =>
      this.fetchImpl(`${this.filerUrl}${cleanPath}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      })
    );
    if (!res.ok) {
      throw new Error(`SeaweedFS Filer list failed (${res.status}) for ${cleanPath}`);
    }
    const data = (await res.json()) as {
      Entries?: Array<{ FullPath: string; FileSize?: number }>;
    };
    return Array.isArray(data.Entries) ? data.Entries : [];
  }

  public async filerGetStream(filePath: string): Promise<NodeJS.ReadableStream> {
    if (!this.filerUrl) {
      throw new SeaweedFsUnavailableError("filer_url_unconfigured");
    }
    const cleanPath = this.normalizeFilerPath(filePath);
    const res = await this.runWithCircuit(() =>
      this.fetchImpl(`${this.filerUrl}${cleanPath}`, {
        method: "GET",
        signal: AbortSignal.timeout(30_000),
      })
    );
    if (!res.ok || !res.body) {
      throw new Error(`SeaweedFS Filer stream failed (${res.status}) for ${cleanPath}`);
    }
    return Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
  }

  public close(): void {
    this.s3.destroy?.();
    this.state = "uninitialized";
  }
}
