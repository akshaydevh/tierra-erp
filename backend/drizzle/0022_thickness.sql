-- Slice-thickness checks read from the Qc Dept WhatsApp group (agreed with JP 2026-12-01).
-- QC posts the day's target ("Thickness for MOM / RM : 1.5mm - 1.8mm / FG : 1.2mm - 1.5mm") and, twice a day per
-- stage, an album of ~10 caliper photos captioned "RM thickness" / "FG thickness". Tierra Bot keeps the targets, the
-- photos it saw, each check worked out from a burst of photos, and every reading.
CREATE TABLE "thickness_targets" (
	"id" text PRIMARY KEY NOT NULL,
	"group_jid" text NOT NULL,
	"sender_jid" text,
	"posted_at" timestamp with time zone NOT NULL,
	"ist_date" date NOT NULL,
	"brands" text,
	"rm_min" numeric,
	"rm_max" numeric,
	"rm_mean" numeric,
	"fg_min" numeric,
	"fg_max" numeric,
	"fg_mean" numeric,
	"raw_text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "thickness_targets_group_posted_idx" ON "thickness_targets" USING btree ("group_jid","posted_at");--> statement-breakpoint
-- Every photo (and thickness caption sent as text) from a group with the thickness_watch process. raw is the
-- WhatsApp message without its bytes, enough to download the photo again. check_id: the check that took it.
CREATE TABLE "thickness_posts" (
	"message_id" text PRIMARY KEY NOT NULL,
	"group_jid" text NOT NULL,
	"sender_jid" text NOT NULL,
	"sender_name" text,
	"posted_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"caption" text,
	"raw" jsonb,
	"check_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "thickness_posts_sender_idx" ON "thickness_posts" USING btree ("group_jid","sender_jid","received_at");--> statement-breakpoint
-- One burst of photos. status: reported (numbers worked out), too_few (under 3 readable), not_thickness (Jev and the
-- caption both said these are not caliper photos), unread (no photo reader configured).
CREATE TABLE "thickness_checks" (
	"id" text PRIMARY KEY NOT NULL,
	"group_jid" text NOT NULL,
	"sender_jid" text NOT NULL,
	"sender_name" text,
	"ist_date" date NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"stage" text,
	"stage_source" text,
	"caption" text,
	"jev_choice" text,
	"jev_probability" numeric,
	"target_id" text,
	"band_min" numeric,
	"band_max" numeric,
	"target_mean" numeric,
	"photos" integer NOT NULL,
	"skipped" integer NOT NULL,
	"n" integer,
	"mean" numeric,
	"sd" numeric,
	"min_mm" numeric,
	"max_mm" numeric,
	"out_of_band" integer,
	"expected_off_pct" numeric,
	"off_target" numeric,
	"report_text" text,
	"alert_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "thickness_checks_date_idx" ON "thickness_checks" USING btree ("ist_date");--> statement-breakpoint
CREATE TABLE "thickness_readings" (
	"check_id" text NOT NULL REFERENCES "thickness_checks"("id") ON DELETE CASCADE,
	"seq" integer NOT NULL,
	"message_id" text NOT NULL,
	"value_mm" numeric,
	"status" text NOT NULL,
	"note" text,
	"file_key" text,
	CONSTRAINT "thickness_readings_pk" PRIMARY KEY("check_id","seq")
);
