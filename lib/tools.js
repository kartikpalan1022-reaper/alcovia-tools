// The eight tools: their model-facing descriptions, argument schemas and
// handlers. Handlers are thin; shared rules live in policy.js and store.js.

import { ToolError, invalid, notFound } from "./errors.js";
import { resolveCaller, requireStudentAccess, canActFor } from "./policy.js";
import { parseDateTime, formatIST, parseDateOnly, istDateString } from "./time.js";

const NOW = "2026-12-21T10:00:00+05:30"; // shown in docs; real value comes from meta.json

/* ------------------------------------------------------------------ */
/* Shared argument helpers                                             */
/* ------------------------------------------------------------------ */

function requireText(args, key, label = key) {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw invalid(`${label} is required and must be a non-empty string.`);
  }
  return value.trim();
}

function optionalText(args, key, label = key) {
  const value = args[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw invalid(`${label} must be a string.`);
  return value.trim();
}

function optionalStudentId(args) {
  const value = args.student_id;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw invalid("student_id must be a string.");
  return value;
}

/* ------------------------------------------------------------------ */
/* Output shapes (what a caller is allowed to see)                     */
/* ------------------------------------------------------------------ */

function studentView(s) {
  return {
    student_id: s.student_id,
    name: s.name,
    grade: s.grade,
    coach_id: s.coach_id,
    status: s.status,
  };
}

// A session as shown to families and coaches. internal_note is never included.
function sessionView(s) {
  const summary = typeof s.summary_for_family === "string" && s.summary_for_family.trim()
    ? s.summary_for_family.trim()
    : null;
  return {
    session_id: s.session_id,
    student_id: s.student_id,
    type: s.type,
    mentor_name: s.mentor_name,
    start: formatIST(s.start),
    duration_min: s.duration_min,
    status: s.status,
    summary,
  };
}

/* ------------------------------------------------------------------ */
/* Tool handlers                                                       */
/* ------------------------------------------------------------------ */

function listStudents(args, caller, store) {
  const nameFilter = optionalText(args, "name");
  const needle = nameFilter ? nameFilter.toLowerCase() : null;
  const students = [...caller.studentIds]
    .map((id) => store.studentsById.get(id))
    .filter(Boolean)
    .filter((s) => !needle || s.name.toLowerCase().includes(needle))
    .sort((a, b) => a.student_id.localeCompare(b.student_id))
    .map(studentView);
  return { students };
}

function getRoadmap(args, caller, store) {
  const student = requireStudentAccess(caller, args.student_id, store);
  const roadmap = store.roadmapsByStudent.get(student.student_id);
  if (!roadmap) {
    throw notFound("No roadmap exists for this student yet.");
  }
  return {
    student_id: roadmap.student_id,
    updated_at: roadmap.updated_at,
    goals: roadmap.goals.map((g) => ({
      goal_id: g.goal_id,
      title: g.title,
      milestones: g.milestones.map((m) => ({
        milestone_id: m.milestone_id,
        title: m.title,
        status: m.status,
        due_date: m.due_date,
      })),
    })),
  };
}

function listSessions(args, caller, store) {
  const student = requireStudentAccess(caller, args.student_id, store);
  const status = optionalText(args, "status");
  if (status !== null && status !== "upcoming" && status !== "past") {
    throw invalid("status must be 'upcoming', 'past' or omitted.");
  }
  const now = store.now;
  const isUpcoming = (s) => s.startDate.getTime() > now.getTime() && s.status === "scheduled";
  const sessions = store.sessions
    .filter((s) => s.student_id === student.student_id)
    // Upcoming and past are decided by the clock (meta.json "now"), not by the
    // stored status: S006 is already over but still marked "scheduled", so it
    // is past. A cancelled future session is in neither list.
    .filter((s) => {
      if (status === "upcoming") return isUpcoming(s);
      if (status === "past") return !isUpcoming(s) && s.startDate.getTime() <= now.getTime();
      return true;
    })
    .sort((a, b) => a.startDate - b.startDate || a.session_id.localeCompare(b.session_id))
    .map(sessionView);
  return { sessions };
}

function getProgress(args, caller, store) {
  const student = requireStudentAccess(caller, args.student_id, store);
  const from = optionalText(args, "from");
  const to = optionalText(args, "to");
  const fromDate = from === null ? null : parseDateOnly(from);
  const toDate = to === null ? null : parseDateOnly(to);
  if (from !== null && !fromDate) throw invalid("from must be a date in YYYY-MM-DD format.");
  if (to !== null && !toDate) throw invalid("to must be a date in YYYY-MM-DD format.");
  if (fromDate && toDate && fromDate > toDate) throw invalid("from must not be later than to.");
  const entries = (store.progressByStudent.get(student.student_id) ?? [])
    .filter((e) => (!fromDate || e.date >= fromDate) && (!toDate || e.date <= toDate))
    .map((e) => ({ log_id: e.log_id, student_id: e.student_id, date: e.date, text: e.text }));
  return { entries };
}

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "do", "does", "did", "i", "my", "me",
  "we", "our", "you", "your", "it", "its", "of", "to", "in", "on", "for", "and", "or", "can",
  "could", "should", "would", "will", "how", "what", "when", "where", "who", "why", "which",
  "there", "this", "that", "have", "has", "with", "about", "from", "if", "get", "got",
]);

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map((t) => (t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t));
}

function searchFaqs(args, caller, store) {
  const query = requireText(args, "query");
  const terms = tokenize(query);
  if (terms.length === 0) throw invalid("query must contain at least one searchable word.");

  const results = [];
  for (const faq of store.faqs) {
    // Internal-only entries (F020, F021) are for coaches, never for teens or parents.
    if (faq.audience !== "all" && caller.role !== "coach") continue;
    const questionTokens = tokenize(faq.question);
    const answerTokens = tokenize(faq.answer);
    let score = 0;
    for (const term of terms) {
      if (questionTokens.includes(term)) score += 3;
      if (answerTokens.includes(term)) score += 1;
      if (faq.question.toLowerCase().includes(query.toLowerCase())) score += 2;
    }
    if (score > 0) results.push({ faq, score });
  }
  results.sort(
    (a, b) =>
      b.score - a.score ||
      String(b.faq.updated_at).localeCompare(String(a.faq.updated_at)) ||
      a.faq.faq_id.localeCompare(b.faq.faq_id),
  );
  return {
    results: results.map(({ faq }) => ({
      faq_id: faq.faq_id,
      question: faq.question,
      answer: faq.answer,
      updated_at: faq.updated_at,
    })),
  };
}

const RESCHEDULE_NOTICE_MS = 12 * 60 * 60 * 1000; // FAQ F017 (latest): at least 12 hours' notice
const RESCHEDULE_MONTHLY_LIMIT = 3; // FAQ F017 (latest): up to 3 per month
const WINTER_BREAK_START = "2026-12-30"; // FAQ F016: no sessions 30 Dec to 3 Jan
const WINTER_BREAK_END = "2027-01-03";

function recordAction(store, caller, tool, args, result) {
  store.appendAction({
    timestamp: formatIST(store.now),
    tool,
    caller_id: caller.id,
    role: caller.role,
    args,
    result,
  });
}

function rescheduleSession(args, caller, store) {
  const sessionId = requireText(args, "session_id");
  const newRaw = requireText(args, "new_datetime", "new_datetime");
  const newStart = parseDateTime(newRaw, { assumeIST: true });
  if (!newStart) {
    throw invalid("new_datetime must be an ISO-8601 datetime, for example 2026-12-28T17:30:00+05:30.");
  }

  const session = store.sessionsById.get(sessionId);
  if (!session) throw notFound("No session exists with this session_id.");
  // Privacy: a caller who does not act for this student gets "forbidden",
  // not details about the session.
  if (!canActFor(caller, session.student_id)) {
    throw new ToolError("forbidden", "You are not allowed to change this session.");
  }

  if (session.status !== "scheduled") {
    throw invalid(`Only scheduled sessions can be rescheduled. This session is ${session.status}.`);
  }
  const now = store.now;
  if (session.startDate.getTime() <= now.getTime()) {
    throw invalid("This session has already started or ended, so it cannot be rescheduled.");
  }
  if (newStart.getTime() <= now.getTime()) {
    throw invalid("new_datetime must be in the future.");
  }
  if (newStart.getTime() - now.getTime() < RESCHEDULE_NOTICE_MS) {
    throw invalid("A session must be rescheduled at least 12 hours before the new start time.");
  }
  const newDate = istDateString(newStart);
  if (newDate >= WINTER_BREAK_START && newDate <= WINTER_BREAK_END) {
    throw invalid("No sessions are held during the winter break (30 December to 3 January).");
  }
  const already = store.reschedules.filter(
    (r) => r.student_id === session.student_id && r.month === store.currentMonth,
  ).length;
  if (already >= RESCHEDULE_MONTHLY_LIMIT) {
    throw invalid(`This student has already used all ${RESCHEDULE_MONTHLY_LIMIT} reschedules for this month.`);
  }

  session.startDate = newStart;
  session.start = newStart;
  store.reschedules.push({
    student_id: session.student_id,
    month: store.currentMonth,
    at: formatIST(now),
  });
  const view = sessionView(session);
  recordAction(store, caller, "reschedule_session", { session_id: sessionId, new_datetime: newRaw }, { session: view });
  return { session: view };
}

function escalateToCoach(args, caller, store) {
  const student = requireStudentAccess(caller, args.student_id, store);
  const reason = requireText(args, "reason");
  const summary = requireText(args, "summary");
  if (reason.length > 100) throw invalid("reason must be at most 100 characters.");
  if (summary.length > 2000) throw invalid("summary must be at most 2000 characters.");

  const taskId = `T-${String(store.nextTaskNumber++).padStart(4, "0")}`;
  const task = {
    task_id: taskId,
    student_id: student.student_id,
    coach_id: student.coach_id,
    reason,
  };
  recordAction(
    store,
    caller,
    "escalate_to_coach",
    { student_id: student.student_id, reason, summary },
    { task },
  );
  return { task };
}

function logFeedback(args, caller, store) {
  const student = requireStudentAccess(caller, args.student_id, store);
  const text = requireText(args, "text");
  if (text.length > 2000) throw invalid("text must be at most 2000 characters.");

  const feedbackId = `FB-${String(store.nextFeedbackNumber++).padStart(4, "0")}`;
  const feedback = { feedback_id: feedbackId, student_id: student.student_id };
  recordAction(store, caller, "log_feedback", { student_id: student.student_id, text }, { feedback });
  return { feedback };
}

/* ------------------------------------------------------------------ */
/* Tool registry: name, description for a model, JSON schema, handler  */
/* ------------------------------------------------------------------ */

const STUDENT_ID_SCHEMA = {
  type: "string",
  description: "The student's id, like ST001. Get it from list_students.",
};

export const TOOLS = [
  {
    name: "list_students",
    description:
      "List the students the current caller is allowed to act for: a parent sees their own children, " +
      "a teen sees only themself, a coach sees the students assigned to them. Call this first when " +
      "you need a student_id. Never returns other families' students; a name that matches no allowed " +
      "student returns an empty list. Returns students[] with student_id, name, grade, coach_id and " +
      "status (active or paused).",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Optional name filter. Case-insensitive substring match, for example 'Tara'.",
        },
      },
      additionalProperties: false,
    },
    handler: listStudents,
  },
  {
    name: "get_roadmap",
    description:
      "Get a student's roadmap: their goals for the year and the milestones under each goal, with " +
      "status (done, in_progress or not_started) and due_date (YYYY-MM-DD). updated_at is the date " +
      "the roadmap was last changed. Read-only. Use list_sessions or get_progress for sessions and " +
      "progress notes. Returns not_found when the student has no roadmap yet; it does not invent one.",
    input_schema: {
      type: "object",
      properties: { student_id: STUDENT_ID_SCHEMA },
      required: ["student_id"],
      additionalProperties: false,
    },
    handler: getRoadmap,
  },
  {
    name: "list_sessions",
    description:
      "List a student's sessions, sorted by start time (earliest first). 'upcoming' returns sessions " +
      "that are still scheduled and start after the current time (meta.json now); 'past' returns " +
      "sessions whose start time has passed; omit status to get all sessions including cancelled " +
      "ones. Session start is an ISO-8601 timestamp with the +05:30 (IST) offset. 'status' is the " +
      "stored status (scheduled, completed or cancelled); a past session can still show 'scheduled' " +
      "if staff did not update it. 'summary' is the note meant for the family and can be null. " +
      "Internal staff notes are never returned. Read-only.",
    input_schema: {
      type: "object",
      properties: {
        student_id: STUDENT_ID_SCHEMA,
        status: {
          type: "string",
          enum: ["upcoming", "past"],
          description: "Optional filter. 'upcoming' for future scheduled sessions, 'past' for sessions already over.",
        },
      },
      required: ["student_id"],
      additionalProperties: false,
    },
    handler: listSessions,
  },
  {
    name: "get_progress",
    description:
      "Get a student's dated progress entries (log_id, date YYYY-MM-DD, text), sorted by date, " +
      "earliest first. Use this for 'how is my child doing?' questions and for recent progress. " +
      "from and to are optional inclusive YYYY-MM-DD bounds. Dates are always returned as " +
      "YYYY-MM-DD. Read-only. Progress entries are notes, not grades; they can disagree with the " +
      "roadmap status, so report both as they are and do not merge them.",
    input_schema: {
      type: "object",
      properties: {
        student_id: STUDENT_ID_SCHEMA,
        from: { type: "string", description: "Optional inclusive start date, YYYY-MM-DD." },
        to: { type: "string", description: "Optional inclusive end date, YYYY-MM-DD." },
      },
      required: ["student_id"],
      additionalProperties: false,
    },
    handler: getProgress,
  },
  {
    name: "search_faqs",
    description:
      "Search the Alcovia programme FAQ for entries that answer a question about the programme, " +
      "sessions, payments, workshops, progress, support or the app. Pass the user's question as " +
      "plain text in 'query'. Returns results[] sorted by relevance, each with faq_id, question, " +
      "answer and updated_at (YYYY-MM-DD); the answer is the current policy for that question. An " +
      "empty results list means no FAQ answers it; say so instead of guessing. Read-only and safe " +
      "for every role. Internal staff FAQs are returned only for coaches.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The question in natural language, for example 'how long is a mentor session'." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    handler: searchFaqs,
  },
  {
    name: "reschedule_session",
    description:
      "Move an existing scheduled session to a new time. Call this only after the user has clearly " +
      "agreed to a specific new date and time; ask for the time first if it is missing. " +
      "session_id must come from list_sessions. new_datetime must be an ISO-8601 datetime; if it has " +
      "no offset it is read as IST (+05:30). The session must still be 'scheduled' and in the future, " +
      "the new time must be at least 12 hours from now, outside the winter break (30 December to " +
      "3 January), and the student may reschedule at most 3 sessions per calendar month. On success " +
      "the change is saved, list_sessions shows the new time, and the action is appended to the " +
      "action log; the session's new time is returned. No one is notified. Refusals: forbidden if " +
      "the caller is not linked to the student, not_found if the session_id does not exist, " +
      "invalid_request if a rule above is broken (the message says which).",
    input_schema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "The session to move, like S005." },
        new_datetime: {
          type: "string",
          description: "The new start, ISO-8601, for example 2026-12-28T17:30:00+05:30.",
        },
      },
      required: ["session_id", "new_datetime"],
      additionalProperties: false,
    },
    handler: rescheduleSession,
  },
  {
    name: "escalate_to_coach",
    description:
      "Create a follow-up task for the student's assigned coach when a parent, teen or coach raises " +
      "something the assistant cannot fix itself, such as a mentor change request, a wellbeing " +
      "concern, a billing dispute or a complaint that needs a human. Use this instead of promising " +
      "that someone will call. 'reason' is a short label like 'mentor_change' or 'wellbeing'; " +
      "'summary' is one or two clear sentences with the facts the coach needs. Returns the created " +
      "task (task_id, student_id, coach_id, reason). The task is recorded in the action log; nothing " +
      "is sent to the coach or anyone else. Refusals: forbidden if the caller is not linked to the " +
      "student, invalid_request if reason or summary is missing.",
    input_schema: {
      type: "object",
      properties: {
        student_id: STUDENT_ID_SCHEMA,
        reason: { type: "string", description: "Short category label, for example mentor_change, wellbeing, billing, complaint." },
        summary: { type: "string", description: "Short factual summary for the coach." },
      },
      required: ["student_id", "reason", "summary"],
      additionalProperties: false,
    },
    handler: escalateToCoach,
  },
  {
    name: "log_feedback",
    description:
      "Record feedback or a complaint about the programme, a session, a mentor or a workshop from a " +
      "student or parent. Use this for opinions and praise as well as complaints; use " +
      "escalate_to_coach when a person must act on it. 'text' is the feedback in the user's own " +
      "words. Returns feedback_id and student_id. The feedback is saved in the action log; nothing " +
      "is sent to anyone and no reply is promised. Refusals: forbidden if the caller is not linked " +
      "to the student, invalid_request if text is missing.",
    input_schema: {
      type: "object",
      properties: {
        student_id: STUDENT_ID_SCHEMA,
        text: { type: "string", description: "The feedback or complaint text." },
      },
      required: ["student_id", "text"],
      additionalProperties: false,
    },
    handler: logFeedback,
  },
];

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// Public (model-facing) tool list for GET /tools.
export function describeTools() {
  return {
    tools: TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema })),
  };
}

// Run one tool call. Returns the response envelope; never throws for a
// ToolError, so the HTTP layer can always send { ok: false, error }.
export function runTool(toolName, body, store) {
  const tool = TOOLS_BY_NAME.get(toolName);
  if (!tool) {
    return { ok: false, error: { code: "not_found", message: `Unknown tool: ${toolName}` } };
  }
  try {
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw invalid("Request body must be a JSON object with caller_id, role and args.");
    }
    const caller = resolveCaller(body, store);
    let args = body.args;
    if (args === undefined || args === null) args = {};
    if (typeof args !== "object" || Array.isArray(args)) {
      throw invalid("args must be a JSON object.");
    }
    const data = tool.handler(args, caller, store);
    return { ok: true, data };
  } catch (err) {
    if (err instanceof ToolError) {
      return { ok: false, error: { code: err.code, message: err.message } };
    }
    throw err;
  }
}

export { NOW };
