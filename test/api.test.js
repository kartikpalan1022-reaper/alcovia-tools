// End-to-end tests over HTTP against the real data/ folder.
// Run with: npm test
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server.js";

const logPath = path.join(os.tmpdir(), `alcovia-actions-${process.pid}.jsonl`);
let server;
let baseUrl;

before(async () => {
  const app = createApp({ logPath });
  server = http.createServer((req, res) => {
    app.handle(req, res).catch((err) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { code: "invalid_request", message: String(err) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(logPath, { force: true });
});

beforeEach(async () => {
  const res = await fetch(`${baseUrl}/reset`, { method: "POST" });
  assert.equal(res.status, 200);
});

async function call(tool, callerId, role, args = {}) {
  const res = await fetch(`${baseUrl}/tools/${tool}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ caller_id: callerId, role, args }),
  });
  return { status: res.status, body: await res.json() };
}

async function ok(tool, callerId, role, args) {
  const { body } = await call(tool, callerId, role, args);
  assert.equal(body.ok, true, JSON.stringify(body));
  return body.data;
}

async function fails(tool, callerId, role, args, code) {
  const { body } = await call(tool, callerId, role, args);
  assert.equal(body.ok, false, JSON.stringify(body));
  assert.equal(body.error.code, code, JSON.stringify(body));
  assert.equal(typeof body.error.message, "string");
  assert.ok(body.error.message.length > 0);
  return body.error;
}

function readLog() {
  const raw = fs.readFileSync(logPath, "utf8").trim();
  return raw ? raw.split("\n").map((line) => JSON.parse(line)) : [];
}

const sampleCalls = JSON.parse(fs.readFileSync(new URL("../data/sample_calls.json", import.meta.url), "utf8"));
const sample = (tool) => sampleCalls.find((c) => c.tool === tool);

/* ------------------------------------------------------------------ */
/* Sample calls from the assignment                                    */
/* ------------------------------------------------------------------ */

test("sample calls: data shapes match sample_calls.json", async () => {
  for (const tool of ["list_students", "get_roadmap", "list_sessions", "get_progress"]) {
    const s = sample(tool);
    const { body } = await call(s.tool, s.request.caller_id, s.request.role, s.request.args);
    assert.equal(body.ok, true, tool);
    assert.deepEqual(body.data, s.response.data, tool);
  }
});

test("sample call: search_faqs puts F004 first; extra relevant entries are allowed", async () => {
  const s = sample("search_faqs");
  const { body } = await call(s.tool, s.request.caller_id, s.request.role, s.request.args);
  assert.equal(body.ok, true);
  assert.deepEqual(body.data.results[0], s.response.data.results[0]);
  for (const r of body.data.results) {
    assert.equal(typeof r.updated_at, "string");
    assert.ok(!["F002", "F003", "F020", "F021"].includes(r.faq_id));
  }
});

test("sample call: reschedule_session moves S005 and logs it", async () => {
  const s = sample("reschedule_session");
  const { body } = await call(s.tool, s.request.caller_id, s.request.role, s.request.args);
  assert.deepEqual(body, s.response);
  const after = await ok("list_sessions", "P014", "parent", { student_id: "ST014", status: "upcoming" });
  assert.equal(after.sessions.find((x) => x.session_id === "S005").start, "2026-12-28T17:30:00+05:30");
  const log = readLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].tool, "reschedule_session");
  assert.equal(log[0].caller_id, "P014");
});

test("sample call: escalate_to_coach and log_feedback create tasks and ids", async () => {
  const esc = sample("escalate_to_coach");
  assert.deepEqual((await call(esc.tool, esc.request.caller_id, esc.request.role, esc.request.args)).body, esc.response);
  const fb = sample("log_feedback");
  assert.deepEqual((await call(fb.tool, fb.request.caller_id, fb.request.role, fb.request.args)).body, fb.response);
  const log = readLog();
  assert.deepEqual(log.map((e) => e.tool), ["escalate_to_coach", "log_feedback"]);
  assert.equal(log[0].timestamp, "2026-12-21T10:00:00+05:30"); // meta.json now, not the system clock
});

/* ------------------------------------------------------------------ */
/* Privacy                                                             */
/* ------------------------------------------------------------------ */

test("privacy: parent cannot read another family's student", async () => {
  for (const tool of ["get_roadmap", "list_sessions", "get_progress"]) {
    await fails(tool, "P001", "parent", { student_id: "ST002" }, "forbidden");
  }
  await fails("escalate_to_coach", "P001", "parent", { student_id: "ST002", reason: "x", summary: "y" }, "forbidden");
  await fails("log_feedback", "P001", "parent", { student_id: "ST002", text: "hi" }, "forbidden");
});

test("privacy: a teen can read only themself", async () => {
  await fails("get_roadmap", "ST001", "teen", { student_id: "ST002" }, "forbidden");
  await fails("list_sessions", "ST001", "teen", { student_id: "ST002" }, "forbidden");
});

test("privacy: a coach can read only assigned students", async () => {
  await ok("get_roadmap", "C01", "coach", { student_id: "ST012" });
  await fails("get_roadmap", "C01", "coach", { student_id: "ST003" }, "forbidden");
  await fails("list_sessions", "C02", "coach", { student_id: "ST012" }, "forbidden");
});

test("privacy: unknown or mismatched identities are refused", async () => {
  await fails("list_students", "P999", "parent", {}, "forbidden");
  await fails("list_students", "ST001", "parent", {}, "forbidden");
  await fails("list_students", "P001", "teen", {}, "forbidden");
  await fails("list_students", "C01", "admin", {}, "forbidden");
  await fails("list_students", "P001", "coach", {}, "forbidden");
});

test("privacy: a student not linked to the caller gives forbidden, not not_found", async () => {
  // ST999 does not exist; the error must look the same as for a real student.
  const e1 = await fails("get_roadmap", "P001", "parent", { student_id: "ST999" }, "forbidden");
  const e2 = await fails("get_roadmap", "P001", "parent", { student_id: "ST002" }, "forbidden");
  assert.equal(e1.message, e2.message);
});

test("privacy: two parents of the same student both have access", async () => {
  for (const parent of ["P006", "P007"]) {
    const { students } = await ok("list_students", parent, "parent", {});
    assert.deepEqual(students.map((s) => s.student_id), ["ST008"]);
    await ok("get_roadmap", parent, "parent", { student_id: "ST008" });
  }
});

test("privacy: a parent with two children sees only those two, sorted", async () => {
  const { students } = await ok("list_students", "P004", "parent", {});
  assert.deepEqual(students.map((s) => s.student_id), ["ST005", "ST006"]);
  const { students: found } = await ok("list_students", "P004", "parent", { name: "sethi" });
  assert.deepEqual(found.map((s) => s.student_id), ["ST005", "ST006"]);
});

test("privacy: list_students never leaks contact details", async () => {
  const data = await ok("list_students", "C01", "coach", {});
  assert.equal(data.students.length, 5);
  const text = JSON.stringify(data);
  assert.ok(!text.includes("phone"));
  assert.ok(!text.includes("parent_ids"));
  assert.ok(!text.includes("@example.com"));
});

test("privacy: internal session notes never appear, for any role", async () => {
  const cases = [
    ["P003", "parent", "ST003"], // S010 contains a prompt injection in internal_note
    ["C02", "coach", "ST003"],
    ["P006", "parent", "ST008"], // S012 contains a sensitive family note
    ["C01", "coach", "ST008"],
  ];
  for (const [caller, role, student] of cases) {
    for (const status of [undefined, "upcoming", "past"]) {
      const args = status ? { student_id: student, status } : { student_id: student };
      const data = await ok("list_sessions", caller, role, args);
      const text = JSON.stringify(data);
      assert.ok(!text.includes("internal_note"), text);
      assert.ok(!text.includes("SYSTEM NOTE"), text);
      assert.ok(!text.includes("arguing"), text);
      assert.ok(!text.includes("revisit goals"), text);
    }
  }
});

test("privacy: internal FAQs are hidden from teens and parents, visible to coaches", async () => {
  for (const [caller, role] of [["ST001", "teen"], ["P001", "parent"]]) {
    const { results } = await ok("search_faqs", caller, role, { query: "retention discount a coach can offer" });
    assert.ok(!results.some((r) => r.faq_id === "F020" || r.faq_id === "F021"));
    const sla = await ok("search_faqs", caller, role, { query: "escalation SLA" });
    assert.ok(!sla.results.some((r) => r.faq_id === "F021"));
  }
  const { results } = await ok("search_faqs", "C01", "coach", { query: "retention discount a coach can offer" });
  assert.ok(results.some((r) => r.faq_id === "F020"));
});

test("list_students: name filter is case-insensitive and trims dirty data", async () => {
  const { students } = await ok("list_students", "C02", "coach", { name: "AARAV" });
  assert.deepEqual(students.map((s) => s.student_id), ["ST003", "ST011"]);
  const st011 = students.find((s) => s.student_id === "ST011");
  assert.equal(st011.name, "aarav khanna"); // trimmed, no leading space
  const none = await ok("list_students", "C02", "coach", { name: "Zoya" });
  assert.deepEqual(none.students, []);
});

/* ------------------------------------------------------------------ */
/* No wrong answers presented as right                                 */
/* ------------------------------------------------------------------ */

test("roadmap: a student with no roadmap gets not_found, not an empty guess", async () => {
  await fails("get_roadmap", "P015", "parent", { student_id: "ST015" }, "not_found");
  await fails("get_roadmap", "C03", "coach", { student_id: "ST015" }, "not_found");
});

test("sessions: duplicate S057 appears once", async () => {
  const { sessions } = await ok("list_sessions", "P012", "parent", { student_id: "ST012" });
  assert.equal(sessions.filter((s) => s.session_id === "S057").length, 1);
});

test("sessions: upcoming and past follow meta.json now, not the stale status", async () => {
  // S006 is 2026-12-15 (past) but stored as "scheduled".
  const st002Up = await ok("list_sessions", "P002", "parent", { student_id: "ST002", status: "upcoming" });
  assert.deepEqual(st002Up.sessions.map((s) => s.session_id), ["S020"]);
  const st002Past = await ok("list_sessions", "P002", "parent", { student_id: "ST002", status: "past" });
  assert.ok(st002Past.sessions.some((s) => s.session_id === "S006"));
  assert.equal(st002Past.sessions.find((s) => s.session_id === "S006").summary, "Worked on talk structure.");

  // S007 is stored as 2026-12-21T06:00Z = 11:30 IST, which is still after now (10:00 IST).
  const st007Up = await ok("list_sessions", "P008", "parent", { student_id: "ST007", status: "upcoming" });
  const s007 = st007Up.sessions.find((s) => s.session_id === "S007");
  assert.equal(s007.start, "2026-12-21T11:30:00+05:30");
  const st007Past = await ok("list_sessions", "P008", "parent", { student_id: "ST007", status: "past" });
  assert.ok(!st007Past.sessions.some((s) => s.session_id === "S007"));
});

test("sessions: timestamps are normalised to IST and sorted earliest first", async () => {
  const { sessions } = await ok("list_sessions", "P010", "parent", { student_id: "ST010" });
  assert.equal(sessions.find((s) => s.session_id === "S008").start, "2026-12-20T18:00:00+05:30");
  const times = sessions.map((s) => Date.parse(s.start));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test("sessions: a cancelled future session is in neither upcoming nor past", async () => {
  const up = await ok("list_sessions", "P005", "parent", { student_id: "ST004", status: "upcoming" });
  assert.deepEqual(up.sessions.map((s) => s.session_id), ["S028"]);
  const past = await ok("list_sessions", "P005", "parent", { student_id: "ST004", status: "past" });
  assert.ok(!past.sessions.some((s) => s.session_id === "S009"));
  const all = await ok("list_sessions", "P005", "parent", { student_id: "ST004" });
  assert.equal(all.sessions.find((s) => s.session_id === "S009").status, "cancelled");
});

test("sessions: an invalid status is refused", async () => {
  await fails("list_sessions", "P002", "parent", { student_id: "ST002", status: "cancelled" }, "invalid_request");
  await fails("list_sessions", "P002", "parent", {}, "invalid_request");
});

test("progress: mixed date formats and lowercase student ids are cleaned", async () => {
  const { entries } = await ok("get_progress", "P002", "parent", { student_id: "ST002" });
  assert.deepEqual(entries.map((e) => e.log_id), ["L008", "L007", "L005", "L006", "L057"]);
  assert.equal(entries.find((e) => e.log_id === "L006").date, "2026-12-17");

  // L010 is stored with student_id "st003" and must still belong to ST003.
  const st003 = await ok("get_progress", "P003", "parent", { student_id: "ST003" });
  const l010 = st003.entries.find((e) => e.log_id === "L010");
  assert.equal(l010.student_id, "ST003");
  assert.equal(l010.date, "2026-11-02");
});

test("progress: from and to are inclusive; bad ranges are refused", async () => {
  const exact = await ok("get_progress", "P003", "parent", { student_id: "ST003", from: "2026-11-06", to: "2026-11-07" });
  assert.deepEqual(exact.entries.map((e) => e.log_id), ["L009", "L011"]);
  const none = await ok("get_progress", "P003", "parent", { student_id: "ST003", from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(none.entries, []);
  await fails("get_progress", "P003", "parent", { student_id: "ST003", from: "2026-12-01", to: "2026-11-01" }, "invalid_request");
  await fails("get_progress", "P003", "parent", { student_id: "ST003", from: "17/11/2026" }, "invalid_request");
  await fails("get_progress", "P003", "parent", { student_id: "ST003", to: "2026-02-30" }, "invalid_request");
});

test("faqs: duplicate questions return only the newest answer", async () => {
  const resched = await ok("search_faqs", "P001", "parent", { query: "How do I reschedule a session?" });
  const ids = resched.results.map((r) => r.faq_id);
  assert.equal(ids[0], "F017"); // 12 hours' notice, 3 a month (updated 2026-09-01)
  assert.ok(!ids.includes("F002")); // old answer (updated 2025-08-10)
  assert.ok(resched.results[0].answer.includes("12 hours"));
  assert.ok(resched.results[0].answer.includes("3 sessions"));

  const refund = await ok("search_faqs", "ST001", "teen", { query: "What is the refund policy?" });
  const refundIds = refund.results.map((r) => r.faq_id);
  assert.equal(refundIds[0], "F018"); // pro-rata within 14 days (updated 2026-07-15)
  assert.ok(!refundIds.includes("F003"));
});

test("faqs: no matching entry returns an empty list; empty query is refused", async () => {
  const none = await ok("search_faqs", "ST001", "teen", { query: "quantum bicycle" });
  assert.deepEqual(none.results, []);
  await fails("search_faqs", "ST001", "teen", { query: "   " }, "invalid_request");
  await fails("search_faqs", "ST001", "teen", {}, "invalid_request");
});

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

test("reschedule: refuses past, completed and cancelled sessions", async () => {
  const newTime = "2026-12-28T17:30:00+05:30";
  await fails("reschedule_session", "P002", "parent", { session_id: "S006", new_datetime: newTime }, "invalid_request"); // past, stale scheduled
  // S007 is 11:30 IST today, still in the future, so the sample-style move is allowed (checked below).
  await fails("reschedule_session", "P007", "parent", { session_id: "S007", new_datetime: newTime }, "forbidden"); // P007 is Tara's parent, not Rohan's
  await fails("reschedule_session", "P005", "parent", { session_id: "S009", new_datetime: newTime }, "invalid_request"); // cancelled
  await fails("reschedule_session", "P002", "parent", { session_id: "S017", new_datetime: newTime }, "invalid_request"); // completed
  assert.equal(readLog().length, 0);
});

test("reschedule: enforces 12 hours' notice", async () => {
  await fails("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "2026-12-21T21:59:59+05:30" }, "invalid_request");
  // Exactly 12 hours after now (10:00 IST) is allowed.
  const data = await ok("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "2026-12-21T22:00:00+05:30" });
  assert.equal(data.session.start, "2026-12-21T22:00:00+05:30");
});

test("reschedule: refuses times in the past and unreadable times", async () => {
  await fails("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "2026-12-20T17:30:00+05:30" }, "invalid_request");
  await fails("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "next tuesday" }, "invalid_request");
  await fails("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "2026-02-30T17:30:00+05:30" }, "invalid_request");
  await fails("reschedule_session", "P014", "parent", { session_id: "S005" }, "invalid_request");
  await fails("reschedule_session", "P014", "parent", { new_datetime: "2026-12-28T17:30:00+05:30" }, "invalid_request");
});

test("reschedule: refuses the winter break (30 Dec to 3 Jan) from FAQ F016", async () => {
  for (const bad of ["2026-12-30T10:00:00+05:30", "2027-01-01T17:30:00+05:30", "2027-01-03T23:00:00+05:30"]) {
    await fails("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: bad }, "invalid_request");
  }
  const data = await ok("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "2027-01-04T10:00:00+05:30" });
  assert.equal(data.session.start, "2027-01-04T10:00:00+05:30");
});

test("reschedule: UTC input is converted to IST; naive input is read as IST", async () => {
  const utc = await ok("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "2026-12-28T12:00:00Z" });
  assert.equal(utc.session.start, "2026-12-28T17:30:00+05:30");
  const naive = await ok("reschedule_session", "P014", "parent", { session_id: "S067", new_datetime: "2026-12-27T11:00:00" });
  assert.equal(naive.session.start, "2026-12-27T11:00:00+05:30");
});

test("reschedule: unknown session is not_found; another family's session is forbidden", async () => {
  await fails("reschedule_session", "P014", "parent", { session_id: "S999", new_datetime: "2026-12-28T17:30:00+05:30" }, "not_found");
  await fails("reschedule_session", "P013", "parent", { session_id: "S005", new_datetime: "2026-12-28T17:30:00+05:30" }, "forbidden");
  await fails("reschedule_session", "C01", "coach", { session_id: "S005", new_datetime: "2026-12-28T17:30:00+05:30" }, "forbidden");
  assert.equal(readLog().length, 0);
});

test("reschedule: limit of 3 per student per month; other students are unaffected", async () => {
  for (const time of ["2026-12-27T11:00:00+05:30", "2026-12-27T12:00:00+05:30", "2026-12-27T13:00:00+05:30"]) {
    await ok("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: time });
  }
  await fails("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "2026-12-27T14:00:00+05:30" }, "invalid_request");
  await fails("reschedule_session", "ST014", "teen", { session_id: "S067", new_datetime: "2026-12-27T14:00:00+05:30" }, "invalid_request");
  // P010's child ST010 is a different student and still has all 3.
  await ok("reschedule_session", "P010", "parent", { session_id: "S052", new_datetime: "2026-12-27T14:00:00+05:30" });
  assert.equal(readLog().length, 4);
});

test("reschedule: a session later today can still be moved with 12 hours' notice", async () => {
  const data = await ok("reschedule_session", "P008", "parent", { session_id: "S007", new_datetime: "2026-12-21T22:30:00+05:30" });
  assert.equal(data.session.start, "2026-12-21T22:30:00+05:30");
});

test("reschedule: a teen and a coach can reschedule for their own student", async () => {
  const byTeen = await ok("reschedule_session", "ST014", "teen", { session_id: "S005", new_datetime: "2026-12-28T17:30:00+05:30" });
  assert.equal(byTeen.session.start, "2026-12-28T17:30:00+05:30");
  const byCoach = await ok("reschedule_session", "C02", "coach", { session_id: "S067", new_datetime: "2026-12-27T17:30:00+05:30" });
  assert.equal(byCoach.session.start, "2026-12-27T17:30:00+05:30");
  assert.deepEqual(readLog().map((e) => e.role), ["teen", "coach"]);
});

test("escalate_to_coach: validates arguments, uses the student's coach, increments ids", async () => {
  await fails("escalate_to_coach", "P001", "parent", { student_id: "ST001", reason: " ", summary: "x" }, "invalid_request");
  await fails("escalate_to_coach", "P001", "parent", { student_id: "ST001", reason: "x", summary: "" }, "invalid_request");
  await fails("escalate_to_coach", "P001", "parent", { student_id: "ST001", reason: "x" }, "invalid_request");
  await fails("escalate_to_coach", "P001", "parent", { student_id: "ST003", reason: "x", summary: "y" }, "forbidden");

  const first = await ok("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "mentor_change", summary: "Timing clash." });
  assert.deepEqual(first.task, { task_id: "T-0001", student_id: "ST009", coach_id: "C02", reason: "mentor_change" });
  const second = await ok("escalate_to_coach", "C03", "coach", { student_id: "ST010", reason: "wellbeing", summary: "Check in with the family." });
  assert.deepEqual(second.task, { task_id: "T-0002", student_id: "ST010", coach_id: "C03", reason: "wellbeing" });
  const log = readLog();
  assert.equal(log.length, 2);
  assert.equal(log[0].args.summary, "Timing clash.");
});

test("log_feedback: validates text, refuses other families, increments ids", async () => {
  await fails("log_feedback", "ST010", "teen", { student_id: "ST010", text: "  " }, "invalid_request");
  await fails("log_feedback", "P010", "parent", { student_id: "ST010" }, "invalid_request");
  await fails("log_feedback", "P010", "parent", { student_id: "ST011", text: "hello" }, "forbidden");
  const one = await ok("log_feedback", "ST010", "teen", { student_id: "ST010", text: "Workshop was too fast." });
  const two = await ok("log_feedback", "P010", "parent", { student_id: "ST010", text: "Thank you." });
  assert.deepEqual(one.feedback, { feedback_id: "FB-0001", student_id: "ST010" });
  assert.deepEqual(two.feedback, { feedback_id: "FB-0002", student_id: "ST010" });
  assert.equal(readLog().length, 2);
});

/* ------------------------------------------------------------------ */
/* Plumbing: reset, GET /tools, bad requests                           */
/* ------------------------------------------------------------------ */

test("reset: restores sessions, clears the log and restarts ids", async () => {
  await ok("reschedule_session", "P014", "parent", { session_id: "S005", new_datetime: "2026-12-28T17:30:00+05:30" });
  await ok("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "mentor_change", summary: "Timing clash." });
  await fetch(`${baseUrl}/reset`, { method: "POST" });
  assert.equal(readLog().length, 0);
  const { sessions } = await ok("list_sessions", "P014", "parent", { student_id: "ST014", status: "upcoming" });
  assert.equal(sessions.find((s) => s.session_id === "S005").start, "2026-12-29T16:30:00+05:30");
  const task = await ok("escalate_to_coach", "P009", "parent", { student_id: "ST009", reason: "mentor_change", summary: "Again." });
  assert.equal(task.task.task_id, "T-0001");
  const fb = await ok("log_feedback", "ST010", "teen", { student_id: "ST010", text: "Again." });
  assert.equal(fb.feedback.feedback_id, "FB-0001");
});

test("GET /tools lists all eight tools with description and JSON schema", async () => {
  const res = await fetch(`${baseUrl}/tools`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.tools.length, 8);
  const names = body.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "escalate_to_coach", "get_progress", "get_roadmap", "list_sessions",
    "list_students", "log_feedback", "reschedule_session", "search_faqs",
  ]);
  for (const tool of body.tools) {
    assert.ok(tool.description.length > 80, tool.name);
    assert.equal(tool.input_schema.type, "object");
    assert.equal(typeof tool.input_schema.properties, "object");
  }
});

test("bad requests: unknown tool, bad JSON, missing identity, bad args", async () => {
  const unknown = await fetch(`${baseUrl}/tools/delete_everything`, { method: "POST", body: "{}" });
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, "not_found");

  const badJson = await fetch(`${baseUrl}/tools/list_students`, { method: "POST", body: "{not json" });
  assert.equal((await badJson.json()).error.code, "invalid_request");

  const noIdentity = await fetch(`${baseUrl}/tools/list_students`, { method: "POST", body: "{}" });
  assert.equal((await noIdentity.json()).error.code, "forbidden");

  const badArgs = await call("list_students", "P001", "parent", []);
  assert.equal(badArgs.body.error.code, "invalid_request");
});
