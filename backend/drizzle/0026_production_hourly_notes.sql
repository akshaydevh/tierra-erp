-- What QC writes beside the figures of an hourly report. bulk_reasons: bulk bags whose line says why they were filled,
-- one per reason ([{"reason": "rippened chips for sorting", "bags": 3}]); notes: remarks such as "(machine count shows
-- variation after power failure)" or "NB: ...". The hourly output post shows the bags added in each hour with their
-- reason and the latest report's notes.
ALTER TABLE "production_hourly_reports" ADD COLUMN "bulk_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "production_hourly_reports" ADD COLUMN "notes" jsonb DEFAULT '[]'::jsonb NOT NULL;
