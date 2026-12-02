// 7-Day Rebuild, Days 1-5: morning/afternoon session state. Pure helpers
// shared by the page and the server. No React, no DB, no AI.

export interface RebuildSessionState {
  morningDone?: boolean;
  afternoonDone?: boolean;
  // The one step Jai set at the end of the morning session.
  morningStep?: string;
  // Afternoon's check on that step.
  stepStatus?: "yes" | "partly" | "not_yet";
  // Only asked (and only saved) when stepStatus is "partly" or "not_yet".
  whatGotInTheWay?: string;
  // The one step Jai set at the end of the afternoon session — shown the
  // next morning in past framing ("Yesterday afternoon you planned: ...").
  afternoonStep?: string;
}

export function isDayFullyDone(state: RebuildSessionState | null | undefined): boolean {
  return !!state?.morningDone && !!state?.afternoonDone;
}

// What to show at the top of the next day's morning session, if anything.
export function carriedStepFromPreviousDay(
  previousDayState: RebuildSessionState | null | undefined
): string | null {
  const step = previousDayState?.afternoonStep;
  return step && step.trim() ? step.trim() : null;
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

// Merges a partial session-state update into what's already stored, same
// "never wipe what's already there" principle as Day 7's memory merge.
export function mergeSessionState(
  existing: unknown,
  incoming: Partial<RebuildSessionState> | null | undefined
): RebuildSessionState {
  const prev = (existing ?? {}) as RebuildSessionState;
  if (!incoming) return prev;
  return { ...prev, ...incoming };
}

export function needsWhatGotInTheWay(stepStatus: RebuildSessionState["stepStatus"]): boolean {
  return stepStatus === "partly" || stepStatus === "not_yet";
}

export { nonEmpty };
