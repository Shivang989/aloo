import { describe, it, expect, vi } from "vitest";
import {
  resolveArchiveBotToken,
  loadTelegramArchiveConfig,
  validateTelegramArchiveConfig,
  redactTelegramSecrets,
  createTelegramArchiveServiceFromEnv,
  createTelegramBotApiUploader,
  TelegramArchiveService,
  ArchiveManifestStore,
} from "../../src/archive/telegram-archive";
import { loadArchitectureConfig } from "../../src/db/config";

const ARCHIVE_TOKEN = ["123456789", "AAFakeArchiveTokenValue0987654321"].join(":");
const MAIN_TOKEN = ["987654321", "BBFakeMainBotTokenValue1234567890"].join(":");
const FAKE_CHAT_ID = "-1001234567890";
const FAKE_INVITE = "https://t.me/+FakePrivateInviteCode123";

function makeStore(): ArchiveManifestStore {
  const rows: any[] = [];
  return {
    async recordChunk(rec) {
      rows.push(rec);
    },
    async getArchiveChunks(id) {
      return rows.filter((r) => r.archiveId === id);
    },
  };
}

describe("Telegram Archive Environment Configuration, Token Fallback & Redaction", () => {
  it("resolves TELEGRAM_ARCHIVE_BOT_TOKEN first, falls back to BOT_TOKEN, or returns none", () => {
    expect(
      resolveArchiveBotToken({
        TELEGRAM_ARCHIVE_BOT_TOKEN: ARCHIVE_TOKEN,
        BOT_TOKEN: MAIN_TOKEN,
      })
    ).toEqual({ token: ARCHIVE_TOKEN, source: "archive_env" });

    expect(
      resolveArchiveBotToken({
        TELEGRAM_ARCHIVE_BOT_TOKEN: "   ",
        BOT_TOKEN: MAIN_TOKEN,
      })
    ).toEqual({ token: MAIN_TOKEN, source: "main_bot_env" });

    expect(resolveArchiveBotToken({ BOT_TOKEN: MAIN_TOKEN })).toEqual({
      token: MAIN_TOKEN,
      source: "main_bot_env",
    });

    expect(resolveArchiveBotToken({})).toEqual({
      token: undefined,
      source: "none",
    });
  });

  it("uses main BOT_TOKEN fallback in createTelegramArchiveServiceFromEnv() without real uploads", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain(`/bot${MAIN_TOKEN}/sendDocument`);
      expect(url).not.toContain(ARCHIVE_TOKEN);
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 42, document: { file_id: "f42" } } }),
        { status: 200 }
      );
    });

    const svc = createTelegramArchiveServiceFromEnv({
      env: {
        TELEGRAM_ARCHIVE_ENABLED: "true",
        TELEGRAM_ARCHIVE_CHAT_ID: FAKE_CHAT_ID,
        BOT_TOKEN: MAIN_TOKEN,
      },
      manifestStore: makeStore(),
      fetchImpl: fetchMock,
    });

    expect(svc.isEnabled()).toBe(true);
    expect(svc.getSafeStatus()).toMatchObject({
      active: true,
      hasChatId: true,
      hasBotToken: true,
      tokenSource: "main_bot_env",
    });
    expect(JSON.stringify(svc.getSafeStatus())).not.toContain(MAIN_TOKEN);

    const res = await svc.archivePayload({
      archiveType: "pg_dump",
      sourceName: "core.dump.gpg",
      version: "v1",
      data: Buffer.from("encrypted"),
      encrypted: true,
    });
    expect(res.status).toBe("archived");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const archCfg = loadArchitectureConfig({
      TELEGRAM_ARCHIVE_ENABLED: "true",
      TELEGRAM_ARCHIVE_CHAT_ID: FAKE_CHAT_ID,
      BOT_TOKEN: MAIN_TOKEN,
    });
    expect(archCfg.telegramArchive.botTokenConfigured).toBe(true);
    expect(archCfg.telegramArchive.tokenSource).toBe("main_bot_env");
    expect(JSON.stringify(archCfg)).not.toContain(MAIN_TOKEN);
  });

  it("prefers explicit TELEGRAM_ARCHIVE_BOT_TOKEN over BOT_TOKEN", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain(`/bot${ARCHIVE_TOKEN}/sendDocument`);
      expect(url).not.toContain(MAIN_TOKEN);
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 55, document: { file_id: "f55" } } }),
        { status: 200 }
      );
    });

    const svc = createTelegramArchiveServiceFromEnv({
      env: {
        TELEGRAM_ARCHIVE_ENABLED: "true",
        TELEGRAM_ARCHIVE_CHAT_ID: FAKE_CHAT_ID,
        TELEGRAM_ARCHIVE_BOT_TOKEN: ARCHIVE_TOKEN,
        BOT_TOKEN: MAIN_TOKEN,
      },
      manifestStore: makeStore(),
      fetchImpl: fetchMock,
    });

    expect(svc.getSafeStatus().tokenSource).toBe("archive_env");
    expect((await svc.archivePayload({
      archiveType: "pg_dump",
      sourceName: "core.dump.gpg",
      version: "v1",
      data: Buffer.from("encrypted"),
      encrypted: true,
    })).status).toBe("archived");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("disables gracefully when env vars or both tokens are missing", async () => {
    const store = makeStore();
    const unsetSvc = createTelegramArchiveServiceFromEnv({ env: {}, manifestStore: store });
    expect(unsetSvc.isEnabled()).toBe(false);
    expect(unsetSvc.getSafeStatus()).toMatchObject({
      active: false,
      reason: "disabled_by_env",
      tokenSource: "none",
    });

    const missingChat = createTelegramArchiveServiceFromEnv({
      env: { TELEGRAM_ARCHIVE_ENABLED: "true", BOT_TOKEN: MAIN_TOKEN },
      manifestStore: store,
    });
    expect(missingChat.isEnabled()).toBe(false);
    expect(missingChat.getSafeStatus().reason).toBe("missing_chat_id");

    const missingBothTokens = createTelegramArchiveServiceFromEnv({
      env: { TELEGRAM_ARCHIVE_ENABLED: "true", TELEGRAM_ARCHIVE_CHAT_ID: FAKE_CHAT_ID },
      manifestStore: store,
    });
    expect(missingBothTokens.isEnabled()).toBe(false);
    expect(missingBothTokens.getSafeStatus()).toMatchObject({
      active: false,
      reason: "missing_bot_token",
      hasChatId: true,
      hasBotToken: false,
      tokenSource: "none",
    });
  });

  it("rejects invite links and malformed explicit override tokens without silent fallback", () => {
    const inviteCfg = loadTelegramArchiveConfig({
      TELEGRAM_ARCHIVE_ENABLED: "true",
      TELEGRAM_ARCHIVE_CHAT_ID: FAKE_INVITE,
      BOT_TOKEN: MAIN_TOKEN,
    });
    expect(validateTelegramArchiveConfig(inviteCfg, { requireBotToken: true })).toEqual({
      active: false,
      reason: "invalid_chat_id_format",
    });

    const badOverride = createTelegramArchiveServiceFromEnv({
      env: {
        TELEGRAM_ARCHIVE_ENABLED: "true",
        TELEGRAM_ARCHIVE_CHAT_ID: FAKE_CHAT_ID,
        TELEGRAM_ARCHIVE_BOT_TOKEN: "not-a-valid-token",
        BOT_TOKEN: MAIN_TOKEN,
      },
      manifestStore: makeStore(),
    });
    expect(badOverride.isEnabled()).toBe(false);
    expect(badOverride.getSafeStatus()).toMatchObject({
      active: false,
      reason: "invalid_bot_token_format",
      tokenSource: "archive_env",
    });
  });

  it("allows custom uploader without any bot token", async () => {
    const store = makeStore();
    const customSvc = new TelegramArchiveService({
      config: loadTelegramArchiveConfig({
        TELEGRAM_ARCHIVE_ENABLED: "true",
        TELEGRAM_ARCHIVE_CHAT_ID: FAKE_CHAT_ID,
      }),
      manifestStore: store,
      uploader: {
        async uploadDocument() {
          return { messageId: 11, fileId: "custom_file" };
        },
      },
    });
    expect(customSvc.isEnabled()).toBe(true);
    const res = await customSvc.archivePayload({
      archiveType: "export",
      sourceName: "data.gpg",
      version: "v1",
      data: Buffer.from("encrypted"),
      encrypted: true,
    });
    expect(res.status).toBe("archived");
  });

  it("redacts bot tokens, chat IDs, and invite links from thrown errors and logs", async () => {
    const leaked = `GET https://api.telegram.org/bot${MAIN_TOKEN}/sendDocument chat=${FAKE_CHAT_ID} join=${FAKE_INVITE}`;
    const cleaned = redactTelegramSecrets(leaked, [MAIN_TOKEN, FAKE_CHAT_ID]);
    expect(cleaned).not.toContain(MAIN_TOKEN);
    expect(cleaned).not.toContain(FAKE_CHAT_ID);
    expect(cleaned).not.toContain("FakePrivateInviteCode123");

    const uploader = createTelegramBotApiUploader({
      botToken: MAIN_TOKEN,
      fetchImpl: vi.fn(async () => {
        throw new Error(leaked);
      }),
    });
    const svc = new TelegramArchiveService({
      config: loadTelegramArchiveConfig({
        TELEGRAM_ARCHIVE_ENABLED: "true",
        TELEGRAM_ARCHIVE_CHAT_ID: FAKE_CHAT_ID,
        BOT_TOKEN: MAIN_TOKEN,
      }),
      manifestStore: makeStore(),
      uploader,
    });
    const failed = await svc.tryArchiveBackup({
      archiveType: "pg_dump",
      sourceName: "core.dump.gpg",
      version: "v1",
      data: Buffer.from("encrypted"),
      encrypted: true,
    });
    expect(failed.status).toBe("failed");
    expect(failed.error).not.toContain(MAIN_TOKEN);
    expect(failed.error).not.toContain(FAKE_CHAT_ID);
    expect(failed.error).not.toContain("FakePrivateInviteCode123");
  });
});
