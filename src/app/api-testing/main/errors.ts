// These classes never set `name`: Electron sends String(error) to the renderer, and the screens strip only "Error: ".

/** A temporary lock callers can branch on without matching the user-facing message. */
export class ApiBusyError extends Error {
  constructor(readonly code: "RUN_BUSY" | "PROJECT_BUSY", message: string) {
    super(message);
  }
}

/**
 * A request that keeps failing until the caller changes it, unlike a lock.
 * `issues` says what to change in Checkly's own words; never put raw exception text there.
 */
export class ApiRejectedError extends Error {
  constructor(readonly code: "INVALID_SCENARIO" | "SCENARIO_NOT_FOUND" | "VERSION_CONFLICT" | "VERSION_REQUIRED", message: string, readonly issues: string[] = []) {
    super(message);
  }
}
