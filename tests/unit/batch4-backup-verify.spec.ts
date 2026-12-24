import { describe, it, expect } from "vitest";
import { evaluateLedgerInvariants } from "../../src/database/backup-verify";

describe("Batch 4: Backup Verification Invariants", () => {
  it("passes when restored database has valid counts and zero negative balances", () => {
    const res = evaluateLedgerInvariants({
      usersCount: 150,
      txCount: 1200,
      negativeBalanceUsers: 0,
      outboxDeadLetters: 0,
    });
    expect(res.ok).toBe(true);
    expect(res.issues).toEqual([]);
  });

  it("fails verification when negative balances exist in restored data", () => {
    const res = evaluateLedgerInvariants({
      usersCount: 150,
      txCount: 1200,
      negativeBalanceUsers: 2,
      outboxDeadLetters: 1,
    });
    expect(res.ok).toBe(false);
    expect(res.issues[0]).toContain("negative balance");
  });
});
