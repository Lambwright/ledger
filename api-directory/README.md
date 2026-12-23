# LEDGER API Directory

A verified, Einbau-specific catalogue of Procore REST API endpoints — every entry here has actually been called against real Einbau data (or checked against Procore's live official docs and then tested), not copied blind from generic documentation.

**Why this exists instead of just linking Procore's docs:** Procore's official reference (developers.procore.com) describes the endpoint shape correctly, but doesn't tell you whether the *resource name* matches what the Procore UI calls it (it often doesn't — see `time_and_material_entries` below), whether Einbau's account/app actually has permission to call it, or what real data looks like once you do. This file is the small, load-bearing subset that's actually confirmed to work (or confirmed to be blocked, and why), so every future Einbau app can look here first instead of rediscovering the same traps.

- `endpoints.json` — machine-readable catalogue, one entry per endpoint.
- Test project used for verification: `562949954996998` (Einbau company `562949953508586`). Known to be missing some records (Prime Contract, possibly others) — that's fine, absence is still a useful data point.
- Calls are made through the LEDGER Cloudflare Worker (`https://ledger.ben-a90.workers.dev`), which handles Procore OAuth2 client_credentials + the required `Procore-Company-Id` header. See [worker/src/index.js](../worker/src/index.js).

## Status values used in `endpoints.json`

- `"verified"` — called live, returned real data (2xx).
- `"path_confirmed_permission_denied"` — path/resource name is correct (Procore recognizes it, returns a structured JSON error, not an HTML 404), but the LEDGER Procore app currently lacks permission to call it (403). **This needs a Procore admin action, not a code fix** — see Open Issues below.
- `"path_confirmed_no_data"` — path is correct, this particular test project just doesn't have that record yet (clean JSON "not found", not an HTML error page).
- `"path_wrong_in_original_intake"` — the `ledger_intake.xlsx` assumed a path/resource name that doesn't exist; corrected here.
- `"doc_confirmed_untested"` — pulled from Procore's live official reference docs, not yet called against real data.

## Full T&M pipeline proven end-to-end, live (2026-09-04)

Ran the whole chain for real against a dedicated "E2E test" Prime Contract (id `562949959682464`, contract #3 on the test project):

1. **Created a Prime Change Order** directly via API (`POST .../prime_change_orders`, `contract_id` required) — succeeded, status `draft`, `created_by` shows LEDGER's own identity.
2. **Added a line item** (`POST v2.0 .../prime_change_orders/{id}/line_items`) — first attempt failed with `wbs_code_id` "Budget Code was not found." **Real gotcha, now documented**: `wbs_code_id` is NOT the plain Cost Code id from `/cost_codes` — it's a separate, combined Cost-Code-x-Cost-Type id. Find/create these via `GET /rest/v1.0/projects/{id}/work_breakdown_structure/wbs_codes?query=<search>`. Once found (`49-04-01.L` = "Time and Material - REGULAR TIME.Labor", id `562951682873166`), the line item created fine with the amount auto-calculated correctly ($1,920 = 24hrs × $80).
3. **Confirmed the draft CO's total does NOT touch the contract's real numbers.** The $1,920 shows up under `draft_change_orders_amount` on the contract, but `revised_contract_amount` and `approved_change_orders` stay untouched — a draft CO is fully inert until approved.
4. **Tried to approve the CO directly via PATCH — blocked.** `422`: `"The status of this Prime Contract Change Order cannot be changed because it is set via workflow."` **This is the load-bearing finding**: Change Order approval is gated by Procore's actual review/workflow engine, not a status field LEDGER (or anyone) can just write to via the API. LEDGER can build the CE and CO automatically, but getting real dollars onto the contract's SOV requires an actual human approval action inside Procore — this cannot be fully automated away, and the "PM never touches it" language in the original spec needs revisiting for the CO-approval step specifically.

**UPDATE — completed later the same day.** Turned out the CO's "set via workflow" block was because a workflow was actually attached (project template default) that Ben didn't know was still active — he'd never intentionally set one up (workflows are considered too much setup overhead to bother with normally). He turned it off, and the SAME PATCH call that was rejected then succeeded immediately: `status: "approved"`, `reviewed_at` auto-stamped. **This means, for Einbau specifically (no active approval workflows), a direct "Approve CO" button inside LEDGER's own sidebar can call this same endpoint directly — no redirect to Procore's native CO page needed.** Design note for later: that button should attempt the direct approve first and gracefully fall back to "open in Procore for manual approval" if it hits the workflow-gated 422 specifically — because this WILL come back if a workflow is ever re-enabled, and definitely will apply to any future multi-tenant customer who does run real approval workflows.

With the CO actually approved, the contract's real numbers updated: `revised_contract_amount` $100 -> $2,020, `approved_change_orders` -> $1,920.00, `draft_change_orders_amount` back to $0. Continued the chain for real:

5. **Found the existing Billing Period** Ben had created (`GET /rest/v1.0/projects/{id}/billing_periods`) — id `562949955654355`, status `open`.
6. **Created the draft Payment Application** for real (`POST /rest/v1.0/prime_contracts/{id}/payment_applications`) — succeeded. Its `g703` (line items) came through AUTOMATICALLY from the contract's real SOV, no line items needed in the create call: the pre-existing $100 line, plus our new $1,920 T&M line, both present with correct cost codes.
7. **New CO line items land on the invoice at 0% billed by default** (normal AIA progress-billing behavior — you declare how much of each line to claim *this period*, it doesn't assume 100% just because it's newly on the contract). Fixed via the dedicated **Payment Application Line Item** endpoint: `PATCH /rest/v1.0/prime_contracts/{id}/payment_application_line_items/{line_item_id}`, body `{project_id, payment_application_line_item: {work_completed_this_period: "1920.00"}}` — NOT nested inside the parent payment_application PATCH (tried that first, silently no-opped, 200 but no change). **Gotcha**: this contract is `accounting_method: "amount"` — sending a `work_completed_this_period_quantity` field alongside the amount gets rejected (`"Quantity update not allowed on amount accounting contract"`) — amount-based contracts take dollars only, no quantity.
8. **Result**: the T&M line now shows `total_completed_and_stored_to_date: "1920.00"`, **100% complete**, fully claimed on this draft invoice.

**The entire T&M billing pipeline is now proven end-to-end with real data and real dollar amounts, every step live-tested**: signed T&M ticket -> LEDGER-built Change Event -> LEDGER-built Prime Change Order -> human/workflow-appropriate approval -> Billing Period -> LEDGER-built draft Invoice -> line item claimed at the correct amount. Nothing left in this chain is speculative.

## Gotcha: Prime Contracts permission gap fails SILENTLY, not with a 403 (2026-09-04)

Confirmed 3 real Prime Contracts exist on the test project (visible in Procore's UI, screenshot-confirmed same project/URL). All three API variants tried — `GET /rest/v1.0/prime_contracts?project_id=...`, `GET /rest/v2.0/companies/{c}/projects/{p}/prime_contracts` (BETA), and `GET /rest/v1.0/prime_contract?project_id=...` (singular "show first") — return empty (`200 {"data":[]}` / `[]`) or a soft `{"message":"Item not found"}` (404) instead of the structured `403 insufficient access` every other permission-gated tool has returned all session. **This looks identical to "no contracts exist" unless you already know they do — a real trap for anything built on this API blindly.** Almost certainly the "Prime Contracts" tool on the LEDGER user's permission template hasn't been bumped yet, same underlying cause as the earlier T&M/Direct Costs/Commitments gap — just failing quietly instead of loudly. Needs the same fix: bump Prime Contracts permission on the LEDGER user, then re-test.

## Headline finding: Procore does not prevent double-billing a timecard (2026-09-04)

The single most important open question in the intake sheet — does a T&M ticket record which timesheet entry it came from, and does Procore stop the same timesheet being billed twice — is now answered with hard evidence, not a guess. Ben deliberately attached the same 6 timesheet entries to two separate T&M tickets. Procore allowed it with no warning. But the underlying `timecard_entry_id` field on each ticket's timecard record was identical across both tickets — so the join key LEDGER needs to catch this *does* exist, Procore just never checks it. Full detail in `endpoints.json` under "List Time and Material Timecards." This is the concrete justification for `billing_records` checking `timecard_entry_id` against everything already billed before any T&M ticket gets included in an invoice.

## LEDGER's actual write/read scope, clarified by Ben (2026-09-04)

- **LEDGER will never create Direct Costs, Requisitions, or Commitments.** These are read-only billing/cost sources for LEDGER, same treatment as timesheets — pull them, apply markup, track reconciliation status. The only genuine write path in the spec is T&M: LEDGER creates the CE -> CO -> Invoice chain. The Direct Cost create test earlier today was just to confirm the API pattern/gotcha still holds, not a sign LEDGER will ever originate DC records.
- **A separate system called "Einvoice"** (its own Procore connected-app identity, seen as `created_by: "einvoice-2b65f0b7"` on Work Order Contracts during a live Commitment Contracts pull) already exists — built by a different human developer, not part of LEDGER. It costs timesheets per-person, approves them as costed items, and auto-generates the Procore commitments/sub-invoices for subcontractor billing, aiming to take that whole flow from timesheet approval to a vendor-approved draft sub-invoice in one click. It has no bearing on LEDGER today: LEDGER only ever *reads* whatever commitments/contracts Einvoice feeds into Procore, never creates or modifies them. Eventually Ben's plan is to have a real developer review and unify all of Einbau's internal apps (SCOUT, INTAKE, PUNCH, LEDGER, Einvoice, TALLY, etc.) under one umbrella system — not urgent, just context for why this exists alongside LEDGER without conflicting.
- **DC/attachment display requirement for LEDGER's UI**: when showing a Direct Cost, LEDGER needs to render any attachments inline in the side panel (photos) or provide a way to open them (other files) — not just show the DC's numbers. Procore's attachment objects across every resource seen today follow the same shape: `url` (direct file link) plus, for images, `presentation_url` and `thumbnail_url` for inline rendering (confirmed pattern from T&M Entry attachments). Direct Cost's own attachment field names not yet confirmed against a real attached file (our test DC has none) — verify once one exists with a real receipt/photo attached.

## T&M ticket → Change Event push: known gaps for LEDGER to fix (2026-09-04)

- **Line items show work classification, not the person's name — and worse, there's no field to recover it from afterward.** Confirmed by dumping a full change_item object: no `party_id`, no `login_information`, no reference to the source timecard anywhere. The description text is the ONLY place identity ever lived, and since multiple workers share a classification, their lines are textually IDENTICAL — three separate "Overtime" lines with no way to tell them apart post-push. **Architecture conclusion: LEDGER cannot reliably patch Procore's native push after the fact (text-matching breaks the moment two people share a classification). LEDGER must construct the Change Event itself** — read the T&M ticket + its timecards (which do have full identity: `party.name`, `timecard_entry_id`) and `POST /rest/v1.1/change_events` directly with each line built correctly from the start, rather than relying on Procore's native push button and patching afterward.
- **Update Change Event confirmed**: `PATCH /rest/v1.1/change_events/{id}?project_id=...`, body `{change_event: {change_items: [{id, description, cost_impact, revenue_impact, budget_impact, deleted}, ...]}}` — can update or soft-delete individual line items by id. Useful for LEDGER-initiated corrections generally, just not a reliable fix for the classification/name problem specifically (see above).
- **Create Change Event confirmed live**: `POST /rest/v1.1/change_events?project_id=...`, body `{change_event: {number, title, description, scope, status: {id}, change_items: [...]}}`. `status.id` must be a real Change Event status id for the company (invalid ids return 400). Tested for real — LEDGER successfully created CE #007 as its own identity (`created_by: "ledger-56d21402"`).
- **Linking a LEDGER-built CE back to its source T&M ticket(s) — confirmed the right endpoint, blocked by permission.** So Procore's native "linked to" UI still shows correctly even when LEDGER builds the Change Event itself (not Procore's native push), use `PATCH /rest/v1.0/projects/{id}/time_and_material_entries/bulk_update`, body `{time_and_material_entry: {time_and_material_entry_ids: [...], change_event_id: X, update_change_event_attachment: true}}` (works for one or many tickets at once — e.g. multiple T&M tickets rolled into a single CE). Tried it live: `403`. Reads on T&M Tickets work fine at Standard; this write action (and a plain status PATCH tried earlier) do not — **writing to T&M entries needs Admin, not just Standard**, on that tool's permission.
- **Cost codes — the 49-04 T&M series (as requested)**, real ids from the project's cost code tree:
  - `49-04` Time and Material — id `562950364797613`
  - `49-04-01` REGULAR TIME — id `562950364805730`
  - `49-04-02` TIME AND HALF — id `562950364805728` (maps to timecard time_type "Overtime")
  - `49-04-03` DOUBLE TIME — id `562950364805729`
  - Note: **Per Diem is NOT in this family** — it lives at `49-01-06-05` under Travel/Expenses instead. If LEDGER defaults every T&M line to the 49-04 series, per diem lines need a different cost code or an explicit exception.
- **Cost code IDs are project-scoped, not company-scoped — confirmed, this is a real gotcha LEDGER must handle everywhere it touches cost codes.** Every cost code record has both a project-specific `id` (`biller_type: "Project"`, `biller_id: <project>`, only valid on that one project) and a stable, company-wide `standard_cost_code_id`. There is no separate company-level "Standard Cost Codes" list endpoint (checked the full Work Breakdown Structure category in the docs — doesn't exist) — the mapping is only discoverable by reading a project's own `cost_codes` list. Correct pattern for LEDGER: resolve and store `standard_cost_code_id` once (from any project) as the stable reference in the rate/cost-code config; then on every project LEDGER actually builds a Change Event for, fetch that project's own cost_codes and match on `standard_cost_code_id` to get the right project-scoped `id` to use. Same 49-04 codes verified with both ids: 49-04 → project id `562950364797613` / standard id `562949960221300`; 49-04-01 → `562950364805730` / `562949960221301`; 49-04-02 → `562950364805728` / `562949960221302`; 49-04-03 → `562950364805729` / `562949960221303` (all specific to test project 562949954996998 — will differ on every other project).
- **No usable rate data lives in Procore at all** — confirmed by Ben directly: rates only attach to Classifications, and that feature isn't even enabled on Einbau's account, and Einbau doesn't use classifications meaningfully regardless. This fully resolves the intake sheet's rate-ownership open question — LEDGER owns the rate table entirely, no ambiguity left.

Compared two real pushes of a signed T&M ticket to a Change Event (same underlying data: 3 workers × Regular + Overtime hours), using different Procore push/grouping settings:

- **Default/aggregated setting**: collapses to one line item per time type ACROSS ALL WORKERS — e.g. "Regular Time: 24 hrs" as a single line, no per-person attribution at all.
- **Alternate setting** (`group_labor_totals_by` and/or `group_equipment_totals_by`, seen on the Time and Material Notification config — exact UI location TBD, ask Ben which setting he used): produces one line item **per person per time type** — matches Ben's stated "fine" fallback exactly (ideal is per person per *timecard entry*, which would differ from per-time-type only when one worker has multiple entries of the same time type on one ticket).

**Bigger gap, confirmed on both fresh pushes**: line items carry the correct **quantity** (hours) but `unit_cost` and `amount` both come through as `0.0` — Procore's native push does not apply a bill rate. An older, manually-fixed-up CE (#004) shows real dollars ($80/hr), confirming someone has to go apply the rate by hand after every push today. **This is a clean, concrete LEDGER feature**: auto-apply the correct rate (region + time type, from the rate table) to every line item the moment it lands, instead of leaving it at $0.

Also confirmed (see endpoints.json "List Change Events"): the auto-generated **description** text is just the ticket's free-text description + two hardcoded links, no cost/hours summary — even though the structured data (change_items) is fully correct. Also confirmed real T&M ticket statuses are `field_verified` / `Close Ticket` / `Revise and Resubmit` / `Reject` — NOT "approved" as the intake sheet's spec language implied. **Note also**: creating a real signature via the API requires a genuine multi-step file upload (POST for upload instructions → multipart POST of the actual file to Procore's storage → reference the resulting upload_id) — cannot be faked with a one-line JSON request. Attempting to force a status transition directly via PATCH (bypassing signatures) was correctly rejected by Procore with a 403, even with Standard-level T&M permissions — this isn't a LEDGER permission gap, it's Procore intentionally not allowing the approval workflow to be bypassed.

## Resolved: Financial Management permission gap

**Fixed 2026-09-04.** Root cause was neither the app manifest nor the permission template's tool levels (both were already correct/Admin) — it was that the LEDGER user's project membership on the test project predated the template being set correctly, and Procore doesn't retroactively apply an updated default template to an existing project membership. Ben fixed it by updating the LEDGER user's permissions directly on the test project (a bulk "remove from all projects, fix default template, re-add to all projects" action is available in Procore's Company Directory for applying this fix company-wide later). T&M Entries, Direct Costs, and Commitment Contracts are now all confirmed live. Timesheets is still separately blocked — see its entry in `endpoints.json`, likely a wrong path rather than another permission issue.

## Old notes (superseded, kept for context)

As of 2026-09-04: the app manifest itself (confirmed by Ben) already declares `"standard"` access to every relevant tool, and the app is confirmed **installed** in the Einbau company. The remaining gap is on the **LEDGER user's** permission template — Procore's connected-app model has two independent ceilings (app manifest scope, and the underlying user identity's permission template) and effective access is the *minimum* of the two.

Confirmed narrow: this is **not** a blanket "no project access" problem.
- **Works fine**: company-level reads (`/companies`, `/companies/{id}`), and project-level Directory reads (`/projects/{id}/users`) — real Einbau people came back by name.
- **Still blocked (`403`)**: every Financial Management / Construction Financials endpoint tried — T&M Entries, Direct Costs, Commitment Contracts. Paths are confirmed correct (structured JSON errors, not HTML 404s), so this is purely a permission gap.

**Action needed from Ben**: in Procore Company Admin, find the LEDGER user (created when the app was installed) and check its Permission Template / default project permissions — specifically the **Financial Management** tool group (covers Time & Material, Direct Costs, Commitments, Invoicing, Prime Contract). Directory access is already fine on that same template, so this is a targeted fix, not a full rebuild of the template. Set as a company-wide default so it applies to future projects too, not just the current test project.

## Backfill notice (2026-09-18)

Everything below this point through "Open issue" was discovered live across several
sessions between 2026-09-13 and 2026-09-18 (rate limiting, direct-cost billing, the
action-first combined flow, direct-cost grouping, write-offs) but never got written back
into this file at the time — it only ever landed in `worker/src/app.js` code comments and
session memory. Ben caught the gap (2026-09-18: "we're still scraping every page... and
recording all the endpoints right?") — this section is the backfill. Going forward,
update this file in the same session as the discovery, not after.

## Webhooks: creating one WITHOUT overwriting someone else's (2026-10-07)

**Incident:** creating LEDGER's hook with `namespace: "procore"`, `api_version: "v2"`
returned **201 with an existing hook's id (186829)**. It silently replaced the QuickBooks
dashboard hook's `destination_url` and `Authorization` header (QBO had been unused for
about 6 months, so nothing broke). Its triggers survived.

**How hook identity works (tested live):**
- `POST /rest/v1.0/webhooks/hooks?company_id=` is an **upsert keyed on namespace +
  api_version** for the owner (company or project). A 201 does NOT prove a new hook was
  made, so compare the returned `id` with the existing ones.
- A new namespace made a genuinely new hook: `einbau-ledger`/v2 → id 19725765, and
  procore/v2 and procore/v4.0 were untouched. The namespace is free text.
- `GET /rest/v1.0/webhooks/hooks?company_id=` **only lists namespace "procore"**. With no
  `namespace` param it returns exactly what `namespace=procore` returns. You can't list
  "all namespaces", so other apps' hooks are invisible unless you know their namespace.
  (Hooks made in Procore's Company Admin › Webhooks screen use "procore".)
- Nothing exposes a hook's header VALUES afterwards: not the hook GET, not
  `/deliveries`. Once overwritten, a secret is gone.
- `api_version` must be inside the `hook` object (and inside `trigger` for triggers). At
  the top level only, Procore returns 400 "param is missing … api_version".

**Safe recipe:**
1. List the hooks with `namespace=procore` AND with the namespace you plan to use. Save
   the full output.
2. Pick a namespace/api_version pair that both lists show is unused. Einbau apps should
   use their own namespace (`einbau-<app>`), never "procore".
3. POST the hook: `{ hook: { api_version, namespace, destination_url, destination_headers: { Authorization } } }`.
4. Confirm the returned `id` is NOT one you saw in step 1 before adding anything.
5. Add triggers one at a time:
   `POST /webhooks/hooks/{id}/triggers?company_id=` with `{ api_version, trigger: { api_version, resource_name, event_type } }`.
   Event types are `CREATE`/`UPDATE`/`DELETE`. 34 triggers fit inside the rate limit in
   two batches of 16 and 18.

**Resource names:**
- A company-level hook can watch PROJECT resources across every project, even though
  `/webhooks/resources?company_id=` lists only the 25 company resources. Use
  `?project_id=` to see the 96 project resource names.
- Owner invoices = "Payment Applications".
- "Draw Requests" is probably subcontractor invoices (Requisitions) but is unconfirmed.
  Check the first delivery after a sub invoice is created.

**LEDGER's hook:** id 19725765, namespace `einbau-ledger`, v2, sending to
`https://ledger.ben-a90.workers.dev/procore-webhook` with `Authorization: Bearer
<PROCORE_WEBHOOK_SECRET>` (a worker secret Ben set; it's never been visible anywhere). It
has 34 triggers: Direct Costs, Direct Cost Line Items, Payment Applications, Draw
Requests, Prime Contracts, Purchase Order Contracts, Work Order Contracts, Change Order
Packages, Budget Changes, Budget Line Items, Budget Modifications (each
create/update/delete), plus Projects UPDATE. Timecard Entries were left out on purpose:
payroll imports would flood it, and record counts are overnight work anyway.

**The old QuickBooks hook is parked, not deleted (Ben, 2026-10-07: keep it in case
Einbau goes back to QBO at the NetSuite renewal).** It's id 186829, procore/v2. Its URL
is now `https://ledger.ben-a90.workers.dev/procore-webhook-parked`, a route that returns
204 and discards, so Procore never logs failures and no Einbau data goes to a vendor.
Its Authorization header is the dummy value "parked". (A PATCH with
`destination_headers: {}` does NOT clear headers; it merges.) Its 27 triggers, kept as
the template, are: Projects, Payment Applications, Draw Requests, Daily Logs, Purchase
Order Contracts, Work Order Contracts, Timecard Entries, Company Vendors, Direct Costs,
each with CREATE/UPDATE/DELETE. To revive it, point the URL back to
`https://qbo-dashboard.smoothlink.net/webhook/procore/` and get a fresh Authorization
value from smoothlink. The original value was lost on 2026-10-07.

## One timesheet entry can be linked to two T&M tickets (2026-11-19)

Procore lets two tickets' timecards point at the same timesheet entry (`timecard_entry_id`). Seen live on 562949955500463: ticket #12 (Fri Nov 13) had its four timecards linked to Thursday's timesheet entries, the same ones ticket #15 (Thu Nov 12) used. Friday's real entries were left unlinked.
- A T&M timecard has no date of its own. To find a timesheet entry's real date and hours, read `GET /rest/v1.0/companies/{c}/timecard_entries?start_date=D&end_date=D&per_page=100`. Each entry has `id`, `date` and `hours`. One day across the whole company was 112 entries (2 pages).
- After the re-link, the rebuilt invoice came to $20 more than ticket #12's old hours give, which matches the worker's Friday timesheet (8.25 h, where #12 had 8). So re-linking probably takes on the new entry's hours. That's inferred from the invoice total; I didn't read the timecard itself.
- LEDGER now flags tickets that share entries; see `sharedTimesheetEntries` in worker/src/app.js.

## T&M ticket Reference field (2026-11-17)

The ticket's "Reference" in Procore is `reference_number` on the entry. It is a string, or `null` when blank, and it is on the LIST response (`GET /rest/v1.0/projects/{pid}/time_and_material_entries`), so no per-ticket show call is needed. Checked live: on the Test Project all 8 tickets had `null`; on 562949955461743, all 9 tickets had values of 16–19 characters. The sidebar shows it as `referenceNumber` on an expanded ticket card.

The same list has `status` and `work_performed_on_date` (`YYYY-MM-DD`). Status values seen live on 2026-11-18, from 50 tickets on 6 projects: `in_progress` (10), `ready_for_review` (13) and `field_verified` (27). No other values have been seen yet.

## Attachments: T&M ticket → change event → invoice (2026-10-28)

- **Ticket files:** a T&M entry's own uploaded files are `time_and_material_entry_attachments[]` on the entry (list or show): `{id, attachment_id, filename, content_type, url / presentation_url (signed storage URL, downloadable directly)}`.
- **Change event:** linking tickets to a CE with `bulk_update {change_event_id, update_change_event_attachment: true}` copies those files onto the CE's `attachments`, with the same file id. It does NOT create a ticket document, and nothing reaches the invoice.
- **Invoice:** a payment application has an `attachments` array (show), and **files are added by multipart PATCH `/rest/v1.0/prime_contracts/{pc}/payment_applications/{id}?project_id=` with a TOP-LEVEL `attachments[]` file field** plus `project_id`. Verified on the test project's invoice #8 (2026-10-28) by downloading ticket #8's photo and re-uploading it. These return 200 but are **silently ignored**: `payment_application[attachment_ids]`, `payment_application[prostore_file_ids]` (JSON), and multipart `payment_application[attachments][]`.
- **T&M ticket change history (found 2026-12-22):** `GET /rest/v1.0/projects/{pid}/time_and_material_entries/{id}/change_history` returns an array of `{column, old_value, new_value, formatted_*, created_at, created_by}`, newest first, covering the ticket and its labour, materials and attachments (hours edits are `column: "hours_worked"`).
- **Fields behind the dashboard's monthly history (found 2026-12-22):** a prime contract's `vendor` (`{id, name}`) is the client, and can be null. Cost by month comes from `direct_cost_date` on direct costs and `billing_date` on requisitions. `GET /rest/v1.0/projects?company_id=&filters[by_status]=Inactive` returns the inactive projects, which the normal list leaves out.
- **Procore's own T&M ticket PDF (found 2026-11-03):** `GET /rest/v1.0/projects/{pid}/time_and_material_entries/{id}.pdf` returns a **302** to a signed `storage.procore.com` URL, which downloads with no auth header. It works with LEDGER's client-credentials token, and the PDF is generated live (it has a "Printed On" timestamp).
  - **Contents:** the same document as Export in the Procore UI. It has the company logo, labour table, every image attachment embedded (two per page, with filename links), and the signatures and notes.
  - **Size:** one project's T&M #6 with 22 photos came back as 7 pages, 1.3 MB, in under a second.
  - **Dead ends** (all 404): `/{id}/pdf`, `/{id}/export`, `/{id}/print`, v1.1 and v2.0 entry paths, and v2.0 `POST .../pdf` variants.
  - `?format=pdf` just returns JSON.
  - For comparison, v2.0 `POST .../prime_change_orders/{id}/pdf` and `.../prime_contracts/{id}/pdf` return 204 (export jobs).
- **Owner invoice PDF: no API route found (2026-12-17, 7 draft invoices).**
  - `GET /rest/v1.0/payment_applications/{id}.pdf?project_id=` returns 200 with the invoice **JSON**, not a PDF.
  - `/rest/v1.0/projects/{pid}/payment_applications/{id}.pdf` and `/rest/v1.0/prime_contracts/{pc}/payment_applications/{id}.pdf` return 404.
  - The invoice PDF has to come from Export in the Procore UI.
  - The legacy view's Export → PDF is the web route `https://us02.procore.com/{pid}/project/prime_contracts/{pc}/payment_applications/{id}/pdf.pdf`. It needs a signed-in browser session; LEDGER's token doesn't work on it.
  - It redirects to a signed S3 link (`procore-pdf-ca01…`) that expires after 60 seconds and downloads with no auth.
  - On these projects the old `app.procore.com/{pid}/project/...` paths return 404; `us02.procore.com` works.
- **A contract's owner / client (2026-12-23):** v1.0 `GET /rest/v1.0/prime_contracts?project_id=` returns a full `vendor` object per contract; LEDGER treats a missing one as "no client set". v2.0 `PATCH /rest/v2.0/companies/{cid}/projects/{pid}/prime_contracts/{id}` with `{vendor_id}` sets it, even on an Approved contract (200, read back). `GET /rest/v1.0/companies/{cid}/vendors?filters[search]=` returned a 404 page.
- **Reading a prime contract (2026-12-17):** v2.0 `GET /rest/v2.0/companies/{cid}/projects/{pid}/prime_contracts/{id}` works. v1.0 `GET /rest/v1.0/prime_contracts/{id}?project_id=` returned 404 on the same contracts.
- **Old-ERP projects (QuickBooks era, e.g. early 2025 jobs):** the sync made **one prime contract per invoice**, with `origin_data` = the old ERP's invoice id. A new standalone contract on such a project takes the next contract number.
- **Prime Change Order attachments (verified live 2026-11-05 on the test project's draft CO 562949958554401):** this is NOT the invoice method. Use the two-step upload:
  1. `POST /rest/v1.1/projects/{pid}/uploads` with `{response_filename, response_content_type}` returns 201 with `{url, fields, uuid}`.
  2. POST the `fields` plus `file` as multipart to that `url`, with no Procore auth. It returns 204.
  3. JSON `PATCH /rest/v1.0/projects/{pid}/prime_change_orders/{id}` with `{change_order: {upload_ids: [uuid]}}`.

  The file then shows in the CO's `attachments` (show). A later `upload_ids` PATCH **adds** to the existing files without needing `attachment_ids`.
  - **Silently ignored (200, no file):** multipart PATCH with `change_order[attachments][]`, `change_order[attachment]`, or top-level `attachments[]` alongside a `change_order[...]` field. Always read back.
  - **400 "param is missing: change_order":** multipart with no `change_order[...]` field at all. `/rest/v1.0/change_order_packages/{legacy_package_id}` gave the same 400 for both fields tried.
  - **404:** v2.0 `PATCH .../prime_change_orders/{id}` and `POST .../{id}/attachments`.
- **Signatures:** `customer_signature` / `company_signature` on the entry (list) are `{url, created_at, created_by{name}}` or null. The `url` downloads the signature as an image directly (PNG on the test tickets), with no auth header. Signer names are also in `customer_signee_party` / `company_signee_party`.
- **Built (2026-10-28; switched 2026-11-03):** `worker/src/ticketbackup.js` attaches Procore's own ticket PDF plus any non-image ticket files. It falls back to LEDGER's own PDF (pdf-lib) plus all the ticket's files only if that download fails. It does this to every invoice and draft Change Order LEDGER creates with T&M hours or materials (the CO flows since 2026-11-05). Files are named `T&M-{n}.pdf` and `T&M-{n} - {filename}`. Uploads go in batches of 20 MB or less. Several files in one PATCH are fine: 3 went on in one request. GET `/rest/v1.0/prime_contracts/{pc}/payment_applications/{id}` returns 404; read the invoice with `/rest/v1.0/payment_applications/{id}?project_id=`.

## Crew timesheet hours (2026-10-27)

**`GET /rest/v1.0/companies/{company_id}/timecard_entries?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD&page=&per_page=100`**
lists every Procore Timesheets entry across all projects in the date range.
- **Only `start_date`/`end_date` filter.** `filters[date]=a...b` is silently ignored (it returns entries from 2022).
- Pages of 100 work. A month is about 1,000 entries; Sep 1 – Oct 27 2026 was 2,134.
- Fields used: `id, date, hours, project_id, deleted_at, approval_status` (pending / reviewed / completed / approved), `timecard_time_type`, `party`, `cost_code`, `billable`.
- The project-scoped `/projects/{id}/timecard_entries` and `/timecard_entries?project_id=` returned 0 on a real project. v1.1 404s.
- **Sub job (verified 2026-12-04 on 562949955456785):** each entry has `sub_job {id, code, name}`
  (or null) and `sub_job_id`, plus `cost_code {id, full_code, …}`, `line_item_type_id` and `wbs_code`.
  On a sub job project, `cost_code.id` is that sub job's own copy of the code.
  LEDGER keeps entries that have a sub job in `timecard_sub_job_entries` (worker/src/subjob_alerts.js).

## Project Directory people = T&M ticket workers (verified 2026-12-04)

**`GET /rest/v1.0/projects/{project_id}/people?page=&per_page=300`** lists the project Directory's people.
- Fields used: `id, name, first_name, last_name, is_employee` (also `user_id`, `work_classification_id`).
- **A T&M ticket timecard's `party.id` is the same id as the Directory person.** On 562949955500463, all 5 ticket workers matched.
- LEDGER's installer rates (`installer_rates`, Project Settings) are keyed on that id.
- LEDGER sums hours per project and month (worker/src/hours.js, table project_hours_monthly), counting every non-deleted entry whatever its approval status.

## T&M ticket materials, and the project's budgeted codes (2026-10-23)

**T&M material lines:** `GET /rest/v1.0/projects/{project_id}/materials` lists every
material line on the project's T&M tickets. Verified on a real project,
ticket #1:
`{id, name ("Sanding pads"), description, quantity (6), uom ("ea"),
time_and_material_entry_id, time_and_material_entry{id}, material_id (null), created_by,
created_at, deleted_at, custom_fields}`. There's **no cost and no cost code**; LEDGER
supplies both at billing time. Equipment is
`GET /rest/v1.0/projects/{id}/time_and_material_equipment_logs` (empty there). These
don't exist (404): `time_and_material_materials`, `time_and_material_material_logs`,
`time_and_material_entries/{id}/time_and_material_materials`,
`time_and_material_equipment`. The T&M entry show has no materials in it.

**Budgeted codes for a dropdown:**
- `GET /rest/v1.0/projects/{id}/work_breakdown_structure/wbs_codes?per_page=300` lists
  every budget code: `{id, flat_code ("56.MH"), flat_name, description, status,
  segment_items[{segment{type: cost_code | line_item_type}, id, code, name}]}`. The `id`
  is what invoice and CO lines take as `wbs_code_id`. It can include codes that are
  **not** on the budget (e.g. 49-01-05-05.L).
- `GET /rest/v1.0/budget_line_items?project_id=` gives the budget's lines:
  `{cost_code{id, full_code, name}, line_item_type{id, name}, original_budget_amount,
  revised_budget, …}`.
- **Budgeted codes** = wbs codes whose cost_code segment `id` equals a budget line's
  `cost_code.id` AND whose line_item_type segment `id` equals that line's
  `line_item_type.id`. Verified: 56.MH ↔ cost code 562950485783504 + type
  562949953995145.

**Adding a $0 budget line on a sub job project (verified live 2026-12-04, project 562949955456785):**
- With sub jobs on, **cost codes are per sub job**. Each sub job has its own copy of every
  cost code, each with its own id. `GET /rest/v1.0/cost_codes?project_id=&sub_job_id=X`
  lists them. A wbs code's cost_code segment item also carries `sub_job_id`.
- `POST /rest/v1.0/budget_line_items?project_id=` with `{project_id, budget_line_item:
  {cost_code_id: <that sub job's own cost code id>, line_item_type_id, original_budget_amount: "0"}}`
  returns 201 and creates the `SJ.cost-code.TYPE` wbs code along with it. You don't need
  `sub_job_id` or `wbs_code_id`.
- A cost code id that belongs to another sub job gets
  `400 {"errors":{"wbs_code_id":["This Budget Code already exists"]}}`, because it resolves to that sub job's existing line.
- Renaming a sub job (Admin → WBS) renames it everywhere the code shows, including the budget
  and Prime Contract SOV. Ben judged it could reach the ERP too, so leave the names alone.
- Budget codes used on an invoice can't be deactivated or deleted.

## Estimating: the public API works for LEDGER's app (2026-10-21)

Procore replied to Ben on 2026-10-07 (forwarded to HANDOFF) with a beta for estimate
summaries on the normal REST API. `estimating-tool.procore.com/api/...` is Procore's
browser-only web tier: it always returns 401 NotLoggedIn for app tokens, so don't use
it. Verified with LEDGER's own client on two real projects (all v2.0, under
`/rest/v2.0/companies/{co}/projects/{project_id}/estimating/`):

- `estimating_project` returns the linked estimating project:
  `{id, name, status, project_number, project_id, stats{total}, ...}`.
- `proposals` lists every proposal: `{id, name, type (ESTIMATE|CHANGE_ORDER), is_primary,
  include_in_primary_estimate, total, quote_nr, updated_at, inclusions, exclusions,
  notes}`. Exactly one has `is_primary: true`.
- `proposals/{id}` is the same object for one proposal.
- **`proposals/{id}/line_items`** returns one row per estimate line: `{item_cost,
  item_sales, labor_cost, labor_sales, profit, takeoff_quantity, name, group_id,
  cost_item{type, unit_labor, unit_labor_rate, ...}}`. It pages with
  `?page=&per_page=100` (page 2 comes back empty when everything fits).
  **Σ(item_sales + labor_sales) = the proposal `total` exactly** (checked on
  two real proposals). Cost = Σ(item_cost + labor_cost), so margin = (sales − cost) / sales.
  Both matched the margin Procore shows.
- `proposals/{id}/summary` (the beta Procore opened) returns SETTINGS, not totals: waste,
  margin and tax rates per category, `labor_cost` ($/hr), and markups. It's not enough
  for a margin.
- 404s: `proposals/{id}/items`, `/totals`, `/cost_summary`, `estimating_project/summary`.
- **`proposals/{id}/line_item_groups`** resolves a line's `group_id` to its group name, i.e. the area or sub-job, such as "Freezer 1". It's a bare GET on the proposal, with no group id in the path. HANDOFF verified it on a real project on 2026-10-30.
- Line items carry **no cost code**: no `cost_code` or `cost_code_name` on the line or in `cost_item` (HANDOFF, 2026-10-30). Labour hours aren't a field either. labor_cost ÷ cost_item.unit_labor_rate is an unconfirmed estimate.
- Path gotcha: a bare `/rest/v2.0/projects/{id}/estimating/...` 404s, so always include `/companies/{co}`. HANDOFF had this bug in its estimating paths until 2026-10-30.

## Project custom fields, payroll DCs, sub-invoice lines (2026-10-21)

**Custom field names:** `GET /rest/v1.0/custom_field_definitions/{id}?company_id=`
returns `{label, data_type, variant, default_value}`. The dropdown options are at
`.../custom_field_definitions/{id}/custom_field_lov_entries` (found by HANDOFF). The
project show call (`GET /projects/{id}?company_id=`) returns every custom field as
`custom_field_<id>: {data_type, value}`. The company project list
(`GET /projects?company_id=`) returns `custom_fields` too (verified 2026-11-05), so
one paged call reads a field across every project. Einbau's fields:

| id | label | type |
|---|---|---|
| 562949954055994 | **Billing Staleness (Days)** (filled by Power Automate) | decimal |
| 562949953942386 | **Currency** ("CAD $" / "USD $") | lov_entry |
| 562949954054370 | Fiscal Year | lov_entry |
| 562949953933248 | Payment Terms (Net 15/30/…) | lov_entry |
| 562949953981021 | Contract Type (e.g. "Fixed") | lov_entry |
| 562949954110145 | **Fixed Cost Project** (checkbox on the project Admin page, 2026-11-05). `true` when ticked, `null` when never set. On all 629 projects in the list call; 1 ticked when found. Unticking wasn't tested, so it may come back `false`; LEDGER treats anything but `true` as not fixed cost | boolean |
| 562949953951224 | Market Sector (e.g. "Service Call") | lov_entry |
| 562949953929326 | PO Number | string |
| 562949953931741 | HST # (read-only, default text) | rich_text |
| 562949954006022 | Last Follow up Date (Bid Board Only) | datetime |
| 562949954014570 | Date Submitted (Bid Board Only) | datetime |
| 73165 | **Customer** (Project Admin → Additional Information; e.g. "Example Client Inc."). LEDGER bills it on a standalone invoice when a project has no approved Prime Contract (2026-10-26) | vendor ({id, label}) |
| 104287 | a sector-style dropdown (label not looked up) | lov_entry |

**Payroll direct costs (TALLY, verified on a real project):**
- The rule: `direct_cost_type == "payroll"` on the DC header. TALLY's expense postings are
  `invoice` (vendor "MISC EMP Expenses" 562949966381888). Others are `expense`.
- Payroll DCs carry vendor 562949959021641 ("Einbau") and the description `Payroll PE
  <date> - <name>`. Their amounts are placeholders at the current wage until payroll is
  paid.
- **`?filters[direct_cost_type]=payroll` is IGNORED** (it returns every DC), so test the
  field yourself. Cost codes don't separate payroll from other DCs.
- **Three generations of payroll DC lines** (verified 2026-12-10 on 11 projects at one address,
  against every timesheet entry there):
  - **Older, Oct 2025 – Mar 2026:** blank header description. `direct_cost_date` is the
    **Monday the week starts**, and the DC covers that week: 80 of 91 match timesheets to the
    hour on [date, date+6]. Lines read `Name ($rate/hr)` with `quantity` = hours. There's no
    timesheet link, so match by person + project + week.
  - **Newer (TALLY):** description `Payroll PE <date> - <name>`, covering a two-week period ending
    on the PE date. Each line reads `Regular Time - 8hrs - Mon Sep 21 [TC:<timecard_entry id>]`,
    so it can be matched to its timesheet entry exactly.
  - **Mixed, created Apr 2026:** one DC holds both kinds of line. Check the tagged lines by TC id
    and the untagged ones by week, without counting the tagged hours in the week total.
  - A TC-tagged line can sit on another employee's DC (6 seen, all under one person). The
    amount was at the timesheet owner's rate, so only the label was wrong.
- DC lines list (`/projects/{pid}/direct_costs/line_items`): `holder.id` is the DC id. Lines
  have `quantity`, `unit_cost`, `amount`, `line_item_type.code` (L for labour) and `sub_job_id`.
- **Timesheet entry `party`:** `{id, name, employee_id, is_employee, user_id, work_classification}`.
  Sub installers log timesheets as `is_employee: true` too.
  Match payroll to timesheets by name: the DC header's `employee.id` is a user id.
- **Sub invoices from QuoteToMe:** `requisitions?project_id=` items carry `vendor_name` and
  `created_by.company_name` ("QuoteToMe"). The installers bill one commitment per invoice:
  Work Order Contracts since Mar 2026 (`L.<project>.<n>`), Purchase Order Contracts before
  that (`Q.<project>.<n>`). Both are labour, at a flat hourly rate.
- **The v2.0 commitment_contracts list is wrapped** (`{data: [...]}`), not a bare array.

**Sub-invoice (Requisition) lines:**
- `GET /rest/v1.0/requisitions/{id}/detail?project_id=` returns the SOV lines:
  `{item_type, cost_code_id, description_of_work, scheduled_value,
  total_completed_and_stored_to_date, …}`. Lines have only `cost_code_id`, with no code
  string and no cost type.
- `/items`, `/requisition_items` and v1.1 `/detail` all 404.
- `GET /rest/v1.0/cost_codes/{id}?project_id=` gives `full_code` (e.g. "49-01-05-05") and
  its allowed `line_item_types`, so to test codes, load the project's cost codes once and
  map.
- Requisition list fields: `id, status ("approved"…), commitment_id, commitment_type,
  invoice_number, number, billing_date, payment_date, period_id, requisition_start/end,
  summary{…}`.

## Second, larger rate limit: 600 requests per hour (2026-10-07)

**The shared, authoritative note for all Einbau apps is
`C:\Users\main\projects\PROCORE-RATE-LIMITS.md`.** Keep it current. The TALLY/payroll
session had already found this limit on 2026-10-06, but it never reached this file.

Confirmed later the same night: the window is **1 hour from the first call after the
last reset** (it opened 21:58, ran out at 22:30, reset 22:58), not the clock hour. So the
background cap counts a rolling 60 minutes (table `portfolio_background_calls`), not the
clock hour.


Besides the 25-request short window (see below; HANDOFF measured its reset at about 10
seconds out), Procore has a **600-request window**. Seen live at 9:57 pm: every call
returned 429 with `x-rate-limit-limit: 600`, `x-rate-limit-remaining: 0`, and a reset
about a minute away. It had been blocking every LEDGER call for about 15 minutes. The
headers report whichever limit is binding, so you can't see the 600's remaining until
it runs low. The window length is unconfirmed but probably an hour.
- The bucket is per app: HANDOFF (its own client id) had 24 of 25 left at the same
  moment.
- A heavy day (the 538-project re-refresh plus people) likely caused the 3:20 pm
  "nothing responds" too.
- LEDGER's fixes:
  - A refresh that gets a 429 now writes NOTHING. It used to save the row as "no
    budget view" with blanks, hiding the project.
  - The scheduled run stops after `BACKGROUND_CALLS_PER_HOUR` (360) calls per clock
    hour, counted via `procoreCallCount()` and stored in `portfolio_sync_state`
    columns `bg_hour` and `bg_calls`.

## Real rate limit, confirmed via response headers (2026-09-14)

Every Procore response carries `x-rate-limit-limit`, `x-rate-limit-remaining`,
`x-rate-limit-reset` (unix timestamp). Confirmed live: **25 requests per rolling 60-second
window, shared across the ENTIRE Connector app + company** — not per-user, not
per-project. A large batch (many CO line-item POSTs in a row) will hit this well before
any per-endpoint limit. LEDGER paces itself by reading these headers directly
(`throttleForRateLimit` in `worker/src/app.js`) rather than a blind fixed delay, and on an
actual 429 waits for the real `x-rate-limit-reset` time rather than guessing.

## g703 continuation sheet — the real mechanics of claiming an invoice line (2026-09-14)

> **2026-11-11: a 200 is not proof of a claim.** On a unit-accounting contract, a claim PATCH with
> `work_completed_this_period_quantity: "undefined"` returned 200, and the row kept `work_completed_this_period: "0.00"`.
> That was commitment and material lines, which carry no `hours`, on invoice 562949954801717 (project 562949955464978).
> LEDGER now sends the line's own quantity, else the row's `scheduled_quantity`. It re-reads the invoice and only counts a
> line as claimed if its amount landed.

**`GET /rest/v1.0/payment_applications/{id}?project_id={project_id}`** — full invoice
detail, including the `g703` array (the AIA-style continuation sheet). Each row: `id`,
`added_from_source` (`'contract'` = base SOV, or `'change_order'` + `added_from_source_id`),
`scheduled_value`, `scheduled_quantity`, `scheduled_unit_price`, `description_of_work`. A
project with billing history has MANY rows sharing the same cost code from different COs
over time — filter to `added_from_source === 'change_order'` plus a source-id match
before matching by amount, or you'll match the wrong old row (or nothing).

**CORRECTION, confirmed live 2026-09-23**: `added_from_source_id` does NOT reliably equal
the Prime Change Order's own `id`. On a real unit-accounting-method contract, it equaled
the CO's `legacy_package_id` field instead (from `GET
.../prime_change_orders/{id}`) — a completely different number from `id`. This was a real
bug in LEDGER (matched on `id` alone, silently found zero rows on affected COs, always
misdiagnosed as rate-limiting) — see [[project_g703_claim_id_bug]] for the full story and
the fix (match against BOTH `id` and `legacy_package_id`). Not yet determined how often
`legacy_package_id !== id` in practice, or whether it correlates with accounting_method,
contract age, or something else — every prior successfully-claimed invoice in this
project's history was on an amount-type contract, so this may be new territory rather
than something that was silently broken all along on amount contracts too. Treat `id` as
NOT a safe assumption for this field going forward; always match against both.

**`PATCH /rest/v1.0/prime_contracts/{contract_id}/payment_application_line_items/{row_id}`**
— body `{project_id, payment_application_line_item: {work_completed_this_period: "X.XX"}}`
claims one row. On a `unit`-accounting contract (see `prime_contracts.accounting_method`,
via `GET /rest/v1.0/prime_contracts?project_id=X`), also required:
`work_completed_this_period_quantity`. Sending the quantity field on an `amount`-accounting
contract gets rejected (`"Quantity update not allowed on amount accounting contract"`);
omitting it on a `unit` contract gets rejected (`"Quantity is required"`) — check
`accounting_method` first rather than guessing, though LEDGER also retries the other shape
as a fallback.

**`GET /rest/v1.0/prime_contracts/{id}/payment_applications?project_id=X&per_page=300`**
— list of a contract's invoices (`id`, `invoice_number`, `status`). Used to scan every
contract on a project for the biggest existing numeric `invoice_number` + 1 (LEDGER's
sequential invoice numbering).

**Open issue, not root-caused**: a real, fully-valid, executed Change Order (confirmed
correct cost codes, correct `grand_total`, `executed: true` on re-fetch) has twice now
produced ZERO matching g703 rows on the invoice created right after it — not a partial
match, not a timing race (re-checked minutes later, still zero). Both occurrences
correlated with a cost code that had just been added/touched in the project's Budget
moments before the test. Current mitigation is honest surfacing (list the unclaimed
lines, let the PM complete them by hand in Procore) — see `approveAndInvoiceChangeOrder`
in `app.js`. Real root cause unknown; a live Network-tab capture of Procore's own UI
doing the same flow (in progress as of 2026-09-18) may reveal what LEDGER's API-only
approach is missing.

## Prime Change Order detail + line items (confirmed live, multiple sessions)

**`GET /rest/v1.0/projects/{project_id}/prime_change_orders/{id}`** — single CO detail:
`status`, `executed` (bool), `contract_id`, `grand_total`, `title`, `number`. Confirmed a
CO can be `status: "approved", executed: true` with a correct `grand_total` while its
linked Change Event (see below) never leaves `"Open"` status — the two objects' lifecycles
are independent in Procore, approving/executing a CO does NOT auto-transition its CE.

**`GET /rest/v2.0/companies/{company_id}/projects/{project_id}/prime_change_orders/{id}/line_items`**
— real shape per line: `id`, `description`, `amount`, `quantity`, `unit_cost`, `uom`,
`wbs_code: {id, flat_code, description}`, `wbs_code_id`. Matches what LEDGER posts on
create.

**`GET /rest/v1.1/change_events/{id}?project_id={project_id}`** — single CE detail,
`status: {id, name, mapped_to_status}`. Every LEDGER-created CE observed so far stays
`"Open"`/`"open"` indefinitely, including ones whose linked CO is long since approved and
executed — confirmed across every CE checked on the test project (2026-09-17).

## Prime Contract's own line_items — the STATIC base SOV, not the live continuation sheet (2026-09-17)

**`GET /rest/v2.0/companies/{company_id}/projects/{project_id}/prime_contracts/{id}/line_items`**
— returns the contract's ORIGINAL bid-scope line items only. Confirmed on a test contract
with 2 already-executed Change Orders on it (their value fully reflected in
`revised_contract_amount` and in existing invoices' g703): this endpoint still showed only
the single original $100 line, nothing from either CO. **Do not use this endpoint to check
whether a CO's impact has "landed"** — it doesn't reflect CO-driven growth at all, only
the base contract's own static SOV. (The g703 array on a payment_application is the real
place CO-driven lines show up — see above.)

## Direct cost line items — real multi-line shape (2026-09-17)

**`GET /rest/v1.0/projects/{project_id}/direct_costs/{id}/line_items`** — array, one entry
per real line item on the direct cost. Each: `id`, `amount` (this line's own dollar
value — the field LEDGER bills off), `cost_code: {id, name, full_code, budgeted}`,
`wbs_code: {id, flat_code, description}`, `description`, `line_item_type: {id, name,
code}`, `quantity`, `unit_cost`, `uom`, `total_amount`, `extended_amount`. Confirmed live
with a real 3-line-item direct cost ($100 + $50 + $500). **The direct cost's own header
`amount`/`grand_total` field stays in sync with the sum of its line items** — confirmed by
re-checking after adding new lines to an already-created DC — but can be transiently
`null` in the same request cycle a brand-new line item was just added, before settling;
exact settle timing not measured. LEDGER's `per_dc` billing mode trusts the header total
directly (fine, confirmed accurate); `per_line_item` mode (added 2026-09-17) bills each
line item under its own real cost code instead of collapsing everything under just the
first one's.

**Update 2026-09-22, live against the same DC after it sat for 5 days with lines already
on it**: the header `amount` was still `null` — NOT just a transient just-added state as
originally assumed, it can stay null indefinitely. Per-line DC billing (shipped this day,
see [[project_dc_per_line_billing]]) now sums the real line items' own `amount` fields
directly instead of trusting the header at all. Also confirmed live: each line item's
`id` is stable and globally unique (three real ids checked, no collisions, no null-id
case seen), and the list response is a plain flat array with no pagination
metadata/wrapper for a 3-line DC — small enough that this wasn't stress-tested for a
DC with many more lines.

## WBS codes are populated by the project's Budget, not company-wide cost-code existence (2026-09-16/17)

A cost code can exist company-wide (visible in `GET /cost_codes`) without showing up at
all in a given project's `GET .../work_breakdown_structure/wbs_codes?query=X` search
results — confirmed live on two separate projects where a standard T&M cost code
(`49-04-03` Double Time) was simply never added to that PROJECT's own Budget. Symptom:
LEDGER's `findWbsCodeIds` finds nothing, throws "No WBS code found for time type: X on
this project" — the fix is adding the cost code to that project's **Budget** in Procore
(a different tool from the WBS structure admin screen, which can look like it already
has the code without it actually being usable). See the `project-wbs-vs-budget` memory
for the full incident.

## Create Billing Period (2026-09-14)

**`POST /rest/v1.0/projects/{project_id}/billing_periods`**, body `{billing_period:
{start_date, end_date, due_date, status: "open"}}`.

**`status` is now REQUIRED (2026-10-21).** Without it Procore returns `422
{"errors":{"status":["is not included in the list"]}}`, which blocked every invoice built
on a new period. In September the same call worked without `status`, so Procore changed
it in between. With `status: "open"` the create succeeded (Ben, project
562949954996998). The status values seen on existing periods include `open`. `due_date` — LEDGER defaults it to `end_date` when the
caller doesn't supply one explicitly; not yet confirmed whether Procore itself requires
`due_date` or would accept its absence (LEDGER never actually omits it, so this hasn't
been tested bare).

## Project type / billing-mode source (confirmed 2026-09-10)

**`GET /rest/v1.0/projects/{id}?company_id={cid}`** — the `?company_id=` query param is REQUIRED; without it → `400`. (`/rest/v1.1/projects/{id}` and `/rest/v1.0/companies/{cid}/projects/{id}` both → `404`.) Returns `project_type: {id, name}`, plus `project_stage: {id, name, is_concept_stage}`, `sector`, `delivery_method`, `dictionary_type`.

The company projects list **`GET /rest/v1.0/companies/{cid}/projects`** carries `type_name` and `stage_name` (plain strings) per item — cheaper when you just need the type and are already listing.

**`GET /rest/v1.0/companies/{cid}/project_types`** → Einbau's configured types: `Contract`, `Overhead`, `Service Call`, `Time & Material`, `Warranty`.

Real distribution across 567 Einbau projects: Contract 297, Time & Material 131, Service Call 92, Overhead 19, Warranty 1, unset 27. LEDGER billing-mode mapping lives in the `project-billing-mode` memory: Time & Material + Service Call → T&M mode; Contract → Fixed-Price mode; Overhead + Warranty → not client-billable. The demo project is type **Contract** — a quoted job carrying ~18 T&M change tickets.

## Setting a project inactive (Is Active) (2026-12-10)

- **Call:** `PATCH /rest/v1.0/projects/{id}?company_id={cid}` with body `{company_id: <cid as number>, project: {active: false}}` returns 200 and the project, now with `active: false`. Send `active: true` to make it active again.
- **Tested live** on Test Project 1 (562949954996998) through LEDGER's own Procore account, both directions; the project was left **active**. Code: `setProcoreProjectActive` in `worker/src/deactivate.js`.
- **Inactive projects can still be read:** `GET /rest/v1.0/projects/{id}?company_id=` on the inactive project returned 200 with `active: false`. Procore's company project list doesn't return them, which is why LEDGER's `syncProjectList` marks them inactive.
- **Not checked on an inactive project:** whether the per-project tool endpoints (budget view, direct costs, T&M, commitments) still answer. LEDGER takes its last snapshot *before* it sets a project inactive, so it doesn't depend on them.

## Owner (prime contract) payments (2026-10-29)

- **Show:** `GET /rest/v1.0/contract_payments/{id}?project_id=` → 200. Fields: `amount`, `check_number`, `payment_number`, `contract_id`, `draw_request_number` (= the owner invoice's `number` on that contract, which links the payment to the invoice), `invoice_number`, `origin_id` (set when the ERP sync created it), `status`, `date`, `attachments`.
- **List:** `GET /rest/v1.0/contract_payments?project_id=&filters[contract_id]=` → 404. Use each invoice's `total_amount_paid` from `GET /rest/v1.0/payment_applications?project_id=` instead: it equals the sum of the payments linked to that invoice.
- Payments carrying an ERP `origin_id` are created nightly at about 01:07 UTC by the ERP sync, not by LEDGER. LEDGER never creates or deletes payments. Delete (`DELETE /rest/v1.0/contract_payments/{id}?project_id=`, per third-party docs) is not verified.

## Deleting a LEDGER invoice run: invoice, CO, CE, standalone contract (2026-11-11)

Tested on Test Project 562949954996998 with LEDGER's `deleteRun` (`worker/src/invoicedelete.js`). Every record was confirmed gone afterwards: a GET on it returned 404.

- **Owner invoice:** `DELETE /rest/v1.0/payment_applications/{id}?project_id=` → success on a draft invoice with claimed lines and a T&M PDF attached. The show has no `contract_id`; its contract is `contract.id`.
- **Approved Prime Change Order:** `PATCH /rest/v1.0/projects/{pid}/prime_change_orders/{id}` with `{change_order: {status: "draft", executed: false}}`, then `DELETE` on the same path. A draft CO only needs the DELETE.
- **Change Event:** `DELETE /rest/v1.1/change_events/{id}?project_id=`, after its CO is gone. The T&M ticket's `change_event` goes back to `null` by itself.
- **Approved standalone Prime Contract:** v2.0 `PATCH .../prime_contracts/{id}` with `{status: "Draft", executed: false}`, then v2.0 `DELETE`. LEDGER only deletes a contract whose description contains "LEDGER-generated standalone invoice" and that has no other invoice on it.
- **NetSuite check:** before anything is deleted, `origin_id` is read on the invoice, the CO's package (`change_order_packages/{legacy_package_id}`) and the standalone contract. Any value refuses the whole delete.
- Not tried: deleting an invoice that's past draft (approved or sent) or ERP-synced.

## Where backup files live: commitments and sub invoices (2026-11-11)

Read live on a real project. Each file object is `{id, name, filename, url}`, and `url` is a signed `storage.procore.com` link that opens without auth.

- **Sub invoices:** `GET /rest/v1.0/requisitions?project_id=` returns `attachments[]` on every row, plus the commitment it's against. That was the sub's invoice PDF, like `ORMEN_SOLUTIONS_INC Invoice_68480_from_.pdf`. `GET /rest/v1.0/requisitions/{id}?project_id=` has the same field.
- **Commitments:** the list (`/rest/v1.0/work_order_contracts?project_id=`) has **no** attachments. The show (`/rest/v1.0/work_order_contracts/{id}?project_id=`, or `purchase_order_contracts`) has `attachments[]`, e.g. the PO PDF. v2.0 `commitment_contracts/{id}` only gives `prostore_file_ids`.
- **Direct Costs:** `GET /rest/v1.0/projects/{pid}/direct_costs/{id}` gives `attachments[]`.
- **T&M tickets:** `time_and_material_entry_attachments[]`, in the entries list.
- **Prime Contracts (read live 2026-11-25, PC 562949959789814 on project 562949955397029):**
  - `GET /rest/v1.0/prime_contracts/{id}?project_id=` → **404**.
  - The v2.0 show (`/rest/v2.0/companies/{cid}/projects/{pid}/prime_contracts/{id}`) only gives `prostore_file_ids`.
  - `GET .../prime_contracts/{id}/attachments` → 200 `{data:[{id, name, content_type, url, uuid}]}`. The `url` is a signed `storage.procore.com` link.
  - That endpoint pages at **10 by default**. Pass `per_page=100`; 35 files came back in one page.
  - These are the contract's General tab "Attachments". They don't reach the PC's export or its invoices.
- **Commitment's company name:** a single commitment (`work_order_contracts/{id}`) names its sub as `vendor.company`, not `vendor.name`.
- **Used by:**
  - LEDGER's invoice panel (`worker/src/invoicepanel.js`).
  - The optional backup picker (`listBackupFiles` / `attachChosenBackup` in `worker/src/ticketbackup.js`). Tested 2026-11-11: a picked Direct Cost file landed on Test Project draft CO 562949958554401, and a file from a record outside the billing run was refused.

## Units of measure on v2 line items are lowercase (2026-11-10)

- **Symptom:** every Change Order build failed with `422 {"error":{"code":"UNPROCESSABLE_ENTITY","message":"Units Invalid Unit of Measure",...,"source":"uom"}}` on the first line, around when Procore's Change Events tool changed look.
- **Cause:** `POST /rest/v2.0/companies/{cid}/projects/{pid}/prime_change_orders/{id}/line_items` now matches `uom` against the company's unit list by its lowercase name. Tested on Test Project draft CO 562949958554401: `"Hours"` and `"LS"` get 422; `"hours"` and `"ls"` get 201. Lines added earlier still read back as `"LS"`. LEDGER sends lowercase on every v2 line POST, including unit Prime Contract lines (`v2Uom` in app.js). The Prime Contract line endpoint wasn't tested separately.
- **Unit list:** `GET /rest/v1.0/companies/{cid}/uoms` (20 names, read 2026-11-20: days, hours, months, weeks, years, ea, ls, lf, m, mm, m², sf, sy, cy, m³, kg, lbs, t, ton, minutes). LEDGER checks a T&M material's `uom` against it before putting quantity × unit price on a CO line; it falls back to 1 LS. Other forms: `GET /rest/v2.0/companies/{cid}/uoms` (`identity` is the value to send), and `GET /rest/v1.0/companies/{cid}/uom_categories`. `/units_of_measure` is a 404.
- **Change Events** (`POST /rest/v1.1/change_events`, `unit_of_measure: "Hours"`) still accepted the old spelling on 2026-11-10, so LEDGER left them alone.

## Prime Change Order ERP link (2026-11-06)

- The NetSuite (Rabb-IT) link is on the **package**, not the change order. `GET /rest/v1.0/change_order_packages/{legacy_package_id}?project_id=` and the list `GET /rest/v1.0/change_order_packages?project_id=&per_page=100` return `origin_id` and `origin_data`. `prime_change_orders` shows neither.
- Linked: `origin_id` is a number string. `origin_data` is `PCCO #001 - Change order: ...` or the NetSuite document number, such as `COSO+00295`.
- When NetSuite unlinks on delete, `origin_id` becomes `""` and `origin_data` stays.
- **Unlink through the API:** `PATCH /rest/v1.0/change_order_packages/{id}?project_id=` with `{project_id, change_order: {origin_id: ""}}` → 200. Status and total don't change. This worked on an approved CO, unlike the 404 on ERP-synced payments. Done on 11 COs on one project.
- Prime contracts and owner invoices carry `origin_id` too.

## Attaching a file to an ERP-linked Direct Cost (2026-11-06)

- **Works, verified live** through TALLY's Procore account on DC 562950048877091 (project 562949954025969, approved, `origin_id` `108222_2908`), which Ben picked as a locked DC. That DC began as a TALLY expense that went out to NetSuite, not as a record created in NetSuite.
- **Call:** multipart `PATCH /rest/v1.0/projects/{pid}/direct_costs/{id}` with the file as `attachments[]` and no other fields (`procoreAttachMultipart` in TALLY/worker/src/index.js) → 200.
- **It adds, it doesn't replace:** 2 existing files stayed and the count went 2 → 3. The downloaded file was byte-identical to the original.
- **Nothing else moved** except `updated_at`: `origin_id`, status, total and line items were unchanged.
- **Don't use `upload_ids` on a DC:** per TALLY's 2026-10-27 commit it answers 200 and links nothing. That is the opposite of Prime Change Orders, which need `upload_ids`.
- **Also confirmed by Ben through the live panel:** a synced Expense DC, 562950049130500 on the same project (vendor `1234 BANK MC PAYABLE`, `origin_id` `111101_2908`). It shows Procore's Synced badge, with Edit greyed out, and the file still attached.
- **Not verified:** removing a file from a locked DC, and whether the `updated_at` change affects the ERP sync.

## Writing `origin_id` (the ERP link) on any record (2026-11-06)

Verified live through TALLY's Procore account on Test Project 562949954996998: set a fake value, read it back, blank it, read it back. All test records were left blank. Approved records accept it too. `TALLY/worker/src/index.js` (`ERP_TYPES`) is the working reference.

| Record | Read | Write | Body |
|---|---|---|---|
| Direct Cost | `GET /rest/v1.1/projects/{pid}/direct_costs/{id}` (only v1.1 shows `synced`) | `PATCH /rest/v1.0/projects/{pid}/direct_costs/sync` | `{updates: [{id, origin_id}]}` |
| Prime Change Order | `GET /rest/v1.0/change_order_packages/{id}?project_id=` | `PATCH` same path | `{project_id, change_order: {origin_id}}` |
| Prime Contract | `GET /rest/v1.0/prime_contract/{id}?project_id=` (**singular**) | `PATCH` same path | `{project_id, prime_contract: {origin_id}}` |
| Owner invoice | `GET /rest/v1.0/payment_applications/{id}?project_id=` | `PATCH /rest/v1.0/prime_contracts/{pc}/payment_applications/{id}?project_id=` | `{project_id, payment_application: {origin_id}}` |
| Subcontract | `GET /rest/v1.0/work_order_contracts/{id}?project_id=` | `PATCH` same path | `{project_id, work_order_contract: {origin_id}}` |
| Purchase order | `GET /rest/v1.0/purchase_order_contracts/{id}?project_id=` | `PATCH` same path | `{project_id, purchase_order_contract: {origin_id}}` |
| Subcontractor invoice | `GET /rest/v1.0/requisitions/{id}?project_id=` | `PATCH` same path | `{project_id, requisition: {origin_id}}` |

- **A Direct Cost's lock is `synced`, not just the header's `origin_id`.** It drives the Synced badge and the greyed-out Edit, and only v1.1 show returns it. It ignores direct writes (200, no change) on v1.0 and v1.1.
  - **Rule:** `synced` is true while the header **or any line item** has an `origin_id`. NetSuite puts IDs on lines too, like `111101_uk_390762`. Blanking only the header left 562950049130500 locked on 2026-11-06. The 8 real DCs sampled fit this, and the DCs NetSuite unlinked itself have blank lines with `origin_data` kept.
  - **Unlock:** blank each line with `PATCH /rest/v1.0/projects/{pid}/direct_costs/{id}/line_items/{line}` and `{line_item: {origin_id: ""}}`, then blank the header. Line writes work while the DC is locked.
  - **Lock:** a header ID through `/direct_costs/sync` turns `synced` on alone. Restore line IDs the same way, so they keep their NetSuite match.
  - **Line dead ends:** `{item: ...}` gives 400, `.../line_items/sync` gives 404, and nesting `line_items` in the `/sync` update is ignored (200, no change).
  - Header and line rules were tested both ways on Test Project DC 562950047804657, which ended blank.
- **404s:** `/rest/v1.0/prime_contracts/{id}` (even GET), `PATCH /rest/v1.0/payment_applications/{id}`, and `PATCH /rest/v1.0/projects/{pid}/payment_applications/{id}`.
- **List differences:** `change_order_packages` omits `origin_id` on a record that never had one, so treat missing, null and `""` as unlinked. Sub invoices read back `null` after a blank; the others read back `""`.
- **ID formats seen:** Direct Costs `108222_2908`; Prime Change Orders, contracts and invoices plain numbers like `112240`.
- **Confirmed on screen by Ben, 2026-11-06:** through the panel, Change Orders, Commitments, Owner Invoices, Prime Contracts and Sub Invoices all unlock and lock correctly, and NetSuite showed no errors. Direct Cost unlock is confirmed on a real Expense. So only Direct Costs need the line-item handling above.
- **Not verified:** how a later NetSuite sync treats a record left unlocked. ERP-synced owner payments are separate and still refuse edits.

## Creating a unit-based Prime Contract, plus its Contractor and Architect/Engineer (2026-11-02)

Verified live on the test project (contract #8, invoice 9) through `generateStandaloneInvoice`:
- `POST /rest/v2.0/companies/{co}/projects/{pid}/prime_contracts` takes `accounting_method: "unit"` or `"amount"`, `vendor_id` (the owner/client, a directory **company**), `contractor_id` (a **company**; Einbau Ltd is 562949959021641 on the test project), and `architect_id`, which is a directory **person** (a user id, e.g. 9130676 = Ben), not a company. Reading a contract back gives `vendor`, `contractor` and `architect` as `{id}` only.
- Creating a Prime Contract (`POST /rest/v2.0/.../prime_contracts`) needs `vendor_id` (the owner/client) to be a company in the **project's** Directory (`GET /rest/v1.0/projects/{id}/vendors`), not just the company directory. Otherwise Procore returns 422 `INVALID_PROPERTY` "Contract Company has not been added to this project" with `source: attributes.vendor_id` (seen live 2026-11-23 on a real project). The project's Customer custom field (`custom_field_73165`) can name a company that isn't on the project.
- Unit contract lines: `POST .../prime_contracts/{id}/line_items` with `{description, quantity, unit_cost, uom, wbs_code_id}`. `uom: "Hours"` and `"LS"` are accepted, and Procore computes `amount = quantity × unit_cost`. The same request on an amount contract is rejected; that one takes `amount` instead.
- Claiming on a unit contract needs `work_completed_this_period_quantity` along with `work_completed_this_period`. The invoice's g703 rows show the quantity.
- People for the Architect/Engineer picker: `GET /rest/v1.0/projects/{pid}/users`. It includes app and integration accounts (e.g. "bid-prequalifier-60022e41", "R-IT NetSuite Connector (Do Not Delete)"), so filter them out.

## Header stamps and existing-contract edits (2026-11-16)

- **A DC line edit vs. the DC header** (Test Project DC 562950047268244, line 562950148819060, restored after):
  - `PATCH /rest/v1.0/projects/{pid}/direct_costs/{id}/line_items/{line}` with `{line_item: {description}}` → 200. The line's own `updated_at` moved; the DC header's `updated_at` (show and list) did **not**.
  - The same PATCH with `{line_item: {amount: "51.0"}}` → 200 (quantity/unit_cost left as they were). The header's `amount`, `grand_total` **and** `updated_at` all moved, in the list call too.
  - So `updated_at` alone can't tell you a DC's lines changed; `updated_at` + total catches amount changes and any non-zero line added or removed. LEDGER's sidebar line cache (`worker/src/linecache.js`) stamps on both, with a 6-hour cap for what slips past.
- The v2 commitment list (`.../commitment_contracts`) and v1.0 `commitment_change_orders` list both carry `updated_at` and `grand_total` per row.
- `PATCH .../commitment_contracts/{id}/line_items/{line}` with a bare `{description}` → 422 (shape not worked out; not needed).
- **Existing Prime Contract, set client + contractor, then approve** (on a real project): v2.0 `PATCH .../prime_contracts/{id}` with `{vendor_id, contractor_id}` → 200 (status stays Draft), then `{status: "Approved", executed: true}` → 200. Then `POST /rest/v1.0/prime_contracts/{id}/payment_applications` (draft) and one `payment_application_line_items` PATCH per g703 row (`work_completed_this_period` only, amount contract) all worked first time.
