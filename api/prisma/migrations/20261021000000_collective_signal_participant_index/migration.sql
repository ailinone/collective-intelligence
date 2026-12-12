-- 0007a — branch identity on persisted collective signals.
-- Additive/nullable: no backfill needed, zero downtime.
ALTER TABLE "collective_signals" ADD COLUMN "participant_index" INTEGER;
