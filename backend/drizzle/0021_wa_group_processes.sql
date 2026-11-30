-- Plant processes a WhatsApp group takes part in, e.g. 'peeling_brief' (the hourly peeling figures go there).
-- NULL means never set: the defaults apply (the TIERRA ADMINISTRATION group gets the peeling brief).
ALTER TABLE "wa_groups" ADD COLUMN "processes" text[];
