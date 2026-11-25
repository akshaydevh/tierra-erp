-- Groups of peelers (for example Male and Female), made on the Peeling page to compare output between them.
-- A person is the name the weighing software records for a weighment; each person is in at most one category.
CREATE TABLE "peeling_categories" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "peeling_categories_name_unique" ON "peeling_categories" USING btree (lower("name"));--> statement-breakpoint
CREATE TABLE "peeling_person_categories" (
	"person" text PRIMARY KEY NOT NULL,
	"category_id" text NOT NULL,
	CONSTRAINT "peeling_person_categories_category_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."peeling_categories"("id") ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX "peeling_person_categories_category_idx" ON "peeling_person_categories" USING btree ("category_id");
