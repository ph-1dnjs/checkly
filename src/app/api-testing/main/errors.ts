/** A temporary lock callers can branch on without matching the user-facing message. */
export class ApiBusyError extends Error {
  constructor(readonly code: "RUN_BUSY" | "PROJECT_BUSY", message: string) {
    super(message);
    this.name = "ApiBusyError";
  }
}
