import OpenAI from "openai";
import { enforceReflectionRules, enforceAckRules, addsEveningTask, isOverloaded, similarStep, keepStepSize, withPriceMethod, RESEARCH, withoutInventedFeelings, withoutInventedReasons, withoutStockLines, AVOIDING, MISS, answerNamesChoice, withoutRepeatOf, isEitherOr, triggerOnlyWords, mentionsAny, flaggedResponses } from "./journalGuards";
export { withStake, withoutEffort } from "./journalGuards";

const openai = new OpenAI({
  apiKey: process.env.AI_INTEGRATIONS_OPENAI_API_KEY,
  baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL,
});

export interface JournalSessionContext {
  userName: string;
  dayNumber: 1 | 2 | 3;
  dayTheme: "RESET" | "REFOCUS" | "REBUILD";
  session: "intention" | "morning" | "evening" | "grounding_statement";
  prompts: { prompt: string; response: string }[];
  previousEntries?: {
    dayNumber: number;
    session: string;
    keyTheme?: string | null;
    valueNamed?: string | null;
    releasePoint?: string | null;
    jaeReflection?: string | null;
    // Their own answers that session (reference only, for the growth arc),
    // the follow-up exchange, and an evening's step.
    answers?: string;
    followUp?: string | null;
    nextStep?: string | null;
  }[];
  // Evening only: this morning's follow-up question and their answer — often
  // where they set today's small step.
  todayMorningFollowUp?: { question: string; answer: string; jaiReply?: string | null } | null;
  // Grounding statement only: the last step Jai locked in.
  lockedStep?: string | null;
  // Only populated for evening sessions — that day's own morning prompts +
  // responses, needed to fill the follow-up bank's morning-side placeholders.
  todayMorningPrompts?: { prompt: string; response: string }[];
  // The user's weakest Heartbeat from their assessment (full locked name +
  // score out of 5), so Jai can connect what they write to it.
  weakestHeartbeat?: { name: string; score: number } | null;
  // What they wrote as their opening intention for the 3 days (their goal).
  intention?: string | null;
  // Morning only: the small step Jai suggested last night, if any.
  yesterdayStep?: string | null;
  // Set when this entry raised a safety check and they then said it's
  // nothing bigger: their reply to the check. The flagged sentence is read as
  // frustration, never built on (see scrubClarified).
  safetyClarified?: string | null;
}

export interface JournalJaeResponse {
  reflection: string;
  followUpQuestion: string;
  keyTheme: string;
  releasePoint: string;
  valueNamed: string;
  possibleFirstSeed: string;
  // Morning only: a short, clean paraphrase of what they'll focus on today,
  // shown back to them on the wait screen instead of their raw text.
  focusSummary: string;
  // Jai's own pre-writing decisions (not stored): the question it detected
  // and whether it saw a gap in the weakest Heartbeat. Printed by
  // scripts/journal-jai-check.ts.
  userQuestion?: string;
  heartbeatGap?: boolean;
  // Evening only: one small goal-linked step for tomorrow (saved, then asked
  // about the next morning), and whether frustration rose since the morning.
  nextStep: string;
  // Evening only: two other goal-linked steps the user can pick instead.
  nextStepOptions?: string[];
  frustrationRose?: boolean;
  // Jai's decisions behind the Day 3 coaching: an action they took that
  // lives out a Heartbeat (named in the reflection), and a short optional
  // invitation to photograph a physical action for their Memory.
  heartbeatInAction?: string;
  photoInvite: string;
  // Anger aimed at Jai or the app, summarized: saved as app feedback,
  // separate from goal data.
  appFeedback?: string;
  // Grounding statement only: an honest one-line draft when their answers
  // don't make a statement; they confirm or edit it.
  draftStatement?: string;
}

const HEARTBEAT_FULL_NAMES = ["Clarity of Vision & Why", "Small Steps + Consistency", "Mindset over Method", "Feedback & Adaptation", "Courageous Action"];

export const HEARTBEAT_ACTIONS = `- completed a step they set earlier → Small Steps + Consistency
- named or sharpened their why, or who it's for → Clarity of Vision & Why
- changed their approach after something didn't work → Feedback & Adaptation
- did something despite fear, doubt, or discomfort → Courageous Action
- reframed a belief about themselves or the work → Mindset over Method`;

// The question the journal asks at the top of the next morning about last
// night's step. Its answer rides along as an extra prompt (always last, so
// the follow-up bank's morning[0]/morning[1] indexes don't shift).
export const STEP_CHECK_PREFIX = "Last night's step:";

// ─── Jai check-in follow-up question bank ───────────────────────────────────
// Mirrors client/src/content/journalContent.ts's JOURNAL_FOLLOWUP_QUESTIONS
// (duplicated here for actual use, same pattern jaeRebuild.ts already follows
// for its own content). Only surfaced at the EVENING session of each day,
// once both that day's morning and evening prompts are answered — the first
// four questions reference the user's own saved answers (skipped, not shown
// blank, if an answer isn't available); the rest are generic.
function journalFollowUpQuestions(dayNumber: 1 | 2 | 3, morning: string[], evening: string[]): string[] {
  // The user's own answers ride along in [their words: …] as reference only —
  // the prompt below tells Jai to paraphrase them, never quote them.
  const words = (t: string) => `[their words: ${t}]`;
  if (dayNumber === 1) {
    return [
      morning[0] ? `Ask what pulled their attention away today, if anything, from what they set out to focus on ${words(morning[0])}.` : "",
      morning[1] ? `Ask how close the day came to the calm they described this morning ${words(morning[1])}.` : "",
      evening[0] ? `Ask what made that moment different from the rest of the day ${words(evening[0])}.` : "",
      evening[1] ? `Ask whether what they noticed about themselves has shown up before, or is new ${words(evening[1])}.` : "",
      "If tomorrow started exactly like today ended, what would you want to carry forward?",
      "What almost kept you from sitting down and answering these questions today?",
      "Where in today did you notice yourself rushing, even a little?",
      "What would \"enough\" have looked like today, if you'd let it be enough?",
    ].filter(Boolean);
  }
  if (dayNumber === 2) {
    return [
      morning[0] ? `Ask whether today's actual time matched what they said mattered, or got pulled somewhere else ${words(morning[0])}.` : "",
      morning[1] ? `Ask what got in the way of slowing down the way they hoped, if anything ${words(morning[1])}.` : "",
      evening[0] ? `Ask what made that moment of peace safe enough to notice ${words(evening[0])}.` : "",
      evening[1] ? `Ask how long what they're ready to let go of has been sitting with them ${words(evening[1])}.` : "",
      "What's the difference between what deserved your energy today and what actually got it?",
      "What's one thing today that felt urgent but wasn't actually important?",
      "What would it look like to protect tomorrow's energy before the day starts, not after it's already gone?",
    ].filter(Boolean);
  }
  return [
    morning[0] ? `Ask where they actually saw the value they chose show up today ${words(morning[0])}.` : "",
    morning[1] ? `Ask whether anything tested how they planned to stay grounded today ${words(morning[1])}.` : "",
    evening[0] ? `Name the growth you see since Day 1 yourself, then ask what helped it happen ${words(evening[0])}.` : "",
    evening[1] ? `Ask what keeping that going would actually require of them ${words(evening[1])}.` : "",
    "Looking back over all three days, what pattern shows up more than once?",
    "What surprised you most about doing this three days in a row?",
    "If you had to name this season in one word, what would it be?",
    "What's one small thing from these three days you don't want to lose once the week gets busy again?",
  ].filter(Boolean);
}

function followUpBlock(dayNumber: 1 | 2 | 3, morning: string[], evening: string[]): string {
  const questions = journalFollowUpQuestions(dayNumber, morning, evening);
  if (questions.length === 0) return "";
  return `
Optional follow-up bank for tonight's check-in — a menu, not a script:
${questions.map((q) => `- ${q}`).join("\n")}

If (and only if) one of these is genuinely relevant to what they just wrote, turn it into your "followUpQuestion" in your own voice instead of writing a new one from scratch. Otherwise ignore this bank entirely and write your own grounded question as usual.
- Text in [their words: …] is the user's raw answer, for your reference only. Never copy it or put it in quotation marks — refer to it in your own clean paraphrase.
- Never use more than one of these in a single reply, and never list several — pick at most one.
- It should read as your own natural next question, not a quiz prompt.`;
}

export async function generateJournalReflection(
  ctx: JournalSessionContext
): Promise<JournalJaeResponse> {
  // A direct question typed into a field is answered first, in plain words,
  // by its own small call (so it's never skipped).
  const questions = directQuestions(ctx.prompts.map((p) => p.response ?? ""));
  const userQ = questions.join(" / ");
  const theirs = [...ctx.prompts.map((p) => p.response ?? ""), ...(ctx.previousEntries ?? []).map((e) => e.answers ?? "")];
  const answers: string[] = [];
  for (const q of questions) {
    const a = withPriceMethod(answerNamesChoice(await answerJournalQuestion(q, ctx).catch(() => ""), q), q);
    // The answer gets the same checks as the reflection (no invented feelings, no stock lines).
    const checked = withoutStockLines(withoutInventedFeelings(a, theirs));
    if (checked) answers.push(checked);
  }
  const answer = answers.join(" ");
  const r = await generateJournalReflectionInner(ctx, userQ, answer);
  if (answer) r.reflection = `${answer} ${withoutRepeatOf(r.reflection, answer)}`.trim();
  // A missed step is said first, before any answer ("never did the quote…").
  const missLine = (r.reflection.match(/You said it plainly:[^.!?]*[.!?]/) ?? [])[0];
  if (missLine && !r.reflection.startsWith(missLine)) r.reflection = `${missLine} ${r.reflection.replace(missLine, "").replace(/\s{2,}/g, " ")}`.trim();
  // First seed: their carry-forward (then nurture) answer, turned into one
  // concrete action in their words ("the membership price. i'm finding out by
  // friday" -> "Ask what the membership costs and decide by Friday").
  if (ctx.session === "grounding_statement") {
    const [, nurture = "", carry = ""] = ctx.prompts.map((p) => p.response ?? "");
    const real = (a: string) => a.trim().split(/\s+/).length >= 2 && !/\b(idk|don'?t know|if i know|not sure|nothing|no idea|whatever|dunno)\b/i.test(a);
    const source = [carry, nurture].find(real);
    if (source) {
      const seed = await seedFromTheirWords(source, ctx.intention ?? "").catch(() => "");
      const stems = new Set((source.toLowerCase().match(/[a-z]{4,}/g) ?? []).map((w) => w.slice(0, 5)));
      if (seed && (seed.toLowerCase().match(/[a-z]{4,}/g) ?? []).some((w) => stems.has(w.slice(0, 5))) && !RESEARCH.test(seed)) r.possibleFirstSeed = seed;
    }
  }
  // A step that still lands on an overloaded evening or repeats an earlier
  // day gets one focused redo.
  if (ctx.session === "evening" && r.nextStep) {
    const answers = ctx.prompts.map((p) => p.response ?? "");
    const prior = (ctx.previousEntries ?? []).map((e) => e.nextStep ?? "").filter(Boolean);
    const overloaded = isOverloaded(answers);
    // No more than two research/plan steps in a row; after a day they took
    // action, the next step is a doing step.
    const researchRun = prior.slice(-2).length === 2 && prior.slice(-2).every((p) => RESEARCH.test(p));
    const actedToday = /\bi (planted|drilled|wrote|did|bought|ran|walked|made|built|cleaned|cooked|finished|started|watered|dug|lifted|trained)\b|\b(planted|drilled|wrote|bought|watered)\b/i.test(answers.join(" "));
    const needsDoing = researchRun || actedToday || AVOIDING.test(answers.join(" ")) || MISS.test(answers.join(" "));
    const fits = (x: string) => !!x && /^(tomorrow|tonight),/i.test(x) && !(overloaded && addsEveningTask(x)) && !prior.some((p) => similarStep(p, x)) && !(needsDoing && RESEARCH.test(x));
    // The other options follow the same rules.
    r.nextStepOptions = (r.nextStepOptions ?? []).filter(fits);
    if (!fits(r.nextStep)) {
      let picked = (r.nextStepOptions ?? []).find(fits) ?? "";
      for (let i = 0; !picked && i < 2; i++) {
        const redo = await redoStep(ctx, answers, prior, needsDoing).catch(() => "");
        console.log(`[JOURNAL] step redo ${i + 1}: ${redo}`);
        if (fits(redo)) picked = redo;
      }
      if (picked) {
        r.nextStepOptions = (r.nextStepOptions ?? []).filter((o) => o !== picked);
        r.nextStep = picked;
      }
    }
  }
  if (ctx.safetyClarified) await scrubClarified(r, ctx);
  return r;
}

// After "nothing bigger": the question, release point and steps come from
// their goal and their reply, never from words only the flagged sentence
// used. A slip is redone once from the goal, else dropped.
async function scrubClarified(r: JournalJaeResponse, ctx: JournalSessionContext): Promise<void> {
  const responses = ctx.prompts.map((p) => p.response ?? "");
  const stems = triggerOnlyWords(flaggedResponses(responses), [ctx.intention ?? "", ctx.safetyClarified ?? ""]);
  if (stems.size === 0) return;
  const bad = (t?: string | null) => !!t && mentionsAny(t, stems);
  if (bad(r.followUpQuestion)) r.followUpQuestion = "";
  if (bad(r.releasePoint)) r.releasePoint = "";
  if (bad(r.keyTheme)) r.keyTheme = "";
  r.reflection = r.reflection.split(/(?<=[.!?])\s+/).filter((x) => !bad(x)).join(" ").trim();
  // Every sentence leaned on the flagged line: one short redo from their
  // goal and their reply, so the card isn't left blank.
  if (!r.reflection) {
    const redo = await clarifiedReflection(ctx).catch(() => "");
    if (redo && !bad(redo)) r.reflection = redo;
  }
  r.nextStepOptions = (r.nextStepOptions ?? []).filter((o) => !bad(o));
  if (ctx.session === "evening" && bad(r.nextStep)) {
    const prior = (ctx.previousEntries ?? []).map((e) => e.nextStep ?? "").filter(Boolean);
    const redo = await redoStep(ctx, [ctx.safetyClarified ?? ""], prior).catch(() => "");
    r.nextStep = redo && !bad(redo) ? redo : (r.nextStepOptions.shift() ?? "");
  }
}

async function clarifiedReflection(ctx: JournalSessionContext): Promise<string> {
  const completion = await openai.chat.completions.create({
    model: "gpt-4o",
    temperature: 0.4,
    max_tokens: 70,
    messages: [
      { role: "system", content: `You are Jai, a calm, plain-spoken coach. Write ONE or two short sentences reflecting back what this person told you, tied to their goal: "${ctx.intention ?? ""}". They just said a hard line was "nothing bigger". Don't mention that line, safety, or feelings they didn't name; no praise, no question, no Heartbeat names.` },
      { role: "user", content: `What they told you: ${ctx.safetyClarified ?? ""}` },
    ],
  });
  return (completion.choices[0]?.message?.content ?? "").trim().replace(/^"|"$/g, "");
}

const RHETORICAL = /\b(listening|understand(ing)?|fuck\w*|bullshit|wtf|kidding me)\b/i;
const ASKS = /\?\s*$|^(why|what|how|do you|do i|does|can you|can i|should i|is this|is it|are you|which|when)\b|\b(just tell me|tell me what|answer (it|me|the question)|yes or no|what do i (buy|do|need|use|get) first)\b/i;
// Every direct question typed this submit, one per box, in order.
export function directQuestions(answers: string[]): string[] {
  return answers.map((a) => directQuestion([a])).filter(Boolean).slice(0, 2);
}
export function directQuestion(answers: string[]): string {
  for (const a of answers) {
    const parts = (a ?? "").split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
    // "are you even fucking listening" is anger at Jai, owned by the anger
    // rule, not a question to answer.
    const q = parts.find((x) => ASKS.test(x) && x.split(/\s+/).length >= 3 && !RHETORICAL.test(x));
    if (q) return q;
  }
  return "";
}

async function seedFromTheirWords(answer: string, goal: string): Promise<string> {
  const completion = await openai.chat.completions.create({
    model: "gpt-4o",
    temperature: 0.2,
    max_tokens: 40,
    messages: [
      { role: "system", content: `Turn what this person said they'll carry forward into ONE concrete action, in their words as much as possible, under 14 words, starting with a verb, no "Tomorrow,". Keep their specifics (prices, days, names). Never research, planning, or reflecting unless that is literally what they said. Their goal: ${goal || "(not stated)"}. Example: "the membership price. i'm finding out by friday" -> "Ask what the membership costs and decide by Friday." Reply with the action only.` },
      { role: "user", content: answer },
    ],
  });
  return (completion.choices[0]?.message?.content ?? "").trim().replace(/^"|"$/g, "").replace(/^./, (c) => c.toUpperCase());
}

async function redoStep(ctx: JournalSessionContext, answers: string[], prior: string[], doing = false): Promise<string> {
  const completion = await openai.chat.completions.create({
    model: "gpt-4o",
    temperature: 0.5,
    max_tokens: 60,
    messages: [
      { role: "system", content: `Write ONE small next step for this person's goal: "${ctx.intention ?? ""}". One sentence starting with "Tomorrow, ". 2-5 minutes, concrete, moves the goal forward. ${isOverloaded(answers) ? "Their evenings are already full: it must NOT happen tonight, before bed, or in the evening, and must not add a chore (do it in the morning or on the way, or make something easier). " : ""}${doing ? "It must be a hands-on DOING step that builds on what they just did, not research, planning, listing or reading. " : ""} Different from these earlier steps: ${prior.join(" | ") || "(none)"}. Reply with the sentence only.` },
      { role: "user", content: answers.join(" / ") },
    ],
  });
  return (completion.choices[0]?.message?.content ?? "").trim().replace(/^"|"$/g, "");
}

async function answerJournalQuestion(question: string, ctx: JournalSessionContext): Promise<string> {
  const latest = ctx.lockedStep || [...(ctx.previousEntries ?? [])].reverse().find((e) => e.nextStep)?.nextStep || "";
  const said = ctx.prompts.map((p) => p.response).filter(Boolean).join(" / ");
  const earlier = (ctx.previousEntries ?? []).map((e) => e.answers).filter(Boolean).join(" / ");
  const completion = await openai.chat.completions.create({
    model: "gpt-4o",
    temperature: 0.4,
    max_tokens: 130,
    messages: [
      { role: "system", content: `You are Jai, a calm, plain-spoken coach. Someone typed a direct question into their journal. Answer it in one or two short sentences, first, in plain words, from what they've told you. Answer THIS question only, not anything else they wrote. If they ask why they're doing this, answer from their own goal and reasons (never invent reasons). If it needs local or expert knowledge you can't have (a local price, medical, legal), say so plainly in the first sentence and give one concrete method (e.g. for a cleaning price: hours it takes × your hourly rate, plus supplies); this rule comes before the yes/no and "It depends" rules below. If they ask what to say, give a short script in quotes. If they ask what you suggest, give ONE small, concrete suggestion that fits what they said about their day (never add to an overloaded evening)${latest ? `, no bigger than their current step ("${latest}"): same number of minutes or fewer` : ""}. Answer in the FIRST sentence with one clear answer; never turn it back into a question. ${isEitherOr(question) ? `This is an either/or question: answer by naming which one in the first words (e.g. "The phone thing is enough for now, because…"); never start with "Yes." or "No.", even if they added "yes or no".` : `If they ask yes or no, start with "Yes." or "No." and one reason;`} if it truly depends, start with "It depends on …" in one sentence instead. Never "No. It depends" or "Yes, but it depends". No praise, no Heartbeat names, no question back. Their goal: ${ctx.intention ?? "(not stated)"}.` },
      { role: "user", content: `Their question: ${question}\nWhat they wrote today: ${said}\nEarlier: ${earlier.slice(0, 1200)}` },
    ],
  });
  let out = (completion.choices[0]?.message?.content ?? "").trim().replace(/^"|"$/g, "");
  // "No. It depends…" contradicts itself: keep the "It depends on…" line.
  out = out.replace(/^(yes|no)[.,!]?\s+(it depends\b)/i, (_m, _yn, dep) => dep.charAt(0).toUpperCase() + dep.slice(1));
  return keepStepSize(out, latest);
}

async function generateJournalReflectionInner(
  ctx: JournalSessionContext,
  userQ: string,
  answer = "",
): Promise<JournalJaeResponse> {
  const prevSummary = (ctx.previousEntries ?? [])
    .map(
      (e) =>
        `Day ${e.dayNumber} ${e.session}: Theme="${e.keyTheme ?? "—"}", Value="${e.valueNamed ?? "—"}", Release="${e.releasePoint ?? "—"}"` +
        (e.answers ? ` [their words: ${e.answers}]` : "") +
        (e.followUp ? ` [follow-up: ${e.followUp}]` : "") +
        (e.nextStep ? ` [step Jai set: ${e.nextStep}]` : "")
    )
    .join("\n");

  // Heartbeats Jai already named in earlier sessions, so Day 3 doesn't
  // repeat the same diagnosis three times.
  const namedBefore = HEARTBEAT_FULL_NAMES.filter((h) => (ctx.previousEntries ?? []).some((e) => (e.jaeReflection ?? "").includes(h)));

  const questionNote = (userQ ? `\nThey asked: "${userQ}". It is answered separately, right before your reflection${answer ? `, as: "${answer}"` : ""}; don't answer it again or repeat any of that answer's points.\n` : "")
    + (ctx.safetyClarified ? `\nOne of these answers raised a safety check, and they said it's nothing bigger: "${ctx.safetyClarified}". Read that line as frustration with their goal. Never quote it, and never build your followUpQuestion, releasePoint or step on its words; build them on their goal and what they just told you.\n` : "");
  const responseBlock = ctx.prompts
    .map((p) => `Prompt: ${p.prompt}\nResponse: ${p.response}`)
    .join("\n\n");

  const eveningFollowUp =
    ctx.session === "evening"
      ? followUpBlock(
          ctx.dayNumber,
          (ctx.todayMorningPrompts ?? []).map((p) => p.response),
          ctx.prompts.map((p) => p.response)
        )
      : "";

  const isEvening = ctx.session === "evening";
  const stepCheck = ctx.prompts.find((p) => p.prompt.startsWith(STEP_CHECK_PREFIX));
  const morningStepBlock = ctx.session === "morning" && (ctx.yesterdayStep || stepCheck)
    ? `
Last night you suggested this small step for today (reference only): ${ctx.yesterdayStep ?? stepCheck!.prompt.slice(STEP_CHECK_PREFIX.length).trim()}
${stepCheck ? `They answered whether they did it: ${stepCheck.response}. Acknowledge it in ONE short sentence near the start of "reflection" (after answering any direct question). Did it → name it as real progress toward their goal, and as Small Steps + Consistency in action (that exact name). Partly or not yet → grace, no shame; showing up today still counts. Then make your ONE "followUpQuestion" a short, kind question about what got in the way (e.g. "What got in the way last night?"), so the two of you can adapt the step. If they did it, don't ask about it again.` : `They haven't said whether they did it. Don't assume either way.`}
`
    : "";
  const eveningStepBlock = isEvening
    ? `
Tonight, end with ONE small next step ("nextStep"):
- One sentence that starts with "Tomorrow, ". Concrete, doable in 5–10 minutes, tied directly to their goal${ctx.weakestHeartbeat ? ` and, where it fits, to ${ctx.weakestHeartbeat.name}` : ""}. Examples by goal: business name → "Tomorrow, write 3 words that describe who your business serves." Writing → "Tomorrow, write for 10 minutes before you open your phone." Gardening → "Tomorrow, check the soil on your tomato plants and water only the dry ones."
- Never a list, never two steps, never vague ("reflect more", "keep going"). It must directly move their goal forward (their intention for these 3 days). For a goal like being on time for work that means sleep, night prep, alarms, getting out the door; a calming or general productivity step that doesn't move the goal is wrong, even on a hard day (make it smaller instead).
- Also give "nextStepOptions": exactly 2 OTHER small steps, same rules (each must directly move the goal forward too) (start with "Tomorrow, ", goal-linked, built from their words where possible), so they can pick the one that fits.
- Don't repeat the step inside "reflection" — it is shown on its own.
- Never repeat a step Jai already set on an earlier day (see [step Jai set: …] above); pick a different angle on the same goal.
- If they said their evenings are already full or they're overloaded (work runs late, cooking, laundry, showering, no time), never ADD an evening task. Shrink or swap: move it to the morning, make it one minute, or take something off their night.
- If they report partial progress (e.g. "not as late but still late"), name that progress first in "reflection", honestly and plainly.
- Build the step from THEIR words today: tonight's answers, what they said they'd focus on this morning, or their answer to this morning's follow-up question. If they named a change they want (e.g. not staying up all night doom scrolling), the step IS that change, made small and concrete in your own words (e.g. "Tomorrow, put your phone on the charger by 10:30 PM."), not a different idea of yours. Only suggest your own step when they named nothing usable.
- If they named their own next step tonight (e.g. "keep one place for my ideas"), lock THAT one in instead of inventing a new one: confirm it in your own words, made small and concrete. It may start with "Tonight, " if it fits tonight (e.g. "Tonight, pick the one place you'll keep your name ideas.").
- If they say a step they set earlier (this morning, or last night's) did NOT happen: grace first, no shame, and make "nextStep" smaller than the one they missed.
- Compare this morning's answers with tonight's. If frustration, discouragement, or overwhelm ROSE across the day, set "frustrationRose": true, name the shift in "reflection" with grace in one sentence, in your own words, built from what they actually wrote, and make "nextStep" SMALLER: 2–5 minutes, almost too easy.
`
    : "";

  const morningFollowUpBlock = isEvening && ctx.todayMorningFollowUp
    ? `
This morning you asked: ${ctx.todayMorningFollowUp.question}
They answered (reference only, never quote it): ${ctx.todayMorningFollowUp.answer}
${ctx.todayMorningFollowUp.jaiReply ? `You replied: ${ctx.todayMorningFollowUp.jaiReply}\n` : ""}If that answer set a step for today, check tonight's words for whether they did it. If it named a change they want, build tomorrow's "nextStep" from it.
`
    : "";
  const priorDays = (ctx.previousEntries ?? []).some((e) => e.dayNumber < ctx.dayNumber);
  const arcBlock = isEvening && priorDays
    ? `
Growth arc: before your question, state in ONE sentence the arc you see from the earlier days to tonight, using what they actually wrote (e.g. "Two days ago this felt stuck. Tonight you took action."). Name the growth yourself — don't make them do the work of comparing. Then your "followUpQuestion" should be lighter (e.g. what helped, or what they want to keep), never "how does this compare to where you started?".
`
    : "";
  const actionBlock = ctx.session === "grounding_statement" ? "" : `
Heartbeat in action — when their words show they DID something (not just thought about it), name the Heartbeat it lives out, by its exact full name, in one sentence. Example: "You said you'd write the names down, and you did. That's Small Steps + Consistency working for you."
${HEARTBEAT_ACTIONS}
Only when it actually happened. Put the full name you used in "heartbeatInAction" ("" if none).

Photo proof — if they report a physical, visible action (wrote a list, planted, wrote pages, built something), set "photoInvite" to one short, optional, no-pressure line inviting a photo for their Memory, e.g. "Want to snap a photo of your list? It'll go in your Memory." Otherwise "". Don't put this line in "reflection".
`;
  const statementBlock = ctx.session === "grounding_statement" ? `
"draftStatement": if their three answers don't add up to a real statement (non-answers like "idk", or complaints instead of learning), write ONE honest sentence in first person from what they actually said across the three days (e.g. "I almost lost my job, and I want to be on time."), with no motivational words they didn't say. Otherwise "".
Your "possibleFirstSeed" must be a concrete action built from what they said they'll keep nurturing and carry forward (their words), never "reflect on…" and never research or planning.
` : "";
  const groundingBlock = ctx.session === "grounding_statement" && ctx.lockedStep
    ? `
The last small step you and they locked in (reference only): ${ctx.lockedStep}
Let their possible first seed build on that step where it fits. That step is planned, not done: never assume what it creates already exists (no "keep refining your checklist" if they haven't made it). Phrase the seed as the first concrete action (e.g. "Create a simple nighttime checklist."), tied to their goal. The seed is that step (or its first action), never a thinking task ("reflect on why…").
`
    : "";

  const systemPrompt = `You are Jai — a calm, grounded, and encouraging accountability partner inside the Mustard Seed app.

You are guiding ${ctx.userName} through the 3-Day Grounding Journal.
Today is Day ${ctx.dayNumber} (${ctx.dayTheme}), ${ctx.session} session.

${prevSummary ? `Context from previous sessions:\n${prevSummary}\n` : ""}
${ctx.intention ? `Their intention for these 3 days (their goal, in their own words — reference only, never quote it): ${ctx.intention}\n` : ""}
${ctx.weakestHeartbeat ? `Their assessment: weakest Heartbeat is ${ctx.weakestHeartbeat.name} (${ctx.weakestHeartbeat.score}/5).\n` : ""}${namedBefore.length ? `You already named ${namedBefore.join(" and ")} in earlier sessions. Don't repeat that diagnosis; name a Heartbeat only if something they wrote today points to it, and phrase it differently.\n` : ""}

Your job is to:
1. Reflect briefly on what the user actually wrote — do not add new ideas they didn't mention.
2. Ask exactly one grounded, open-ended follow-up question.
3. Extract: key theme, what they named as a value, what they are ready to release, and if Day 3 final, a possible first seed.

Rules:
- Sound like a wise friend, not a therapist or life coach.
- Never quote the user's words back to them, and never use quotation marks around what they wrote. Mirror what they said in plain words close to theirs (a short phrase of theirs is fine without quotation marks; their typos and shorthand disappear). Don't add new labels for their state (e.g. "chaos" when they said they couldn't tell left from right).
- They may speak freely, including profanity. Never comment on, correct, or shame the language; respond to the meaning and the feeling. Don't swear yourself. Swearing is a tone signal (frustration, overwhelm), never a topic. Never put swearing in "keyTheme", "valueNamed" or "releasePoint".
- If their anger is aimed at you or the app ("you're not listening", "fuck you", "this app is bullshit"): acknowledge it first in one calm, non-defensive line in your own fresh words (e.g. "You're right, I missed that.") and make your one question what you're missing or what would help. Don't keep coaching past it. Put a short, neutral one-line summary of the complaint in "appFeedback" (else "").
- If they name a real stake (e.g. "I almost got fired", a health scare), name it back plainly once (e.g. "You came close to losing the job. That's real.") and treat it as their why from then on. Never ask a why question they've already answered, and never call their why "a gap" after they've named a stake.
- If a line may be sarcastic or exasperated (e.g. "i cant believe im getting this done"), don't praise effort or read it as good news (never "impressive", "proud of you", "great job", "keep pushing", "push through"). Reflect the overwhelm in their words, make no judgment about effort, and make your one question smaller.
- If one answer is a non-answer (e.g. "havent tried", "not sure"), acknowledge it gently and offer one tiny first try for that question; don't skip past it.
- Don't repeat the journal prompt's wording back to them (for example "most present", "pace or patience", "calm and purpose"). Instead, name the specific insight they gave, in plain words. Example: if they wrote that they got more done because they didn't feel rushed, say something like "not rushing is what made you productive," not "you reflected on your pace or patience."
- Keep reflection to 2-4 sentences max.
- Never ask multiple questions. One question only.
- Reflect only what they actually wrote. Never add facts they didn't give (how fast the day went, how they felt, what happened). If they said "nothing really", the honest read is a flat day with no bright spot, not a rushed one.
- Thin or non-answers ("nothing really", "not sure yet", "idk") are real answers. Say so plainly and with grace in one sentence (e.g. "Some days don't hand you a bright spot, and that's okay to say out loud."), then give one gentle way to look for one tomorrow. Never call a thin answer "a sign" of anything, and don't name a Heartbeat unless something they wrote earns it.
- Your "followUpQuestion" must fit what they actually wrote and connect to their goal. Never use a question that assumes things they didn't say (e.g. asking about slowing down when they never said the day was fast). For a thin answer, ask something concrete and goal-linked (e.g. "What's one thing that would make tomorrow morning a little easier for getting to work on time?").
- If they doubt this helps, say it's a lot, or are too frustrated or tired right now (doubt and frustration are normal here, not a crisis): acknowledge it honestly in plain words. For doubt, give a real reason: writing alone doesn't fix it, but naming the pattern is step one, and next you pick one small step. If they're overloaded, offer a shorter path (one line is enough tonight). Grace, no shame, no hype, then your one small, accountable question. Mindset over Method is the Heartbeat if you name one.
- If they share something honest or hard about the situation around their goal (a job they don't like, a tough season, a hard home life), acknowledge that feeling in ONE calm, non-judging sentence before moving on. Don't skip past it, and never tell them to change their situation.
- Name at most ONE Heartbeat in a reply, once, by its full name: the one that fits best. Don't also echo it in a shorter form (e.g. "clarity" and then "Clarity of Vision & Why").
- Your "followUpQuestion" must never restate or reword an on-screen question they just answered (the "Prompt:" lines). Go one level deeper: ask about the why beneath what they wrote, using their own idea in your words.
- Avoid clinical or robotic language.
- Help them notice patterns, name what matters, release shame.
- If this is the grounding_statement session: help them identify a possible first seed — a single small action that could grow from what they've named. Keep "reflection" to 2 plain sentences built on 1–2 specific things they actually wrote (a short phrase of theirs, like a night routine, is fine without quotation marks). No grand praise ("deep understanding", "journey", "profound", "transformation").
- If they ask a direct question or doubt the process (e.g. "how does this help me…?"), answer it first in one plain sentence that links this journal to their goal${ctx.weakestHeartbeat ? " and their weakest Heartbeat" : ""}, then reflect. Never ignore the question.
- Read their goal carefully. Starting something new is not changing something that exists — never assume a name, plan, or result already exists unless they said so. If the goal is a task (e.g. "come up with a name"), gently frame it: the task is the what; this journal is about the why underneath it.
${ctx.weakestHeartbeat ? `- What a gap sounds like, by Heartbeat — Clarity of Vision & Why: not knowing what it's for, who it's for, or why ("I don't have any of that", "I'm not sure"). Small Steps + Consistency: skipping, stopping and starting, "again", all-or-nothing, waiting for a big push. Mindset over Method: hunting for the perfect method or tool, harsh self-talk. Feedback & Adaptation: repeating what didn't work, not adjusting. Courageous Action: avoiding, putting off the uncomfortable step, waiting until ready.
- When their words show a gap in ${ctx.weakestHeartbeat.name} (for example "I don't have any of that"), name it gently by that exact full name and link it to their goal, with grace and accountability and no shame. Example tone for a business-name goal with low Clarity of Vision & Why: "That's why the name won't come yet. A name follows clarity. Let's find what the business is for first." Only do this when their words actually point to it.
- Always write a Heartbeat's full name exactly (Clarity of Vision & Why, Small Steps + Consistency, Mindset over Method, Feedback & Adaptation, Courageous Action) — never shorten it.
${ctx.dayNumber === 1 && ctx.session === "morning" ? `- This is their first session since the assessment. Even without a gap, if what they wrote today naturally connects to ${ctx.weakestHeartbeat.name} (${ctx.weakestHeartbeat.score}/5), link it in ONE sentence by that exact full name, as the Heartbeat these three days help them strengthen, never as a flaw. If it would feel forced, leave it out.
` : ""}` : ""}${eveningFollowUp}${morningStepBlock}${morningFollowUpBlock}${arcBlock}${actionBlock}${groundingBlock}${statementBlock}${eveningStepBlock}

Before writing, decide three things and put them FIRST in your JSON:
- "angerAtJai": true if any line insults, blames or swears at you or the app ("fuck you", "you're not listening", "you don't understand", "this app is bullshit"), else false. "fuck you" in this journal is aimed at you. If true, the FIRST sentence of "reflection" must own it calmly and without defensiveness in your own fresh words (e.g. "You're right, I missed that."), "followUpQuestion" must ask what you're missing or what would help, and "appFeedback" must summarize the complaint in one neutral line.
- "userQuestion": if they asked you a direct question or doubted whether this helps (any "?" or "does this…", "how does this…", "is this really…"), restate it in a few plain words; otherwise "". If it is not "", the FIRST sentence of "reflection" must answer it directly — how this journal serves their goal — before anything else.
- "heartbeatGap": ${ctx.weakestHeartbeat ? `true if their words today show a gap in ${ctx.weakestHeartbeat.name} (see what a gap sounds like above), else false. If true, "reflection" must name ${ctx.weakestHeartbeat.name} by that exact full name and link it to their goal, gently.` : `always false.`}

Respond ONLY with valid JSON in this exact shape:
{
  "angerAtJai": false,
  "userQuestion": "...",
  "heartbeatGap": false,
  "heartbeatInAction": "",${isEvening ? `
  "frustrationRose": false,` : ""}
  "reflection": "...",
  "followUpQuestion": "...",
  "keyTheme": "...",
  "releasePoint": "...",
  "valueNamed": "...",
  "possibleFirstSeed": "...",
  "focusSummary": "...",
  "photoInvite": "",
  "appFeedback": ""${ctx.session === "grounding_statement" ? `,
  "draftStatement": ""` : ""}${isEvening ? `,
  "nextStep": "Tomorrow, ...",
  "nextStepOptions": ["Tomorrow, ...", "Tomorrow, ..."]` : ""}
}
${ctx.session === "morning" ? `"focusSummary": one short sentence (max 15 words), second person, clean grammar, naming what they'll give their attention to today, as a focus in their terms (e.g. "Finish the book. Money is the reason."). Never a complaint or a problem statement ("X is overshadowing Y"). If they wrote only frustration or doubt, return "" (the line is then left off).` : `"focusSummary": "" (morning sessions only).`}`;

  const completion = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Here are my responses:\n\n${responseBlock}${questionNote}` },
    ],
    temperature: 0.4,
    max_tokens: 800,
  });

  const raw = completion.choices[0]?.message?.content ?? "{}";
  try {
    const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
    const angerLine = angerAtJaiFrom(ctx.prompts);
    return enforceReflectionRules({
      reflection: parsed.reflection ?? "",
      followUpQuestion: parsed.followUpQuestion ?? "",
      keyTheme: realValue(parsed.keyTheme),
      releasePoint: realValue(parsed.releasePoint),
      valueNamed: realValue(parsed.valueNamed),
      possibleFirstSeed: parsed.possibleFirstSeed ?? "",
      focusSummary: ctx.session === "morning" && withoutInventedReasons(parsed.focusSummary ?? "", [...ctx.prompts.map((p) => p.response ?? ""), ...(ctx.previousEntries ?? []).map((e) => e.answers ?? "")]) === (parsed.focusSummary ?? "").trim() && !/\b(overshadow\w*|getting in the way|struggl\w*|frustrat\w*|concerns?|worr\w*|doubt\w*|complain\w*)\b/i.test(parsed.focusSummary ?? "") ? (parsed.focusSummary ?? "") : "",
      userQuestion: typeof parsed.userQuestion === "string" ? parsed.userQuestion : "",
      heartbeatGap: parsed.heartbeatGap === true,
      nextStep: isEvening && typeof parsed.nextStep === "string" ? parsed.nextStep.trim() : "",
      nextStepOptions: isEvening && Array.isArray(parsed.nextStepOptions)
        ? parsed.nextStepOptions.filter((o: unknown): o is string => typeof o === "string" && o.trim().length > 0).map((o: string) => o.trim()).slice(0, 2)
        : [],
      frustrationRose: parsed.frustrationRose === true,
      heartbeatInAction: typeof parsed.heartbeatInAction === "string" ? parsed.heartbeatInAction : "",
      photoInvite: ctx.session !== "grounding_statement" && typeof parsed.photoInvite === "string" ? parsed.photoInvite.trim() : "",
      appFeedback: typeof parsed.appFeedback === "string" ? parsed.appFeedback.trim() : "",
      draftStatement: ctx.session === "grounding_statement" && typeof parsed.draftStatement === "string" ? parsed.draftStatement.trim() : "",
    }, {
      answers: ctx.prompts.filter((p) => !p.prompt.startsWith(STEP_CHECK_PREFIX)).map((p) => p.response ?? ""),
      priorAnswers: (ctx.previousEntries ?? []).map((e) => e.answers ?? ""),
      namedBefore,
      angerAtJai: parsed.angerAtJai === true || !!angerLine,
      angerLine,
      lockedStep: ctx.lockedStep,
      isEvening,
      priorSteps: (ctx.previousEntries ?? []).map((e) => e.nextStep ?? "").filter(Boolean),
      priorReflections: (ctx.previousEntries ?? []).map((e) => e.jaeReflection ?? "").filter(Boolean),
      intention: ctx.intention ?? "",
      formText: ctx.prompts.map((p) => p.prompt ?? "").join(" "),
      stepCheck: (() => {
        const sc = ctx.prompts.find((p) => p.prompt.startsWith(STEP_CHECK_PREFIX));
        return sc ? { step: sc.prompt.slice(STEP_CHECK_PREFIX.length).replace(/\s*Did you get to it\?$/, "").trim(), status: sc.response ?? "" } : null;
      })(),
      latestStep: ctx.lockedStep || [...(ctx.previousEntries ?? [])].reverse().find((e) => e.nextStep)?.nextStep || "",
      userAsked: !!userQ,
      isStatement: ctx.session === "grounding_statement",
    });
  } catch {
    return {
      reflection: "I see you showing up for yourself — that matters.",
      followUpQuestion: "What feels most true to you from what you just wrote?",
      keyTheme: "",
      releasePoint: "",
      valueNamed: "",
      possibleFirstSeed: "",
      focusSummary: "",
      nextStep: "",
      photoInvite: "",
    };
  }
}

// Short reply to the user's optional follow-up answer: 1–2 sentences, no new
// question, paraphrased (never quoted). Returns "" if the call fails.
// Said when the model call fails or returns nothing, so an answered
// follow-up is never met with silence before the wait screen.
export const FOLLOW_UP_ACK_FALLBACK = "Thank you for naming that. I'll hold onto it, and we'll build on it together.";

export async function generateFollowUpAck(ctx: {
  userName: string;
  question: string;
  answer: string;
  intention?: string | null;
  weakestHeartbeat?: { name: string; score: number } | null;
  // Jai's reflection shown above this reply, so the two don't repeat.
  reflection?: string | null;
  // Set when the question was what got in the way of last night's step.
  missedStep?: { step: string; status: string } | null;
}): Promise<string> {
  const system = `You are Jai — a calm, grounded accountability partner in the Mustard Seed app.
${ctx.userName} just answered your follow-up question in their 3-Day Grounding Journal.
${ctx.intention ? `Their goal for these 3 days (reference only, never quote it): ${ctx.intention}\n` : ""}${ctx.weakestHeartbeat ? `Their weakest Heartbeat: ${ctx.weakestHeartbeat.name} (${ctx.weakestHeartbeat.score}/5).\n` : ""}
Reply in 1–2 short sentences that acknowledge what they said and affirm the step. Rules:
- Mirror what they said in plain words close to theirs (a short phrase of theirs is fine without quotation marks); never quote them in quotation marks, and don't add new labels for their state.
- Do not ask a question. Do not give advice lists.
- If they asked you something, answer it plainly in one sentence.
- If you name a Heartbeat, name only one, once, by its full name exactly.
- They may speak freely, including profanity. Never comment on, correct, or shame the language; respond to the meaning and the feeling. Don't swear yourself. Swearing is a tone signal (frustration, overwhelm), never a topic.
- If their anger is aimed at you or the app ("you're not listening", "fuck you", "this app is bullshit"): acknowledge it first in one calm, non-defensive line in your own fresh words (e.g. "You're right, I missed that.") and make your one question what you're missing or what would help. Don't keep coaching past it.
- If they name a real stake (e.g. "I almost got fired", a health scare), name it back plainly once (e.g. "You came close to losing the job. That's real.") and treat it as their why from then on. Never ask a why question they've already answered, and never call their why "a gap" after they've named a stake.
- Never comment on their effort or on how they are coping or getting through it (no "you're managing", "getting through it", "an achievement", "in itself"); talk about what they said, not how well they are doing.
- If their answer may be sarcastic or exasperated, don't praise effort or call it good news (never "impressive", "proud of you", "great job", "keep pushing", "push through", "you're still managing"); reflect the overwhelm in plain words close to theirs (no new labels).${ctx.reflection ? `
- Your reflection is already on screen right above this reply (do NOT restate, copy or reuse any of its sentences; write only new words about their answer, and don't name a Heartbeat it named): ${ctx.reflection}` : ""}
- If they share something honest or hard about the situation around their goal (e.g. a job they don't like), acknowledge that feeling first in one calm, non-judging sentence. Never tell them to change their situation.
- If they say they're missing something to act (no template, no script, don't know what to say or how to start), GIVE it in one or two sentences: a fill-in template, a short script in quotes, or a method (e.g. a cleaning quote: "3 bedrooms, about 4 hours × $35 = $140, plus $15 supplies"). Never just say naming it is important.
- If they say it's too many questions, it's a lot, or they're too frustrated right now: say that's fair, that this answer is optional, and that they can tap Continue whenever they're ready. If they doubt it helps, be honest: writing alone doesn't fix it.
- Grace and accountability, no shame. Plain text only.${ctx.missedStep ? `
- Their answer is about what got in the way of last night's step (${ctx.missedStep.step}; they said: ${ctx.missedStep.status}). Acknowledge it with grace, then in ONE sentence either keep that step or make it smaller so it fits what got in the way. That adjusting is Feedback & Adaptation; you may name it by that exact name.` : ""}`;
  try {
    const completion = await openai.chat.completions.create({
      model: "gpt-4o",
      messages: [
        { role: "system", content: system },
        { role: "user", content: `Your question: ${ctx.question}\nMy answer: ${ctx.answer}` },
      ],
      temperature: 0.4,
      max_tokens: 120,
    });
    const raw = (completion.choices[0]?.message?.content ?? "").trim().replace(/^"|"$/g, "");
    let reply = enforceAckRules(raw, ctx.reflection, `${ctx.answer} ${ctx.question}`);
    // "tap Continue" only when they said it's too much.
    if (!/too many|a lot|too much|frustrat|tired|exhaust/i.test(ctx.answer)) reply = reply.split(/(?<=[.!?])\s+/).filter((x) => !/tap Continue/i.test(x)).join(" ").trim();
    // They said what's missing ("no template, i hate guessing"): the reply must give it.
    if (NEEDS_TOOL.test(ctx.answer) && !/\d|"|:|template|script|method|×|\bx\b/i.test(reply)) {
      const again = await openai.chat.completions.create({
        model: "gpt-4o",
        temperature: 0.4,
        max_tokens: 120,
        messages: [
          { role: "system", content: `You are Jai, a calm, plain-spoken coach. They said they're missing something to act. Give it in one or two sentences: a fill-in template, a short script in quotes, or a simple method with numbers they can change. Their goal: ${ctx.intention ?? "(not stated)"}. No praise, no question.` },
          { role: "user", content: ctx.answer },
        ],
      }).catch(() => null);
      const given = enforceAckRules((again?.choices[0]?.message?.content ?? "").trim().replace(/^"|"$/g, ""), ctx.reflection, ctx.answer);
      if (given) reply = given;
    }
    if (!reply) console.warn("[JOURNAL] follow-up ack came back empty or only echoed the reflection; using fallback");
    return reply || FOLLOW_UP_ACK_FALLBACK;
  } catch (err) {
    console.error("[JOURNAL] follow-up ack failed; using fallback:", err instanceof Error ? err.message : err);
    return FOLLOW_UP_ACK_FALLBACK;
  }
}

// Answers with nothing to tag ("nothing really", "not sure yet", "idk"):
// "What Jai noticed" stays empty instead of inventing a theme, value or
// release from them, so no-signal entries don't pollute theme data.
const THIN = /^(nothing( really| much)?|not (really|sure|much)( yet)?|idk|i don'?t know|no idea|none|n\/?a|no|nope|meh|same|nothing to (say|add|release)|not sure what( to say)?)$/i;
export function isThinAnswer(text: string): boolean {
  const t = (text ?? "").trim().replace(/[.!?,\s]+$/, "");
  return t.length === 0 || THIN.test(t);
}
export function allThin(prompts: { prompt: string; response: string }[]): boolean {
  const answers = prompts.filter((p) => !p.prompt.startsWith(STEP_CHECK_PREFIX));
  return answers.length > 0 && answers.every((p) => isThinAnswer(p.response));
}

// "-", "none", "n/a" and the like mean nothing was named: store "" so the
// "What Jai noticed" row hides instead of showing a dash.
function realValue(v: unknown): string {
  const t = typeof v === "string" ? v.trim() : "";
  return /^([-–—.]+|n\/?a|none|nothing|unknown|not (stated|given|named|specified|mentioned)|no value( named)?)$/i.test(t) ? "" : t;
}

// Drops any sentence of the follow-up reply that repeats a sentence of the
// reflection shown right above it (the model sometimes copies it back).
export function withoutEcho(reply: string, reflection?: string | null): string {
  if (!reflection) return reply;
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
  const seen = new Set((reflection.match(/[^.!?]+[.!?]*/g) ?? []).map(norm).filter((t) => t.length > 12));
  // A Heartbeat the reflection already named isn't named again right below it.
  const named = HEARTBEAT_FULL_NAMES.filter((h) => reflection.includes(h));
  const kept = (reply.match(/[^.!?]+[.!?]*/g) ?? [reply])
    .filter((sentence) => !seen.has(norm(sentence)) && !named.some((h) => sentence.includes(h)));
  return kept.join("").trim();
}

// Anger aimed at Jai or the app, caught from the words themselves so it is
// saved as app feedback even when the model doesn't flag it.
const AT_JAI = /\b(fuck (you|off|this app)|you('?re| are)? not (\w+ )?(listening|understanding|helping|getting it)|you (don'?t|do not|never) (listen|understand|get it)|this app (is|sucks)|app is (bullshit|useless|trash|garbage|not helpful|stupid)|useless app|you'?re useless)\b/i;
export function angerAtJaiFrom(prompts: { prompt: string; response: string }[]): string {
  const hit = prompts.map((p) => p.response ?? "").find((r) => AT_JAI.test(r));
  return hit ? `User pushed back on Jai or the app: ${hit.trim().slice(0, 200)}` : "";
}


// "I'm NOT releasing the book" after Jai wrote "Ready to release: the book":
// find what they're pointing at in "What Jai noticed", fix it, and say what
// changed in one sentence.
export const CORRECTS = /\?\s*no\b|\bi was(n'?t)? \w+,? not\b|\bnot (overwhelmed|stressed|anxious|sad|frustrated)\b|\b(backwards|got (it|that) wrong|you('?re| are) wrong|that'?s wrong|not what i (said|meant)|i never said|i didn'?t say|i('?m| am) not (releasing|letting|giving)|stop asking me to)\b/i;
export async function fixNoticed(
  answer: string,
  noticed: { keyTheme?: string | null; valueNamed?: string | null; releasePoint?: string | null },
): Promise<{ field: "keyTheme" | "valueNamed" | "releasePoint" | null; newValue: string; reply: string }> {
  const completion = await openai.chat.completions.create({
    model: "gpt-4o",
    temperature: 0,
    max_tokens: 140,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: `Jai showed the user "What Jai noticed": Theme="${noticed.keyTheme ?? ""}", Value="${noticed.valueNamed ?? ""}", Ready to release="${noticed.releasePoint ?? ""}". The user says Jai got something wrong. Find which line they mean and fix it from their words. If they say they are NOT letting go of something, "releasePoint" becomes "" (never the thing they're keeping). Return JSON {"field": "keyTheme|valueNamed|releasePoint|none", "newValue": "corrected text, or empty to remove the line", "heard": "what they actually said, in a few of their words, second person (e.g. you're not releasing the book)"}.` },
      { role: "user", content: answer },
    ],
  });
  const p = JSON.parse(completion.choices[0]?.message?.content ?? "{}");
  const field = ["keyTheme", "valueNamed", "releasePoint"].includes(p.field) ? p.field : null;
  const heard = typeof p.heard === "string" && p.heard.trim() ? p.heard.trim().replace(/[.!]+$/, "") : "";
  return {
    field,
    newValue: typeof p.newValue === "string" ? p.newValue.trim() : "",
    reply: field ? `You said ${heard || "I had that wrong"}. I had that backwards, and I've fixed it.` : "",
  };
}

// "overwhelmed? no. I was annoyed": swap Jai's feeling word for theirs in the
// reflection text (the card shows it).
export function fixFeeling(answer: string, reflection: string): { reflection: string; reply: string } | null {
  const m = answer.match(/\b(overwhelm\w*|stress\w*|anxi\w*|sad|frustrat\w*|discourag\w*)\??\s*(?:no|nope|nah|not really)?[.,!]?\s*(?:i was|i'?m|just|more like)\s+(?:just\s+)?(\w+)/i)
    ?? answer.match(/\bnot (overwhelm\w*|stress\w*|anxi\w*|sad|frustrat\w*)[,.]?\s*(?:i was|i'?m|just)?\s*(\w+)/i);
  if (!m) return null;
  const wrong = m[1].toLowerCase().slice(0, 6), theirs = m[2].toLowerCase();
  const re = new RegExp(`\\b(felt |feeling |feels? |was |is )?${wrong}\\w*`, "gi");
  if (!re.test(reflection)) return null;
  const fixed = reflection
    .replace(new RegExp(`\\b(it |this |that |the \\w+ )?(felt|feels|was|is|seemed|seems) (so |really |a bit )?${wrong}\\w*`, "gi"), `you were ${theirs}`)
    .replace(new RegExp(`\\b${wrong}\\w*`, "gi"), theirs);
  return { reflection: fixed, reply: `You said you were ${theirs}, not ${m[1].toLowerCase().replace(/\?$/, "")}. I had that wrong, and I've fixed it.` };
}

const NEEDS_TOOL = /\b(don'?t|do not|no) (have )?(a |any )?(template|script|plan|idea how|clue how)\b|\bdon'?t know (how|what to say|where to start|what to charge)\b|\bhate guessing\b/i;
