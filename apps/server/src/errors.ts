export class WorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export function invalidInput(message: string, details?: Record<string, unknown>): WorkspaceError {
  return new WorkspaceError("invalid_input", message, 400, details);
}

export function notFound(message: string): WorkspaceError {
  return new WorkspaceError("not_found", message, 404);
}

export function conflict(message: string, details?: Record<string, unknown>): WorkspaceError {
  return new WorkspaceError("version_conflict", message, 409, details);
}
