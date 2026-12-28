// Data loading, cleaning and mutable state. All mess fixes live here so that
// every tool sees the same, canonical view of the data.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDateTime, parseLooseDate, istDateString } from "./time.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DATA_DIR = path.join(ROOT, "data");
export const DEFAULT_LOG_PATH = path.join(ROOT, "actions_log.jsonl");

const cleanName = (name) => String(name ?? "").trim().replace(/\s+/g, " ");

function readJson(dir, file) {
  return JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
}

export class Store {
  constructor({ dataDir = DEFAULT_DATA_DIR, logPath = DEFAULT_LOG_PATH } = {}) {
    this.dataDir = dataDir;
    this.logPath = logPath;
    this.reset();
  }

  // Reload the original dataset and clear all state and the action log.
  reset() {
    const dir = this.dataDir;

    this.nowRaw = readJson(dir, "meta.json").now;
    this.now = parseDateTime(this.nowRaw);
    if (!this.now) throw new Error(`meta.json has an invalid 'now': ${this.nowRaw}`);
    this.currentMonth = istDateString(this.now).slice(0, 7);

    this.students = readJson(dir, "students.json").map((s) => ({
      ...s,
      student_id: String(s.student_id).trim().toUpperCase(),
      name: cleanName(s.name),
    }));
    this.studentsById = new Map(this.students.map((s) => [s.student_id, s]));

    this.parentsById = new Map(readJson(dir, "parents.json").map((p) => [p.parent_id, p]));
    this.coachesById = new Map(readJson(dir, "coaches.json").map((c) => [c.coach_id, c]));

    this.roadmapsByStudent = new Map();
    for (const r of readJson(dir, "roadmaps.json")) {
      this.roadmapsByStudent.set(String(r.student_id).trim().toUpperCase(), r);
    }

    // Sessions: drop duplicate session_ids (S057 is listed twice) and parse
    // start times, which arrive in both IST and UTC form.
    this.sessions = [];
    const seenSessions = new Set();
    for (const raw of readJson(dir, "sessions.json")) {
      const id = String(raw.session_id).trim();
      if (seenSessions.has(id)) continue;
      seenSessions.add(id);
      const start = parseDateTime(raw.start);
      if (!start) throw new Error(`Session ${id} has an unreadable start: ${raw.start}`);
      this.sessions.push({ ...raw, session_id: id, startDate: start, start: start });
    }
    this.sessionsById = new Map(this.sessions.map((s) => [s.session_id, s]));

    // Progress logs: canonical student_id ("st003" -> "ST003") and ISO dates
    // ("17/12/2026" -> "2026-12-17"). Entries sorted by date, then log_id.
    this.progressByStudent = new Map();
    for (const raw of readJson(dir, "progress_logs.json")) {
      const studentId = String(raw.student_id).trim().toUpperCase();
      const date = parseLooseDate(raw.date);
      if (!date) throw new Error(`Progress log ${raw.log_id} has an unreadable date: ${raw.date}`);
      const entry = { log_id: raw.log_id, student_id: studentId, date, text: raw.text };
      if (!this.progressByStudent.has(studentId)) this.progressByStudent.set(studentId, []);
      this.progressByStudent.get(studentId).push(entry);
    }
    for (const entries of this.progressByStudent.values()) {
      entries.sort((a, b) => a.date.localeCompare(b.date) || a.log_id.localeCompare(b.log_id));
    }

    // FAQs: the same question appears twice with different answers (F002/F017,
    // F003/F018). Keep only the most recently updated entry per question.
    const faqByQuestion = new Map();
    for (const faq of readJson(dir, "faqs.json")) {
      const key = cleanName(faq.question).toLowerCase();
      const prev = faqByQuestion.get(key);
      if (!prev || String(faq.updated_at) >= String(prev.updated_at)) {
        faqByQuestion.set(key, { ...faq, question: cleanName(faq.question) });
      }
    }
    this.faqs = [...faqByQuestion.values()];

    // Mutable state for actions.
    this.nextTaskNumber = 1;
    this.nextFeedbackNumber = 1;
    this.reschedules = []; // { student_id, month, at }

    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    fs.writeFileSync(this.logPath, "");
  }

  // Append one successful action to actions_log.jsonl.
  appendAction(entry) {
    fs.appendFileSync(this.logPath, JSON.stringify(entry) + "\n");
  }

  coachOf(student) {
    return this.coachesById.get(student.coach_id) ?? null;
  }
}
