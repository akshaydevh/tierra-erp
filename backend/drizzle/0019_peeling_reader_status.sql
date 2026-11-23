-- What the factory peeling reader last told us about itself: whether the weighing PC is on (it is switched off
-- after each day's peeling), how far live and history sending have got, and its last error.
-- last_seen_at going stale means the reader itself has stopped, as opposed to the PC being off.
CREATE TABLE "peeling_readers" (
	"source" text PRIMARY KEY NOT NULL,
	"pc_state" text NOT NULL,
	"pc_since" timestamp with time zone NOT NULL,
	"live_s_no" bigint NOT NULL,
	"history_s_no" bigint NOT NULL,
	"history_done" boolean NOT NULL,
	"last_error" text,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "peeling_readers_pc_state_check" CHECK ("peeling_readers"."pc_state" in ('on', 'off'))
);
