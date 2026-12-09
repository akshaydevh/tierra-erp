-- Agent turns (per-turn tracing, 2026-12-09): one row for each question the tool loop answered, failed to answer or
-- crashed on, so a bad answer can be read back afterwards and turned into an eval case (npm run turns).
-- status: answered; failed (the fallback line went out: out of time, an empty answer, a model error); unavailable
-- (no model configured); crashed (the turn threw before a reply was made). reason says why a turn did not answer.
-- audience: who was answered, as scope.ts saw them (a customer group keeps its card codes, not its PANs).
-- transcript: the chat's earlier turns (the first `history` messages), the question and every round, without the
-- system prompt (the code rebuilds it) or Claude's raw content blocks. Turns older than 30 days are pruned.
CREATE TABLE "agent_turns" (
	"id" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"chat_jid" text NOT NULL,
	"via" text NOT NULL,
	"audience_kind" text NOT NULL,
	"audience" jsonb NOT NULL,
	"question" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"model" text,
	"rounds" integer NOT NULL,
	"duration_ms" integer NOT NULL,
	"model_ms" integer NOT NULL,
	"tool_ms" integer NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	"cached_tokens" integer,
	"tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"effects" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"refused" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reply" text,
	"history" integer DEFAULT 0 NOT NULL,
	"transcript" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_turns_via_check" CHECK ("agent_turns"."via" in ('whatsapp', 'desk')),
	CONSTRAINT "agent_turns_audience_check" CHECK ("agent_turns"."audience_kind" in ('internal', 'party', 'public')),
	CONSTRAINT "agent_turns_status_check" CHECK ("agent_turns"."status" in ('answered', 'failed', 'unavailable', 'crashed'))
);--> statement-breakpoint
CREATE INDEX "agent_turns_created_idx" ON "agent_turns" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "agent_turns_status_created_idx" ON "agent_turns" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "agent_turns_message_idx" ON "agent_turns" USING btree ("message_id");
