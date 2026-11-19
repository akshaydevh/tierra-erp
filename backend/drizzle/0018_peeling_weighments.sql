-- Weighments read from the peeling-area weighing PC (RLWSIL Weighing Soft, table T_Trans_Final).
-- A reader on the factory LAN posts new rows to /ingest/peeling. (source, s_no) is the weighing
-- software's own running number, so a row sent twice lands once.
-- raw keeps every filled-in column as sent: which column names the peeler is not confirmed yet.
CREATE TABLE "peeling_weighments" (
	"source" text NOT NULL,
	"s_no" bigint NOT NULL,
	"ticket_no" text,
	"weighed_at" timestamp with time zone NOT NULL,
	"card_no" text,
	"product" text,
	"net_kg" numeric,
	"gross_kg" numeric,
	"tare_kg" numeric,
	"raw" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "peeling_weighments_pk" PRIMARY KEY("source","s_no")
);--> statement-breakpoint
CREATE INDEX "peeling_weighments_weighed_at_idx" ON "peeling_weighments" USING btree ("weighed_at");
