-- Hourly production reports read from a WhatsApp group with the production_hourly process (agreed with JP 2026-12-03).
-- QC posts a cumulative report about every hour ("Production report from 9:45am to till now", packs, bulk bags,
-- "Total production = … kg"). Tierra Bot keeps each report with the kg since the run's previous report, and posts
-- that hour's output to the groups with the production_hourly_report process.
-- A run starts at QC's "Production started" (or its first report) and ends at a report whose header closes it
-- ("to 11:45 pm"). While a run is open the clock runs from its latest report: 65 min with no report, Tierra Bot asks
-- in the group (again every 65 min, at most 3 times); at 75 min it tags the admin and the manager, once.
-- status: open; closed (a closing report came); stale (no report for 20 h).
CREATE TABLE "production_hourly_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"group_jid" text NOT NULL,
	"message_id" text NOT NULL,
	"posted_at" timestamp with time zone NOT NULL,
	"ist_date" date NOT NULL,
	"sender_jid" text NOT NULL,
	"sender_name" text,
	"from_text" text,
	"closing" boolean DEFAULT false NOT NULL,
	"total_kg" numeric NOT NULL,
	"total_from_lines" boolean DEFAULT false NOT NULL,
	"bulk_bags" numeric,
	"bulk_kg" numeric,
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"previous_id" text,
	"delta_kg" numeric,
	"minutes" numeric,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_hourly_reports_message_unique" UNIQUE("message_id")
);--> statement-breakpoint
CREATE INDEX "production_hourly_reports_group_posted_idx" ON "production_hourly_reports" USING btree ("group_jid","posted_at");--> statement-breakpoint
CREATE INDEX "production_hourly_reports_date_idx" ON "production_hourly_reports" USING btree ("ist_date");--> statement-breakpoint
CREATE TABLE "production_hourly_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"group_jid" text NOT NULL,
	"ist_date" date NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"start_source" text NOT NULL,
	"start_message_id" text NOT NULL,
	"anchor_at" timestamp with time zone NOT NULL,
	"last_report_id" text,
	"last_reporter_jid" text,
	"last_reporter_name" text,
	"asks" integer DEFAULT 0 NOT NULL,
	"escalated_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "production_hourly_runs_group_started_idx" ON "production_hourly_runs" USING btree ("group_jid","started_at");
