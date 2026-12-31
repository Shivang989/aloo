import crypto from "crypto";
import type { PgPoolLike } from "../db/clients/postgres-pool";
import { computeSha256Hex, constantTimeHexEquals } from "../ddlm/integrity-checker";
import { logger } from "../observability/logger";

// Default 45 MiB stays safely below standard hosted Telegram Bot API (~50 MB) upload limit.
export const DEFAULT_MAX_CHUNK_BYTES = 45 * 1024 * 1024;

const TELEGRAM_CHAT_ID_RE = /^-?\d+$/;
const TELEGRAM_BOT_TOKEN_RE = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;

export type ArchiveTokenSource = "archive_env" | "main_bot_env" | "none";

export type ArchiveValidationReason =
  | "ready"
  | "disabled_by_env"
  | "missing_chat_id"
  | "invalid_chat_id_format"
  | "missing_bot_token"
  | "invalid_bot_token_format"
  | "missing_uploader_or_store";

export interface TelegramArchiveConfig {
  enabled: boolean;
  chatId: string;
  botToken?: string;
  tokenSource?: ArchiveTokenSource;
  maxChunkBytes: number;
  requireEncrypted: boolean;
  maxUploadRetries: number;
}

export interface ArchiveValidationResult {
  active: boolean;
  reason: ArchiveValidationReason;
}

export interface TelegramArchiveSafeStatus {
  active: boolean;
  enabledFlag: boolean;
  reason: ArchiveValidationReason;
  hasChatId: boolean;
  hasBotToken: boolean;
  tokenSource: ArchiveTokenSource;
  requireEncrypted: boolean;
  maxChunkBytes: number;
}

export function resolveArchiveBotToken(
  env: NodeJS.ProcessEnv = process.env
): { token: string | undefined; source: ArchiveTokenSource } {
  const archiveToken = (env.TELEGRAM_ARCHIVE_BOT_TOKEN || "").trim();
  if (archiveToken) {
    return { token: archiveToken, source: "archive_env" };
  }
  const mainToken = (env.BOT_TOKEN || "").trim();
  if (mainToken) {
    return { token: mainToken, source: "main_bot_env" };
  }
  return { token: undefined, source: "none" };
}

export function redactTelegramSecrets(
  input: string,
  extraSecrets: Array<string | undefined> = []
): string {
  let out = input;
  const literals = extraSecrets
    .map((s) => (s || "").trim())
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);

  for (const secret of literals) {
    out = out.split(secret).join("[REDACTED]");
  }

  return out
    .replace(/\/bot\d+:[A-Za-z0-9_-]+/gi, "/bot[REDACTED]")
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_TOKEN]")
    .replace(
      /https?:\/\/(?:t\.me|telegram\.me)\/(?:joinchat\/|\+)[A-Za-z0-9_-]+/gi,
      "[REDACTED_INVITE_LINK]"
    );
}

export function loadTelegramArchiveConfig(
  env: NodeJS.ProcessEnv = process.env
): TelegramArchiveConfig {
  const maxChunkRaw = Number.parseInt((env.TELEGRAM_ARCHIVE_MAX_CHUNK_BYTES || "").trim(), 10);
  const resolved = resolveArchiveBotToken(env);
  return {
    enabled: (env.TELEGRAM_ARCHIVE_ENABLED || "false").trim().toLowerCase() === "true",
    chatId: (env.TELEGRAM_ARCHIVE_CHAT_ID || "").trim(),
    botToken: resolved.token,
    tokenSource: resolved.source,
    maxChunkBytes:
      Number.isInteger(maxChunkRaw) && maxChunkRaw > 0
        ? maxChunkRaw
        : DEFAULT_MAX_CHUNK_BYTES,
    requireEncrypted:
      (env.TELEGRAM_ARCHIVE_REQUIRE_ENCRYPTED || "true").trim().toLowerCase() !== "false",
    maxUploadRetries: 3,
  };
}

export function validateTelegramArchiveConfig(
  config: TelegramArchiveConfig,
  options: { requireBotToken?: boolean } = {}
): ArchiveValidationResult {
  if (!config.enabled) {
    return { active: false, reason: "disabled_by_env" };
  }

  const chatId = (config.chatId || "").trim();
  if (!chatId) {
    return { active: false, reason: "missing_chat_id" };
  }
  if (!TELEGRAM_CHAT_ID_RE.test(chatId)) {
    return { active: false, reason: "invalid_chat_id_format" };
  }

  const botToken = (config.botToken || "").trim();
  if (options.requireBotToken && !botToken) {
    return { active: false, reason: "missing_bot_token" };
  }
  if (botToken && !TELEGRAM_BOT_TOKEN_RE.test(botToken)) {
    return { active: false, reason: "invalid_bot_token_format" };
  }

  return { active: true, reason: "ready" };
}

export interface ArchiveManifestRecord {
  archiveId: string;
  chunkIndex: number;
  chunkTotal: number;
  archiveType: string;
  sourceName: string;
  version: string;
  sizeBytes: number;
  chunkSha256: string;
  fullSha256: string;
  encrypted: boolean;
  telegramChatId: string;
  telegramMessageId: number;
  telegramFileId: string | null;
  createdAt: number;
}

export interface ArchiveManifestStore {
  recordChunk(rec: ArchiveManifestRecord): Promise<void>;
  getArchiveChunks(archiveId: string): Promise<ArchiveManifestRecord[]>;
}

export class PostgresArchiveManifestStore implements ArchiveManifestStore {
  private readonly pool: PgPoolLike;

  constructor(pool: PgPoolLike) {
    this.pool = pool;
  }

  public async recordChunk(rec: ArchiveManifestRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO archive_manifest (
         archive_id, chunk_index, chunk_total, archive_type, source_name, version,
         size_bytes, chunk_sha256, full_sha256, encrypted, telegram_chat_id,
         telegram_message_id, telegram_file_id, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (archive_id, chunk_index) DO UPDATE SET
         telegram_message_id = EXCLUDED.telegram_message_id,
         telegram_file_id = EXCLUDED.telegram_file_id,
         chunk_sha256 = EXCLUDED.chunk_sha256`,
      [
        rec.archiveId,
        rec.chunkIndex,
        rec.chunkTotal,
        rec.archiveType,
        rec.sourceName,
        rec.version,
        rec.sizeBytes,
        rec.chunkSha256,
        rec.fullSha256,
        rec.encrypted ? 1 : 0,
        rec.telegramChatId,
        rec.telegramMessageId,
        rec.telegramFileId,
        rec.createdAt,
      ]
    );
  }

  public async getArchiveChunks(archiveId: string): Promise<ArchiveManifestRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM archive_manifest WHERE archive_id = $1 ORDER BY chunk_index ASC`,
      [archiveId]
    );
    return res.rows.map((r) => ({
      archiveId: String(r.archive_id),
      chunkIndex: Number(r.chunk_index ?? 0),
      chunkTotal: Number(r.chunk_total ?? 1),
      archiveType: String(r.archive_type),
      sourceName: String(r.source_name),
      version: String(r.version),
      sizeBytes: Number(r.size_bytes ?? 0),
      chunkSha256: String(r.chunk_sha256),
      fullSha256: String(r.full_sha256),
      encrypted: Number(r.encrypted ?? 1) !== 0,
      telegramChatId: String(r.telegram_chat_id),
      telegramMessageId: Number(r.telegram_message_id ?? 0),
      telegramFileId:
        r.telegram_file_id === null || r.telegram_file_id === undefined
          ? null
          : String(r.telegram_file_id),
      createdAt: Number(r.created_at ?? 0),
    }));
  }
}

export interface TelegramUploadRequest {
  chatId: string;
  filename: string;
  caption: string;
  data: Buffer;
}

export interface TelegramUploadResponse {
  messageId: number;
  fileId: string | null;
}

export interface TelegramDocumentUploader {
  uploadDocument(req: TelegramUploadRequest): Promise<TelegramUploadResponse>;
}

export function splitBufferIntoChunks(data: Buffer, maxChunkBytes: number): Buffer[] {
  if (!Number.isInteger(maxChunkBytes) || maxChunkBytes < 1) {
    throw new Error(`Invalid maxChunkBytes=${maxChunkBytes}`);
  }
  if (data.byteLength === 0) return [Buffer.alloc(0)];
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < data.byteLength; offset += maxChunkBytes) {
    chunks.push(data.subarray(offset, Math.min(offset + maxChunkBytes, data.byteLength)));
  }
  return chunks;
}

export function reassembleAndVerifyChunks(
  chunks: Array<{ chunkIndex: number; data: Buffer; expectedChunkSha256: string }>,
  expectedFullSha256: string
): { ok: boolean; data: Buffer | null; issues: string[] } {
  const issues: string[] = [];
  const sorted = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].chunkIndex !== i) {
      issues.push(`missing_or_out_of_order_chunk: expected=${i}, got=${sorted[i].chunkIndex}`);
    }
    const actualChunkHash = computeSha256Hex(sorted[i].data);
    if (!constantTimeHexEquals(sorted[i].expectedChunkSha256, actualChunkHash)) {
      issues.push(`chunk_checksum_mismatch at index=${sorted[i].chunkIndex}`);
    }
  }
  if (issues.length > 0) return { ok: false, data: null, issues };
  const merged = Buffer.concat(sorted.map((c) => c.data));
  const actualFullHash = computeSha256Hex(merged);
  if (!constantTimeHexEquals(expectedFullSha256, actualFullHash)) {
    return { ok: false, data: null, issues: ["full_archive_checksum_mismatch"] };
  }
  return { ok: true, data: merged, issues: [] };
}

export function verifyManifestCompleteness(
  records: ArchiveManifestRecord[]
): { ok: boolean; issues: string[] } {
  if (records.length === 0) return { ok: false, issues: ["empty_manifest"] };
  const sorted = [...records].sort((a, b) => a.chunkIndex - b.chunkIndex);
  const expectedTotal = sorted[0].chunkTotal;
  const fullSha = sorted[0].fullSha256;
  const issues: string[] = [];

  if (sorted.length !== expectedTotal) {
    issues.push(`chunk_count_mismatch: expected=${expectedTotal}, found=${sorted.length}`);
  }
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].chunkIndex !== i) {
      issues.push(`missing_chunk_index=${i}`);
    }
    if (sorted[i].chunkTotal !== expectedTotal) {
      issues.push(`inconsistent_chunk_total at index=${i}`);
    }
    if (!constantTimeHexEquals(sorted[i].fullSha256, fullSha)) {
      issues.push(`inconsistent_full_sha256 at index=${i}`);
    }
    if (!sorted[i].telegramMessageId) {
      issues.push(`missing_message_id at index=${i}`);
    }
  }
  return { ok: issues.length === 0, issues };
}

function bufferToSafeBlob(buf: Buffer): Blob {
  const copy = new ArrayBuffer(buf.byteLength);
  new Uint8Array(copy).set(buf);
  return new Blob([copy], { type: "application/octet-stream" });
}

export function createTelegramBotApiUploader(params: {
  botToken: string;
  apiBaseUrl?: string;
  maxRetries?: number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  sleepFn?: (ms: number) => Promise<void>;
}): TelegramDocumentUploader {
  const token = params.botToken.trim();
  if (!token) {
    throw new Error("Telegram archive bot token is required for Bot API uploads.");
  }
  const baseUrl = (params.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
  const maxRetries = Math.max(0, params.maxRetries ?? 3);
  const fetchImpl = params.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const sleepFn =
    params.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  return {
    async uploadDocument(req: TelegramUploadRequest): Promise<TelegramUploadResponse> {
      const secrets = [token, req.chatId];
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const form = new FormData();
        form.append("chat_id", req.chatId);
        form.append("caption", req.caption);
        form.append("document", bufferToSafeBlob(req.data), req.filename);

        let res: Response;
        try {
          res = await fetchImpl(`${baseUrl}/bot${token}/sendDocument`, {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(60_000),
          });
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Telegram archive upload request failed: ${redactTelegramSecrets(rawMsg, secrets)}`
          );
        }

        const body = (await res.json()) as {
          ok?: boolean;
          description?: string;
          parameters?: { retry_after?: number };
          result?: { message_id?: number; document?: { file_id?: string } };
        };

        if (res.ok && body.ok && body.result?.message_id) {
          return {
            messageId: Number(body.result.message_id),
            fileId: body.result.document?.file_id ?? null,
          };
        }

        if (res.status === 429 && attempt < maxRetries) {
          const retrySec = Math.max(1, Math.min(body.parameters?.retry_after ?? 2, 30));
          await sleepFn(retrySec * 1000);
          continue;
        }

        const safeDesc = redactTelegramSecrets(body.description || "unknown_error", secrets);
        throw new Error(`Telegram archive upload failed (${res.status}): ${safeDesc}`);
      }
      throw new Error("Telegram archive upload exhausted retries.");
    },
  };
}

export interface ArchiveUploadResult {
  status: "archived" | "disabled" | "failed";
  reason?: ArchiveValidationReason;
  archiveId?: string;
  fullSha256?: string;
  chunksUploaded?: number;
  manifest?: ArchiveManifestRecord[];
  error?: string;
}

export class TelegramArchiveService {
  private readonly cfg: TelegramArchiveConfig;
  private readonly tokenSource: ArchiveTokenSource;
  private readonly uploader: TelegramDocumentUploader | null;
  private readonly manifestStore: ArchiveManifestStore | null;
  private readonly nowSec: () => number;
  private readonly validation: ArchiveValidationResult;

  constructor(params: {
    config: TelegramArchiveConfig;
    uploader?: TelegramDocumentUploader | null;
    manifestStore?: ArchiveManifestStore | null;
    nowSec?: () => number;
    requireBotToken?: boolean;
  }) {
    this.cfg = params.config;
    this.tokenSource =
      params.config.tokenSource ??
      ((params.config.botToken || "").trim() ? "archive_env" : "none");
    this.uploader = params.uploader ?? null;
    this.manifestStore = params.manifestStore ?? null;
    this.nowSec = params.nowSec ?? (() => Math.floor(Date.now() / 1000));

    const requireBotToken = params.requireBotToken ?? (!this.uploader && this.cfg.enabled);
    const check = validateTelegramArchiveConfig(this.cfg, { requireBotToken });
    if (check.active && (!this.uploader || !this.manifestStore)) {
      this.validation = { active: false, reason: "missing_uploader_or_store" };
    } else {
      this.validation = check;
    }

    if (!this.validation.active) {
      if (this.cfg.enabled) {
        logger.warn("telegram_archive_disabled_config", {
          reason: this.validation.reason,
          hasChatId: Boolean(this.cfg.chatId.trim()),
          authReady: Boolean((this.cfg.botToken || "").trim()),
          authSource: this.tokenSource,
        });
      } else {
        logger.info("telegram_archive_disabled", {
          reason: this.validation.reason,
        });
      }
    }
  }

  public isEnabled(): boolean {
    return this.validation.active;
  }

  public getSafeStatus(): TelegramArchiveSafeStatus {
    return {
      active: this.validation.active,
      enabledFlag: this.cfg.enabled,
      reason: this.validation.reason,
      hasChatId: Boolean((this.cfg.chatId || "").trim()),
      hasBotToken: Boolean((this.cfg.botToken || "").trim()),
      tokenSource: this.tokenSource,
      requireEncrypted: this.cfg.requireEncrypted,
      maxChunkBytes: this.cfg.maxChunkBytes,
    };
  }

  public async archivePayload(params: {
    archiveType: string;
    sourceName: string;
    version: string;
    data: Buffer;
    encrypted: boolean;
  }): Promise<ArchiveUploadResult> {
    if (!this.validation.active) {
      return { status: "disabled", reason: this.validation.reason };
    }
    if (this.cfg.requireEncrypted && !params.encrypted) {
      throw new Error("Refusing unencrypted archive upload while requireEncrypted=true.");
    }
    if (!this.uploader || !this.manifestStore) {
      return { status: "disabled", reason: "missing_uploader_or_store" };
    }

    const archiveId = `arc_${crypto.randomBytes(10).toString("hex")}`;
    const fullSha256 = computeSha256Hex(params.data);
    const chunks = splitBufferIntoChunks(params.data, this.cfg.maxChunkBytes);
    const manifest: ArchiveManifestRecord[] = [];
    const createdAt = this.nowSec();
    const secrets = [this.cfg.botToken, this.cfg.chatId];

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const chunkSha256 = computeSha256Hex(chunk);
      const partSuffix =
        chunks.length > 1
          ? `.part${String(i + 1).padStart(3, "0")}of${String(chunks.length).padStart(3, "0")}`
          : "";
      const safeName = params.sourceName.replace(/[^a-zA-Z0-9._-]/g, "_");
      const filename = `${safeName}${partSuffix}`;
      const caption = [
        `archive_id=${archiveId}`,
        `type=${params.archiveType}`,
        `ver=${params.version}`,
        `chunk=${i + 1}/${chunks.length}`,
        `sha256=${chunkSha256.slice(0, 16)}`,
      ].join(" ");

      let uploaded: TelegramUploadResponse;
      try {
        uploaded = await this.uploader.uploadDocument({
          chatId: this.cfg.chatId,
          filename,
          caption,
          data: chunk,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(redactTelegramSecrets(msg, secrets));
      }

      const rec: ArchiveManifestRecord = {
        archiveId,
        chunkIndex: i,
        chunkTotal: chunks.length,
        archiveType: params.archiveType,
        sourceName: params.sourceName,
        version: params.version,
        sizeBytes: chunk.byteLength,
        chunkSha256,
        fullSha256,
        encrypted: params.encrypted,
        telegramChatId: this.cfg.chatId,
        telegramMessageId: uploaded.messageId,
        telegramFileId: uploaded.fileId,
        createdAt,
      };
      await this.manifestStore.recordChunk(rec);
      manifest.push(rec);
    }

    return {
      status: "archived",
      archiveId,
      fullSha256,
      chunksUploaded: manifest.length,
      manifest,
    };
  }

  // Non-blocking wrapper: Telegram outages never disrupt Primary or Parent operations.
  public async tryArchiveBackup(params: {
    archiveType: string;
    sourceName: string;
    version: string;
    data: Buffer;
    encrypted: boolean;
  }): Promise<ArchiveUploadResult> {
    try {
      return await this.archivePayload(params);
    } catch (err) {
      const msg = redactTelegramSecrets(
        err instanceof Error ? err.message : String(err),
        [this.cfg.botToken, this.cfg.chatId]
      );
      logger.warn("telegram_archive_failed_nonfatal", {
        sourceName: params.sourceName,
        error: msg,
      });
      return { status: "failed", error: msg };
    }
  }
}

export function createTelegramArchiveServiceFromEnv(params: {
  env?: NodeJS.ProcessEnv;
  manifestStore?: ArchiveManifestStore | null;
  apiBaseUrl?: string;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  sleepFn?: (ms: number) => Promise<void>;
  nowSec?: () => number;
} = {}): TelegramArchiveService {
  const config = loadTelegramArchiveConfig(params.env ?? process.env);
  const check = validateTelegramArchiveConfig(config, { requireBotToken: true });
  if (!check.active || !params.manifestStore) {
    return new TelegramArchiveService({
      config,
      manifestStore: params.manifestStore ?? null,
      uploader: null,
      requireBotToken: true,
      nowSec: params.nowSec,
    });
  }

  const uploader = createTelegramBotApiUploader({
    botToken: config.botToken!,
    apiBaseUrl: params.apiBaseUrl,
    maxRetries: config.maxUploadRetries,
    fetchImpl: params.fetchImpl,
    sleepFn: params.sleepFn,
  });

  return new TelegramArchiveService({
    config,
    manifestStore: params.manifestStore,
    uploader,
    requireBotToken: true,
    nowSec: params.nowSec,
  });
}
