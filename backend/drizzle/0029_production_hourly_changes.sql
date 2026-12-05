-- QC deletes or edits a report on WhatsApp (5 Dec 2026: a report with a typo deleted at 12:16 and posted again at
-- 12:38). deleted_at: the report is left out of its run, and the next report is linked to the one before it;
-- edited_at: the report was read again from its new text. Both are kept so the next post can say so.
ALTER TABLE "production_hourly_reports" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "production_hourly_reports" ADD COLUMN "edited_at" timestamp with time zone;
