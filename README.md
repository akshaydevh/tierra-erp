# Tierra CRM

Preview of Tierra Food India’s order desk. Customer purchase orders live in this app’s Postgres database. SAP is not connected.

## Layout

- `frontend` — Next.js
- `backend` — Hono, Drizzle, Postgres
- `whatsapp/evolution` — patched Evolution API image copied from DODO

## Local preview

```sh
docker compose up -d postgres
```

Postgres is now 18. If you still have the old Postgres 16 volume, drop it first with `docker compose down -v`. This deletes the local data.

In one terminal:

```sh
cd backend && cp .env.example .env && npm install && npm run dev
```

In another:

```sh
cd frontend && cp .env.example .env && npm install && npm run dev
```

The API listens on port 3002. With `SEED_DEMO=1` (set in `.env.example` and in compose) it seeds an empty database on first boot. Production never sets it, so production never seeds. The site is http://localhost:3000.

In production (`NODE_ENV=production`, set by the Dockerfile) the API will not start until `EVOLUTION_API_KEY` and `EVOLUTION_WEBHOOK_SECRET` are set to private values. Compose runs the API with `NODE_ENV=development`.

Preview password for every account: `tierra-dev`, or `SEED_PASSWORD` when set.

| Email | Role |
| --- | --- |
| alex.thomas@tierra.test | Admin, the only one. Can connect WhatsApp and change roles |
| joshy@tierra.test | Manager, owns procurement |
| anju@tierra.test | Office, can read orders and inventory |

There is one admin at a time. Making someone else admin moves Alex to manager.

To change a password on a live database (the password is read from `NEW_PASSWORD`, or typed when asked; never put it on the command line, where shell history keeps it):

```sh
cd backend && npm run set-password -- <email>
```

To create the first admin on an empty database (refused once an admin exists):

```sh
cd backend && npm run create-admin -- <email> "<name>"
```

Banana chips 80g is seeded at 40 pouches on hand with an open order for 100, so available stock is −60. A WhatsApp PDF that asks for that item is refused.

The inventory page is customer material stock. Each seeded customer holds their own laminate, seasoning, and cartons.

## WhatsApp

Evolution is optional for the pages above. To link a phone:

```sh
docker compose up -d redis evolution
```

The first image build clones Evolution and applies the four patches. It takes a while.

Point the API at it with `EVOLUTION_URL=http://localhost:8081`. From inside Docker the webhook URL must be reachable by Evolution. Compose sets `EVOLUTION_WEBHOOK_URL=http://api:3002`. When the API runs on the host instead, set `EVOLUTION_WEBHOOK_URL=http://host.docker.internal:3002`.

An admin opens Settings, starts pairing, and scans the QR. The connected account is Tierra AI, the purchase-order agent.

On a personal chat, and in Message Yourself, Tierra AI reacts with 👀 and then replies. Replies come from Claude when `ANTHROPIC_API_KEY` is set (`CLAUDE_AGENT_MODEL`, default `claude-sonnet-5-5`), else from `OPENAI_API_KEY` with tool calling (`OPENAI_AGENT_MODEL`, falling back to `OPENAI_MODEL`). With the Anthropic key every model call moves to Claude: the photo readers (packets, the hairnet check, thickness calipers) use `CLAUDE_VISION_MODEL` and the PO reader `CLAUDE_MODEL` (both default `claude-haiku-5-5`); thinking is turned off where the model allows it, and effort is `CLAUDE_EFFORT` (readers, default low) and `CLAUDE_AGENT_EFFORT` (tool loop, default medium). TypeSafe calls are unchanged. The tools read the imported SAP data: sales orders, customer POs, invoices and e-way bills, stock, BOMs, production, purchasing, approvals and tasks. Every figure comes from a tool and is as of the SAP backup date.

Who sees what is decided by the server, not the model. A linked Tierra account in a DM or on the desk gets every tool its role allows. A WhatsApp group linked to a customer only ever sees that customer's orders, invoices and dispatches, even when Alex writes there. An unlinked group or an unknown number gets no data; an unlinked group gets one line and the office gets a task to link it. In groups Tierra AI answers when it is mentioned or when someone replies to one of its messages.

A PDF that looks like a purchase order is read, matched to the customer and its items, and checked against stock and the BOM. Every PO then waits for the admin: the summary ends with "Shall I proceed with this PO?", and the admin replies *proceed* (to that message, or "proceed <PO number>"). With `TYPESAFE_API_KEY` the admin can also answer in their own words ("yes, raise it", "hold this one"). TypeSafe reads the reply, but it only goes ahead when the words themselves say yes, without doubt. The summary pins the admin's chat to that PO, so a plain "yes" there is about it. When nothing is pinned and both a PO and a sales order are waiting, a plain "yes" gets a request to reply to the message meant. A PO in a customer's mapped group is read without a mention, whoever posts it. After *proceed*, a PO that passes becomes a Tierra sales order (`TSO/26-27/0001`, numbered per financial year). The manager gets a procurement task (make, expedite), and the admin gets one approval message: the SO PDF with a summary, then the internal availability annex. The admin approves with 👍 (✅, 👌) on it, a reply like *approve* or *ok*, or "approve TSO/26-27/0001", and can ask questions about it in the same chat. The customer copy goes to the customer's mapped WhatsApp group 60 seconds later, at most once; *stop* in that window cancels it. "send back: <note>" sends it to the office to revise, and the next version comes back for approval. A PO that fails the check is held: the manager gets the shortage list, records arrivals with "received 20 kg TRPMLMTBB", and replies *done* to recheck. Customer-supplied material is never bought; the manager asks the customer. My Day and Approvals in the dashboard show the same tasks and decisions. The SO PDF prints the bank lines in `COMPANY_BANK`.

Any OpenAI model works for either setting. Reasoning models (the GPT-5 family, e.g. `gpt-5.6-terra` for the agent and `gpt-5.6-luna` for the PO reader, and the o-series) get `reasoning_effort` instead of a temperature: `OPENAI_AGENT_REASONING_EFFORT` and `OPENAI_REASONING_EFFORT`, default `low`. From GPT-5.4 on, agent turns that offer tools always send `none`, because Chat Completions requires it.

When Alex answers a pending sales order in his own words, `TYPESAFE_API_KEY` (TypeSafe) decides whether it approves, sends it back, or is a question. The reply must still contain an approval word, and anything unclear counts as a question. Without the key the OpenAI model makes that call.

The same key lets TypeSafe make more cheap calls besides reading the admin's replies to a waiting PO. It decides whether a received PDF is a customer PO before the PO reader runs. It also decides whether a group message that names Tierra without a clear call ("Tierra AI", "hey Tierra", "Tierra, …", an @mention or a reply to the bot) is speaking to the bot. If TypeSafe is unsure, down, or has no key, the PDF goes through the "purchase order" + PO-number rule, and the group message is ignored.

In groups, an @mention of the bot's number arrives as a WhatsApp LID. The first time an unknown LID is mentioned, the backend reads the group's members from Evolution to map LIDs to phone numbers.

`npm run eval` (backend) asks the real model a set of questions kept outside the repo in `~/tierra-data/evals/cases.real.yaml` and reports pass or fail. It needs `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, and uses whichever model the bot would.

Tasks go to a role, not a person. Every new task is sent on WhatsApp to whoever holds that role. They finish it by replying *done* to the message or reacting 👍 to it, and the person who raised it is told.

Each WhatsApp group can take part in plant processes (Settings → WhatsApp groups → Processes). *Peeling brief* is the first: while peeling is on (something weighed at the peeling scale today), Tierra AI posts the day so far in that group each time the figures change, as the brief prints them (to 0.1 kg): date, time, infeed, peel waste, stem, unmatured, and the infeed (kg) peeled by the Male and Female categories from the Peeling page. Stem and unmatured are the shed's bins, which it enters at the scale like a person ("Stem", "Unmetured"). The worker reads the figures every minute and the peeling reader sends every 2 minutes, so a new weighment reaches the group within about 3 minutes; a post overtaken by newer figures is dropped rather than sent late. Until someone changes it, the group whose name contains "Administration" has it. In a group with the peeling brief, anyone can ask for peeling figures by naming the bot, as for any question in a group ("Tierra AI, peeling status?", "hey Tierra, infeed yesterday"); unnamed messages are never answered; in a direct chat or on the desk the agent answers them with the peeling_day tool.

*Agent enabled* lets the agent answer in an internal group (one linked to no customer), as it does in a direct chat. It answers only when called (named, @mentioned or replied to). A member with a Tierra account gets answers limited to their own role, and the model is told that every member reads the reply (payroll, attendance and leave as totals only). A member without an account gets no business data, and no "Map WhatsApp group" task is raised. In a group that also takes the peeling brief, peeling questions still get the brief and everything else goes to the agent. In a group linked to a customer the setting has no effect: the customer scope always wins.

*Thickness readings (QC)* and *Thickness SD report* work out the slicer's thickness spread from QC's caliper photos (`backend/src/thickness/`). In a group with *Thickness readings* (by default the group whose name contains "Qc Dept"), Tierra AI saves each "Thickness for …" post as the day's target, RM and FG (a range, whose middle is the target, or a single value). It also notes every photo. When a person has posted nothing for 90 s, their recent photos are one burst. TypeSafe Jev looks at two of the photos and the caption and says whether they are caliper readings of raw slices (RM), of fried chips (FG), or something else; when Jev is unsure, fails or `TYPESAFE_API_KEY` is unset, the "RM thickness" / "FG thickness" caption decides. A thickness burst is read photo by photo by the vision model (`CLAUDE_VISION_MODEL` with `ANTHROPIC_API_KEY`, else `OPENAI_VISION_MODEL`), which copies the caliper display and marks unclear photos, which are left out and listed. The readings, average, SD (sample, n − 1), lowest and highest, readings outside the band, and the share of slices expected off-band (normal spread) are posted in every group with *Thickness SD report* (no default: pick the group). When more than 5% of slices are expected off-band against that day's target, the admin gets a DM. Yesterday's target is still shown, labelled, but does not alert; an older one is not used. Nothing is posted in the QC group. Targets, photos, checks and readings are kept in `thickness_*` tables; with a `FILE_STORE`, the photos are kept under `thickness/<date>/`. `npm --prefix backend run thickness-eval -- --dir <folder>` checks Jev and the reader against photos with known values (an `expected.json` beside them; never commit plant photos).

*Production incidents* (`backend/src/stops/`, agreed with JP 2026-12-03 for stops and widened to all production incidents 2026-12-04; the process id is still `production_stops`) logs QC's incident posts in a group that has it. No group has it until someone turns it on; it is meant for the Qc Dept group, where QC already posts them. A stop post opens a stop of the line ("Production stopped", "Production stopped due to …", "Again stopped") or of a packing machine ("P2 stopped", "P1 & P2 stopped for past 15 mins", "Packing stopped"). If a second stop post comes within 10 min, it is the same stop, and it can supply the cause. "Production restarted" or "Production started" closes the line's stop, "P2 restarted" or "P3 started" that machine's, and a bare "Restarted" or "Resumed" the latest open stop (61 of 106 machine stops were closed that way). A stop is logged only when three things are in: the time stopped, a specific reason for stopping, and what was specifically rectified. On the restart, Tierra AI replies in the same group. It tags whoever posted the stop and the restart and gives the times and minutes stopped, for example "Production stopped 14:10, restarted 14:35: *25 min*". It takes the reason from the stop post, from a reply to that post, or from a later post by the same people within 15 min ("Due to power failure", "For gas valve replacing"); a later post can also replace a vague reason. It takes the fix from the restart post ("Restarted after resetting slicer") or from replies to its messages. Each reason and fix is checked by TypeSafe (`backend/src/stops/reply-check.ts`), or by rules when TypeSafe has no key, fails or is unsure. The check decides whether a reply gives the reason, the fix or both, says it is not known yet, asks a question, or is chat, and whether it is specific: "power failure" or "belt replaced" is specific; "issue", "done", "rectified" or "maintenance informed" is vague. The restart message asks for the first thing missing: the reason, then what was rectified. A specific answer gets ✅ and the next question ("Noted: power failure. What was rectified?"). A vague answer, or a reply that does not answer, gets a pointed question with examples. "Still checking" gets 👍. A question nobody answers is asked again 30 min later. Each of the two is asked at most 3 times, the 60-minute question included. Once all three are in, it posts "✅ *Stop logged*: stopped 14:10, restarted 14:35, *25 min*" (for a machine, "P2 stopped 14:10 …") with the reason and what was rectified, at once when the stop and restart posts already said both. Replies to its messages never reach the agent, except a question to Tierra AI in a group where the agent answers. A stop with no restart 60 min after it was posted gets one question, tagging whoever posted the stop, which also asks the reason if none was given. "Production completed" or a new stop closes an open stop without a message, and a stop is left after 12 h. Members are tagged by phone. A member known only by their LID is looked up among the group's members, and named instead of tagged when no phone is found. Every stop is kept in `production_stops`: times, minutes, who posted, the reason, where it came from, its category (power, slicer, gas/burner, machine fault, manpower, material, planned, other) and whether it is specific, the fix and whether it is specific, how often each was asked, and when the stop was logged. Replayed over QC's Oct–Nov 2026 posts, the first version (before the check) came to about 1.6 stops and 2 bot messages per production day; follow-ups add to that. `npm run stops-eval` runs the check over labelled replies (made up ones by default, real ones with `--file`).

The other production incidents (`backend/src/stops/rules.ts`) have no restart: packing defects ("Airleak observed in P2", "P3 shows under weight", wrinkles or poor sealing, print errors), machine faults ("Drain conveyor is not working"), late starts ("P1 not yet started", "Delay to production started was …"), metal detected, poor chips ("Clusters are getting", "Ripened chips are getting", oily, overcooked or undercooked chips) and product lost ("Pouches are dumped due to …", bulk bags of overcooked chips kept aside). Routine checks are not incidents: "No airleaks observed", "Sealing strength … is okay", "Oily chips % = 7.3%", "QC rejection = 19 kg", "P2 jaw cleaning". The same kind of incident on the same machine posted again within 2 h is the same incident, and only a reason or fix it adds counts. The reason is read from the post ("… due to body cut"), a reply to it, or a "Due to …" post by the same person; what was done from the post ("…, corrective action taken"), a reply, or a "Rectified …" / "Replaced …" / "Changed …" post by the same person (within 15 min of the post or of Tierra AI's question). 15 min after the post, if the reason or what was done is missing or vague, Tierra AI asks whoever posted it: "About "Airleak observed in P2" at 14:10. What caused it?", then "What was done about it?". The checks, pointed questions, 30-min repeats and the limit of 3 asks are the same as for stops; once both are in after it asked, it posts "✅ *Logged*" with them. Given unprompted, the incident is logged without a message. A power failure is never asked about: a stop whose reason is a power cut ("power failure", "power cut", "KSEB", "current gone") is closed on the restart with one line, "⚡ *Power failure logged*: production stopped 16:36, restarted 16:58, *22 min*", tagging nobody, and gets no 60-minute question; another incident caused by one ("Drain conveyor is not working after power failure") is logged quietly. Read over QC's posts of 24 Apr – 20 Nov 2026 (183 days with posts), the rules find 317 line stops (64 of them power failures), 112 packing machine stops and 426 other incident posts, which come to 353 incidents once repeats are merged (89 cluster, 72 ripened-chips, 64 weight, 62 air-leak, 57 oily-chips posts, then late starts, faults, product lost, metal). That is about 1.9 incidents and 0.6 machine stops a day, most with no reason or fix in the post, so expect several more questions a day in the group than for stops alone.

*Hourly production reports* and *Hourly output report* (`backend/src/hourly/`, agreed with JP 2026-12-03) turn QC's hourly "Production report" into each hour's output. Neither is on until someone ticks it: *Hourly production reports* is meant for the Tierra - Production group, where QC posts the report, and *Hourly output report* is meant for a new, dedicated group. The report is cumulative for the run ("Production report from 9:45am to till now", a line per pack such as "170g - 2060 pouches = 350.2 kg", a bulk-bag line, "Total production = 796.75 kg"). Tierra AI takes each report's difference from the run's previous report (same "from" time, within 16 h) and posts it to the output group. The post (laid out as JP gave it, 2026-12-04) has the latest window's packed kg in bold, then a monospace table of the run so far: a row per report, labelled with the report's time, giving the kg packed (the row's total less its bulk kg), in bulk bags and in all since the report before it, then the shift total and kg per hour over the actual time. Rows are not rounded to clock hours, because reports come 50–95 min apart. Bulk goes negative when bags are packed into pouches. The figures are whole kg and the columns are split by "|": WhatsApp turned rows of figures one space apart into phone-number links in the first post. Rows show only the report time, so the table is 26 characters wide for a median 2026 run (27 at the 99th percentile) and doesn't wrap on a phone. The bold line gives only the packed kg, so it stays on one line; the bulk kg are in the table. Below the table come the bulk bags added in each window with the reason QC gave on the bulk-bag line (⚠️ "2 bags, rippened chips for sorting"), and the latest report's notes (📝 a bracketed line, an "NB:" line or a sentence after the total, such as "machine count shows variation after power failure"). A total lower than the previous report is flagged as a possible correction. A run starts at QC's "Production started", read in this group or in the group with *Production incidents*, or else at the run's first report. It ends at a report whose header closes it ("to 11:45 pm"). While a run is open, the clock runs from its latest report, or from the start until the first report arrives. At 65 min with no report, Tierra AI asks in the production group, tagging whoever posted the last report. It asks again every 65 min, 3 times at most. At 75 min it tags the admin and the manager there, once per missing report; whichever of them is not in the group gets a DM instead. Once every product of the latest report is posted as completed (QC's "P3 Let's Try 54g completed", one post per packing machine and product, or "Let's Try production completed"), the asks and the admin/manager message wait. They resume at the next report, or at "Production started", which restarts the clock. A short flavour counts for the only line of that brand and size ("Too Yumm CS 75g" for "Too Yumm Salt 75g"). In 2026 this was always a changeover to the next product: 45 of 955 asks would have waited, and the next report came a median 34 min after the completion (at most 4.6 h). When QC deletes a report on WhatsApp (5 Dec 2026: a report with a typo deleted at 12:16 and posted again at 12:38), it is kept with `deleted_at` and leaves its run: the report after it is linked to the one before it, with its kg and minutes since then, and the next post says "ℹ️ QC deleted the 12:16 PM report, so it is left out." An edited report (WhatsApp allows edits for about 15 minutes) is read again from the new text, its kg and the next report's follow, and the next post says so; an edit that is no longer a report counts as a delete. The clock is not moved back by either, since QC is posting. Evolution sends deletes as `messages.edited` (some as `messages.delete`), which the webhook now subscribes to. Phones now send most edits sealed: a `secretEncryptedMessage` encrypted with the edited message's own secret, which Evolution 2.3.7 cannot open, so it comes as a plain `messages.upsert`. Tierra AI looks the edited message up in Evolution and opens the edit with its secret (`backend/src/whatsapp/message-secret.ts`; QC's 6:44 PM report on 5 Dec 2026 was edited this way at 6:51). Other workflows still ignore deleted and edited posts. A run with no report for 20 h is left. Every report (packs, bulk bags, total, kg since the previous report) and every run is kept in `production_hourly_reports` and `production_hourly_runs`. In 2026 QC posted about 9 reports per production day, a median of 63 min apart. 43% of gaps passed 65 min and 27% passed 75 min, so replayed over 2026 this would have meant about 4.5 asks and 2.2 admin/manager alerts per production day. The kg are nominal (pouches × pack weight, plus about 10–12 kg per bulk bag), and the parser reads 2,499 of the 2,504 report posts of 2026.

The web app's *Production status* page (`frontend/app/(app)/production-status/`, `GET /api/production-status`) shows one production day of both, today by default and refreshed every minute. A production day runs from 07:00 to 07:00 the next morning, India time (`backend/src/domain/production-day.ts`), so a run past midnight stays on the day it started; QC posts nothing between about 03:00 and 09:00. An incident counts for the day it was posted, and a night stop restarted after 07:00 counts only up to 07:00 in that day's time stopped. The page shows whether the line is stopped, running or idle now (from the line's latest stop and restart, and the run), the output reported and its rate, the line's time stopped (and the packing machines' beside it), how many incidents are logged, each incident (stops of the line and the machines, and the others) with its reason, fix and what it still needs, the line's time stopped by kind of reason, and each hourly report with its kg since the last one.

Send `test pdf` to Tierra AI from a linked account to get a one-page test PDF back. It checks fonts, the ₹ sign and Indian number formatting.

`WHATSAPP_BOT_MODE` is `personal` by default: the bot runs on someone's own phone, as today. Set it to `dedicated` when the bot has its own number. Then every message the bot's phone sends is treated as the bot's own.

QR pairing on a real phone is a manual check.

## Tests

```sh
cd backend && npm test
```

The Postgres tests start a real Postgres 18 in Docker and skip when Docker is not running:

```sh
cd backend && npm run test:pg
```
