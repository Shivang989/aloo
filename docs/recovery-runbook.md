# ALOO PostgreSQL Backup, Verification & Recovery Runbook

## Targets
- **RPO (Recovery Point Objective):** ~24 hours (nightly R2 dump; tighter once PITR/`pgBackRest` is added on dedicated Postgres).
- **RTO (Recovery Time Objective):** ~15–30 minutes for manual restore and Hugging Face secret cutover.

## Restore Procedure (from Cloudflare R2)
1. Download the latest `.dump.gpg` and `.sha256` files from R2.
2. Verify checksum: `sha256sum -c aloo_core-<timestamp>.dump.gpg.sha256`.
3. Decrypt: `gpg --decrypt --output aloo_core.dump aloo_core-<timestamp>.dump.gpg`.
4. Provision a clean PostgreSQL database (`NEW_CORE_DATABASE_URL`).
5. Restore: `pg_restore --no-owner --no-acl --dbname="$NEW_CORE_DATABASE_URL" aloo_core.dump`.
6. Run `verifyRestoredCoreDatabase(NEW_CORE_DATABASE_URL)` and confirm:
   - `ok === true`
   - `negativeBalanceUsers === 0`
   - `usersCount` and `txCount` match expected ranges.
7. Run `npm run migrate` against the restored database to ensure latest schema version.
8. Update `CORE_DATABASE_URL` in both local `.env` and Hugging Face Space Secrets, then restart the Space.
9. Verify `/readyz` returns `200` with `aloo_core: "connected"`.

## Retention Policy
- Keep **backups** (disaster recovery) separate from **historical archives**.
- Recommended R2 lifecycle: 14 daily, 8 weekly, 6 monthly snapshots.
- Do not treat unverified backups or read replicas as independent backups.
