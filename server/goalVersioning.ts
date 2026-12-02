import OpenAI from "openai";
import type { IStorage } from "./storage";
import type { GoalVersion } from "@shared/schema";

const openai = new OpenAI({
  apiKey: process.env.AI_INTEGRATIONS_OPENAI_API_KEY,
  baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL,
});

export type GoalVersionLabel = "initial" | "refined" | "drifted";

export interface ClassifyGoalChangeResult {
  label: GoalVersionLabel;
  note: string;
}

// Tells a genuine deepening of the same underlying goal ("refined") apart
// from swapping in a different goal entirely ("drifted"). Neither is ever
// shown to the user as a judgment — both are a normal part of the process,
// never shamed. Falls back to "refined" on any failure: the safer default
// is never to imply someone has abandoned their goal when the classifier
// itself just failed to respond.
export async function classifyGoalChange(
  previousStatement: string,
  newStatement: string
): Promise<ClassifyGoalChangeResult> {
  if (!previousStatement.trim()) {
    return { label: "initial", note: "No prior goal to compare against." };
  }

  const systemPrompt = `You classify how someone's stated goal changed, for an app that tracks personal goals over time.

Previous goal: "${previousStatement}"
New goal: "${newStatement}"

Decide:
- "refined": the new goal is a deepening, sharpening, or more honest/specific version of the SAME underlying thing they were working toward — not a different goal.
- "drifted": the new goal is a genuinely different goal, replacing the old one.

Neither label is positive or negative — both are a normal part of someone figuring out what they actually want. Never imply failure, inconsistency, or that they gave up.

Respond ONLY with valid JSON: { "label": "refined" | "drifted", "note": "one short sentence why" }`;

  try {
    const completion = await openai.chat.completions.create({
      model: "gpt-4o",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: "Classify this goal change." },
      ],
      temperature: 0.3,
      max_tokens: 120,
    });
    const raw = completion.choices[0]?.message?.content ?? "{}";
    const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
    const label: GoalVersionLabel = parsed.label === "drifted" ? "drifted" : "refined";
    return { label, note: typeof parsed.note === "string" ? parsed.note.slice(0, 300) : "" };
  } catch {
    return { label: "refined", note: "Classifier unavailable — defaulted to refined." };
  }
}

export interface SaveGoalVersionResult {
  version: GoalVersion;
  previous: GoalVersion | undefined;
  // false when the statement is identical to the current version — no new
  // row was created, the existing one is returned as-is.
  isNewStatement: boolean;
}

// The one place a goal statement is ever written. Never overwrites: a
// changed statement always becomes a new row, so the original (and every
// version in between) stays readable in getGoalVersions().
export async function saveGoalVersion(
  storage: IStorage,
  userId: string,
  statement: string,
  source: string
): Promise<SaveGoalVersionResult> {
  const trimmed = statement.trim();
  const current = await storage.getCurrentGoalVersion(userId);

  if (current && current.statement.trim() === trimmed) {
    return { version: current, previous: current, isNewStatement: false };
  }

  let label: GoalVersionLabel = "initial";
  let classifierNote: string | null = null;
  if (current) {
    const result = await classifyGoalChange(current.statement, trimmed);
    label = result.label;
    classifierNote = result.note;
  }

  const version = await storage.createGoalVersion({ userId, statement: trimmed, label, classifierNote, source });
  return { version, previous: current, isNewStatement: true };
}
