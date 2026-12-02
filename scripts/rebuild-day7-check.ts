// Check for the 7-Day Rebuild Day 7 fixes: the one-page plan shows, and
// coming back to Day 7 keeps the stages already answered.
// No AI calls, no database: it runs the same helpers the page and server use.
//
// Run in the Replit Shell:
//   npx tsx scripts/rebuild-day7-check.ts
// Exits with code 1 if any check fails.

import { DAY7_STAGES, REBUILD_INSTANCES } from "../client/src/content/rebuildContent.ts";
import {
  restoreDay7Progress,
  mergeRebuildMemory,
  buildDay7Plan,
  day7PlanToText,
} from "../shared/rebuildDay7.ts";

let failures = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "✓" : "✗"} ${msg}`);
};
const section = (title: string) => console.log(`\n${title}`);

// A buyer who finished Days 1–5 and answered Day 7 stages 0–2 before leaving.
const PRIOR = {
  goalStatement: "Open a weekend bakery stall",
  whyStatement: "I want my kids to see me build something",
  nonNegotiableMinimum: "Bake one loaf every Saturday",
  reframedTruth: "One bad batch doesn't erase the good ones",
  chosenAdjustment: "Check the oven temperature first",
  committed24hrStep: "Email the market manager",
};
const STAGES_0_TO_2 = {
  goalConfirmedOrUpdated: "Still the stall, but starting with pre-orders",
  finalWhy: "Sharper now: I want to prove to myself I finish things",
  ongoingSmallStep: "One loaf every Saturday, no matter what",
};
const SAVED_MIDWAY = {
  memoryData: { ...STAGES_0_TO_2 },
  day7Stages: { "0": true, "1": true, "2": true }, // JSON keys come back as strings
};

section("1. Coming back to Day 7 restores what was already answered");
{
  const r = restoreDay7Progress(DAY7_STAGES, SAVED_MIDWAY);
  check(r.nextStageIndex === 3, `resumes at stage 3 (got ${r.nextStageIndex})`);
  check(r.day7Memory.goalConfirmedOrUpdated === STAGES_0_TO_2.goalConfirmedOrUpdated, "stage 0 answer restored");
  check(r.day7Memory.finalWhy === STAGES_0_TO_2.finalWhy, "stage 1 answer restored");
  check(r.day7Memory.ongoingSmallStep === STAGES_0_TO_2.ongoingSmallStep, "stage 2 answer restored");
  check(r.stagesCompleted[0] && r.stagesCompleted[1] && r.stagesCompleted[2] && !r.stagesCompleted[3], "stages 0–2 marked done, 3 not");

  const empty = restoreDay7Progress(DAY7_STAGES, { memoryData: {}, day7Stages: {} });
  check(empty.nextStageIndex === 0 && Object.keys(empty.day7Memory).length === 0, "a fresh Day 7 starts at stage 0");
  const missing = restoreDay7Progress(DAY7_STAGES, undefined);
  check(missing.nextStageIndex === 0, "no saved row at all starts at stage 0 without crashing");
}

section("2. Answering the next stage after coming back keeps earlier stages");
{
  // What the page now sends after stage 3: restored answers + the new one.
  const r = restoreDay7Progress(DAY7_STAGES, SAVED_MIDWAY);
  const sent = { ...r.day7Memory, mindsetPlan: "When I miss a day, I write one line about why and start again" };
  const stored = mergeRebuildMemory(7, SAVED_MIDWAY.memoryData, sent);
  check(Object.keys(STAGES_0_TO_2).every((k) => stored[k] === (STAGES_0_TO_2 as any)[k]), "stages 0–2 still saved");
  check(!!stored.mindsetPlan, "stage 3 saved");

  // Old behavior: the page sent only the new stage. The server now keeps the rest anyway.
  const oldClientSave = mergeRebuildMemory(7, SAVED_MIDWAY.memoryData, { mindsetPlan: "x" });
  check(Object.keys(STAGES_0_TO_2).every((k) => oldClientSave[k] === (STAGES_0_TO_2 as any)[k]), "server keeps earlier stages even if a save only carries one");

  // The wipe Donald's walkthrough described: revisiting a finished Day 7 and pressing finish sent {}.
  const emptySave = mergeRebuildMemory(7, SAVED_MIDWAY.memoryData, {});
  check(Object.keys(STAGES_0_TO_2).every((k) => emptySave[k] === (STAGES_0_TO_2 as any)[k]), "an empty save never wipes Day 7 answers");
  const nullSave = mergeRebuildMemory(7, SAVED_MIDWAY.memoryData, undefined);
  check(nullSave.finalWhy === STAGES_0_TO_2.finalWhy, "a save with no answers keeps what's there");

  // Days 1–6 keep their old replace behavior (they save all answers at once).
  const day2 = mergeRebuildMemory(2, { nonNegotiableMinimum: "old" }, { nonNegotiableMinimum: "new" });
  check(day2.nonNegotiableMinimum === "new" && Object.keys(day2).length === 1, "Days 1–6 unchanged: a save replaces");
}

section("3. The one-page plan shows every stage in the buyer's words");
{
  const allSix = {
    ...STAGES_0_TO_2,
    mindsetPlan: "When I miss a day, I write one line about why and start again",
    feedbackLoop: "Sunday night: count loaves sold, note one thing to change",
    nextCourageousAction: "Post the pre-order form in the neighborhood group",
  };
  const plan = buildDay7Plan(DAY7_STAGES, allSix, PRIOR);
  check(plan.length === 6, `6 plan lines (got ${plan.length})`);
  check(plan.map((p) => p.stageNumber).join(",") === "0,1,2,3,4,5", "in stage order");
  check(plan.every((p, i) => p.label === DAY7_STAGES[i].heartbeat), "each line is labeled with its stage's Heartbeat");
  check(plan[1].earlier === PRIOR.whyStatement, "the why line shows the Day 1 why beside it");
  check(plan[0].earlier === PRIOR.goalStatement, "the goal line shows the Day 1 goal beside it");
  check(plan[5].answer === allSix.nextCourageousAction, "last line is the next courageous action");

  const text = day7PlanToText(plan);
  check(Object.values(allSix).every((a) => text.includes(a)), "copied text holds every answer");

  const partial = buildDay7Plan(DAY7_STAGES, { ...STAGES_0_TO_2, mindsetPlan: "   " }, PRIOR);
  check(partial.length === 3, "blank answers are left off the plan");
  check(buildDay7Plan(DAY7_STAGES, {}, PRIOR).length === 0, "no answers gives an empty plan (screen says so)");
}

section("4. Day 7 content wiring");
{
  const day7 = REBUILD_INSTANCES.find((i) => i.instanceNumber === 7)!;
  check(DAY7_STAGES.every((s) => day7.memoryFields.includes(s.memoryField)), "every stage saves into a Day 7 memory field");
  check(new Set(DAY7_STAGES.map((s) => s.memoryField)).size === DAY7_STAGES.length, "no two stages share a memory field");
}

console.log(failures === 0 ? "\nAll Day 7 checks passed." : `\n${failures} check(s) failed.`);
if (failures > 0) process.exit(1);
