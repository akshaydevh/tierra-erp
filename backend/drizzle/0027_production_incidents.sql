-- Production incidents (agreed with JP 2026-12-04): besides the line's stops, the table keeps QC's other incident posts.
-- kind: production_stop (the line), machine_stop (a packing machine; machine says which, "P1" or "P1+P2"), or an
-- incident with no restart: late_start, metal, air_leak, weight, sealing, print, machine_fault, clusters, ripened_chips,
-- oily_chips, overcooked_chips, undercooked_chips, pouches_dumped, chips_held. For those, stopped_at is when it was
-- posted, status is 'reported', and the reason and what was done are asked about 15 min after the post. A power cut
-- is kept with no question asked.
ALTER TABLE "production_stops" ADD COLUMN "kind" text DEFAULT 'production_stop' NOT NULL;--> statement-breakpoint
ALTER TABLE "production_stops" ADD COLUMN "machine" text;--> statement-breakpoint
CREATE INDEX "production_stops_group_kind_idx" ON "production_stops" USING btree ("group_jid","kind","stopped_at");
