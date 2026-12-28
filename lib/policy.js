// Identity and access rules. Every tool goes through these helpers; no tool
// checks privacy on its own.

import { ToolError, forbidden, invalid } from "./errors.js";

const ROLES = new Set(["teen", "parent", "coach"]);

// Turn the authenticated { caller_id, role } into a caller with the exact set
// of students it may act for. An unknown caller is refused, never trusted.
export function resolveCaller(body, store) {
  const { caller_id: callerId, role } = body;
  if (typeof callerId !== "string" || !callerId.trim() || typeof role !== "string") {
    throw forbidden("caller_id and role are required to identify the caller.");
  }
  if (!ROLES.has(role)) throw forbidden("Unknown role. Use teen, parent or coach.");

  let studentIds;
  if (role === "teen") {
    if (!store.studentsById.has(callerId)) throw forbidden("This caller is not a known student.");
    studentIds = [callerId];
  } else if (role === "parent") {
    const parent = store.parentsById.get(callerId);
    if (!parent) throw forbidden("This caller is not a known parent.");
    studentIds = parent.student_ids;
  } else {
    const coach = store.coachesById.get(callerId);
    if (!coach) throw forbidden("This caller is not a known coach.");
    studentIds = coach.student_ids;
  }

  // Keep only links that point at a student that exists.
  return { id: callerId, role, studentIds: new Set(studentIds.filter((id) => store.studentsById.has(id))) };
}

export function canActFor(caller, studentId) {
  return caller.studentIds.has(studentId);
}

// Validate the student_id argument and check access. A caller who is not
// linked to the student always gets "forbidden", even if the student does not
// exist, so the error does not reveal which student ids are real.
export function requireStudentAccess(caller, studentId, store) {
  if (typeof studentId !== "string" || !studentId.trim()) {
    throw invalid("student_id is required and must be a string.");
  }
  const id = studentId.trim().toUpperCase();
  if (!canActFor(caller, id)) {
    throw forbidden("You are not allowed to access this student's information.");
  }
  const student = store.studentsById.get(id);
  if (!student) throw forbidden("You are not allowed to access this student's information.");
  return student;
}

export { ToolError };
