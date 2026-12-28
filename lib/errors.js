// The only error type a tool handler may throw. The HTTP layer turns it into
// { ok: false, error: { code, message } }.
export const ERROR_CODES = ["forbidden", "not_found", "invalid_request", "needs_clarification"];

export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

export const forbidden = (message) => new ToolError("forbidden", message);
export const notFound = (message) => new ToolError("not_found", message);
export const invalid = (message) => new ToolError("invalid_request", message);
