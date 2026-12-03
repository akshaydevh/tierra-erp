-- A stop is logged only with the time stopped, a specific reason for stopping and what was specifically rectified
-- (agreed with JP 2026-12-03). Each answer is checked (TypeSafe, or the rules without it): *_clear says whether the
-- reason / the fix is specific (null: not checked yet), cause_category sorts the reason for reports, *_asks counts
-- Tierra Bot's questions about each (at most 3), asked_at is when it last asked (an unanswered question is asked again
-- 30 min later) and logged_at is when all three were in.
ALTER TABLE "production_stops" ADD COLUMN "cause_clear" boolean;--> statement-breakpoint
ALTER TABLE "production_stops" ADD COLUMN "cause_category" text;--> statement-breakpoint
ALTER TABLE "production_stops" ADD COLUMN "cause_asks" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "production_stops" ADD COLUMN "fix_clear" boolean;--> statement-breakpoint
ALTER TABLE "production_stops" ADD COLUMN "fix_asks" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "production_stops" ADD COLUMN "asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "production_stops" ADD COLUMN "logged_at" timestamp with time zone;
