-- QC posts each product as it finishes on the line ("P3 Let's Try 54g completed"). completed keeps those of a run as
-- [{"name": "letstry", "grams": 54}]; paused_at is set while every product of the run's latest report is completed (a
-- changeover to the next product, or the end): Tierra AI does not ask for a report or tell the admin and manager then,
-- until the next report or "Production started" (agreed 2026-12-04).
ALTER TABLE "production_hourly_runs" ADD COLUMN "completed" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "production_hourly_runs" ADD COLUMN "paused_at" timestamp with time zone;
