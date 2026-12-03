-- Production stops logged from a WhatsApp group with the production_stops process (agreed with JP 2026-12-03).
-- QC posts "Production stopped (due to …)" and later "Restarted". Tierra Bot keeps one row per stop: when it stopped and
-- restarted, the minutes in between, who posted, the cause (in the stop post, a follow-up post or a reply to the bot)
-- and what was done to fix it (a reply to the bot). Packing machine (P1–P3) stops are not counted.
-- status: open; restarted; completed ("Production completed" came before any restart); superseded (a new stop came
-- with no restart posted for this one); stale (no restart within 12 h). last_question: what Tierra Bot last asked
-- in the group (cause or fix), so a cause posted later is followed by the fix question only once.
CREATE TABLE "production_stops" (
	"id" text PRIMARY KEY NOT NULL,
	"group_jid" text NOT NULL,
	"ist_date" date NOT NULL,
	"status" text NOT NULL,
	"stopped_at" timestamp with time zone NOT NULL,
	"stop_message_id" text NOT NULL,
	"stop_text" text NOT NULL,
	"stopped_by_jid" text NOT NULL,
	"stopped_by_name" text,
	"cause" text,
	"cause_source" text,
	"cause_message_id" text,
	"cause_by_jid" text,
	"restarted_at" timestamp with time zone,
	"restart_message_id" text,
	"restart_text" text,
	"restarted_by_jid" text,
	"restarted_by_name" text,
	"minutes" numeric,
	"fix" text,
	"fix_message_id" text,
	"fix_by_jid" text,
	"last_question" text,
	"reminded_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_stops_stop_message_unique" UNIQUE("stop_message_id")
);--> statement-breakpoint
CREATE INDEX "production_stops_group_status_idx" ON "production_stops" USING btree ("group_jid","status","stopped_at");--> statement-breakpoint
CREATE INDEX "production_stops_date_idx" ON "production_stops" USING btree ("ist_date");
