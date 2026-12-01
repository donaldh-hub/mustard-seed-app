// 7-Day Rebuild, Day 7: pure helpers shared by the page, the server and the
// check script (scripts/rebuild-day7-check.ts). No React, no DB, no AI.

export interface Day7StageLike {
  stageNumber: number;
  heartbeat: string;
  memoryField: string;
  priorMemoryRef?: string;
}

export interface Day7Progress {
  day7Memory: Record<string, string>;
  stagesCompleted: Record<number, boolean>;
  nextStageIndex: number;
}

export interface Day7PlanItem {
  stageNumber: number;
  label: string;
  answer: string;
  earlier: string | null;
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

// Rebuilds Day 7 progress from what the server saved, so re-entering Day 7
// picks up where the buyer left off instead of starting from nothing.
export function restoreDay7Progress(
  stages: Day7StageLike[],
  saved: { memoryData?: unknown; day7Stages?: unknown } | null | undefined,
): Day7Progress {
  const memory = (saved?.memoryData ?? {}) as Record<string, unknown>;
  const rawStages = (saved?.day7Stages ?? {}) as Record<string, unknown>;

  const day7Memory: Record<string, string> = {};
  for (const s of stages) {
    if (nonEmpty(memory[s.memoryField])) day7Memory[s.memoryField] = memory[s.memoryField] as string;
  }

  // JSON round-trips turn numeric keys into strings ("0", "1", ...).
  const stagesCompleted: Record<number, boolean> = {};
  for (const s of stages) {
    if (rawStages[String(s.stageNumber)] === true) stagesCompleted[s.stageNumber] = true;
  }

  const next = stages.findIndex((s) => !stagesCompleted[s.stageNumber]);
  return { day7Memory, stagesCompleted, nextStageIndex: next >= 0 ? next : stages.length };
}

// What the server stores when an instance is saved. Day 7 is saved one stage
// at a time, so a save adds to what is already there instead of replacing it;
// an empty or missing save never wipes earlier answers.
export function mergeRebuildMemory(
  instanceNumber: number,
  existing: unknown,
  incoming: unknown,
): Record<string, any> {
  const prev = (existing ?? {}) as Record<string, any>;
  if (incoming == null) return prev;
  const next = incoming as Record<string, any>;
  if (instanceNumber === 7) return { ...prev, ...next };
  return next;
}

// The buyer's one-page plan: one line per Day 7 stage, in their own words,
// with the earlier-in-the-week answer the stage asked them to revisit.
export function buildDay7Plan(
  stages: Day7StageLike[],
  day7Memory: Record<string, unknown>,
  priorMemory: Record<string, unknown>,
): Day7PlanItem[] {
  const items: Day7PlanItem[] = [];
  for (const s of stages) {
    const answer = day7Memory[s.memoryField];
    if (!nonEmpty(answer)) continue;
    const earlier = s.priorMemoryRef ? priorMemory[s.priorMemoryRef] : undefined;
    items.push({
      stageNumber: s.stageNumber,
      label: s.heartbeat,
      answer: answer.trim(),
      earlier: nonEmpty(earlier) ? earlier.trim() : null,
    });
  }
  return items;
}

export function day7PlanToText(items: Day7PlanItem[]): string {
  const body = items.map((i) => `${i.label}\n${i.answer}`).join("\n\n");
  return `My 7-Day Rebuild plan\n\n${body}\n`;
}
