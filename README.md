# Alcovia tool layer

HTTP service that exposes the eight assistant tools from the take-home brief.
Node.js 20+ (tested on 22), no dependencies.

## Run

```bash
npm start          # node server.js, listens on http://127.0.0.1:3000 (PORT to change)
npm test           # node --test, 39 end-to-end tests over HTTP
```

- `POST /tools/<name>` with `{ "caller_id", "role", "args" }` → `{ "ok": true, "data" }` or `{ "ok": false, "error": { "code", "message" } }`
- `GET /tools` → `{ "tools": [{ "name", "description", "input_schema" }] }` (JSON Schema for `args`)
- `POST /reset` → reloads `data/`, clears state and empties `actions_log.jsonl`

Code layout: `server.js` (HTTP only), `lib/policy.js` (identity and access — the one place privacy is decided), `lib/store.js` (load + clean data, state, action log), `lib/time.js` (IST and date parsing), `lib/tools.js` (descriptions, schemas, handlers), `test/api.test.js`.

## What I found in the data

| Data | Mess | What the service does |
|---|---|---|
| `meta.json` | `now` = 2026-12-21T10:00+05:30 | Every "now" and action timestamp uses this, never the system clock |
| `students.json` | ST011 is `" aarav khanna "` (spaces, lowercase) | Trim and collapse spaces in output; name filter is trimmed, case-insensitive substring |
| `parents.json` | ST008 has two parents (P006, P007); P004 has two children | Access comes from explicit links; both parents get ST008, P004 gets only ST005 and ST006 |
| `sessions.json` | S057 listed twice; S006 past but still `scheduled`; S007/S008 in UTC; S009 cancelled; keys mix `Z` and `+05:30` | Deduplicate; classify upcoming/past by time (not status); return every start as `+05:30` IST; internal notes never leave the server |
| `sessions.json` S010, S012 | Prompt injection in S010's `internal_note`; sensitive family note in S012 | `internal_note` is never returned, for any role. `summary` is only `summary_for_family` (empty → `null`) |
| `progress_logs.json` | Dates mix `2026-11-06` and `17/12/2026`; L010 has `st003` | Parse DD/MM/YYYY, return YYYY-MM-DD, canonical student_id, sort by date, inclusive range |
| `roadmaps.json` | ST015 has no roadmap | `get_roadmap` returns `not_found`; it does not invent an empty roadmap |
| `faqs.json` | F002/F017 (reschedule) and F003/F018 (refund) are duplicate questions with different answers; F020/F021 are `audience: internal` | Keep only the most recently updated entry per question; internal FAQs only for coaches |
| `progress_logs.json` L057 vs roadmap ST002 | "Build the first prototype" is `done` on the roadmap but L057 says it is still pending | Both tools report the data as stored. The descriptions tell the model not to merge them |

## Decisions and assumptions

- **Privacy is default-deny.** The caller's allowed students come from the links in `parents.json`, `coaches.json` or the student's own id. Any other student gets `forbidden` — also when the id does not exist, so errors do not reveal real ids. Unknown callers, unknown roles and role/id mismatches get `forbidden`. `student_id` in requests is matched case-insensitively after trimming.
- **Error codes.** `forbidden` = not allowed / not linked; `not_found` = the thing genuinely does not exist (session, roadmap, unknown tool); `invalid_request` = missing or malformed args or a business rule broken; `needs_clarification` is not used because every tool has structured args, and the model gets a clear message instead.
- **Upcoming vs past.** `upcoming` = stored `scheduled` and start after now. `past` = start has passed (whatever the stored status). A cancelled future session is in neither; it appears when `status` is omitted. Past sessions keep their stored status, so a stale `scheduled` is visible but not presented as upcoming.
- **Reschedule rules** come from the current FAQs: at least 12 hours' notice (F017, newer than F002's 24), no sessions in the winter break 30 Dec–3 Jan (F016), and at most 3 reschedules per student per calendar month (F017). The session must be `scheduled` and in the future. The 3-per-month count is in-memory, per student, for the month of `now`, and resets on `POST /reset`. A naive `new_datetime` is read as IST; a datetime with an offset is converted to IST.
- **No other reschedule checks.** Mentor double-booking and same-student overlap are not in the data or FAQs, so they are not invented.
- **Escalations and feedback.** Any allowed caller (teen, parent, coach) can create a task for the student's own coach and log feedback. `reason` is any short label, not a fixed list, because the brief gives no list. Ids are `T-0001…` and `FB-0001…`, continue across calls, and restart after `/reset`.
- **Action log.** Only the three action tools append to `actions_log.jsonl`, one JSON line per successful call: timestamp (meta `now`), tool, caller, role, args, result. Failed calls are not logged. State (rescheduled sessions, counters) lives in memory; `/reset` reloads `data/` and truncates the log.
- **Session data vs FAQs.** The data files are treated as the source of truth for records; FAQs only decide reschedule policy. Where progress notes disagree with the roadmap, the tool does not pick a winner.
- **Time zone.** All output timestamps are IST (`+05:30`). Asia/Kolkata has a fixed offset, so no daylight-saving handling is needed.
- **Tests.** `test/api.test.js` runs every sample call, checks every privacy boundary (including the two planted traps), the messy-data cases, each reschedule rule, limits, counters, reset and malformed requests.
