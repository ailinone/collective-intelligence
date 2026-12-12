-- 0007b — DAG parent edges on persisted collective signals.
-- Textual refs [{round, agentId}]; no self-FK (createMany batch build).
ALTER TABLE "collective_signals" ADD COLUMN "parents" JSONB;
