// Check for the 7-Day Rebuild Days 1-5 morning/afternoon session helpers:
// a day only counts as done once both sessions are done, the afternoon's
// step carries to the next morning, and saves never wipe what's already
// there. No AI calls, no database: it runs the same helpers the page and
// server use.
//
// Run in the Replit Shell:
//   npx tsx scripts/rebuild-session-check.ts
// Exits with code 1 if any check fails.

import {
  isDayFullyDone,
  carriedStepFromPreviousDay,
  mergeSessionState,
  needsWhatGotInTheWay,
} from "../shared/rebuildSession.ts";

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "✓" : "✗"} ${msg}`);
};
const section = (title: string) => console.log(`\n${title}`);

section("1. A day isn't done until both sessions are done");
{
  check(!isDayFullyDone(undefined), "no saved state at all — not done");
  check(!isDayFullyDone(null), "null saved state — not done");
  check(!isDayFullyDone({}), "empty state — not done");
  check(!isDayFullyDone({ morningDone: true }), "morning only — not done");
  check(!isDayFullyDone({ afternoonDone: true }), "afternoon only (shouldn't happen, but still not done) — not done");
  check(isDayFullyDone({ morningDone: true, afternoonDone: true }), "both sessions done — done");
}

section("2. The afternoon's step carries to the next morning");
{
  check(carriedStepFromPreviousDay(undefined) === null, "no previous day — nothing carried");
  check(carriedStepFromPreviousDay({}) === null, "previous day never set an afternoon step — nothing carried");
  check(carriedStepFromPreviousDay({ afternoonStep: "   " }) === null, "a blank afternoon step carries nothing");
  check(
    carriedStepFromPreviousDay({ morningDone: true, afternoonDone: true, afternoonStep: "Text the market manager" }) ===
      "Text the market manager",
    "a real afternoon step carries forward"
  );
  check(
    carriedStepFromPreviousDay({ afternoonStep: "  Walk 15 minutes  " }) === "Walk 15 minutes",
    "a carried step is trimmed"
  );
}

section("3. Saving one session's update never wipes the other's");
{
  const afterMorning = mergeSessionState(undefined, { morningDone: true, morningStep: "Open the market form" });
  check(afterMorning.morningDone === true && afterMorning.morningStep === "Open the market form", "morning's own save lands");
  check(!afterMorning.afternoonDone, "afternoon still unset after only the morning saves");

  const afterAfternoon = mergeSessionState(afterMorning, {
    afternoonDone: true,
    stepStatus: "partly",
    whatGotInTheWay: "Ran out of time",
    afternoonStep: "Email three neighbors",
  });
  check(afterAfternoon.morningDone === true && afterAfternoon.morningStep === "Open the market form", "morning's save survives the afternoon's save");
  check(afterAfternoon.afternoonDone === true, "afternoon's own save lands");
  check(afterAfternoon.stepStatus === "partly" && afterAfternoon.whatGotInTheWay === "Ran out of time", "afternoon's step-check fields land");
  check(isDayFullyDone(afterAfternoon), "the day is fully done once both sessions have saved");

  check(mergeSessionState(afterMorning, null).morningDone === true, "a null incoming update is a no-op");
  check(mergeSessionState(undefined, { morningDone: true }).morningDone === true, "merging onto nothing at all still works");
}

section("4. The 'what got in the way' follow-up only fires on Partly / Not yet");
{
  check(!needsWhatGotInTheWay(undefined), "no status yet — no follow-up");
  check(!needsWhatGotInTheWay("yes"), "confirmed yes — no follow-up");
  check(needsWhatGotInTheWay("partly"), "partly — follow-up needed");
  check(needsWhatGotInTheWay("not_yet"), "not yet — follow-up needed");
}

console.log(failures === 0 ? "\nAll Rebuild session checks passed." : `\n${failures} check(s) failed.`);
if (failures > 0) process.exit(1);
