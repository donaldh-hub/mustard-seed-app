import express, { type Express, type Request, type Response, type NextFunction } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { requireAuth } from "./auth";
import { generateJaeResponse, getWeakestHeartbeat, computeHeartbeatScores } from "./heartbeat";
import { generateDepthResponse } from "./jaeCoach";
import { readMoment, readMomentByWords, ANSWER_THE_MOMENT } from "./momentReader";
import { buildMemoryCards, memoryContextLines } from "./memoryCards";
import { generateJournalReflection, generateFollowUpAck, FOLLOW_UP_ACK_FALLBACK, STEP_CHECK_PREFIX, allThin, angerAtJaiFrom, CORRECTS, fixNoticed, fixFeeling } from "./jaeJournal";
import { flaggedResponses } from "./journalGuards";
// The prompt label a one-line Grounding Statement is saved under.
const STATEMENT_PROMPT = "Your Grounding Statement";
import { generateRebuildReflection, generateDay1WhyBridge, type RebuildInstanceType } from "./jaeRebuild";
import { evaluateMessage, evaluateSafetyReply } from "./trustSafety";
import { plantGoal } from "./goalPlanting";
import { handleGoalSetupTurn, shouldOfferGoalSetup, startGoalSetup, pendingSetupForChat, plantFromChat, fixGoalFromChat } from "./goalSetup";
import { buildOpeningLine, buildJournalStepLine } from "./chatOpening";
import { handleTourTurn, postJournalWelcome, postStruggleOffer } from "./tour";
import { assessFreshness, decidePhotoWater } from "./photoProof";
import { photoReplyText, photoMemoryLines, rewardPhoto, logPhotoDecision, resolveHeldPhotoReply } from "./photoReview";
import { getActiveStyleGuide, checkContent, runRollingSample } from "./qualitySupervisor";
import { classifySupportInquiry, generateWeeklyStuckReport } from "./supportAgent";
import { recordAndDunFailedPayment, recordPaymentRecovered, recordCancellationRequested, recordSubscriptionStarted, runReconciliation, generateBillingReport } from "./billingAgent";
import { createContentDraft, listContentDrafts, reviewContentDraft, addCalendarEntry, listCalendarEntries, updateCalendarEntryStatus } from "./contentAgent";
import { maybeInjectRetentionNudge, generateEngagementLiftReport, getSegmentSnapshot } from "./retentionAgent";
import { computeFunnelSnapshot, computeCohortRetention, runAnomalyCheck, generateWeeklyDigest } from "./analyticsAgent";
import { draftCurriculumModule, listCurriculumDrafts, reviewCurriculumDraft } from "./curriculumAgent";
import { proposeTest, approveTest, recordImpression, recordConversion, checkSignificance, concludeTest, listTests, getTestWithVariants } from "./funnelOptimizationAgent";
import { logItem, listReleaseItems, stageItem, verifyItem, markShipped, rejectItem, getChangelog } from "./releaseOpsAgent";
import { getMasterQueue, routeIncomingTask, checkForConflicts } from "./chiefOfStaffAgent";
import { buildContinuityContext } from "./continuityContext";
import { evaluateHeartbeatDirections, generateCollectiveAnalysis, type HeartbeatDirections } from "./weeklyReview";
import { computeGrowthUpdate, computeGrowthStateFromEntries, computeGrowthStateWithBoost, SEED_STAGE_INFO, CUP_IDENTITY_STATEMENTS, BOOST_FIRST_CUP_THRESHOLD } from "./waterEngine";
import { classifyMultipleActions, aggregateClassifications, computeWaterFromAP, checkEscalation, computeEscalationFromMessages, computeHeartbeatBalance, type HeartbeatCredits, type HeartbeatKey, HEARTBEAT_NAMES } from "./titan";
import { processRewardTransaction, REWARD_CONFIG, type RewardActionType, type RewardResult } from "./rewardEngine";
import { analyzePhoto, type VisionAnalysisResult } from "./visionAnalysis";
import { assessments, insertGoalSchema } from "@shared/schema";
import { mergeRebuildMemory } from "@shared/rebuildDay7";
import { mergeSessionState, isDayFullyDone, carriedStepFromPreviousDay, needsWhatGotInTheWay, type RebuildSessionState } from "@shared/rebuildSession";
import { saveGoalVersion } from "./goalVersioning";
import type { InsertAssessment, Assessment, Goal, RebuildInstance, Entry, User, SafetyThreadMessage, SafetyTier, GroundingJournalEntry } from "@shared/schema";
import { deriveEffectiveState, isPremium, getSubscriptionBadge, getTrialDaysRemaining, getFeatureLimits, validateReceiptUpdate, computeStateTransition } from "./subscriptionEngine";
import { getSubscriptionPeriodEnd, getInvoiceSubscriptionId } from "./stripeShapes";
import { computeShowUpStreak } from "./showUpStreak";
import { computeJournalGate, isEntryBlocked, isValidTimeZone, eveningOpensAt, reflectionChoices, isCommitmentKept, isPacingTester } from "./journalPacing";
import { registerObjectStorageRoutes } from "./replit_integrations/object_storage";
import { sql } from "drizzle-orm";

// ─── Security helpers ────────────────────────────────────────────────────────

// Fields clients must never be allowed to set via PATCH /api/users/:id
const PROTECTED_USER_FIELDS = new Set([
  "id", "passwordHash", "email", "emailVerified", "googleId", "authProvider",
  "lastLoginAt", "subscriptionTier", "subscriptionState", "subscriptionPlatform",
  "subscriptionProductId", "trialStartedAt", "trialExpiresAt", "subscriptionExpiresAt",
  "lastReceiptValidation", "createdAt",
]);

// Returns false and sends 403 if req.session.userId !== claimedId
function assertOwns(req: Request, res: Response, claimedId: string): boolean {
  if (req.session?.userId !== claimedId) {
    res.status(403).json({ message: "Forbidden" });
    return false;
  }
  return true;
}

// Returns false and sends 403 if goal doesn't belong to the session user
async function assertGoalOwns(req: Request, res: Response, goalId: string): Promise<Goal | null> {
  const goal = await storage.getGoal(goalId);
  if (!goal) { res.status(404).json({ message: "Goal not found" }); return null; }
  if (goal.userId !== req.session?.userId) { res.status(403).json({ message: "Forbidden" }); return null; }
  return goal;
}

// Gate for founder-only internal endpoints (Trust & Safety / Quality Supervisor
// audit surfaces). There's no admin role on the users table yet, so this is a
// lightweight shared-secret stopgap, not real RBAC — a follow-up, not this
// phase's job to build.
function requireAdminKey(req: Request, res: Response, next: NextFunction) {
  const configuredKey = process.env.ADMIN_API_KEY;
  if (!configuredKey) {
    return res.status(503).json({ message: "Admin API not configured — set ADMIN_API_KEY to enable." });
  }
  if (req.header("x-admin-key") !== configuredKey) {
    return res.status(403).json({ message: "Forbidden" });
  }
  return next();
}

// A correction right after a safety reply ("I didn't say anything about
// suicide"): Jai owns that he jumped and asks what they meant.
const CORRECTION = /\b((didn'?t|didnt|did not|never) (say|said|mean|talk)|not (suicidal|what i (said|meant))|wasn'?t (talking|saying)|that'?s not what i (said|meant)|wtf (are )?(you|u) talking about|i'?m not (suicidal|going to hurt))/i;
// What Jai saves, where to see it, and (truthfully) what can't be done yet.
const RECORDING_QUESTION = /\b(why|what) (are|r|do|did) (you|u) (just )?(record|sav|stor|keep|track|remember|log)\w*/i;
const RECORDING_ANSWER = "Fair question. I save what you tell me (your journal answers, check-ins, and goal steps) so I can remember your goal and notice patterns with you. You can see all of it in Memory, the calendar tab. There isn't a way to delete a single entry yet; Profile, Export My Data downloads everything I have.";

// Pleasantries and acknowledgments: not reflections, never saved or shown
// as "Reflection saved".
const CASUAL_CHAT = /^(ok(ay)?|k|thanks?|thank (you|u)|thx|ty|cool|got it|sounds good|great|nice|awesome|perfect|lol|haha|yes|yeah|yep|no|nope|sure|alright|bye|good ?night|hi|hey|hello|appreciate (it|you)|will do)\b[\s\w,]{0,30}$/i;
// Questions, complaints and lines aimed at Jai or the app aren't reflections:
// never saved to Memory or shown as "Reflection saved".
const NOT_REFLECTION = /\?\s*$|^(why|what|how|so you|are you|do you|can you|did you|where)\b|\b(fuck (you|off)|ignor(e|ing) me|you('?re| are)? not (\w+ )?(listening|helping|here)|robot(ic)?|glitch|dumb ?ass|this app)\b/i;
function isNotReflection(text: string): boolean {
  return NOT_REFLECTION.test(text.trim());
}

function isCasualChat(text: string): boolean {
  const t = text.trim().replace(/[!.?,🙏😊👍❤️]+/gu, "").trim();
  const words = t.split(/\s+/).length;
  return t.length < 20
    || (CASUAL_CHAT.test(t) && words <= 7)
    // Thank-yous are thank-yous, even long ones ("thanks so much for helping me with all of this").
    || (/^(thanks?|thank (you|u)|thx|ty|appreciate)\b/i.test(t) && words <= 12);
}

// One line describing a photo memory, from its stored vision analysis.
function photoSummary(p: { analysisJson?: unknown; tags?: unknown }): string {
  const a = (p.analysisJson ?? {}) as { labels?: string[]; action_type?: string };
  const labels = Array.isArray(a.labels) ? a.labels.slice(0, 4).join(", ") : "";
  return [a.action_type?.replace(/_/g, " "), labels].filter(Boolean).join(": ") || "photo check-in";
}

function todayStr(): string {
  return new Date().toISOString().split("T")[0];
}

// Shift a calendar date string (YYYY-MM-DD) by whole days. Pure date math in
// UTC so the result never drifts with the server's timezone — the input is
// already the user's local date.
function shiftDateStr(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split("T")[0];
}

// Rewarded ("happy") entries that count toward a goal's garden. An entry counts
// if it was written after the goal was planted, or falls on/after the goal's
// UTC planting date (the original rule, kept so no existing garden shrinks).
// The timestamp check fixes evening actions in US timezones, whose local date
// is a day behind the UTC planting date.
function rewardedEntriesForGoal(goal: Goal, entries: Entry[]): Entry[] {
  const plantedAt = goal.createdAt ? new Date(goal.createdAt).getTime() : 0;
  const plantedDate = goal.createdAt ? new Date(goal.createdAt).toISOString().split("T")[0] : "1970-01-01";
  return entries.filter((e) =>
    e.mood === "happy" &&
    (e.date >= plantedDate || (!!e.createdAt && new Date(e.createdAt).getTime() >= plantedAt))
  );
}

// The single growth calculation every screen shows: garden, chat water bar,
// photo and confirm-progress responses. Water = sum of rewarded entries'
// waterUnits (1 each, 2 for Premium weighted actions).
function computeDisplayGrowth(goal: Goal, entries: Entry[], user: User | undefined) {
  const waterCount = rewardedEntriesForGoal(goal, entries)
    .reduce((sum, e) => sum + (e.waterUnits ?? 1), 0);
  const boostEligible = goal.goalType === "targeted" && !!user && !user.firstGoalMomentumUsed;
  const growth = boostEligible
    ? computeGrowthStateWithBoost(waterCount)
    : computeGrowthStateFromEntries(waterCount);
  return {
    ...growth,
    waterCount,
    boostEligible,
    momentumBoostActive: boostEligible && waterCount < BOOST_FIRST_CUP_THRESHOLD,
  };
}

// Water-bar animation fields for a before/after pair of display growth states.
function waterTransition(
  before: ReturnType<typeof computeDisplayGrowth>,
  after: ReturnType<typeof computeDisplayGrowth>,
) {
  const cupJustFilled = after.cupsFilled > before.cupsFilled;
  return {
    waterEvents: after.waterEvents,
    cupsFilled: after.cupsFilled,
    seedStage: after.seedStage,
    fillPercent: after.fillPercent,
    cupJustFilled,
    stageAdvanced: after.seedStage > before.seedStage,
    preResetFillPercent: cupJustFilled ? 100 : after.fillPercent,
  };
}

// Premium "weighted water": courage actions and adaptive recoveries (doing it
// anyway on a hard day) are worth 2 garden water instead of 1.
function weightedWaterUnits(user: User, category: string, heartbeat: string | null): number {
  if (!getFeatureLimits(user).waterWeighting) return 1;
  return category === "AR" || heartbeat === "courage" ? 2 : 1;
}

// Lite weekly review: a plain-language recap built from the week's numbers,
// with no AI call.
function buildWeeklySummary(
  goalProgress: { hasGoal: boolean; goalStatement?: string; netChange?: number | null },
  directions: HeartbeatDirections,
): string {
  const parts: string[] = [];
  if (goalProgress.hasGoal) {
    const net = goalProgress.netChange;
    parts.push(net == null
      ? `This week you kept "${goalProgress.goalStatement}" in front of you.`
      : `"${goalProgress.goalStatement}" moved ${net > 0 ? "+" : ""}${net} this week.`);
  } else {
    parts.push("No targeted goal was active this week.");
  }
  const named = (dir: string) => Object.entries(directions)
    .filter(([k, d]) => d === dir && HEARTBEAT_NAMES[k as HeartbeatKey])
    .map(([k]) => HEARTBEAT_NAMES[k as HeartbeatKey]);
  const rising = named("up");
  const slipping = named("down");
  if (rising.length) parts.push(`Rising: ${rising.join(", ")}.`);
  if (slipping.length) parts.push(`Needs attention: ${slipping.join(", ")}.`);
  if (!rising.length && !slipping.length) parts.push("Your heartbeats held steady.");
  return parts.join(" ");
}

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * detectGoalType — lightweight keyword matching on the goal title.
 * Returns a broad intent tag used by goalAwareActionCheck.
 */
function detectGoalType(goalTitle: string): string {
  const t = goalTitle.toLowerCase();
  if (/\b(?:journal(?:ing|ed|s)?|diary|writ(?:e|ing|ten)|reflect(?:ion|ing)?|log entries|entry|entries|note(?:s)?)\b/.test(t)) return "journaling";
  if (/\b(?:workout|exercise|run(?:ning)?|walk(?:ing)?|gym|lift(?:ing)?|train(?:ing)?|cardio|yoga|swim(?:ming)?|bike(?:ing)?|hike|fitness)\b/.test(t)) return "fitness";
  if (/\b(?:read(?:ing)?|book|chapter|novel|article|stud(?:y|ying))\b/.test(t)) return "reading";
  if (/\b(?:meditat(?:e|ing|ion)|mindful|breath(?:ing)?)\b/.test(t)) return "mindfulness";
  if (/\b(?:code|program(?:ming)?|develop(?:ment)?|project|task|deliver|ship)\b/.test(t)) return "productivity";
  if (/\b(?:practice|lesson|course|class|skill|learn(?:ing)?)\b/.test(t)) return "learning";
  return "general";
}

/**
 * goalAwareActionCheck — secondary classification for goal-aligned RW messages.
 *
 * Returns true ONLY when the message:
 *  1. Is NOT a pure future intention statement
 *  2. Contains evidence of completed past effort
 *  3. Contains goal-type-aligned keywords
 *
 * Used to override TITAN's "Reflection Without Action" label when the user is
 * describing genuine past effort that semantically matches their active goal.
 */
function goalAwareActionCheck(goalType: string, message: string): boolean {
  const m = message.toLowerCase().trim();

  // Guard 1 — pure future intent: never qualifies as completed action
  if (/^(?:i(?:'m| am) going to|i(?:'ll| will) |i plan to|i need to|i should |i want to |tomorrow i|later i)\b/.test(m)) return false;

  // Guard 2 — "thinking about" / almost / wanted — NOT completed effort
  if (/\b(?:thought about|thinking about|considered|contemplated|wondering about|almost|nearly|wanted to|meant to)\b/.test(m)) return false;

  // Evidence of completed effort (past-tense / done markers)
  const hasEffort = [
    /\bi (?:journaled|wrote|reflected|logged|recorded|noted|documented|practiced|read|studied|meditated|exercised|ran|walked|worked|finished|completed|did)\b/i,
    /\b(?:just|already) (?:finished|completed|done|written|logged|journaled|reflected|read|practiced)\b/i,
    /\b(?:i've) (?:finished|completed|done|written|logged|journaled|reflected|read)\b/i,
    /\bspent \d+\s*(?:minutes?|hours?|mins?)\b/i,
    /\b(?:full|whole|entire|complete)\s+(?:page|session|entry|hour|chapter|book|workout|run)\b/i,
    /\b(?:done|finished|completed|accomplished|all done|wrapped up|got it done)\b/i,
    /\ball \d+\s+(?:words?|pages?|entries|sets|reps|miles?|chapters?)\b/i,
  ].some(p => p.test(m));

  if (!hasEffort) return false;

  // Goal-type keyword alignment
  const typeKw: Partial<Record<string, RegExp>> = {
    journaling:    /\b(?:journal(?:ed|ing|s)?|diary|wrote|writing|page|entry|entries|reflect(?:ed|ion)?|log(?:ged)?|note(?:d|s)?|writ(?:ten|e|ing)|session)\b/i,
    fitness:       /\b(?:workout|exercise|run|ran|walk(?:ed)?|gym|lift(?:ed)?|train(?:ed)?|reps|sets|miles?|steps?|yoga|swim(?:med)?)\b/i,
    reading:       /\b(?:read|reading|book|chapter|pages?|article|novel)\b/i,
    mindfulness:   /\b(?:meditat(?:ed|ion|ing)|breath(?:ed)?|mindful|calm(?:ed)?|relax(?:ed)?)\b/i,
    productivity:  /\b(?:complet(?:ed)?|task|deliver(?:ed)?|built|shipped|finished|done|worked on|project)\b/i,
    learning:      /\b(?:practiced?|lesson|class|course|studied|learned)\b/i,
  };

  const kw = typeKw[goalType];
  return kw ? kw.test(m) : false;
}

function stripSmartQuotes(text: string): string {
  return text
    .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'")
    .replace(/^["'\s]+/, "")
    .replace(/["'\s]+$/, "");
}

async function maybeInjectReassessmentNudge(userId: string): Promise<void> {
  const user = await storage.getUser(userId);
  if (!user || user.notifyAssessmentReminder === false) return;

  const cadenceMonths = user.assessmentReminderCadenceMonths ?? 3;
  if (cadenceMonths <= 0) return;

  const assessment = await storage.getLatestAssessment(userId);
  if (!assessment?.createdAt) return;

  const daysSinceAssessment = (Date.now() - new Date(assessment.createdAt).getTime()) / 86400000;
  if (daysSinceAssessment < cadenceMonths * 30) return;

  const lastSent = user.lastAssessmentReminderSentAt;
  if (lastSent && Date.now() - new Date(lastSent).getTime() < 24 * 3600000) return;

  const days = Math.floor(daysSinceAssessment);
  await storage.createMessage({
    userId,
    text: `It's been about ${days} days since your last check-in. Want to take a fresh assessment and see what's changed?`,
    sender: "jae",
  });
  await storage.updateUser(userId, { lastAssessmentReminderSentAt: new Date() } as any);
}

const DAILY_ENCOURAGEMENTS = [
  "Small steps still move you forward. What's one thing you can do today?",
  "Consistency over intensity — showing up today is enough.",
  "Every time you check in, you're building something real. Keep going.",
  "You don't need a perfect day. You need a present one.",
  "Progress isn't always visible, but it's always happening when you keep showing up.",
  "One choice at a time. That's all this is.",
  "You've shown up before. You can show up again today.",
];

// Jai's daily opening in Chat (at most once per 20h). With an active goal
// it's the latest step from Memory, asked about; with no goal, nothing here —
// the guided goal offer opens instead. DAILY_ENCOURAGEMENTS is only the
// fallback if the opening can't be built.
async function maybeInjectDailyEncouragement(userId: string): Promise<void> {
  const user = await storage.getUser(userId);
  if (!user || user.notifyDailyEncouragement === false) return;

  const lastSent = (user as any).lastDailyEncouragementSentAt;
  if (lastSent && Date.now() - new Date(lastSent).getTime() < 20 * 3600000) return;

  const goals = await storage.getActiveGoals(userId);
  if (goals.length === 0) {
    // No goal yet: the one exception is the 3-Day Journal's last step,
    // asked once, the next day (the goal offer follows it).
    const line = await buildJournalStepLine(userId, lastSent ? new Date(lastSent) : null).catch(() => null);
    if (!line) return;
    await storage.createMessage({ userId, text: line, sender: "jae" });
    await storage.updateUser(userId, { lastDailyEncouragementSentAt: new Date() } as any);
    return;
  }
  const opening = await buildOpeningLine(userId).catch(() => null);
  const text = opening ?? DAILY_ENCOURAGEMENTS[new Date().getDay() % DAILY_ENCOURAGEMENTS.length];
  await storage.createMessage({ userId, text, sender: "jae" });
  await storage.updateUser(userId, { lastDailyEncouragementSentAt: new Date() } as any);
}

// A user with no active goal gets Jai's goal offer when they open Chat — at
// most once per login session (re-offered after 12h in a long session).
const GOAL_OFFER_SESSION_GAP_MS = 12 * 3600000;
async function maybeOfferGoalSetup(req: Request, userId: string): Promise<void> {
  const session = req.session as any;
  const last = session?.goalOfferAt ? Number(session.goalOfferAt) : 0;
  if (last && Date.now() - last < GOAL_OFFER_SESSION_GAP_MS) return;
  if (!(await shouldOfferGoalSetup(userId))) return;
  if (session) session.goalOfferAt = Date.now();
  await startGoalSetup(userId, "chat");
}

async function maybeInjectWeeklySummaryToChat(userId: string): Promise<void> {
  const user = await storage.getUser(userId);
  if (!user || (user as any).notifyWeeklySummary === false) return;

  const lastSent = (user as any).lastWeeklySummaryChatAt;
  if (lastSent && Date.now() - new Date(lastSent).getTime() < 6 * 24 * 3600000) return;

  const latestReview = await storage.getLatestCompletedReview(userId);
  if (!latestReview?.completedAt) return;

  if (lastSent && new Date(lastSent) >= new Date(latestReview.completedAt)) return;

  const summary = (latestReview as any).weekSummary || (latestReview as any).summary;
  const focus = (latestReview as any).recommendedFocus;
  if (!summary) return;

  const text = `Here's a quick look at your week:\n\n${summary}${focus ? `\n\nFocus going forward: ${focus}` : ""}`;
  await storage.createMessage({ userId, text, sender: "jae" });
  await storage.updateUser(userId, { lastWeeklySummaryChatAt: new Date() } as any);
}


// ─── Stripe Webhook ───────────────────────────────────────────────────────
// Must be mounted before express.json() — Stripe signature verification
// requires the raw, unparsed request body. Drives the same state machine
// (computeStateTransition) used for Apple/Google receipt validation.
export function registerStripeWebhook(app: Express) {
  app.post(
    "/api/stripe/webhook",
    express.raw({ type: "application/json" }),
    async (req: Request, res: Response) => {
      const stripeKey = process.env.STRIPE_SECRET_KEY;
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

      if (!stripeKey || !webhookSecret) {
        console.warn(
          "[CONFIG_WARNING] Stripe webhook received but STRIPE_SECRET_KEY or " +
          "STRIPE_WEBHOOK_SECRET is not set. Set both to enable subscription sync."
        );
        return res.status(503).json({ message: "Webhook not configured" });
      }

      const Stripe = (await import("stripe")).default;
      const stripe = new Stripe(stripeKey, { apiVersion: "2025-04-30.basil" } as any);

      let event: any;
      try {
        const signature = req.headers["stripe-signature"];
        event = stripe.webhooks.constructEvent(req.body, signature as string, webhookSecret);
      } catch (err: any) {
        console.error("[STRIPE] Webhook signature verification failed:", err?.message || err);
        return res.status(400).json({ message: "Invalid signature" });
      }

      try {
        switch (event.type) {
          case "checkout.session.completed": {
            const session = event.data.object;

            // One-time 7-Day Rebuild purchase (PRICING.rebuildProgramCents) — grants Rebuild access, no subscription.
            if (session.mode === "payment" && session.metadata?.purchase === "rebuild") {
              const buyerId = session.client_reference_id || session.metadata?.userId;
              if (!buyerId) {
                console.error("[STRIPE] Rebuild checkout.session.completed missing userId reference");
                break;
              }
              if (session.payment_status !== "paid") {
                console.warn(`[STRIPE] Rebuild checkout completed but payment_status=${session.payment_status}; access not granted`);
                break;
              }
              const buyer = await storage.getUser(buyerId);
              if (!buyer) break;
              await storage.updateUser(buyerId, {
                hasPaidRebuild: true,
                ...(session.customer ? { stripeCustomerId: session.customer as string } : {}),
              } as any);
              console.log(`[STRIPE] Rebuild purchase recorded for user ${buyerId.slice(0, 8)}***`);
              break;
            }

            if (session.mode !== "subscription") break;

            const userId = session.client_reference_id || session.metadata?.userId;
            if (!userId) {
              console.error("[STRIPE] checkout.session.completed missing userId reference");
              break;
            }

            const user = await storage.getUser(userId);
            if (!user) break;

            const subscription: any = await stripe.subscriptions.retrieve(session.subscription as string);
            const periodEnd = getSubscriptionPeriodEnd(subscription);
            if (!periodEnd) {
              console.error(`[STRIPE_ACTION_NEEDED] checkout.session.completed: no valid period end on subscription ${subscription?.id}; user ${userId.slice(0, 8)}*** paid but was NOT activated`);
              break;
            }
            const productId = subscription.items?.data?.[0]?.price?.id;

            const transition = computeStateTransition(user.subscriptionState as any, {
              platform: "STRIPE",
              type: "subscription_created",
              subscriptionId: subscription.id,
              productId,
              expiresAt: periodEnd,
            });

            await storage.updateUser(userId, {
              ...transition,
              stripeCustomerId: session.customer as string,
            } as any);

            console.log(`[STRIPE] Subscription activated for user ${userId.slice(0, 8)}***`);
            await recordSubscriptionStarted(userId).catch(() => {});
            break;
          }

          case "invoice.payment_succeeded": {
            const invoice = event.data.object;
            // The first invoice on a new subscription is already handled by
            // checkout.session.completed — only react to renewals here.
            if (invoice.billing_reason === "subscription_create") break;

            const user = await storage.getUserByStripeCustomerId(invoice.customer as string);
            if (!user) break;

            const subscriptionId = getInvoiceSubscriptionId(invoice);
            if (!subscriptionId) {
              console.error(`[STRIPE_ACTION_NEEDED] invoice.payment_succeeded: no subscription on invoice ${invoice?.id}; renewal NOT recorded for user ${user.id.slice(0, 8)}***`);
              break;
            }
            const subscription: any = await stripe.subscriptions.retrieve(subscriptionId);
            const periodEnd = getSubscriptionPeriodEnd(subscription);
            if (!periodEnd) {
              console.error(`[STRIPE_ACTION_NEEDED] invoice.payment_succeeded: no valid period end on subscription ${subscriptionId}; renewal NOT recorded for user ${user.id.slice(0, 8)}***`);
              break;
            }

            const transition = computeStateTransition(user.subscriptionState as any, {
              platform: "STRIPE",
              type: "subscription_renewed",
              expiresAt: periodEnd,
            });

            await storage.updateUser(user.id, transition as any);
            console.log(`[STRIPE] Subscription renewed for user ${user.id.slice(0, 8)}***`);
            break;
          }

          case "invoice.payment_failed": {
            const invoice = event.data.object;
            const user = await storage.getUserByStripeCustomerId(invoice.customer as string);
            if (!user) break;

            const transition = computeStateTransition(user.subscriptionState as any, {
              platform: "STRIPE",
              type: "payment_failed",
            });

            await storage.updateUser(user.id, transition as any);
            console.log(`[STRIPE] Payment failed for user ${user.id.slice(0, 8)}***`);

            // Billing & Subscription Agent (Phase 4) — dunning sequence.
            // Additive to the state transition above; never blocks the
            // webhook ack even if the email send itself fails.
            await recordAndDunFailedPayment(user.id).catch((err) => {
              console.error("[BILLING] dunning error:", err);
            });
            break;
          }

          case "customer.subscription.updated": {
            const subscription = event.data.object as any;
            const user = await storage.getUserByStripeCustomerId(subscription.customer as string);
            if (!user) break;

            const periodEnd = getSubscriptionPeriodEnd(subscription);
            if (!periodEnd) {
              console.error(`[STRIPE_ACTION_NEEDED] customer.subscription.updated: no valid period end on subscription ${subscription?.id}; change NOT recorded for user ${user.id.slice(0, 8)}***`);
              break;
            }

            if (subscription.cancel_at_period_end) {
              const transition = computeStateTransition(user.subscriptionState as any, {
                platform: "STRIPE",
                type: "subscription_canceled",
                expiresAt: periodEnd,
              });
              await storage.updateUser(user.id, transition as any);
              await recordCancellationRequested(user.id).catch(() => {});
            } else if (subscription.status === "active" && user.subscriptionState !== "PREMIUM_ACTIVE") {
              const transition = computeStateTransition(user.subscriptionState as any, {
                platform: "STRIPE",
                type: "payment_recovered",
                expiresAt: periodEnd,
              });
              await storage.updateUser(user.id, transition as any);
              await recordPaymentRecovered(user.id).catch(() => {});
            }
            break;
          }

          case "customer.subscription.deleted": {
            const subscription = event.data.object as any;
            const user = await storage.getUserByStripeCustomerId(subscription.customer as string);
            if (!user) break;

            await storage.updateUser(user.id, {
              subscriptionState: "PREMIUM_EXPIRED",
              subscriptionTier: "lite",
            } as any);
            console.log(`[STRIPE] Subscription ended for user ${user.id.slice(0, 8)}***`);
            break;
          }

          default:
            break;
        }

        return res.json({ received: true });
      } catch (err: any) {
        console.error("[STRIPE] Webhook handling error:", err?.message || err);
        return res.status(500).json({ message: "Webhook processing error" });
      }
    }
  );
}

// HARDAWAYAI accounts (and anyone on the pacing tester list) may wipe their
// own account back to brand new from Profile.
function canStartOver(email: string | null | undefined): boolean {
  if (!email) return false;
  return email.trim().toLowerCase().endsWith("@hardawayai.com") || isPacingTester(email, process.env.JOURNAL_PACING_SKIP_EMAILS);
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {

  registerObjectStorageRoutes(app);

  app.use("/api/users", requireAuth);
  app.use("/api/goals", requireAuth);

  // Ownership enforcement: any route using :userId param must belong to the session user
  app.param("userId", (req: Request, res: Response, next: NextFunction, value: string) => {
    if (req.session?.userId !== value) {
      return res.status(403).json({ message: "Forbidden" });
    }
    return next();
  });

  app.get("/api/users/:id", async (req, res) => {
    if (!assertOwns(req, res, req.params.id)) return;
    const user = await storage.getUser(req.params.id);
    if (!user) return res.status(404).json({ message: "User not found" });

    const effective = deriveEffectiveState(user);
    if (effective.subscriptionState !== user.subscriptionState || effective.subscriptionTier !== user.subscriptionTier) {
      await storage.updateUser(user.id, {
        subscriptionState: effective.subscriptionState,
        subscriptionTier: effective.subscriptionTier,
      } as any);
    }

    return res.json({
      ...user,
      subscriptionState: effective.subscriptionState,
      subscriptionTier: effective.subscriptionTier,
      subscriptionBadge: getSubscriptionBadge(user),
      trialDaysRemaining: getTrialDaysRemaining(user),
      featureLimits: getFeatureLimits({ ...user, ...effective } as any),
      canStartOver: canStartOver(user.email),
    });
  });

  app.patch("/api/users/:id", async (req, res) => {
    if (!assertOwns(req, res, req.params.id)) return;
    const safeUpdates = Object.fromEntries(
      Object.entries(req.body).filter(([k]) => !PROTECTED_USER_FIELDS.has(k))
    );
    const user = await storage.updateUser(req.params.id, safeUpdates);
    if (!user) return res.status(404).json({ message: "User not found" });
    return res.json(user);
  });

  app.get("/api/users/:userId/messages", async (req, res) => {
    const userId = req.params.userId;
    await Promise.all([
      maybeInjectReassessmentNudge(userId),
      maybeInjectDailyEncouragement(userId),
      maybeInjectWeeklySummaryToChat(userId),
      maybeInjectRetentionNudge(userId),
    ]);
    await maybeOfferGoalSetup(req, userId).catch((err) => console.error("[GOAL_SETUP] offer error:", err));
    const msgs = await storage.getMessages(userId);
    return res.json(msgs);
  });

  // "Enter the Mustard Seed App" (journal completion): Jai's welcome in Chat,
  // offering the tour or the first goal (once).
  app.post("/api/users/:userId/journal-welcome", async (req, res) => {
    try {
      const message = await postJournalWelcome(req.params.userId);
      // The welcome already offers the goal; don't stack the goal offer on it.
      (req.session as any).goalOfferAt = Date.now();
      return res.json({ posted: !!message });
    } catch (err) {
      console.error("[TOUR] welcome error:", err);
      return res.status(500).json({ message: "Couldn't post the welcome." });
    }
  });

  // "Plant this as my first goal" (journal completion) — opens Jai's guided
  // setup in Chat with a goal suggested from their Memory.
  app.post("/api/users/:userId/goal-setup/start", async (req, res) => {
    try {
      const userId = req.params.userId;
      if ((await storage.getActiveGoals(userId)).length > 0) return res.json({ started: false, reason: "has_goal" });
      const source = req.body?.source === "journal" ? "journal" : "chat";
      const message = await startGoalSetup(userId, source);
      (req.session as any).goalOfferAt = Date.now();
      return res.json({ started: true, message });
    } catch (err) {
      console.error("[GOAL_SETUP] start error:", err);
      return res.status(500).json({ message: "Couldn't start goal setup." });
    }
  });

  app.post("/api/users/:userId/messages", async (req, res) => {
    try {
      const userId = req.params.userId;
      const rawText = stripSmartQuotes(String(req.body?.text ?? "").trim());
      const clientLocalDate: string | undefined = req.body?.localDate;
      const clientTimezone: string | undefined = req.body?.userTimezone;
      if (!rawText) return res.status(400).json({ message: "Text is required" });

      const userMsg = await storage.createMessage({ userId, text: rawText, sender: "user" });

      await storage.refreshShowUpStreak(userId);
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      // ─── Trust & Safety Agent (Agent 01) — runs first, before any other branch ───
      const safetyRecentMessages = await storage.getMessages(userId);
      const safetyResult = await evaluateMessage(
        userId,
        rawText,
        safetyRecentMessages.slice(-8).map((m) => ({ sender: m.sender, text: m.text })),
        "chat"
      );
      if (safetyResult.triggered && safetyResult.responseText) {
        const safeMsg = await storage.createMessage({ userId, text: safetyResult.responseText, sender: "jae" });
        return res.json({ userMessage: userMsg, jaeMessage: safeMsg, safetyTriggered: true });
      }

      // ─── Moment Reader: read the last message before any other branch ───
      const moment = await readMoment(rawText, safetyRecentMessages.slice(-8).map((m) => ({ sender: m.sender, text: m.text })));
      const lastJai = [...safetyRecentMessages].reverse().find((m) => m.sender === "jae")?.text ?? "";
      console.log(`[MOMENT] state=${moment.state} tension=${moment.tension} intent=${moment.intent} streak=${moment.hostileStreak}${moment.stake ? ` stake="${moment.stake}"` : ""}`);

      // After a crisis-resources reply, pushback ("where did that come from?",
      // "I didn't say anything about suicide") is answered by Jai in plain
      // words (see afterSafety in jaeCoach), never with a template.
      const lastJaiIdx = safetyRecentMessages.map((m) => m.sender).lastIndexOf("jae");
      if (CORRECTION.test(rawText) && moment.state !== "correction") moment.state = "correction";
      const pushback = ["correction", "app_question", "frustrated_at_jai", "hostile", "doubt"].includes(moment.state)
        || /\b(where did (that|this) come from|why did you (say|send|ask)|what was that( about)?|what('?s| is) (that|988)|why are you asking|huh\??$|wtf)\b/i.test(rawText);
      // Only a real safety reply counts (not Jai explaining what 988 is).
      const lastWasSafety = /741741|heavier than what I'm built|something heavier going on|do you mean you're done with the app/.test(lastJai);
      const afterSafety = pushback && lastWasSafety
        ? ([...safetyRecentMessages.slice(0, Math.max(0, lastJaiIdx))].reverse().find((m) => m.sender === "user")?.text ?? "")
        : "";
      const angerNearby = moment.state === "frustrated_at_jai" || moment.state === "hostile"
        || safetyRecentMessages.filter((m) => m.sender === "user").slice(-3, -1).some((m) => {
          const s2 = readMomentByWords(m.text).state;
          return s2 === "frustrated_at_jai" || s2 === "hostile";
        });

      // ─── "Why are you recording my responses?" — a plain, true answer ───
      if (RECORDING_QUESTION.test(rawText)) {
        const msg = await storage.createMessage({ userId, sender: "jae", text: RECORDING_ANSWER });
        return res.json({ userMessage: userMsg, jaeMessage: msg });
      }

      // ─── App tour buttons, or asking for the tour (server/tour.ts) ───
      const tourMsgs = await handleTourTurn(userId, rawText);
      if (tourMsgs && tourMsgs.length > 0) {
        return res.json({ userMessage: userMsg, jaeMessage: tourMsgs[tourMsgs.length - 1] });
      }

      // ─── Guided goal setup — while it's open, Jai's first priority ───
      // "That's not my goal, my goal is X" / "my why is Y" / a proposed fix + "yes".
      const goalFix = await fixGoalFromChat(userId, rawText, safetyRecentMessages.filter((m) => m.sender === "user").map((m) => m.text)).catch((err) => { console.error("[GOAL] fixGoalFromChat:", err); return null; });
      if (goalFix) {
        const msg = await storage.createMessage({ userId, sender: "jae", text: goalFix });
        return res.json({ userMessage: userMsg, jaeMessage: msg });
      }
      // "plant the damn thing" / "now set the goal": plant it now, if no goal yet.
      const planted = moment.intent === "finish_goal"
        ? await plantFromChat(userId, rawText, safetyRecentMessages.filter((m) => m.sender === "user").map((m) => m.text), moment.stake, { localDate: clientLocalDate, userTimezone: clientTimezone }).catch((err) => { console.error("[GOAL] plantFromChat:", err); return null; })
        : null;
      const setupReply = planted ?? await handleGoalSetupTurn(userId, rawText, { localDate: clientLocalDate, userTimezone: clientTimezone }, moment);
      if (setupReply) {
        const setupMsg = await storage.createMessage({ userId, text: setupReply.text, sender: "jae", messageType: setupReply.messageType });
        // Setup done: once, offer to save the journal's main struggle.
        // The struggle offer only at a calm (green) moment, after the planted
        // message; the reply shown is the planted message itself.
        if (setupReply.finished && moment.tension === "green") await postStruggleOffer(userId).catch(() => null);
        return res.json({ userMessage: userMsg, jaeMessage: setupMsg, ...(setupReply.plantedGoalId ? { goalPlanted: true } : {}) });
      }

      // ─── A photo waiting on "Did you make or change this today?" ───
      const photoReply = await resolveHeldPhotoReply(userId, rawText);
      if (photoReply) {
        const photoMsg = await storage.createMessage({ userId, text: photoReply.text, sender: "jae" });
        return res.json({ userMessage: userMsg, jaeMessage: photoMsg, ...(photoReply.waterAwarded ? { photoWaterAwarded: true } : {}) });
      }

      // First name only, and never an email typed into the Name field.
      const name = ((user.name || "").trim().split(/\s+/)[0] || "").replace(/^.*@.*$/, "");
      const obstacle = user.struggles?.length ? user.struggles[0] : "";
      const waterLevel = user.waterLevel ?? 0;
      const treeStage = user.treeStage ?? 1;
      const streak = user.streak ?? 0;
      const greeting = name ? `${name}, ` : "";

      const activeGoals = await storage.getActiveGoals(userId);
      const targetedGoal = activeGoals.find((g) => g.goalType === "targeted");
      const untargetedGoal = activeGoals.find((g) => g.goalType === "untargeted");
      const goal = targetedGoal?.title || untargetedGoal?.title || "";
      const goalSummary = [
        targetedGoal ? `Targeted: "${targetedGoal.title}"` : null,
        untargetedGoal ? `Identity: "${untargetedGoal.title}"` : null,
      ].filter(Boolean).join(" | ") || "";

      const textLower = rawText.toLowerCase();
      let jaeText = "";

      const trimmedLower = textLower.trim();
      const isGoalTypeConfirm = /^(targeted|target|identity)$/i.test(trimmedLower);
      if (isGoalTypeConfirm) {
        const recentMessages = await storage.getMessages(userId);
        const cutoff = new Date(Date.now() - 4 * 60 * 60 * 1000); // 4-hour recency window
        const recentJae = recentMessages
          .filter(m => m.sender === "jae" && new Date(m.createdAt!).getTime() > cutoff.getTime())
          .sort((a, b) => new Date(b.createdAt!).getTime() - new Date(a.createdAt!).getTime())
          .slice(0, 5);
        const clarificationMsg = recentJae.find(m => m.text.includes('a **targeted goal**'));
        if (clarificationMsg) {
          const pendingMatch = clarificationMsg.text.match(/Is "(.+?)" a \*\*targeted goal\*\*/);
          if (pendingMatch) {
            const pendingGoalText = pendingMatch[1];
            const chosenType = (trimmedLower === "targeted" || trimmedLower === "target") ? "targeted" as const : "untargeted" as const;

            const existingOfType = activeGoals.find((g) => g.goalType === chosenType);
            if (existingOfType) {
              const typeLabel = chosenType === "targeted" ? "targeted goal" : "identity goal";
              jaeText = `${greeting}you already have an active ${typeLabel}: "${existingOfType.title}". Complete or archive it first.`;
              const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
              return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
            }

            const limits = getFeatureLimits(user);
            if (activeGoals.length >= limits.maxGoals) {
              jaeText = `${greeting}you've reached your goal limit. Upgrade to Premium or archive an existing goal first.`;
              const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
              return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
            }

            const planted = await plantGoal(userId, {
              goalType: chosenType, title: pendingGoalText,
              localDate: clientLocalDate || todayStr(), userTimezone: clientTimezone,
            });
            if (!planted.ok) {
              const jaeMsg = await storage.createMessage({ userId, text: `${greeting}${planted.message}`, sender: "jae" });
              return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
            }

            const typeLabel = chosenType === "targeted" ? "Targeted Goal" : "Identity Goal";
            jaeText = `${greeting}${typeLabel} planted: "${pendingGoalText}".\n\nYour goal has been planted. Check the Growth tab to see your seed. Every action you take from here adds water and helps it grow.`;
            const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
            return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
          }
        }
        // No valid pending goal clarification found within recency window → explicit fallback
        // Prevents GPT-4o from hallucinating a "goal saved" confirmation
        jaeText = `${greeting}I don't have a recent goal waiting to be confirmed. To plant a goal, just say something like: "save: my goal is to [your goal]" and I'll get it started.`;
        const fallbackMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
        return res.json({ userMessage: userMsg, jaeMessage: fallbackMsg });
      }

      const asksStage = /what('?s| is) my stage/i.test(textLower) || /my stage/i.test(textLower) || /current stage/i.test(textLower);
      const asksFocus = /what should i focus/i.test(textLower) || /focus.*week/i.test(textLower) || /what should i do today/i.test(textLower);
      const asksWeakest = /weakest.*heartbeat/i.test(textLower) || /which heartbeat/i.test(textLower) || /where.*weakest/i.test(textLower);
      const asksSmallStep = /one small step/i.test(textLower) || /small step.*today/i.test(textLower) || /give me.*step/i.test(textLower);

      if (asksStage || asksFocus || asksWeakest || asksSmallStep) {
        const assessment = await storage.getLatestAssessment(userId);
        if (assessment) {
          const answers = assessment.answers as number[];
          const stageEmoji: Record<string, string> = { seed: "🌱", sprout: "🌿", growth: "🌳", bloom: "🌸" };
          const stageName = assessment.stage.charAt(0).toUpperCase() + assessment.stage.slice(1);
          const emoji = stageEmoji[assessment.stage] || "";
          const weakest = getWeakestHeartbeat(answers);

          const wl = weakest.label;
          const ws = weakest.score.toFixed(1);

          if (asksStage) {
            const goalParts = [
              targetedGoal ? `Targeted: "${targetedGoal.title}"` : null,
              untargetedGoal ? `Identity: "${untargetedGoal.title}"` : null,
            ].filter(Boolean);
            const goalRef = goalParts.length > 0 ? ` Goals: ${goalParts.join(", ")}.` : "";
            const stageActions = [
              "Keep building from here.",
              "Stay on this path.",
              "You've earned this ground. Hold it.",
              "This is where you sharpen everything.",
              "Now use this stage. Don't just sit in it.",
              "Own this position. Build from it.",
              "The ground under you is solid. Push forward.",
              "This stage isn't a label. It's a launchpad.",
              "You're not stuck here. You're grounded here.",
              "What you do at this stage defines the next one.",
              "Use this stage as fuel.",
              "This is your operating level. Work it.",
              "The stage is set. Your move.",
              "Every stage is a checkpoint. You've earned this one.",
              "You know where you stand. That's an advantage.",
            ];
            const stageQuestions = [
              "What's one move you're making today?",
              "What will you do with this stage today?",
              "How are you going to push forward from here?",
              "What's the next step worth taking?",
              "What action does this stage call for?",
              "How do you want to show up at this stage?",
              "What would make this stage feel productive?",
              "What does progress look like from here?",
              "What's one thing you can do to keep building?",
              "If this stage had one assignment, what would you make it?",
              "What part of this stage challenges you most?",
              "What will today's version of you contribute to the next stage?",
              "How can you make the most of where you are right now?",
              "What's the highest-value action for this stage?",
              "What would someone thriving at this stage do today?",
            ];
            jaeText = `${greeting}you're in **${stageName}** ${emoji}.${goalRef} Focus: ${wl}.\n${pick(stageActions)}\n\n${pick(stageQuestions)}`;
          } else if (asksFocus) {
            const focusFrames = [
              `${wl} is your lowest heartbeat — ${ws} out of 5. That's not a weakness. It's a signal.`,
              `${wl} is sitting at ${ws} out of 5. That's your growth edge right now.`,
              `your focus area is ${wl} — ${ws} out of 5. This is where small effort compounds fastest.`,
              `${wl} scored ${ws} out of 5. That's the heartbeat that needs you most.`,
              `right now, ${wl} is at ${ws}. That's where your energy will have the biggest return.`,
              `the data says ${wl} — ${ws} out of 5. That's where the real opportunity is.`,
              `${wl} is the lowest signal at ${ws} out of 5. Time to address it.`,
              `your check-in flagged ${wl} at ${ws}. That's the focus.`,
              `${ws} on ${wl}. Not bad — but it's your floor. Let's raise it.`,
              `${wl} came in at ${ws}. The score tells you where to invest.`,
              `the weakest signal right now is ${wl} at ${ws}. That's your leverage point.`,
              `${wl} at ${ws} out of 5. It's the heartbeat with the most room to grow.`,
              `your ${wl} heartbeat is sitting at ${ws}. It's the quiet one asking for your attention.`,
              `at ${ws}, ${wl} is the area with the widest gap to close.`,
              `${wl}, ${ws} out of 5. This number moves when you move.`,
            ];
            const focusActions = [
              `Five minutes on ${wl} today will compound.`,
              `One focused action on ${wl} today — that's the assignment.`,
              `Put some energy into ${wl} today. Even something small.`,
              `Give ${wl} ten minutes of real attention.`,
              `Direct your next effort toward ${wl}.`,
              `Start the day with ${wl} in mind.`,
              `One concrete step on ${wl} today. Keep it simple.`,
              `Name one thing you can do for ${wl} before tonight.`,
              `Invest in ${wl} today. The return will compound.`,
              `Give ${wl} something tangible today — not a plan, an action.`,
              `${wl} improves when you show up for it. Start today.`,
              `One small rep on ${wl}. That's the play.`,
              `Put ${wl} first today, even if it's just for a few minutes.`,
              `Today's challenge: one move on ${wl}. That's it.`,
              `Feed ${wl} with one deliberate action.`,
            ];
            const focusQuestions = [
              "What does that look like for you?",
              "What's one thing you can do for that today?",
              "How will you show up for that this week?",
              "Where can you start?",
              "What does progress on that feel like?",
              "What's the smallest version of that effort?",
              "When today can you carve out time for that?",
              "What would a focused five minutes on that look like?",
              "What's the first step that comes to mind?",
              "How would you measure progress there this week?",
              "What's one thing you've tried before that worked?",
              "What's the easiest entry point?",
              "What would feel like a win in that area?",
              "If you could only do one thing for it, what would it be?",
              "What part of that feels most within reach today?",
            ];
            jaeText = `${greeting}${pick(focusFrames)}\n${pick(focusActions)}\n\n${pick(focusQuestions)}`;
          } else if (asksWeakest) {
            const weakFrames = [
              `${wl} is at ${ws} out of 5. That's where the biggest growth lives.`,
              `${wl} came in at ${ws} out of 5. That's your opening.`,
              `your lowest heartbeat is ${wl} — ${ws} out of 5. This is the one to watch.`,
              `${wl} scored ${ws} out of 5. Every point you raise here changes the whole picture.`,
              `${wl} at ${ws}. It's your lowest — and your highest-leverage area.`,
              `right now, ${wl} is the gap at ${ws} out of 5.`,
              `your check-in shows ${wl} at ${ws}. That's the floor. Let's raise it.`,
              `${ws} on ${wl}. Not the end — it's the beginning of something.`,
              `${wl} needs the most work at ${ws} out of 5. That's also where the most growth waits.`,
              `the weakest heartbeat right now is ${wl}, sitting at ${ws}.`,
              `${wl}, ${ws} out of 5. This one has the most room to move.`,
              `your lowest signal is ${wl} — ${ws}. Raising it even slightly shifts everything.`,
              `at ${ws}, ${wl} is asking for attention. And that attention will pay off.`,
              `${wl} is the one lagging at ${ws}. But lagging means room to run.`,
              `the data points to ${wl} at ${ws}. That's where the breakthrough starts.`,
            ];
            const weakActions = [
              "Let's sharpen it.",
              "Time to put some work in there.",
              "Small, steady effort on this will shift everything.",
              "This is where your focus pays off most.",
              "One action there today moves the needle.",
              "Start with the smallest step you can take on this.",
              "Give it something real — not a promise, an action.",
              "Progress here changes the score and the trajectory.",
              "Work on this one, and the others benefit too.",
              "Today's effort on this area is tomorrow's evidence.",
              "Even a few minutes here creates momentum.",
              "This is the area worth your best effort.",
              "Focus here and you'll feel the difference everywhere.",
              "It's low, but it's not stuck. You can move it.",
              "The gap is the opportunity. Close it one step at a time.",
            ];
            const weakQuestions = [
              "What's one thing you can do this week to raise that number?",
              "What would moving that number up by even half a point look like?",
              "Where do you want to start?",
              "What's one action that would strengthen this?",
              "What's the first step that comes to mind?",
              "How can you build on this starting today?",
              "What would a stronger version of this heartbeat look like for you?",
              "If you gave this one area full focus for a week, what would you do?",
              "What's the most impactful thing you could try here?",
              "What does one step forward look like for this heartbeat?",
              "What would be different if this score went up by a point?",
              "How can you turn this into your strongest area over time?",
              "What's one experiment you could run on this?",
              "Where is the gap you feel most in your day-to-day?",
              "What change, even small, would you notice if this improved?",
            ];
            jaeText = `${greeting}${pick(weakFrames)}\n${pick(weakActions)}\n\n${pick(weakQuestions)}`;
          } else if (asksSmallStep) {
            const stepFrames = [
              `you're in ${stageName} ${emoji}. ${weakest.label} needs attention.`,
              `${stageName} ${emoji} stage. ${weakest.label} is the priority.`,
              `you're at ${stageName} ${emoji}, and ${wl} is where the next breakthrough lives.`,
              `${stageName} ${emoji}. Your focus: ${wl}.`,
              `at ${stageName} ${emoji}, the best move is something small for ${wl}.`,
              `you're in ${stageName} ${emoji}. The data points to ${wl}.`,
              `${stageName} ${emoji} with ${wl} as the target. Here's the play.`,
              `your stage is ${stageName} ${emoji}. Your growth edge: ${wl}.`,
              `${stageName} ${emoji}. ${wl} is the heartbeat to feed today.`,
              `at ${stageName} ${emoji}, one small action on ${wl} will compound.`,
              `${stageName} ${emoji}. Let's direct today's energy toward ${wl}.`,
              `you're at ${stageName} ${emoji}. The signal says: ${wl}.`,
              `${stageName} ${emoji}. And ${wl} is waiting for your effort.`,
              `your check-in says ${stageName} ${emoji}. ${wl} is where the work is.`,
              `${stageName} ${emoji}. One move on ${wl} — that's the whole plan.`,
            ];
            const stepActions = [
              `One move: five minutes on ${wl}.`,
              `Spend a few minutes on ${wl} today. That's the whole play.`,
              `Give ${wl} one focused effort — even something small shifts the score.`,
              `Five minutes of real effort on ${wl}. No more, no less.`,
              `Pick one action for ${wl}. Keep it simple.`,
              `Do one concrete thing for ${wl} today.`,
              `Today's step: anything that feeds ${wl}.`,
              `Make your next move about ${wl}. Start small.`,
              `One deliberate rep on ${wl} — that's the assignment.`,
              `Direct your next five minutes at ${wl}. Start now.`,
              `Put ${wl} first. One action. Done.`,
              `${wl} gets stronger with one focused moment. Give it that.`,
              `Name one thing you can do for ${wl}. Then do it.`,
              `Start with ${wl}. Keep it to one step.`,
              `The step is: one real action on ${wl} today.`,
            ];
            const stepQuestions = [
              "What will you choose?",
              "What's it going to be?",
              "What action fits your day?",
              "How will you spend those minutes?",
              "What comes to mind first?",
              "What's the easiest version of that?",
              "What step can you take right now?",
              "What does that look like for you today?",
              "What's the simplest action you can commit to?",
              "What feels doable right now?",
              "How will you get started?",
              "What's one concrete thing you can do in the next hour?",
              "Where in your day can you fit this in?",
              "What would the smallest win look like here?",
              "If you only had five minutes, what would you do for this?",
            ];
            jaeText = `${greeting}${pick(stepFrames)}\n${pick(stepActions)}\n\n${pick(stepQuestions)}`;
          }

          const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
          return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
        } else {
          const noAssessmentMessages = [
            `${greeting}I need your Self Check-In first. Without it, I'm guessing — and that's not how we work. Take it, and I'll know exactly where to coach you.`,
            `${greeting}we haven't done the Self Check-In yet. I need that to give you real guidance. Complete it, and we'll have something to work with.`,
            `${greeting}before I can point you anywhere useful, I need your Self Check-In. That's where the real data comes from.`,
            `${greeting}no check-in data yet. I'm not going to guess — take the Self Check-In so I can coach you with real numbers.`,
            `${greeting}I work best with real data. Your Self Check-In gives me that. Take it first, then we'll talk strategy.`,
            `${greeting}without the Self Check-In, I'm flying blind. Complete it and I'll know exactly where to focus.`,
            `${greeting}the Self Check-In is step one. I can't give you real direction without real data.`,
            `${greeting}let's get your baseline. Take the Self Check-In first — then I'll know your stage, your heartbeats, and where to push.`,
            `${greeting}I need to see your heartbeat scores before I coach you. The Self Check-In takes a few minutes. Let's do that first.`,
            `${greeting}can't give you specifics without the Self Check-In. Once you take it, every response I give will be grounded in your data.`,
            `${greeting}your check-in data is missing. I need it to coach you properly. Take the Self Check-In and I'll have your heartbeat map.`,
            `${greeting}no heartbeat data on file yet. The Self Check-In changes that. Complete it so I can speak to your actual strengths and gaps.`,
            `${greeting}I don't have your numbers yet. Take the Self Check-In — it gives me your stage, your focus area, and your growth edge.`,
            `${greeting}right now I'm coaching in the dark. The Self Check-In lights up the picture. Take it and we'll get specific.`,
            `${greeting}the Self Check-In takes a few minutes but it changes everything I can do for you. Complete it first.`,
          ];
          jaeText = pick(noAssessmentMessages);
          const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
          return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
        }
      }

      const asksGoal =
        /repeat.*goal/i.test(textLower) ||
        /what('?s| is) my goal/i.test(textLower) ||
        /my goal\??$/i.test(textLower) ||
        /remind me.*goal/i.test(textLower);

      const asksObstacle =
        /what.*gets in the way/i.test(textLower) ||
        /main obstacle/i.test(textLower) ||
        /what('?s| is) my obstacle/i.test(textLower) ||
        /my struggle/i.test(textLower) ||
        /remind me.*obstacle/i.test(textLower);

      const goalSavePatterns = [
        { re: /^save:\s*(.+)/i, extract: 1 },
        { re: /^set goal:\s*(.+)/i, extract: 1 },
        { re: /^plant goal:\s*(.+)/i, extract: 1 },
        { re: /^plant identity:\s*(.+)/i, extract: 1, forceIdentity: true },
        { re: /^set identity goal:\s*(.+)/i, extract: 1, forceIdentity: true },
        { re: /^my goal is\s+(.+)/i, extract: 1 },
        // Natural language variants
        { re: /^i want to set (?:a )?goal (?:to |for )?(.+)/i, extract: 1 },
        { re: /^i(?:'d| would) like to set (?:a )?goal (?:to |for )?(.+)/i, extract: 1 },
        { re: /^i want to create (?:a )?goal (?:to |for )?(.+)/i, extract: 1 },
        { re: /^(?:create|add) (?:a )?goal:?\s*(.+)/i, extract: 1 },
        { re: /^(?:i want to )?plant (?:a )?(?:new )?goal:?\s*(.+)/i, extract: 1 },
        { re: /^(?:my goal|my new goal) (?:is|will be):?\s*(.+)/i, extract: 1 },
        { re: /^set (?:a )?goal:?\s*(.+)/i, extract: 1 },
      ];

      let goalSaveMatch: { text: string; forceIdentity?: boolean } | null = null;
      for (const p of goalSavePatterns) {
        const m = rawText.match(p.re);
        if (m && m[p.extract]) {
          goalSaveMatch = { text: m[p.extract].trim().replace(/[.!?,]+$/, ""), forceIdentity: !!(p as any).forceIdentity };
          break;
        }
      }

      const isSave =
        /save that/i.test(textLower) ||
        /remember this/i.test(textLower);

      const isGoalSave = !!goalSaveMatch && !isSave;

      const isLog =
        /^log:/i.test(textLower) ||
        /^logged:/i.test(textLower) ||
        // Whole words only: "I didn't say…" / "i didnt" are not reported actions.
        /^i (did|walked|ran|worked out|trained|lifted|completed|finished|read|wrote|practiced)\b(?!n'?t)/i.test(textLower) ||
        /today i (did|walked|ran|worked out|trained|lifted|completed|finished|read|wrote|practiced)\b(?!n'?t)/i.test(textLower);

      // Canned branches step aside when the moment needs a real answer.
      const answerMoment = ANSWER_THE_MOMENT.has(moment.state);
      // Goal/obstacle questions are answered by Jai from the real goal state
      // (jaeCoach GOAL STATE), not from canned status lines.
      const cannedGoalStatus = false;
      if (cannedGoalStatus && (asksGoal || asksObstacle) && !answerMoment) {
        let goalStatusText = "";
        if (targetedGoal && untargetedGoal) {
          const goalBothPresent = [
            `you have two active goals. Targeted: "${targetedGoal.title}". Identity: "${untargetedGoal.title}"`,
            `here's what's on the board. Targeted goal: "${targetedGoal.title}". Identity goal: "${untargetedGoal.title}"`,
            `two goals locked in. "${targetedGoal.title}" (targeted) and "${untargetedGoal.title}" (identity)`,
            `your targeted goal is "${targetedGoal.title}" and your identity goal is "${untargetedGoal.title}"`,
            `"${targetedGoal.title}" is your outcome goal. "${untargetedGoal.title}" is your identity goal`,
          ];
          goalStatusText = pick(goalBothPresent);
        } else if (targetedGoal) {
          const goalTargetedOnly = [
            `your targeted goal is "${targetedGoal.title}". No identity goal planted yet — consider adding one`,
            `"${targetedGoal.title}" is locked in as your targeted goal. You could also plant an identity goal`,
            `targeted goal: "${targetedGoal.title}". You don't have an identity goal yet — want to add one?`,
          ];
          goalStatusText = pick(goalTargetedOnly);
        } else if (untargetedGoal) {
          const goalIdentityOnly = [
            `your identity goal is "${untargetedGoal.title}". No targeted goal planted yet — consider adding one`,
            `"${untargetedGoal.title}" is your identity goal. You could also plant a targeted goal with a deadline`,
            `identity goal: "${untargetedGoal.title}". You don't have a targeted goal yet — want to set one?`,
          ];
          goalStatusText = pick(goalIdentityOnly);
        } else {
          const goalMissing = [
            "you don't have any active goals yet. Head to the Growth dashboard and plant one",
            "no goals planted yet. Let's fix that — go to Growth and plant a targeted or identity goal",
            "no active goals on file. Plant one on the Growth dashboard to get started",
            "you haven't planted a goal yet. Head to Growth and plant a seed",
            "no goals yet. Go to the Growth tab and plant a targeted or identity goal to get moving",
          ];
          goalStatusText = pick(goalMissing);
        }
        const obsMissing = [
          "no obstacle saved yet. Name it so we can work around it",
          "you haven't named an obstacle yet. What keeps getting in the way?",
          "no obstacle on file. Tell me what slows you down",
          "I don't have an obstacle from you yet. What's the thing that trips you up?",
          "nothing saved as an obstacle. Name the pattern and we'll build around it",
          "no obstacle tracked. What keeps pulling you off course?",
          "you haven't told me what gets in the way yet. Name it",
          "your obstacle slot is empty. What's the thing that blocks you?",
          "no barrier on file. What's the recurring challenge?",
          "I need to know what you're up against. Name the obstacle",
          "nothing saved as a struggle. What do you keep bumping into?",
          "your obstacle isn't recorded yet. What's the pattern that holds you back?",
          "tell me what gets in the way and I'll help you plan around it",
          "no obstacle identified. What's the thing that shows up when you try?",
          "I can't plan around what I don't know. What's your main obstacle?",
        ];
        const obsPresent = [
          `your main obstacle is "${obstacle}"`,
          `you named "${obstacle}" as your obstacle`,
          `"${obstacle}" — that's what you said gets in the way`,
          `your obstacle on file: "${obstacle}"`,
          `I have "${obstacle}" tracked as your main challenge`,
          `"${obstacle}" is the barrier you identified`,
          `the thing you're working against: "${obstacle}"`,
          `"${obstacle}" — that's the pattern to break`,
          `you flagged "${obstacle}" as the challenge`,
          `"${obstacle}" is what you said slows you down`,
          `your biggest hurdle: "${obstacle}"`,
          `"${obstacle}" — that's the one we're building around`,
          `the obstacle you named: "${obstacle}"`,
          `I've got "${obstacle}" as your main barrier`,
          `"${obstacle}" is the thing in the way`,
        ];

        const parts: string[] = [];
        if (asksGoal) {
          parts.push(goalStatusText);
        }
        if (asksObstacle) {
          parts.push(obstacle ? pick(obsPresent) : pick(obsMissing));
        }

        const goalFollowups = goal ? [
          `What's one move toward "${goal}" in the next 24 hours?`,
          `What does progress on "${goal}" look like today?`,
          `How are you planning to advance "${goal}" this week?`,
          `What's the next concrete step for "${goal}"?`,
          `If you had ten minutes for "${goal}" right now, what would you do?`,
          `What part of "${goal}" needs the most attention today?`,
          `How will you push "${goal}" forward this week?`,
          `What's blocking "${goal}" right now — and what can you do about it?`,
          `What would a productive day for "${goal}" look like?`,
          `Where does "${goal}" stand — and what moves it?`,
          `What's the one thing that would accelerate "${goal}"?`,
          `How are you keeping "${goal}" alive in your daily routine?`,
          `If "${goal}" had a deadline of next week, what would you do first?`,
          `What does the next milestone for "${goal}" look like?`,
          `What action for "${goal}" would you be most proud of completing?`,
        ] : [];
        const noGoalFollowups = [
          "Head to the Growth tab and plant your first goal.",
          "Go to Growth and plant a seed — that's where it starts.",
          "Plant a goal on the Growth dashboard and I'll start coaching you toward it.",
          "No goal means no direction. Plant one on the Growth tab.",
          "Once you plant a goal, I can give you real direction.",
        ];
        const next = goal
          ? `\n\n${pick(goalFollowups)}`
          : `\n\n${pick(noGoalFollowups)}`;
        jaeText = `${greeting}${parts.join(". ")}.${next}`;

      } else if (isGoalSave) {
        const goalText = goalSaveMatch!.text;
        const hasTimeline = /\b(in \d+|by \w+ \d+|\d+ days|\d+ weeks|\d+ months|deadline|by end of)\b/i.test(goalText);
        const hasMetric = /\b(lose|gain|drop|reach|hit|save|earn|make|run|lift|weigh)\b.*\b\d+/i.test(goalText);
        const isIdentityStyle = goalSaveMatch!.forceIdentity ||
          /\b(identity|become|becoming|i am becoming|i want to be|i.m building the habit|kind of person)\b/i.test(goalText);

        let goalType: "targeted" | "untargeted";
        if (isIdentityStyle && !hasTimeline && !hasMetric) {
          goalType = "untargeted";
        } else if (hasTimeline || hasMetric) {
          goalType = "targeted";
        } else {
          jaeText = `${greeting}I want to make sure I save this correctly. Is "${goalText}" a **targeted goal** (has a deadline or measurable outcome) or an **identity goal** (about who you're becoming)?\n\nJust reply "targeted" or "identity" and I'll plant it.`;
          const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
          return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
        }

        const existingOfType = activeGoals.find((g) => g.goalType === goalType);
        if (existingOfType) {
          const typeLabel = goalType === "targeted" ? "targeted goal" : "identity goal";
          jaeText = `${greeting}you already have an active ${typeLabel}: "${existingOfType.title}". Complete or archive it on the Growth dashboard before planting a new one.`;
          const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
          return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
        }

        const limits = getFeatureLimits(user);
        if (activeGoals.length >= limits.maxGoals) {
          jaeText = `${greeting}you've reached your goal limit. Upgrade to Premium to plant a second goal, or complete/archive an existing one first.`;
          const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
          return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
        }

        let deadline: string | null = null;
        let baselineMetric: number | null = null;
        let targetMetric: number | null = null;

        if (goalType === "targeted") {
          const monthsMatch = goalText.match(/in (\d+) months?/i);
          const daysMatch = goalText.match(/in (\d+) days?/i);
          const weeksMatch = goalText.match(/in (\d+) weeks?/i);
          const byDateMatch = goalText.match(/by (\w+ \d+(?:,? \d{4})?)/i);

          if (monthsMatch) {
            const d = new Date(); d.setMonth(d.getMonth() + parseInt(monthsMatch[1]));
            deadline = d.toISOString().split("T")[0];
          } else if (daysMatch) {
            const d = new Date(); d.setDate(d.getDate() + parseInt(daysMatch[1]));
            deadline = d.toISOString().split("T")[0];
          } else if (weeksMatch) {
            const d = new Date(); d.setDate(d.getDate() + parseInt(weeksMatch[1]) * 7);
            deadline = d.toISOString().split("T")[0];
          } else if (byDateMatch) {
            const parsed = new Date(byDateMatch[1]);
            if (!isNaN(parsed.getTime())) deadline = parsed.toISOString().split("T")[0];
          }

          const metricNumbers = goalText.match(/\d+/g);
          if (metricNumbers && metricNumbers.length >= 1) {
            const nums = metricNumbers.map(Number).filter(n => n > 0);
            if (nums.length >= 2) {
              baselineMetric = Math.max(...nums);
              targetMetric = Math.min(...nums);
            }
          }
        }

        const planted = await plantGoal(userId, {
          goalType, title: goalText, deadline, baselineMetric, targetMetric,
          localDate: clientLocalDate || todayStr(), userTimezone: clientTimezone,
        });
        if (!planted.ok) {
          const jaeMsg = await storage.createMessage({ userId, text: `${greeting}${planted.message}`, sender: "jae" });
          return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });
        }

        const typeLabel = goalType === "targeted" ? "Targeted Goal" : "Identity Goal";
        const confirmLines: string[] = [`${greeting}${typeLabel} planted: "${goalText}".`];

        if (deadline) confirmLines.push(`Deadline: ${deadline}.`);
        if (baselineMetric !== null && targetMetric !== null) {
          confirmLines.push(`Baseline: ${baselineMetric} → Target: ${targetMetric}.`);
        }

        confirmLines.push(`\nYour goal has been planted. Check the Growth tab to see your seed. Every action you take from here adds water and helps it grow.`);
        jaeText = confirmLines.join("\n");

        const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });
        return res.json({ userMessage: userMsg, jaeMessage: jaeMsg });

      } else if (isSave) {
        const payload = rawText.replace(/^save:\s*/i, "").replace(/save that\.?\s*/i, "").replace(/remember this\.?\s*/i, "").trim();

        const obstacleMatch = rawText.match(/(?:my )?(?:obstacle|struggle) (?:is|:)\s*(.+?)(?:\.|,|$)/i);

        const patch: Record<string, any> = {};
        if (obstacleMatch?.[1]) patch.struggles = [obstacleMatch[1].trim()];

        if (Object.keys(patch).length) {
          await storage.updateUser(userId, patch);
        }

        const savedContent = payload || obstacleMatch?.[1] || rawText;
        await storage.createEntry({
          userId,
          date: clientLocalDate || todayStr(),
          summary: savedContent,
          mood: "neutral",
          ...(clientTimezone ? { userTimezone: clientTimezone } : {}),
        });

        const saveConfirms = [
          `${greeting}locked in.`,
          `${greeting}saved.`,
          `${greeting}got it. On the record.`,
          `${greeting}noted and saved.`,
          `${greeting}done. I'll hold onto that.`,
          `${greeting}saved. I won't forget it.`,
          `${greeting}it's in the system.`,
          `${greeting}stored. I'll reference it from here on.`,
          `${greeting}that's on file now.`,
          `${greeting}captured. You can count on me to remember.`,
        ];

        const confirmLines: string[] = [pick(saveConfirms)];
        if (patch.struggles) {
          const obsConfirms = [
            `Obstacle: "${patch.struggles[0]}". Now I know what to watch for.`,
            `"${patch.struggles[0]}" — that's the thing to outwork.`,
            `Obstacle saved: "${patch.struggles[0]}". I'll factor that in.`,
          ];
          confirmLines.push(pick(obsConfirms));
        }

        const saveFollowups = [
          "What's one move you can make in the next 24 hours?",
          "What does action on this look like today?",
          "What's the first step you're taking?",
          "How are you going to start?",
          "What comes next?",
        ];
        confirmLines.push(`\n${pick(saveFollowups)}`);
        jaeText = confirmLines.join("\n");

      } else if (isLog && !answerMoment) {
        const logConfirms = [
          `${greeting}good. I've got that.`,
          `${greeting}thanks for telling me.`,
          `${greeting}that counts.`,
          `${greeting}noted. That's real.`,
          `${greeting}I see it.`,
        ];
        // No "Day N" here: the streak counter isn't the goal's day.
        const streakRef = "";

        const goalLogLines = [
          `Progress toward "${goal}".`,
          `Closer to "${goal}".`,
          `"${goal}" just moved forward.`,
          `That feeds "${goal}".`,
          `One more step toward "${goal}".`,
          `"${goal}" benefits from this.`,
          `This effort counts toward "${goal}".`,
          `"${goal}" got attention today.`,
          `Another push toward "${goal}".`,
          `"${goal}" is one step nearer.`,
          `That's real progress on "${goal}".`,
          `"${goal}" doesn't happen without reps like this.`,
          `Today's work moves "${goal}" forward.`,
          `Closer to "${goal}" than yesterday.`,
          `"${goal}" just got a little more real.`,
        ];
        const noGoalLogLines = [
          "That's a rep.",
          "Another rep in the books.",
          "The work speaks.",
          "Effort recorded.",
          "Another data point in your favor.",
          "That's evidence of who you're becoming.",
          "Action logged. Keep building.",
          "That's proof you showed up.",
          "One more in the bank.",
          "The record gets stronger.",
          "That's what consistency looks like.",
          "Another brick in the foundation.",
          "The work adds up. This counted.",
          "Every rep matters. This one included.",
          "Progress, documented.",
        ];
        const goalRef = goal ? pick(goalLogLines) : pick(noGoalLogLines);

        const obstacleLogLines = [
          ` You did it even with "${obstacle}" in the way.`,
          ` "${obstacle}" didn't decide this one.`,
          ` That happened alongside "${obstacle}", and that's worth noticing.`,
        ];
        const obstacleRef = obstacle ? pick(obstacleLogLines) : "";

        const logFollowups = [
          "What's the next move you can repeat tomorrow?",
          "How can you build on this?",
          "What will tomorrow's version of this look like?",
          "What's the next action you're committing to?",
          "Can you do this again tomorrow?",
          "What made this possible today?",
          "How did you push past the resistance?",
          "What part of that felt the most rewarding?",
          "What would make tomorrow's effort even stronger?",
          "What's the smallest thing you can carry forward from this?",
          "What routine supported this?",
          "If this becomes a pattern, where will you be in a month?",
          "What did you learn from showing up today?",
          "What would it take to repeat this three days in a row?",
          "What part of this are you most proud of?",
        ];

        jaeText = `${pick(logConfirms)}${streakRef}\n${goalRef}${obstacleRef}\n\n${pick(logFollowups)}`;

      } else {
        // --- Fetch all context data in parallel for efficiency ---
        const [
          latestAssessment,
          recentMsgs,
          pendingCommitments,
          recentCommitments,
          allEntries,
          recentPhotoMemories,
          latestWeeklyReview,
          activeGoalsForCtx,
          journalEntries,
        ] = await Promise.all([
          storage.getLatestAssessment(userId),
          storage.getMessages(userId),
          storage.getPendingCommitments(userId),
          storage.getRecentCommitments(userId, 20),
          storage.getEntries(userId),
          storage.getPhotoMemories(userId),
          storage.getLatestCompletedReview(userId),
          storage.getActiveGoals(userId),
          storage.getGroundingJournalEntries(userId),
        ]);

        const journalInsights = journalEntries.length > 0
          ? journalEntries
              .filter((e: any) => e.keyTheme || e.valueNamed || e.possibleFirstSeed || e.releasePoint)
              .map((e: any) =>
                `Day ${e.dayNumber} ${e.session}: Theme="${e.keyTheme ?? "—"}", Value="${e.valueNamed ?? "—"}", Release="${e.releasePoint ?? "—"}"${e.possibleFirstSeed ? `, First seed="${e.possibleFirstSeed}"` : ""}`
              )
              .join("\n")
          : undefined;

        const sortedMsgs = recentMsgs
          .sort((a: any, b: any) => (a.createdAt > b.createdAt ? 1 : -1));
        const last12 = sortedMsgs.slice(-12);
        const last12Mapped = last12.map((m: any) => ({ sender: m.sender, text: m.text, createdAt: m.createdAt }));

        const missedCount = recentCommitments.filter(c => c.status === "missed").length;
        const completedCount = recentCommitments.filter(c => c.status === "completed").length;
        const totalResolved = missedCount + completedCount;
        const followThroughRate = totalResolved > 0 ? Math.round((completedCount / totalResolved) * 100) : 100;
        const ioMessages = last12Mapped.filter((m: any) => m.sender === "user" && /\b(i('m| am) going to|i('ll| will)|i plan to|gonna|planning to)\b/i.test(m.text));
        const repeatedIntentCount = ioMessages.length;
        const actionGapDays = user.lastVerifiedActionAt
          ? Math.floor((Date.now() - new Date(user.lastVerifiedActionAt).getTime()) / (1000 * 60 * 60 * 24))
          : undefined;

        // Recent happy entries = completed verified actions (most recent 8)
        const recentHappyEntries = allEntries
          .filter((e: any) => e.mood === "happy" && e.summary)
          .slice(0, 8);

        // Recently completed commitments for explicit display
        const recentlyCompletedCommitments = recentCommitments
          .filter(c => c.status === "completed")
          .slice(0, 3)
          .map(c => ({ action: c.action, resolvedAt: c.resolvedAt }));

        // The 8 newest Memory records of any kind — journal sessions (their
        // own words), Memory Bank entries, and photos — so Jai never asks
        // about something they already reported.
        // Jai reads the distilled Memory cards (6-8 newest), not raw
        // transcripts, plus recent photos.
        const recentMemory = [
          ...memoryContextLines(buildMemoryCards(allEntries as any, journalEntries as any), 7),
          ...recentPhotoMemories.slice(0, 1).map((p: any) => `Photo (${p.dateKey}): ${photoSummary(p)}`.slice(0, 300)),
        ];

        // Build the 6–8 record continuity context
        const continuityCtx = buildContinuityContext({
          recentCommitments: recentCommitments.map(c => ({
            id: c.id,
            action: c.action,
            status: c.status,
            createdAt: c.createdAt,
            resolvedAt: c.resolvedAt,
            expectedTime: c.expectedTime,
          })),
          recentHappyEntries: recentHappyEntries.map((e: any) => ({
            summary: e.summary,
            dateKey: e.dateKey,
            createdAt: e.createdAt,
            goalId: e.goalId,
          })),
          // photo_memories stores analysis_json + water_awarded; a photo that
          // earned water was a goal-aligned action.
          recentPhotoMemories: recentPhotoMemories.slice(0, 5).map((p: any) => ({
            analysisResult: photoSummary(p),
            dateKey: p.dateKey,
            createdAt: p.createdAt,
            isGoalAligned: (p.waterAwarded ?? 0) > 0,
          })),
          latestWeeklyReview: latestWeeklyReview ? {
            weekSummary: (latestWeeklyReview as any).weekSummary || (latestWeeklyReview as any).summary || null,
            recommendedFocus: (latestWeeklyReview as any).recommendedFocus || null,
            heartbeatInsights: (latestWeeklyReview as any).heartbeatInsights || null,
            createdAt: latestWeeklyReview.createdAt,
          } : null,
          activeGoals: activeGoalsForCtx.map((g: any) => ({
            id: g.id,
            title: g.title,
            type: g.type,
            emotionalWhy: g.emotionalWhy,
            createdAt: g.createdAt,
          })),
          recentChatMessages: last12Mapped,
        });

        const depthResult = await generateDepthResponse(rawText, {
          userName: name,
          targetedGoalTitle: targetedGoal?.title,
          targetedGoalWhy: targetedGoal?.emotionalWhy || undefined,
          untargetedGoalTitle: untargetedGoal?.title,
          untargetedGoalWhy: untargetedGoal?.emotionalWhy || undefined,
          obstacle,
          streak,
          stage: latestAssessment?.stage,
          weakestHeartbeat: latestAssessment?.weakestHeartbeat || undefined,
          weakestScore: latestAssessment?.heartbeatScores
            ? (latestAssessment.heartbeatScores as Record<string, number>)[latestAssessment.weakestHeartbeat || ""] ?? undefined
            : undefined,
          heartbeatScores: latestAssessment?.heartbeatScores as Record<string, number> | undefined,
          lastAssessmentDate: latestAssessment?.createdAt ? new Date(latestAssessment.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : undefined,
          recentMessages: last12Mapped,
          pendingCommitments: pendingCommitments.slice(0, 3).map(c => ({
            action: c.action,
            expectedTime: c.expectedTime,
            createdAt: c.createdAt,
          })),
          recentlyCompletedCommitments,
          missedCommitmentCount: missedCount,
          repeatedIntentCount,
          followThroughRate,
          actionGapDays,
          continuityContext: continuityCtx,
          latestWeeklyReviewSummary: latestWeeklyReview
            ? ((latestWeeklyReview as any).weekSummary || (latestWeeklyReview as any).summary || undefined)
            : undefined,
          latestWeeklyReviewFocus: latestWeeklyReview
            ? ((latestWeeklyReview as any).recommendedFocus || undefined)
            : undefined,
          groundingJournalInsights: journalInsights,
          recentMemory,
          moment,
          afterSafety: afterSafety || undefined,
          currentStep: ((targetedGoal as any)?.microHabit || (untargetedGoal as any)?.microHabit
            || [...journalEntries].filter((e: any) => e.nextStep).sort((a: any, b: any) => b.dayNumber - a.dayNumber)[0]?.nextStep || undefined) ?? undefined,
          setupPending: await pendingSetupForChat(userId, !angerNearby && !afterSafety).catch(() => undefined),
          sessionJaiTexts: safetyRecentMessages
            .filter((m) => m.sender === "jae" && m.createdAt && Date.now() - new Date(m.createdAt).getTime() < 12 * 60 * 60 * 1000)
            .slice(-20).map((m) => m.text),
        });

        if (depthResult.text) {
          jaeText = depthResult.text;
          // A brainstorm ends with one step on its own line ("Your step: …").
          // Save it to Memory so the next check-in can ask about it.
          const brainstormStep = jaeText.match(/^Your step:\s*(.+)$/m)?.[1]?.trim();
          if (brainstormStep) {
            await storage.createEntry({
              userId,
              goalId: targetedGoal?.id ?? untargetedGoal?.id ?? null,
              date: clientLocalDate || todayStr(),
              summary: `Step from a brainstorm with Jai: ${brainstormStep}`.slice(0, 200),
              mood: "neutral",
              ...(clientTimezone ? { userTimezone: clientTimezone } : {}),
            }).catch((err) => console.error("[CHAT] brainstorm step save error:", err));
          }
        } else {
          const result = generateJaeResponse(rawText, {
            name,
            goal,
            obstacle,
            streak,
            treeStage,
            waterLevel,
            stage: latestAssessment?.stage,
            weakestHeartbeat: latestAssessment?.weakestHeartbeat || undefined,
            assessmentAnswers: latestAssessment?.answers as number[] | undefined,
            targetedGoalTitle: targetedGoal?.title,
            untargetedGoalTitle: untargetedGoal?.title,
          });
          jaeText = result.text;
        }
      }

      if (process.env.NODE_ENV !== "production") {
        const userGoalTexts = [
          targetedGoal?.title || "",
          untargetedGoal?.title || "",
          obstacle,
        ].join(" ").toLowerCase();
        if (/first 5k|5k/i.test(jaeText) && !/5k/i.test(userGoalTexts) && !/5k/i.test(rawText)) {
          console.error("DEV GUARD: Jae response contains '5K' but user goals do not. Blocking stale goal injection.");
        }
      }

      const jaeMsg = await storage.createMessage({ userId, text: jaeText, sender: "jae" });

      const classifications = classifyMultipleActions(rawText);
      const agg = aggregateClassifications(classifications);
      // Only a real reported action earns water; sarcasm, complaints and
      // questions never do ("I can't believe I'm getting this done").
      if ((agg.primaryCategory === "VA" || agg.primaryCategory === "AR") && moment.state !== "reported_action" && moment.state !== "engaged") {
        agg.primaryCategory = "RW";
      }

      // --- PROGRESS CREDIBILITY VALIDATION ---
      // Runs immediately after TITAN classification, before any reward logic.
      type EntryQualification = "verifiedAction" | "reflectionEntry" | "tooShort" | "duplicate";
      let entryQualification: EntryQualification | null = null;

      if (agg.primaryCategory === "VA" || agg.primaryCategory === "AR") {
        if (rawText.length < 20) {
          // Too brief to verify — downgrade to reflection
          agg.primaryCategory = "RW";
          entryQualification = "tooShort";
        } else {
          // Duplicate guard: check for same content logged within last 10 minutes
          const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
          const recentHappy = (await storage.getEntries(userId)).filter(
            e => e.mood === "happy" && e.createdAt && new Date(e.createdAt).getTime() > tenMinAgo.getTime()
          );
          const normalizeDup = (t: string) =>
            t.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
          const normalizedInput = normalizeDup(rawText);
          const isDuplicate = recentHappy.some(e => {
            const ns = normalizeDup(e.summary || "");
            const iw = normalizedInput.split(" ").filter(w => w.length > 3);
            const sw = ns.split(" ").filter(w => w.length > 3);
            if (sw.length === 0) return false;
            const overlap = iw.filter(w => sw.includes(w));
            return overlap.length >= 3 || (sw.length >= 2 && overlap.length >= sw.length);
          });
          if (isDuplicate) {
            agg.primaryCategory = "RW";
            entryQualification = "duplicate";
            console.log(`[CREDIBILITY] duplicate_blocked | text="${rawText.substring(0, 60)}"`);
          } else {
            entryQualification = "verifiedAction";
          }
        }
      } else if (agg.primaryCategory === "RW" || agg.primaryCategory === "IO") {
        entryQualification = "reflectionEntry";
      }

      // --- GOAL-AWARE CLASSIFICATION OVERRIDE ---
      // If TITAN returned RW/IO but the message describes completed effort that
      // semantically matches the active goal type, upgrade to VA so progress
      // increments and the reward engine processes it correctly.
      // Reward logic itself is NOT changed — this only affects the input label.
      let goalAwareOverrideApplied = false;
      let reflectionSaved = false;
      if (entryQualification === "reflectionEntry") {
        const overrideGoal = targetedGoal || untargetedGoal;
        if (overrideGoal?.targetMetric && overrideGoal.targetMetric > 0) {
          const goalType = detectGoalType(overrideGoal.title);
          const isAligned = goalType !== "general" && goalAwareActionCheck(goalType, rawText);
          console.log(`[PROGRESS] global_class=${agg.primaryCategory} | goal_type=${goalType} | goal_aligned=${isAligned} | text="${rawText.substring(0, 60)}"`);
          if (isAligned) {
            agg.primaryCategory = "VA";
            entryQualification = "verifiedAction";
            goalAwareOverrideApplied = true;
            console.log(`[PROGRESS] goalAwareOverride=true | upgraded_to=VA | goal="${overrideGoal.title}"`);
          }
        }
      }

      // --- Commitment Memory Engine ---
      const COMMITMENT_PATTERNS = [
        /\b(?:i(?:'m| am) going to|i(?:'ll| will)|i plan to|i intend to)\s+(.{5,80})/i,
        /\b(?:tomorrow i(?:'ll| will)?)\s+(.{5,80})/i,
        /\b(?:tonight i(?:'ll| will)?)\s+(.{5,80})/i,
        /\b(?:later i(?:'ll| will)?)\s+(.{5,80})/i,
        /\b(?:after work i(?:'ll| will|'m going to)?)\s+(.{5,80})/i,
        /\b(?:starting (?:tomorrow|monday|next week))\b.*?(?:i(?:'ll| will|'m going to))\s+(.{5,80})/i,
        /\b(?:tonight|this evening|this morning|at \d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b.*?\b(?:i(?:'ll| will|'m going to))\s+(.{5,40})/i,
      ];
      const TIME_PATTERNS = [
        /\b(?:at|by|around|before|after)\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i,
        /\b(tomorrow|tonight|this evening|this morning|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
        /\b(in \d+ (?:hours?|minutes?|days?))\b/i,
      ];

      const hasFutureIntent = /\b(?:i(?:'m| am) going to|i(?:'ll| will)|i plan to|i intend to|tomorrow|tonight|later i|after work i|this evening|next week|starting)\b/i.test(rawText);
      if (hasFutureIntent) {
        for (const pat of COMMITMENT_PATTERNS) {
          const match = rawText.match(pat);
          if (match && match[1]) {
            let expectedTime: string | null = null;
            for (const tp of TIME_PATTERNS) {
              const tm = rawText.match(tp);
              if (tm) { expectedTime = tm[1] || tm[0]; break; }
            }
            await storage.createCommitment({
              userId,
              action: match[1].trim().replace(/[.!?,;]+$/, ""),
              expectedTime: expectedTime || null,
              status: "pending",
              sourceMessageId: userMsg.id,
            });
            console.log(`[COMMIT] Stored: "${match[1].trim()}" expected=${expectedTime || "unspecified"}`);
            break;
          }
        }
      }

      // Auto-resolve pending commitments when user takes real action
      const resolvedCommitments: string[] = [];
      if (agg.primaryCategory === "VA" || agg.primaryCategory === "AR") {
        const pending = await storage.getPendingCommitments(userId);
        for (const c of pending) {
          const actionWords = c.action.toLowerCase().split(/\s+/);
          const messageWords = rawText.toLowerCase();
          const overlap = actionWords.filter(w => w.length > 3 && messageWords.includes(w));
          if (overlap.length >= 2 || pending.length === 1) {
            await storage.resolveCommitment(c.id, "completed");
            resolvedCommitments.push(c.action);
            console.log(`[COMMIT] Resolved: "${c.action}" → completed`);
          }
        }
      }

      let waterAwarded = false;
      let waterGoalId: string | null = null;
      let growthResult: any = null;
      // Garden water-bar state (same calculation as garden-summary) for the response.
      let displayWater: ReturnType<typeof waterTransition> | null = null;
      let postUpdateAP: number | null = null;
      let apDelta = agg.totalActionPoints;
      // Goal-aware override: ensure baseline 3 AP so the reward engine creates the entry
      if (goalAwareOverrideApplied && apDelta === 0) apDelta = 3;
      let ipDelta = agg.totalInsightPoints;
      let driftDelta = agg.totalDriftMarkers;
      let rewardResult: RewardResult = {
        success: false,
        skipReason: "no_verified_action",
        waterAwarded: false,
        entryCreated: false,
        apActuallyAwarded: 0,
        postUpdateAP: null,
        growthResult: null,
        waterGoalId: null,
      };

      // ZERO REWARD FOR TALK OR COMMITMENT — only VA/AR earn AP
      // Commitments are tracked and followed up, but never rewarded

      const userCredits = (user.heartbeatCredits || { clarity: 0, consistency: 0, mindset: 0, adaptation: 0, courage: 0 }) as HeartbeatCredits;
      const isCBurnActive = !!(user.cBurnActive);

      if (isCBurnActive && agg.primaryCategory !== "VA") {
        apDelta = 0;
        ipDelta = 0;
      }

      if (driftDelta < 0) {
        await storage.updateUser(userId, {
          driftMarkers: (user.driftMarkers || 0) + Math.abs(driftDelta),
          consecutiveIOCount: (user.consecutiveIOCount || 0) + 1,
        } as any);
      } else if (agg.primaryCategory === "IO") {
        await storage.updateUser(userId, {
          consecutiveIOCount: (user.consecutiveIOCount || 0) + 1,
        } as any);
      }

      let finalStreak = streak;
      let heartbeatKey: HeartbeatKey | null = null;
      if (agg.primaryCategory === "VA" || agg.primaryCategory === "AR") {
        const creditKeys = Object.keys(agg.heartbeatCredits) as HeartbeatKey[];
        heartbeatKey = creditKeys[0] || "consistency";
        const updatedCredits = { ...userCredits };
        updatedCredits[heartbeatKey] = (updatedCredits[heartbeatKey] || 0) + 1;

        // The Consistency Streak is no longer bumped per action here: it is
        // recomputed from show-up days whenever an entry is saved
        // (storage.refreshShowUpStreak), and read back below.
        await storage.updateUser(userId, {
          heartbeatCredits: updatedCredits as any,
          lastVerifiedActionAt: new Date(),
          consecutiveIOCount: 0,
          cBurnActive: 0,
        } as any);

        console.log(`[STREAK] syncCompleted: true, userId: ${userId}`);

        const matchGoal = targetedGoal || untargetedGoal;
        const growthBefore = matchGoal
          ? computeDisplayGrowth(matchGoal, await storage.getEntries(userId), user)
          : null;

        // --- CENTRAL REWARD ENGINE: single source of truth for AP/water/entry ---
        rewardResult = await processRewardTransaction({
          userId,
          rawText,
          apDelta,
          matchGoal: matchGoal || null,
          actionType: agg.primaryCategory as RewardActionType,
          todayStr: clientLocalDate || todayStr(),
          userTimezone: clientTimezone,
          waterUnits: weightedWaterUnits(user, agg.primaryCategory, heartbeatKey),
        });

        if (matchGoal && growthBefore && rewardResult.success) {
          const growthAfter = computeDisplayGrowth(matchGoal, await storage.getEntries(userId), user);
          displayWater = waterTransition(growthBefore, growthAfter);
        }

        finalStreak = (await storage.getUser(userId))?.streak ?? finalStreak;
        if (rewardResult.postUpdateAP !== null) postUpdateAP = rewardResult.postUpdateAP;
        if (rewardResult.waterAwarded && rewardResult.growthResult) {
          waterAwarded = true;
          waterGoalId = rewardResult.waterGoalId;
          growthResult = rewardResult.growthResult;
        }

        // --- REWARD VERIFICATION LOGGING ---
        if (displayWater) {
          console.log(
            `[REWARD] GARDEN | actionType=${agg.primaryCategory} | apAwarded=${rewardResult.apActuallyAwarded} ` +
            `| water=${displayWater.waterEvents} | fill=${displayWater.fillPercent}% | cups=${displayWater.cupsFilled} ` +
            `| stage=${displayWater.seedStage} | cupJustFilled=${displayWater.cupJustFilled} | stageAdvanced=${displayWater.stageAdvanced}`
          );
        }

        // --- PROGRESS MODE: Anime Celebration Engine ---
        // GATED: celebration fires ONLY after a successful reward transaction.
        if (rewardResult.success) {
          const CELEBRATIONS = [
            "YES! That's a clean win.",
            "Nice! Momentum just leveled up.",
            "Boom. That's progress.",
            "You said you'd do it — and you did.",
            "That's how seeds grow.",
            "Small step. Big energy.",
            "Let's go! That counts.",
            "That move just strengthened your roots.",
            "Action confirmed. Respect.",
            "Momentum unlocked.",
            "You just watered the seed.",
            "That's a real step forward.",
            "Nice follow-through.",
            "You showed up today.",
            "That's how the story moves forward.",
            "That's a win. No doubt.",
            "You just built momentum.",
            "Another step in the right direction.",
            "That action matters.",
            "Seed status: stronger.",
            "Consistency in action.",
            "That's how progress stacks.",
            "Good work — that was real effort.",
            "You moved the mission forward.",
            "Momentum continues.",
          ];

          const celebrationLine = CELEBRATIONS[Math.floor(Math.random() * CELEBRATIONS.length)];

          const commitCallback = resolvedCommitments.length > 0
            ? `You said you'd ${resolvedCommitments[0]} — and you followed through.`
            : (() => {
                let actionText = rawText.toLowerCase();
                const swaps: [RegExp, string][] = [
                  [/\bi was\b/g, "you were"],
                  [/\bi've\b/g, "you've"],
                  [/\bi'm\b/g, "you're"],
                  [/\bi am\b/g, "you are"],
                  [/\bmy\b/g, "your"],
                  [/\bme\b/g, "you"],
                ];
                for (const [pat, rep] of swaps) {
                  actionText = actionText.replace(pat, rep);
                }
                actionText = actionText.replace(/\bi\b/g, "you");
                actionText = actionText.replace(/\byou you\b/gi, "you");
                if (actionText.length > 70) actionText = actionText.substring(0, 67) + "...";
                return actionText.charAt(0).toUpperCase() + actionText.slice(1) + ".";
              })();

          const emotionPatterns = /nervous|scared|afraid|anxious|stressed|worried|tough|hard|difficult|struggle|didn.?t feel like|wasn.?t easy|uncomfortable/i;
          const emotionMatch = rawText.match(emotionPatterns);
          const emotionLine = emotionMatch
            ? `Doing it even when it felt ${emotionMatch[0].toLowerCase()} takes real courage.`
            : "";

          // waterLine is truthful: only shows if the reward transaction actually saved AP
          const waterLine = (rewardResult.apActuallyAwarded > 0 && !!(targetedGoal || untargetedGoal))
            ? "Water added to your cup."
            : "";

          const nextStepOptions = [
            "What feels like the next small step while the momentum is here?",
            "What's the next move while you're rolling?",
            "Where do you go from here?",
            "What's the next step?",
            "Next move when you're ready.",
          ];
          const nextStepLine = nextStepOptions[Math.floor(Math.random() * nextStepOptions.length)];

          const celebrationParts = [
            celebrationLine,
            commitCallback,
            emotionLine,
            waterLine,
            nextStepLine,
          ].filter(Boolean);

          const celebrationText = celebrationParts.join(" ");

          await storage.updateMessage(jaeMsg.id, { text: celebrationText });
          jaeMsg.text = celebrationText;

          console.log(`[PROGRESS] celebration_sent=true | tx_success=true | water_awarded=${waterAwarded} | ap_awarded=${rewardResult.apActuallyAwarded} | goal=${(targetedGoal || untargetedGoal)?.title || "none"} | commitments_resolved=${resolvedCommitments.length} | emotion=${emotionMatch ? emotionMatch[0] : "none"}`);
        } else {
          console.log(`[PROGRESS] celebration_blocked | reason=${rewardResult.skipReason} | category=${agg.primaryCategory} | text="${rawText.substring(0, 60)}"`);
        }
      } else {
        if (ipDelta > 0) {
          const matchGoal = targetedGoal || untargetedGoal;
          if (matchGoal) {
            await storage.updateGoal(matchGoal.id, {
              insightPoints: (matchGoal.insightPoints || 0) + ipDelta,
            });
          }
        }
        // Reflection Memory: store neutral entry for substantive RW/IO content
        // — never pleasantries ("thanks", "ok cool"). No water either way.
        if (entryQualification === "reflectionEntry" && rawText.length >= 20 && !isCasualChat(rawText) && !isNotReflection(rawText) && ["engaged", "reported_action", "stake", "frustrated_self"].includes(moment.state)
          // An answer to the ask-first safety question is a clarifier, not a memory.
          && !/do you mean you're done with the app|something heavier going on/.test(lastJai)) {
          reflectionSaved = true;
          await storage.createEntry({
            userId,
            goalId: null,
            date: clientLocalDate || todayStr(),
            summary: rawText.length > 140 ? rawText.substring(0, 140) : rawText,
            mood: "neutral",
            ...(clientTimezone ? { userTimezone: clientTimezone } : {}),
          });
          console.log(`[CREDIBILITY] reflection_memory_saved | length=${rawText.length}`);
        }
      }

      const recentMsgs7d = await storage.getMessagesSince(userId, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
      const escalation = computeEscalationFromMessages(recentMsgs7d, {
        consecutiveIOCount: user.consecutiveIOCount || 0,
        lastVerifiedActionAt: user.lastVerifiedActionAt,
        lastDriftWarningAt: user.lastDriftWarningAt,
        driftWarningCount14d: user.driftWarningCount14d || 0,
        cBurnActive: user.cBurnActive || 0,
      });

      const justVerified = agg.primaryCategory === "VA" || agg.primaryCategory === "AR";
      if (escalation.driftWarning && !escalation.cBurnTriggered && !justVerified) {
        await storage.updateUser(userId, {
          lastDriftWarningAt: new Date(),
          driftWarningCount14d: (user.driftWarningCount14d || 0) + 1,
        } as any);
      }
      if (escalation.cBurnTriggered && !justVerified) {
        await storage.updateUser(userId, {
          cBurnActive: 1,
        } as any);
      }

      const matchGoalForLog = targetedGoal || untargetedGoal;
      console.log(`[TITAN] category=${agg.primaryCategory} | apDelta=${apDelta} | driftDelta=${driftDelta} | heartbeat=${heartbeatKey || "none"} | goalAP=${matchGoalForLog?.actionPoints ?? 0} | waterUnits=${waterAwarded ? Math.floor(((matchGoalForLog?.actionPoints || 0) + apDelta) / 10) : 0} | escalation=${escalation.driftWarning ? "drift_warning" : escalation.cBurnTriggered ? "c_burn" : "none"} | cBurn=${isCBurnActive}`);

      // --- PROGRESS FEEDBACK ---
      let progressFeedback: {
        completedUnits: number;
        targetUnits: number;
        percentComplete: number;
        feedbackText: string;
        momentumBoostActive: boolean;
      } | null = null;

      if (rewardResult.success && (agg.primaryCategory === "VA" || agg.primaryCategory === "AR")) {
        const mg = targetedGoal || untargetedGoal;
        if (mg && mg.targetMetric && mg.targetMetric > 0) {
          try {
            const feedbackEntries = await storage.getEntries(userId);
            const pfUser = await storage.getUser(userId);
            const completedUnits = rewardedEntriesForGoal(mg, feedbackEntries).length;

            // Momentum Boost: active for user's first targeted goal until first cup fills
            const boostEligible = mg.goalType === "targeted" && pfUser && !pfUser.firstGoalMomentumUsed;
            const momentumBoostActive = !!boostEligible && completedUnits < BOOST_FIRST_CUP_THRESHOLD;

            // Expire boost when first cup threshold is reached
            if (boostEligible && completedUnits >= BOOST_FIRST_CUP_THRESHOLD && pfUser && !pfUser.firstGoalMomentumUsed) {
              storage.updateUser(userId, { firstGoalMomentumUsed: true } as any).catch(() => {});
              console.log(`[MOMENTUM_BOOST] First cup filled — boost expired for user ${userId}`);
            }

            const targetUnits = mg.targetMetric;
            const clampedCompleted = Math.min(completedUnits, targetUnits);
            const percentComplete = Math.round((clampedCompleted / targetUnits) * 100);
            let unitLabel = "actions";
            const titleLower = (mg.title || "").toLowerCase();
            const numPattern = new RegExp(`\\b${targetUnits}\\s+([a-zA-Z]+)`);
            const unitMatch = titleLower.match(numPattern);
            const STOP_WORDS = new Set(["in","of","by","the","a","an","per","within","for","and","or","to"]);
            if (unitMatch && unitMatch[1] && !STOP_WORDS.has(unitMatch[1])) {
              unitLabel = unitMatch[1];
            }
            const feedbackText = clampedCompleted >= targetUnits
              ? `Progress recorded. You've completed all ${targetUnits} ${unitLabel} — goal reached!`
              : `Progress recorded. You have completed ${clampedCompleted} of ${targetUnits} required ${unitLabel}. You are now ${percentComplete}% toward your goal.`;
            progressFeedback = { completedUnits: clampedCompleted, targetUnits, percentComplete, feedbackText, momentumBoostActive };
          } catch (_pfErr) { /* non-critical */ }
        }
      }

      // --- GOAL COMPLETION CEREMONY ---
      let goalCompleted: {
        goalId: string;
        goalTitle: string;
        completedUnits: number;
        targetUnits: number;
        daysUsed: number;
        vaCount: number;
        streakAtCompletion: number;
        seedStage: number;
        completionGrowth: {
          prevWaterEvents: number;
          prevCupsFilled: number;
          prevSeedStage: number;
          newWaterEvents: number;
          newCupsFilled: number;
          newSeedStage: number;
          waterAdded: number;
          cupJustFilled: boolean;
          stageAdvanced: boolean;
        };
      } | null = null;

      let completionGrowthResult: RewardResult["growthResult"] = null;

      if (progressFeedback?.percentComplete === 100 && targetedGoal && targetedGoal.status === "active") {
        try {
          console.log(`[COMPLETION] Starting ceremony pipeline for goal "${targetedGoal.title}" (${targetedGoal.id})`);

          // State after normal VA reward engine ran
          const prevWE = growthResult?.waterEvents ?? (targetedGoal.waterEvents ?? 0);
          const prevCups = growthResult?.cupsFilled ?? (targetedGoal.cupsFilled ?? 0);
          const prevStage = growthResult?.seedStage ?? (targetedGoal.seedStage ?? 0);

          // Completion bonus: fill the current partial cup (minimum 10 water units = 1 full cup)
          const partialInCup = prevWE % 10;
          const bonusWater = partialInCup === 0 ? 10 : 10 - partialInCup;
          console.log(`[COMPLETION] Reward calc | prevWE=${prevWE} prevCups=${prevCups} prevStage=${prevStage} bonusWater=${bonusWater}`);

          const cGrowth = computeGrowthUpdate(prevWE, prevCups, prevStage, bonusWater);
          console.log(`[COMPLETION] Growth result | newWE=${cGrowth.waterEvents} newCups=${cGrowth.cupsFilled} newStage=${cGrowth.seedStage} cupFilled=${cGrowth.cupJustFilled} stageAdv=${cGrowth.stageAdvanced}`);

          // Single atomic write: completion status + growth bonus
          await storage.updateGoal(targetedGoal.id, {
            status: "completed",
            isActive: 0,
            percentComplete: 100,
            treeGrowthScore: 100,
            actionPoints: 0,
            waterEvents: cGrowth.waterEvents,
            cupsFilled: cGrowth.cupsFilled,
            seedStage: cGrowth.seedStage,
          });
          console.log(`[COMPLETION] DB write success | status=completed isActive=0 waterEvents=${cGrowth.waterEvents} cups=${cGrowth.cupsFilled} stage=${cGrowth.seedStage}`);

          completionGrowthResult = {
            waterEvents: cGrowth.waterEvents,
            cupsFilled: cGrowth.cupsFilled,
            seedStage: cGrowth.seedStage,
            cupJustFilled: cGrowth.cupJustFilled,
            stageAdvanced: cGrowth.stageAdvanced,
            preResetFillPercent: cGrowth.preResetFillPercent,
          };

          const daysUsed = targetedGoal.createdAt
            ? Math.max(1, Math.ceil((Date.now() - new Date(targetedGoal.createdAt).getTime()) / (1000 * 60 * 60 * 24)))
            : 1;

          goalCompleted = {
            goalId: targetedGoal.id,
            goalTitle: targetedGoal.title,
            completedUnits: progressFeedback.completedUnits,
            targetUnits: progressFeedback.targetUnits,
            daysUsed,
            vaCount: progressFeedback.completedUnits,
            streakAtCompletion: finalStreak,
            seedStage: cGrowth.seedStage,
            completionGrowth: {
              prevWaterEvents: prevWE,
              prevCupsFilled: prevCups,
              prevSeedStage: prevStage,
              newWaterEvents: cGrowth.waterEvents,
              newCupsFilled: cGrowth.cupsFilled,
              newSeedStage: cGrowth.seedStage,
              waterAdded: bonusWater,
              cupJustFilled: cGrowth.cupJustFilled,
              stageAdvanced: cGrowth.stageAdvanced,
            },
          };

          console.log(`[COMPLETION] PIPELINE COMPLETE | goal="${targetedGoal.title}" | user=${userId} | ${progressFeedback.completedUnits}/${progressFeedback.targetUnits} units | ${daysUsed} days | streak=${finalStreak}`);
          console.log(`[COMPLETION] DEBUG | completedGoalId=${targetedGoal.id} | rewardsApplied=true | waterAdded=${bonusWater} | creditsAdded=0 | growthChanged=${cGrowth.stageAdvanced} | ceremonyTriggered=true`);
        } catch (completionErr) {
          console.error(`[GOAL_FLOW_ERROR] completion_pipeline | goalId=${targetedGoal?.id} | err="${(completionErr as Error).message}"`);
        }
      }

      // A real action with no goal to credit: Jai offers the guided goal setup
      // (at most once per session) so the next one can count.
      if (rewardResult.skipReason === "no_active_goal") {
        await maybeOfferGoalSetup(req, userId).catch((err) => console.error("[GOAL_SETUP] offer after action error:", err));
      }

      return res.json({
        userMessage: userMsg,
        jaeMessage: jaeMsg,
        titan: { category: agg.primaryCategory, actionPoints: apDelta, insightPoints: ipDelta, driftMarkers: driftDelta },
        escalation: (escalation.escalationMessage && !justVerified) ? { message: escalation.escalationMessage, cBurn: escalation.cBurnTriggered, driftWarning: escalation.driftWarning } : null,
        water: (agg.primaryCategory === "VA" || agg.primaryCategory === "AR") ? (() => {
          const mg = targetedGoal || untargetedGoal;
          // Prefer completionGrowthResult (includes bonus water) over normal reward result
          const effectiveGrowth = completionGrowthResult ?? growthResult;
          const we = effectiveGrowth?.waterEvents ?? (mg?.waterEvents ?? 0);
          const cf = effectiveGrowth?.cupsFilled ?? (mg?.cupsFilled ?? 0);
          const ap = completionGrowthResult ? 0 : (postUpdateAP ?? ((mg?.actionPoints ?? 0) + apDelta));
          const fillPct = Math.min(100, Math.round(we * 10 + ap));
          // Normal actions report the garden's own numbers so the chat water
          // bar matches Home/Progress; the completion ceremony keeps its bonus.
          if (displayWater && !completionGrowthResult) {
            return {
              awarded: rewardResult.success && rewardResult.apActuallyAwarded > 0 && !!mg,
              goalId: mg?.id || null,
              ...displayWater,
              actionPointsAccumulated: rewardResult.apActuallyAwarded,
              actionPointsNeeded: 10,
              rewardTransaction: rewardResult.skipReason ?? "success",
              progressFeedback,
            };
          }
          return {
            // awarded is TRUE when reward transaction succeeded OR when completion bonus fired
            awarded: (rewardResult.success && rewardResult.apActuallyAwarded > 0 && !!mg) || !!completionGrowthResult,
            goalId: waterGoalId || mg?.id || null,
            waterEvents: we,
            cupsFilled: cf,
            seedStage: effectiveGrowth?.seedStage ?? (mg?.seedStage ?? 0),
            cupJustFilled: effectiveGrowth?.cupJustFilled ?? false,
            stageAdvanced: effectiveGrowth?.stageAdvanced ?? false,
            fillPercent: fillPct,
            preResetFillPercent: effectiveGrowth?.preResetFillPercent ?? fillPct,
            actionPointsAccumulated: ap,
            actionPointsNeeded: 10,
            rewardTransaction: rewardResult.skipReason ?? "success",
            progressFeedback,
          };
        })() : null,
        entryQualification,
        reflectionSaved,
        goalCompleted,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  // ─── Support & Onboarding Agent (Agent 03) ────────────────────────────────
  // Trust & Safety runs first on every inquiry, same as chat — a support
  // question can carry distress language too, and that always wins.
  app.post("/api/users/:userId/support/ask", async (req, res) => {
    try {
      const userId = req.params.userId;
      const text = String(req.body?.text ?? "").trim();
      if (!text) return res.status(400).json({ message: "Text is required" });

      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const safety = await evaluateMessage(userId, text, [], "chat");
      if (safety.triggered && safety.responseText) {
        return res.json({ outcome: "safety", answer: safety.responseText });
      }

      const result = await classifySupportInquiry(userId, text);
      return res.json(result);
    } catch (err) {
      console.error("[SUPPORT] ask error:", err);
      return res.status(500).json({ message: "Support request failed" });
    }
  });

  // Memory as cards (server/memoryCards.ts): one per journal session, chips
  // for single moments, one "From chat" card per day. Stored records unchanged.
  app.get("/api/users/:userId/memory-cards", async (req, res) => {
    const [list, journal] = await Promise.all([
      storage.getEntries(req.params.userId),
      storage.getGroundingJournalEntries(req.params.userId),
    ]);
    return res.json(buildMemoryCards(list as any, journal as any));
  });

  app.get("/api/users/:userId/entries", async (req, res) => {
    const list = await storage.getEntries(req.params.userId);
    return res.json(list);
  });

  // POST /api/users/:userId/confirm-progress
  // Called by the frontend nudge card when a user clicks "Log Progress" to
  // explicitly confirm a progress statement that TITAN classified as IO/RW.
  // Awards VA-level reward (3 AP) and returns the same water shape as the
  // messages endpoint. Deduplication in rewardEngine blocks double-clicks.
  app.post("/api/users/:userId/confirm-progress", async (req, res) => {
    try {
      const { userId } = req.params;
      const { rawText, localDate, userTimezone } = req.body;
      if (!rawText || typeof rawText !== "string" || !rawText.trim()) {
        return res.status(400).json({ message: "rawText required" });
      }

      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const goals = await storage.getActiveGoals(userId);
      const targetedGoal = goals.find((g) => g.goalType === "targeted") || null;
      const untargetedGoal = goals.find((g) => g.goalType === "untargeted") || null;
      const matchGoal = targetedGoal || untargetedGoal;
      const growthBefore = matchGoal ? computeDisplayGrowth(matchGoal, await storage.getEntries(userId), user) : null;

      const VA_AP = 3;
      const confirmHeartbeat = classifyMultipleActions(rawText.trim())[0]?.heartbeatCredit ?? null;
      const rewardResult = await processRewardTransaction({
        userId,
        rawText: rawText.trim(),
        apDelta: VA_AP,
        matchGoal: matchGoal || null,
        actionType: "VA",
        todayStr: (typeof localDate === "string" && localDate) || todayStr(),
        ...(typeof userTimezone === "string" && userTimezone ? { userTimezone } : {}),
        waterUnits: weightedWaterUnits(user, "VA", confirmHeartbeat),
      });

      if (!rewardResult.success) {
        console.log(`[CONFIRM] blocked | reason=${rewardResult.skipReason} | text="${rawText.substring(0, 60)}"`);
        return res.json({ awarded: false, rewardTransaction: rewardResult.skipReason, water: null });
      }

      console.log(`[CONFIRM] success | userId=${userId} | ap=${VA_AP} | waterAwarded=${rewardResult.waterAwarded} | text="${rawText.substring(0, 60)}"`);

      // Every rewarded entry adds garden water, so report the garden's own
      // numbers — the same ones Home and Progress show.
      const water = matchGoal && growthBefore
        ? waterTransition(growthBefore, computeDisplayGrowth(matchGoal, await storage.getEntries(userId), user))
        : null;

      return res.json({
        awarded: true,
        rewardTransaction: "success",
        water: water ? {
          awarded: true,
          goalId: matchGoal!.id,
          ...water,
          actionPointsAccumulated: VA_AP,
          actionPointsNeeded: 10,
          rewardTransaction: "success",
        } : null,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  // Heartbeat Trends (Premium): every assessment's Five Heartbeat scores in
  // date order, so the client can show how each heartbeat moved over time.
  app.get("/api/users/:userId/heartbeat-trends", async (req, res) => {
    try {
      const user = await storage.getUser(req.params.userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      if (!getFeatureLimits(user).heartbeatTrends) {
        return res.status(403).json({
          message: "Heartbeat Trends are a Premium feature.",
          upgradeRequired: true,
          feature: "heartbeat_trends",
        });
      }
      const history = await storage.getAssessments(user.id);
      return res.json(history.map((a) => ({
        date: a.createdAt,
        totalScore: a.totalScore,
        heartbeatScores: a.heartbeatScores,
      })));
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/users/:userId/assessment", async (req, res) => {
    const assessment = await storage.getLatestAssessment(req.params.userId);
    return res.json(assessment || null);
  });

  app.post("/api/users/:userId/assessment", async (req, res) => {
    try {
      const userId = req.params.userId;
      const { answers } = req.body;
      if (
        !Array.isArray(answers) ||
        answers.length !== 10 ||
        // The scale is 0–5 (Strongly Disagree → Strongly Agree): the buttons
        // send 0–5, the total is out of 50, and the stage bands are 0–15 /
        // 16–30 / 31–45 / 46–50.
        !answers.every((a: unknown) => typeof a === "number" && Number.isInteger(a) && a >= 0 && a <= 5)
      ) {
        return res.status(400).json({ message: "answers must be an array of 10 whole numbers from 0 to 5" });
      }

      const previousAssessment = await storage.getLatestAssessment(userId);

      // The first assessment is free; retaking it (Monthly Recalibration) is Premium.
      if (previousAssessment) {
        const assessUser = await storage.getUser(userId);
        if (assessUser && !getFeatureLimits(assessUser).monthlyRecalibration) {
          return res.status(403).json({
            message: "Recalibrating your Five Heartbeats is a Premium feature.",
            upgradeRequired: true,
            feature: "monthly_recalibration",
          });
        }
      }

      const totalScore = answers.reduce((sum: number, v: number) => sum + v, 0);

      let stage: string;
      if (totalScore <= 15) stage = "seed";
      else if (totalScore <= 30) stage = "sprout";
      else if (totalScore <= 45) stage = "growth";
      else stage = "bloom";

      const motivationalMessages: Record<string, string> = {
        seed: "You're planting new habits. Focus on clarity and one small daily action. Every tree starts small.",
        sprout: "You're building consistency. Keep watering your routines and refining your mindset. Consistency feeds the seed.",
        growth: "You're growing strong roots. Stay flexible and keep adapting. Growth isn't comfortable — it's movement.",
        bloom: "You're thriving. Keep nurturing what's working and share your growth with others. Your effort is showing.",
      };

      const motivationalMessage = motivationalMessages[stage];

      const weakest = getWeakestHeartbeat(answers);
      const heartbeatScores = computeHeartbeatScores(answers);

      const assessment = await storage.createAssessment({
        userId,
        answers,
        totalScore,
        stage,
        motivationalMessage,
        heartbeatScores,
        weakestHeartbeat: weakest.heartbeat,
      });

      await storage.updateUser(userId, { weeklyCycleStart: new Date() } as any);

      if (previousAssessment) {
        const prevScore = previousAssessment.totalScore;
        const scoreDelta = totalScore - prevScore;
        const prevScores = (previousAssessment.heartbeatScores as Record<string, number>) || {};
        const HB_LABELS: Record<string, string> = HEARTBEAT_NAMES;
        const improvements = Object.entries(heartbeatScores)
          .filter(([k, v]) => prevScores[k] !== undefined && v > prevScores[k])
          .map(([k, v]) => `${HB_LABELS[k] ?? k} (${prevScores[k]} → ${v})`);
        const declines = Object.entries(heartbeatScores)
          .filter(([k, v]) => prevScores[k] !== undefined && v < prevScores[k])
          .map(([k, v]) => `${HB_LABELS[k] ?? k} (${prevScores[k]} → ${v})`);

        const direction = scoreDelta > 0 ? "up" : scoreDelta < 0 ? "down" : "steady";
        const deltaStr = scoreDelta > 0 ? `+${scoreDelta}` : `${scoreDelta}`;

        let comparisonMsg = `Your score moved from ${prevScore} to ${totalScore} (${deltaStr} points ${direction}).`;
        if (improvements.length > 0) comparisonMsg += ` Heartbeats that grew: ${improvements.join(", ")}.`;
        if (declines.length > 0) comparisonMsg += ` Areas to watch: ${declines.join(", ")}.`;
        if (scoreDelta > 0) {
          comparisonMsg += " That's real movement — the kind that shows up when you keep showing up.";
        } else if (scoreDelta === 0) {
          comparisonMsg += " Holding steady is not nothing. Keep building.";
        } else {
          comparisonMsg += " Honesty in a check-in is a form of progress. Now you know where to focus.";
        }

        await storage.createMessage({ userId, text: comparisonMsg, sender: "jae" });
      }

      return res.json(assessment);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/users/:id/consistency-summary", async (req, res) => {
    try {
      const userId = req.params.id;
      const allEntries = await storage.getEntries(userId);

      const distinctDates = new Set(allEntries.map((e) => e.date));

      // The client passes its own calendar day; fall back to the server's.
      const localDate = typeof req.query.localDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.localDate)
        ? req.query.localDate
        : todayStr();
      const todayDate = localDate;
      const windowStart = shiftDateStr(localDate, -6);

      let weeklyActiveDays = 0;
      Array.from(distinctDates).forEach((d) => {
        if (d >= windowStart && d <= todayDate) weeklyActiveDays++;
      });

      const weeklyWaterLevelPercent = Math.round(Math.min((weeklyActiveDays / 7) * 100, 100));
      const showUp = computeShowUpStreak(Array.from(distinctDates), todayDate);

      const lifetimeActiveDays = distinctDates.size;

      let seedStageName: string;
      let seedStageDescription: string;
      let seedStageIconKey: string;

      if (lifetimeActiveDays <= 7) {
        seedStageName = "Seed";
        seedStageDescription = "You've started. Protect the habit.";
        seedStageIconKey = "seed";
      } else if (lifetimeActiveDays <= 21) {
        seedStageName = "Germinating";
        seedStageDescription = "Roots are forming. Stay steady.";
        seedStageIconKey = "germinating";
      } else if (lifetimeActiveDays <= 45) {
        seedStageName = "Sprout";
        seedStageDescription = "You're breaking the surface.";
        seedStageIconKey = "sprout";
      } else if (lifetimeActiveDays <= 90) {
        seedStageName = "Growing";
        seedStageDescription = "Momentum is visible.";
        seedStageIconKey = "growing";
      } else {
        seedStageName = "Rooted";
        seedStageDescription = "Consistency is part of who you are now.";
        seedStageIconKey = "rooted";
      }

      return res.json({
        weeklyWaterLevelPercent,
        weeklyActiveDays,
        currentStreak: showUp.current,
        previousStreak: showUp.previous,
        activeToday: showUp.activeToday,
        lifetimeActiveDays,
        seedStageName,
        seedStageDescription,
        seedStageIconKey,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  // ─── Goal CRUD with Discipline Protection ───

  app.get("/api/users/:userId/goals", async (req, res) => {
    try {
      const activeGoals = await storage.getActiveGoals(req.params.userId);
      return res.json(activeGoals);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/users/:userId/goals/all", async (req, res) => {
    try {
      const allGoals = await storage.getAllGoals(req.params.userId);
      return res.json(allGoals);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/users/:userId/goals", async (req, res) => {
    try {
      const userId = req.params.userId;
      const { goalType } = req.body;
      if (!goalType || !["targeted", "untargeted"].includes(goalType)) {
        return res.status(400).json({ message: "goalType must be 'targeted' or 'untargeted'" });
      }

      const planted = await plantGoal(userId, {
        goalType,
        title: req.body.title || "",
        emotionalWhy: req.body.emotionalWhy,
        focusArea: req.body.focusArea,
        metricType: req.body.metricType,
        deadline: req.body.deadline,
        baselineMetric: req.body.baselineMetric,
        targetMetric: req.body.targetMetric,
        microHabit: req.body.microHabit,
        weeklyTarget: req.body.weeklyTarget,
        localDate: req.body?.localDate,
        userTimezone: req.body?.userTimezone,
      });
      if (!planted.ok) {
        return res.status(planted.status).json({
          message: planted.message,
          ...(planted.upgradeRequired ? { upgradeRequired: true, feature: "dual_goals" } : {}),
        });
      }
      const goal = planted.goal;
      return res.json(goal);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.patch("/api/goals/:goalId", async (req, res) => {
    try {
      const existing = await assertGoalOwns(req, res, req.params.goalId);
      if (!existing) return;
      const goal = await storage.updateGoal(req.params.goalId, req.body);
      if (!goal) return res.status(404).json({ message: "Goal not found" });
      return res.json(goal);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/goals/:goalId/archive", async (req, res) => {
    try {
      const existing = await assertGoalOwns(req, res, req.params.goalId);
      if (!existing) return;
      const goal = await storage.updateGoal(req.params.goalId, { status: "archived", isActive: 0 });
      if (!goal) return res.status(404).json({ message: "Goal not found" });
      return res.json(goal);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/goals/:goalId/complete", async (req, res) => {
    try {
      const goal = await assertGoalOwns(req, res, req.params.goalId);
      if (!goal) return;

      const statusLabel = goal.goalType === "untargeted"
        ? (req.body.completionType || "integrated")
        : "completed";

      const updated = await storage.updateGoal(req.params.goalId, {
        status: statusLabel,
        isActive: 0,
        percentComplete: goal.goalType === "targeted" ? 100 : goal.percentComplete,
        treeGrowthScore: 100,
      });
      return res.json(updated);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/goals/:goalId/log", async (req, res) => {
    try {
      const goal = await assertGoalOwns(req, res, req.params.goalId);
      if (!goal) return;

      const summary = req.body.summary || "Activity logged";
      const mood = req.body.mood || "neutral";
      const progressValue = req.body.progressValue ?? null;

      const logLocalDate = (req.body?.localDate as string | undefined) || new Date().toLocaleDateString("en-CA");
      const entry = await storage.createEntry({
        userId: goal.userId,
        goalId: goal.id,
        date: logLocalDate,
        summary,
        mood,
        ...(req.body?.userTimezone ? { userTimezone: req.body.userTimezone } : {}),
      });

      const goalEntries = await storage.getEntriesByGoalId(goal.id);

      if (goal.goalType === "targeted" && progressValue !== null && goal.targetMetric && goal.baselineMetric !== null) {
        const range = goal.targetMetric - (goal.baselineMetric ?? 0);
        const current = progressValue - (goal.baselineMetric ?? 0);
        const pct = range > 0 ? Math.min(Math.round((current / range) * 100), 100) : 0;
        const treeScore = Math.min(pct, 100);
        await storage.updateGoal(goal.id, { percentComplete: pct, treeGrowthScore: treeScore });
      }

      if (goal.goalType === "untargeted") {
        const distinctDates = new Set(goalEntries.map((e) => e.date));
        const now = new Date();
        // "Today" is the user's own calendar day (entries are stamped with it),
        // so an evening log in a US timezone doesn't read as tomorrow in UTC.
        const today = logLocalDate;
        const windowStart = shiftDateStr(today, -6);

        let weeklyActive = 0;
        distinctDates.forEach((d) => {
          if (d >= windowStart && d <= today) weeklyActive++;
        });

        const momentum = Math.round(Math.min((weeklyActive / 7) * 100, 100));

        const allDates = Array.from(distinctDates).sort();
        let streak = 0;
        for (let i = 0; i < 365; i++) {
          const checkStr = shiftDateStr(today, -i);
          if (distinctDates.has(checkStr)) {
            streak++;
          } else {
            break;
          }
        }

        const totalDays = distinctDates.size;
        const startDate = new Date(goal.createdAt!);
        const daysSinceStart = Math.max(1, Math.ceil((now.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)));
        const consistencyR = Math.round(Math.min((totalDays / daysSinceStart) * 100, 100));

        const treeLevels = [
          { min: 0, max: 7, score: 10 },
          { min: 8, max: 21, score: 30 },
          { min: 22, max: 45, score: 55 },
          { min: 46, max: 90, score: 80 },
          { min: 91, max: Infinity, score: 100 },
        ];
        let treeScore = 0;
        for (const level of treeLevels) {
          if (totalDays >= level.min && totalDays <= level.max) {
            const rangeSize = level.max === Infinity ? 100 : level.max - level.min;
            const progress = Math.min((totalDays - level.min) / rangeSize, 1);
            const prevScore = treeLevels[treeLevels.indexOf(level) - 1]?.score ?? 0;
            treeScore = prevScore + progress * (level.score - prevScore);
            break;
          }
        }

        await storage.updateGoal(goal.id, {
          streakCount: streak,
          momentumScore: momentum,
          consistencyRate: consistencyR,
          treeGrowthScore: Math.round(treeScore),
        });
      }

      return res.json(entry);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  // ─── Garden Summary (per-goal metrics for Growth Dashboard) ───

  app.get("/api/users/:userId/garden-summary", async (req, res) => {
    try {
      const userId = req.params.userId;
      const activeGoals = await storage.getActiveGoals(userId);

      // Fetch all entries once — used to drive entry-based growth aggregation.
      // Each happy (VA/AR) entry = 1 water unit for display, counted since
      // the goal was created so a new goal always starts from 0.
      const allEntries = await storage.getEntries(userId);

      // Fetch user for Momentum Boost eligibility
      const userRecord = await storage.getUser(userId);

      const result: any = { targeted: null, untargeted: null };

      const SEED_ICONS: Record<number, string> = {
        0: "\u{1F330}", 1: "\u{1F330}", 2: "\u{1FAB4}", 3: "\u{1FAB4}",
        4: "\u{1F331}", 5: "\u{1F331}", 6: "\u{1FAB4}",
      };

      for (const goal of activeGoals) {
        // Growth state from rewarded entries (Momentum Boost applied on the
        // user's first targeted goal until the first cup fills).
        const growth = computeDisplayGrowth(goal, allEntries, userRecord);
        const { waterEvents, cupsFilled, seedStage, fillPercent, momentumBoostActive } = growth;

        // Expire boost in DB when first cup threshold is crossed (fire-and-forget)
        if (growth.boostEligible && growth.waterCount >= BOOST_FIRST_CUP_THRESHOLD) {
          storage.updateUser(userId, { firstGoalMomentumUsed: true } as any).catch(() => {});
        }

        const stageInfo = SEED_STAGE_INFO[seedStage] || SEED_STAGE_INFO[0];

        const revealedStatements: Record<number, string> = {};
        for (const [threshold, statement] of Object.entries(CUP_IDENTITY_STATEMENTS)) {
          if (fillPercent >= Number(threshold)) {
            revealedStatements[Number(threshold)] = statement;
          }
        }

        const now = new Date();

        if (goal.goalType === "targeted") {
          const daysLeft = goal.deadline
            ? Math.max(0, Math.ceil((new Date(goal.deadline).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)))
            : null;

          // percentComplete: explicit metric-based value when tracked (> 0),
          // otherwise overall water progress (waterEvents / 50) which doesn't
          // reset to 0 when a cup fills — gives a monotonically increasing %
          // that matches the "X / 50" waterEvents display in the Growth Dashboard.
          const TOTAL_WATER_EVENTS = 50;
          const overallPct = Math.round(Math.min(100, (waterEvents / TOTAL_WATER_EVENTS) * 100));
          const percentComplete = goal.percentComplete > 0
            ? goal.percentComplete
            : overallPct;

          result.targeted = {
            id: goal.id,
            title: goal.title,
            emotionalWhy: goal.emotionalWhy,
            deadline: goal.deadline,
            daysLeft,
            baselineMetric: goal.baselineMetric,
            targetMetric: goal.targetMetric,
            percentComplete,
            waterEvents,
            cupsFilled,
            seedStage,
            fillPercent,
            seedStageName: stageInfo.name,
            seedStageDescription: stageInfo.description,
            seedIcon: SEED_ICONS[seedStage] || "\u{1F330}",
            revealedStatements,
            momentumBoostActive,
          };
        } else {
          result.untargeted = {
            id: goal.id,
            title: goal.title,
            emotionalWhy: goal.emotionalWhy,
            microHabit: goal.microHabit,
            focusArea: goal.focusArea,
            streakCount: goal.streakCount,
            momentumScore: goal.momentumScore,
            consistencyRate: goal.consistencyRate,
            waterEvents,
            cupsFilled,
            seedStage,
            fillPercent,
            seedStageName: stageInfo.name,
            seedStageDescription: stageInfo.description,
            seedIcon: SEED_ICONS[seedStage] || "\u{1F330}",
            revealedStatements,
          };
        }
      }

      return res.json(result);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/users/:userId/growth-debug", async (req, res) => {
    try {
      const userId = req.params.userId;
      const activeGoals = await storage.getActiveGoals(userId);
      const allEntries = await storage.getEntries(userId);
      const debugUser = await storage.getUser(userId);

      const STAGE_CUP_REQUIREMENTS: Record<number, number> = {
        1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 8,
      };

      const goals: any[] = [];
      for (const goal of activeGoals) {
        const happyEntries = rewardedEntriesForGoal(goal, allEntries);
        const entryCount = happyEntries.length;
        const growth = computeDisplayGrowth(goal, allEntries, debugUser);
        const stageInfo = SEED_STAGE_INFO[growth.seedStage] || SEED_STAGE_INFO[0];

        const nextStage = growth.seedStage + 1;
        const nextStageCupsNeeded = STAGE_CUP_REQUIREMENTS[nextStage] ?? null;
        const cupsUntilNextStage = nextStageCupsNeeded !== null
          ? Math.max(0, nextStageCupsNeeded - growth.cupsFilled)
          : null;

        const lastEntry = happyEntries
          .slice()
          .sort((a, b) => (b.date > a.date ? 1 : -1))[0];
        const lastRewardAt = lastEntry?.date ?? null;

        goals.push({
          goalId: goal.id,
          goalTitle: goal.title,
          goalType: goal.goalType,
          totalHappyEntries: entryCount,
          waterEvents: growth.waterEvents,
          cupsFilled: growth.cupsFilled,
          fillPercent: growth.fillPercent,
          seedStage: growth.seedStage,
          seedStageName: stageInfo.name,
          nextStage: nextStage <= 6 ? nextStage : null,
          nextStageName: nextStage <= 6 ? (SEED_STAGE_INFO[nextStage]?.name ?? null) : null,
          cupsUntilNextStage,
          lastRewardAt,
        });
      }

      return res.json({
        userId,
        activeGoalCount: activeGoals.length,
        goals,
        totalHappyEntriesAllTime: allEntries.filter((e) => e.mood === "happy").length,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/users/:userId/weekly-review/status", async (req, res) => {
    try {
      const userId = req.params.userId;
      const status = await storage.getWeeklyReviewStatus(userId);

      const lastCompleted = await storage.getLatestCompletedReview(userId);
      let snapshot = null;
      if (lastCompleted) {
        const goalSnap = lastCompleted.targetedGoalSnapshot as any;
        const dirs = lastCompleted.heartbeatDirections as any;
        const dirSymbol = (d: string) => d === "up" ? "↑" : d === "down" ? "↓" : "→";
        snapshot = {
          reviewId: lastCompleted.id,
          date: lastCompleted.completedAt ? new Date(lastCompleted.completedAt).toISOString().split("T")[0] : lastCompleted.cycleStartDate,
          goalNet: goalSnap?.hasGoal ? goalSnap.netChange : null,
          metricType: goalSnap?.metricType || null,
          heartbeatSummary: dirs ? `${dirSymbol(dirs.clarity)} ${dirSymbol(dirs.consistency)} ${dirSymbol(dirs.mindset)} ${dirSymbol(dirs.adaptation)} ${dirSymbol(dirs.courage)}` : null,
        };
      }

      return res.json({ ...status, lastSnapshot: snapshot });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/users/:userId/weekly-review/generate", async (req, res) => {
    try {
      const userId = req.params.userId;
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const existing = await storage.getPendingWeeklyReview(userId);
      if (existing) return res.json(existing);

      const cycleStart = user.weeklyCycleStart;
      if (!cycleStart) return res.status(400).json({ message: "No weekly cycle started" });

      const cycleStartDate = new Date(cycleStart);
      const recentMessages = await storage.getMessagesSince(userId, cycleStartDate);

      const activeGoals = await storage.getActiveGoals(userId);
      const targetedGoal = activeGoals.find(g => g.goalType === "targeted");

      const lastReview = await storage.getLatestCompletedReview(userId);
      const lastMeasurable = lastReview?.currentMeasurable ?? targetedGoal?.baselineMetric ?? null;

      let goalProgress: any = { hasGoal: false };
      let currentMeasurable: number | null = null;

      if (targetedGoal) {
        const goalEntries = await storage.getEntriesByGoalId(targetedGoal.id);
        const recentEntries = goalEntries.filter(e => {
          const entryDate = new Date(e.date);
          return entryDate >= cycleStartDate;
        });

        const latestProgressEntry = recentEntries.length > 0 ? recentEntries[0] : null;

        if (targetedGoal.metricType === "lbs" || targetedGoal.metricType === "kg" || targetedGoal.metricType === "weight") {
          const progressMatch = latestProgressEntry?.summary?.match(/(\d+\.?\d*)/);
          currentMeasurable = progressMatch ? parseFloat(progressMatch[1]) : lastMeasurable;
        } else {
          currentMeasurable = targetedGoal.percentComplete ?? 0;
        }

        const netChange = (currentMeasurable != null && lastMeasurable != null)
          ? Math.round((currentMeasurable - lastMeasurable) * 100) / 100
          : null;

        goalProgress = {
          hasGoal: true,
          goalStatement: targetedGoal.title,
          lastWeekValue: lastMeasurable,
          currentValue: currentMeasurable,
          netChange,
          metricType: targetedGoal.metricType || "units",
        };
      }

      const directions = await evaluateHeartbeatDirections(recentMessages);

      const credits = (user.heartbeatCredits || { clarity: 0, consistency: 0, mindset: 0, adaptation: 0, courage: 0 }) as HeartbeatCredits;
      const balance = computeHeartbeatBalance(credits);

      let balanceFeedback = "";
      if (balance.feedbackType === "balanced") {
        balanceFeedback = " All heartbeats are balanced (each ≥15%).";
      } else if (balance.weakHeartbeats.length > 0) {
        const weakNames = balance.weakHeartbeats.map(k => HEARTBEAT_NAMES[k]).join(", ");
        balanceFeedback = ` Heartbeat imbalance detected: ${weakNames} below 15%. Distribution: Clarity ${balance.percentages.clarity}%, Consistency ${balance.percentages.consistency}%, Mindset ${balance.percentages.mindset}%, Adaptation ${balance.percentages.adaptation}%, Courage ${balance.percentages.courage}%.`;
      }

      // Premium gets Jai's full written analysis plus the heartbeat balance
      // breakdown; Lite gets a plain summary of the same numbers.
      let fullAnalysis: string;
      if (getFeatureLimits(user).weeklyReviewDepth === "full") {
        const analysis = await generateCollectiveAnalysis(goalProgress, directions, recentMessages);
        fullAnalysis = analysis + balanceFeedback;
      } else {
        fullAnalysis = buildWeeklySummary(goalProgress, directions);
      }

      const review = await storage.createWeeklyReview({
        userId,
        cycleStartDate: cycleStartDate.toISOString().split("T")[0],
        status: "pending",
        targetedGoalSnapshot: goalProgress,
        heartbeatDirections: directions,
        collectiveAnalysis: fullAnalysis,
        previousMeasurable: lastMeasurable,
        currentMeasurable,
      });

      const dirSymbol = (d: string) => d === "up" ? "↑" : d === "down" ? "↓" : "→";
      const heartbeatLine = `${dirSymbol(directions.clarity)} ${dirSymbol(directions.consistency)} ${dirSymbol(directions.mindset)} ${dirSymbol(directions.adaptation)} ${dirSymbol(directions.courage)}`;
      const calendarSummary = goalProgress.hasGoal
        ? `Weekly Review — ${goalProgress.goalStatement} | Net: ${goalProgress.netChange ?? "N/A"} | Heartbeats: ${heartbeatLine}`
        : `Weekly Review — No targeted goal | Heartbeats: ${heartbeatLine}`;

      const reviewLocalDate = (req.body?.localDate as string | undefined) || new Date().toLocaleDateString("en-CA");
      await storage.createEntry({
        userId,
        date: reviewLocalDate,
        summary: calendarSummary,
        mood: "neutral",
        goalId: null,
      });

      return res.json(review);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/users/:userId/weekly-review/:reviewId/complete", async (req, res) => {
    try {
      const userId = req.params.userId;
      const reviewId = req.params.reviewId;

      const pending = await storage.getPendingWeeklyReview(userId);
      if (!pending || pending.id !== reviewId) {
        return res.status(404).json({ message: "Review not found for this user" });
      }

      const review = await storage.completeWeeklyReview(reviewId);
      if (!review) return res.status(404).json({ message: "Review not found" });

      await storage.updateUser(userId, { weeklyCycleStart: new Date() } as any);

      return res.json(review);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/users/:userId/weekly-review/history", async (req, res) => {
    try {
      const userId = req.params.userId;
      const pending = await storage.getPendingWeeklyReview(userId);
      const latest = await storage.getLatestCompletedReview(userId);
      const reviews = [pending, latest].filter(Boolean);
      return res.json(reviews);
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  // ─── Subscription Status Route ───

  app.get("/api/users/:userId/subscription", async (req, res) => {
    try {
      const userId = req.params.userId;
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const effective = deriveEffectiveState(user);

      return res.json({
        subscriptionState: effective.subscriptionState,
        subscriptionTier: effective.subscriptionTier,
        badge: getSubscriptionBadge({ ...user, ...effective } as any),
        trialDaysRemaining: getTrialDaysRemaining(user),
        featureLimits: getFeatureLimits({ ...user, ...effective } as any),
        platform: user.subscriptionPlatform || null,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Server error" });
    }
  });

  // ─── Photo Upload + Vision Analysis ───

  app.post("/api/users/:userId/messages/photo", async (req, res) => {
    const startTime = Date.now();
    try {
      const userId = req.params.userId;
      const { photoUrl, caption, localDate, uploadAttemptId, contentHash, source, lastModified, capturedAt, userTimezone } = req.body;

      if (!photoUrl) return res.status(400).json({ ok: false, message: "photoUrl is required", code: "MISSING_PHOTO" });

      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ ok: false, message: "User not found", code: "USER_NOT_FOUND" });

      const dateKey = localDate || todayStr();

      console.log(`[PHOTO] Start: userId=${userId} photoUrl=${photoUrl.substring(0, 60)} caption="${(caption || "").substring(0, 40)}" attemptId=${uploadAttemptId || "none"}`);

      const duplicate = await storage.getPhotoMemoryByUrl(userId, photoUrl);
      if (duplicate) {
        console.log(`[PHOTO] IDEMPOTENT HIT: photoUrl already processed (memoryId=${duplicate.id}, messageId=${duplicate.messageId})`);
        const existingPhotoMsg = await storage.getMessageById(duplicate.messageId);
        let existingJaeMsg = null;
        if (existingPhotoMsg) {
          const allMsgs = await storage.getMessages(userId);
          const photoIdx = allMsgs.findIndex((m) => m.id === existingPhotoMsg.id);
          if (photoIdx >= 0 && photoIdx + 1 < allMsgs.length) {
            const nextMsg = allMsgs[photoIdx + 1];
            if (nextMsg.sender === "jae") existingJaeMsg = nextMsg;
          }
        }
        return res.json({
          ok: true,
          idempotent: true,
          photoMessage: existingPhotoMsg || null,
          jaeResponse: existingJaeMsg || null,
          analysis: duplicate.analysisJson || null,
          photoMemory: duplicate,
        });
      }

      const photoMessage = await storage.createMessage({
        userId,
        text: caption || "📷 Photo uploaded",
        sender: "user",
        messageType: "photo",
        status: "pending_analysis",
        photoUrl,
      });

      const serveUrl = photoUrl.startsWith("/objects/")
        ? `${req.protocol}://${req.get("host")}${photoUrl}`
        : photoUrl;
      const freshness = assessFreshness({
        source: source === "camera" ? "camera" : source === "gallery" ? "gallery" : "unknown",
        lastModified: typeof lastModified === "number" ? lastModified : null,
        capturedAt: typeof capturedAt === "number" ? capturedAt : null,
        localDate: dateKey,
        timeZone: userTimezone,
      });
      const hash = typeof contentHash === "string" && /^[a-f0-9]{64}$/.test(contentHash) ? contentHash : null;
      const sameImage = hash ? await storage.getPhotoMemoryByHash(userId, hash) : undefined;

      const photoMemory = await storage.createPhotoMemory({
        userId,
        messageId: photoMessage.id,
        dateKey,
        photoUrl,
        status: "pending_analysis",
        waterAwarded: 0,
        contentHash: hash,
      });

      const activeGoals = await storage.getActiveGoals(userId);
      const targetedGoal = activeGoals.find((g) => g.goalType === "targeted");
      const untargetedGoal = activeGoals.find((g) => g.goalType === "untargeted");
      const matchGoal = targetedGoal || untargetedGoal;

      // Same image again: no second look, no water.
      if (sameImage) {
        const analysis = { ...(sameImage.analysisJson as any ?? {}), next_prompt: "" } as VisionAnalysisResult;
        const decision = decidePhotoWater({ hasGoal: !!matchGoal, duplicate: true, confidence: 0, relevant: false, evidence: "unknown", needsContext: false, freshness });
        const text = photoReplyText(decision, analysis);
        await logPhotoDecision(photoMemory, analysis, decision, { jaiResponse: text, freshness, source: String(source || "unknown"), serveUrl });
        await storage.updateMessage(photoMessage.id, { status: "analyzed", analysisJson: { ...analysis, water_award: 0 } as any });
        const jaeResponse = await storage.createMessage({ userId, text, sender: "jae", messageType: "text", status: "sent" });
        console.log(`[PHOTO] duplicate of ${sameImage.id} | 0 water`);
        return res.json({ ok: true, validation: { status: "duplicate", reason: decision.reason }, photoMessage, jaeResponse, analysis, photoMemory, water: null });
      }

      // The hidden calendar entry for the photo — promoted only if it earns water.
      const photoEntry = await storage.createEntry({
        userId,
        date: dateKey,
        summary: caption ? `📷 ${caption}` : "📷 Photo uploaded",
        mood: "neutral",
      });
      await storage.updatePhotoMemory(photoMemory.id, { entryId: photoEntry.id });

      let analysis: VisionAnalysisResult;
      try {
        analysis = await analyzePhoto(
          serveUrl,
          caption || "",
          targetedGoal?.title || null,
          untargetedGoal?.title || null,
          user.name || "",
          matchGoal ? { goalWhy: matchGoal.emotionalWhy, recentMemory: await photoMemoryLines(userId) } : {},
        );
      } catch (analysisErr: any) {
        console.error(`[PHOTO] Vision analysis failed after ${Date.now() - startTime}ms:`, analysisErr?.message || analysisErr);
        analysis = {
          labels: [],
          confidence: 0,
          action_type: "unknown_or_irrelevant",
          proof_level: 0,
          water_award: 0,
          water_reason: "Analysis unavailable",
          risk_flags: ["analysis_error"],
          tags: [],
          next_prompt: "Got it. I wasn't able to review this photo right now, but keep sharing your progress.",
        };
      }

      const decision = decidePhotoWater({
        hasGoal: !!matchGoal,
        duplicate: false,
        confidence: typeof analysis.confidence === "number" ? analysis.confidence : 0,
        relevant: (analysis.action_type || "unknown_or_irrelevant") !== "unknown_or_irrelevant",
        evidence: analysis.evidence_type ?? "unknown",
        needsContext: analysis.needs_context === true,
        freshness,
      });
      const jaeText = photoReplyText(decision, analysis);
      const loggedMemory = { ...photoMemory, entryId: photoEntry.id };
      await logPhotoDecision(loggedMemory, analysis, decision, { jaiResponse: jaeText, freshness, source: String(source || "unknown"), serveUrl });
      analysis.water_award = decision.water;
      await storage.updateMessage(photoMessage.id, { status: "analyzed", analysisJson: analysis as any });
      console.log(`[PHOTO] decision=${decision.result} | confidence=${analysis.confidence} | evidence=${analysis.evidence_type} | freshness=${freshness} | source=${source || "unknown"} | water=${decision.water} | ${decision.reason}`);

      let photoDisplayWater: ReturnType<typeof waterTransition> | null = null;
      if (decision.result === "approved" && matchGoal) {
        const growthBefore = computeDisplayGrowth(matchGoal, await storage.getEntries(userId), user);
        const reward = await rewardPhoto(user, loggedMemory, analysis, matchGoal, dateKey);
        if (reward.success) {
          photoDisplayWater = waterTransition(growthBefore, computeDisplayGrowth(matchGoal, await storage.getEntries(userId), user));
        }
      }

      const jaeResponse = await storage.createMessage({
        userId,
        text: jaeText,
        sender: "jae",
        messageType: "text",
        status: "sent",
        analysisJson: analysis as any,
      });

      // No goal yet: Jai starts the guided goal setup right after.
      if (decision.result === "held_no_goal") {
        await startGoalSetup(userId, "chat").catch((err) => console.error("[PHOTO] goal setup start error:", err));
        (req.session as any).goalOfferAt = Date.now();
      }

      console.log(`[PHOTO] Complete: ${Date.now() - startTime}ms | decision=${decision.result}`);

      return res.json({
        ok: true,
        validation: { status: decision.result, reason: decision.reason },
        photoMessage,
        jaeResponse,
        analysis,
        photoMemory: loggedMemory,
        water: photoDisplayWater ? { awarded: true, ...photoDisplayWater } : null,
      });
    } catch (err: any) {
      console.error(`[PHOTO] Error after ${Date.now() - startTime}ms:`, err?.message || err);
      return res.status(500).json({ ok: false, message: "Photo upload failed. Please try again.", code: "SERVER_ERROR" });
    }
  });

  app.get("/api/users/:userId/photo-memories", async (req, res) => {
    try {
      const memories = await storage.getPhotoMemories(req.params.userId);
      // A repeat of an earlier image is logged but shown once.
      return res.json(memories.filter((m) => m.status !== "duplicate"));
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Failed to get photo memories" });
    }
  });

  // ─── Stripe Checkout ───
  // Requires: STRIPE_SECRET_KEY, STRIPE_PRICE_ID, APP_BASE_URL (optional)
  //
  // POST /api/users/:userId/stripe/create-checkout
  //   Creates a Stripe Checkout Session for Premium upgrade.
  //   Returns { url } — frontend redirects the browser to this URL.
  //
  // GET /api/stripe/config
  //   Returns { configured: boolean } so the frontend can show/hide the upgrade CTA gracefully.

  // Sales switch for the paid 7-Day Rebuild. Closed unless REBUILD_SALES_OPEN is
  // exactly "true", even when the Stripe price is configured. While closed, the
  // Rebuild shows "opens for purchase soon" and checkout is refused. People who
  // already have access (paid, graduated or admin-granted) keep it.
  const rebuildSalesOpen = () => process.env.REBUILD_SALES_OPEN === "true";

  app.get("/api/stripe/config", (_req, res) => {
    const configured = !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID);
    // Annual needs both prices so graduates never fall back to the standard annual price.
    const annualAvailable = configured && !!process.env.STRIPE_PRICE_ID_ANNUAL && !!process.env.STRIPE_PRICE_ID_REBUILD_ANNUAL;
    const rebuildPurchaseAvailable = rebuildSalesOpen() && !!(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID_REBUILD_PROGRAM);
    return res.json({ configured, annualAvailable, rebuildPurchaseAvailable });
  });

  // One-time purchase of the 7-Day Rebuild (price: shared/pricing.ts) (Stripe "payment" mode).
  // Access is granted by the webhook (checkout.session.completed), never here.
  app.post("/api/users/:userId/stripe/create-rebuild-checkout", async (req, res) => {
    const userId = req.params.userId;
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const rebuildProgramPriceId = process.env.STRIPE_PRICE_ID_REBUILD_PROGRAM;

    if (!rebuildSalesOpen()) {
      return res.status(503).json({
        message: "The 7-Day Rebuild opens for purchase soon. Please check back shortly.",
        salesClosed: true,
      });
    }

    if (!stripeKey || !rebuildProgramPriceId) {
      console.warn("[CONFIG_WARNING] Rebuild checkout requested but STRIPE_SECRET_KEY or STRIPE_PRICE_ID_REBUILD_PROGRAM is not set.");
      return res.status(503).json({
        message: "Rebuild purchase is not available yet. Please check back soon.",
        configError: true,
      });
    }

    try {
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      if (hasRebuildAccess(user)) {
        return res.status(409).json({ message: "You already have access to the 7-Day Rebuild." });
      }

      const Stripe = (await import("stripe")).default;
      const stripe = new Stripe(stripeKey, { apiVersion: "2025-04-30.basil" } as any);
      const baseUrl = process.env.APP_BASE_URL || `${req.protocol}://${req.get("host")}`;

      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        payment_method_types: ["card"],
        line_items: [{ price: rebuildProgramPriceId, quantity: 1 }],
        ...(user.stripeCustomerId
          ? { customer: user.stripeCustomerId }
          : { customer_email: user.email ?? undefined, customer_creation: "always" as const }),
        client_reference_id: userId,
        metadata: { userId, purchase: "rebuild" },
        success_url: `${baseUrl}/rebuild?purchased=1`,
        cancel_url: `${baseUrl}/rebuild`,
      });

      console.log(`[STRIPE] Rebuild checkout session created for user ${userId.slice(0, 8)}***`);
      return res.json({ url: session.url });
    } catch (err: any) {
      console.error("[STRIPE] create-rebuild-checkout error:", err?.message || err);
      return res.status(500).json({ message: "Could not start checkout. Please try again." });
    }
  });

  app.post("/api/users/:userId/stripe/create-checkout", async (req, res) => {
    const userId = req.params.userId;

    const stripeKey = process.env.STRIPE_SECRET_KEY;
    // Price IDs (created by scripts/seed-stripe-products.ts):
    //   STRIPE_PRICE_ID                → $17.99/mo standard rate
    //   STRIPE_PRICE_ID_REBUILD        → $15.99/mo rate for users who completed the paid Rebuild
    //   STRIPE_PRICE_ID_ANNUAL         → $179.90/yr standard (10 × monthly)
    //   STRIPE_PRICE_ID_REBUILD_ANNUAL → $159.90/yr Rebuild rate (10 × monthly)
    const standardPriceId = process.env.STRIPE_PRICE_ID;
    const rebuildPriceId = process.env.STRIPE_PRICE_ID_REBUILD;
    const standardAnnualPriceId = process.env.STRIPE_PRICE_ID_ANNUAL;
    const rebuildAnnualPriceId = process.env.STRIPE_PRICE_ID_REBUILD_ANNUAL;
    const interval: "month" | "year" = req.body?.interval === "year" ? "year" : "month";

    if (!stripeKey || !standardPriceId) {
      console.warn(
        "[CONFIG_WARNING] Stripe checkout requested but STRIPE_SECRET_KEY or STRIPE_PRICE_ID is not set. " +
        "Set these environment variables to enable real payment flows."
      );
      return res.status(503).json({
        message: "Payment processing is not configured. Please contact support.",
        configError: true,
      });
    }

    try {
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      // Select price based on billing interval and whether user completed the Rebuild.
      // Rebuild graduates only ever get the graduate price — never the standard one —
      // and annual never silently falls back to monthly.
      const isRebuildGrad = !!(user as any).hasCompletedRebuild;
      const priceId = isRebuildGrad
        ? (interval === "year" ? rebuildAnnualPriceId : rebuildPriceId)
        : (interval === "year" ? standardAnnualPriceId : standardPriceId);

      if (!priceId) {
        const missing = `STRIPE_PRICE_ID${isRebuildGrad ? "_REBUILD" : ""}${interval === "year" ? "_ANNUAL" : ""}`;
        console.warn(`[CONFIG_WARNING] Checkout requested but ${missing} is not set.`);
        return res.status(503).json({
          message: interval === "year"
            ? "Annual billing is not available yet. Please choose monthly."
            : "Payment processing is not configured. Please contact support.",
          configError: true,
        });
      }

      // Dynamic import avoids bundling Stripe in non-payment code paths
      const Stripe = (await import("stripe")).default;
      const stripe = new Stripe(stripeKey, { apiVersion: "2025-04-30.basil" } as any);

      const baseUrl = process.env.APP_BASE_URL || `${req.protocol}://${req.get("host")}`;

      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        payment_method_types: ["card"],
        line_items: [{ price: priceId, quantity: 1 }],
        customer_email: user.email ?? undefined,
        client_reference_id: userId,
        metadata: { userId },
        subscription_data: { metadata: { userId } },
        success_url: `${baseUrl}/chat?upgraded=1`,
        cancel_url: `${baseUrl}/profile`,
      });

      console.log(`[STRIPE] Checkout session created for user ${userId.slice(0, 8)}*** | interval=${interval}`);
      return res.json({ url: session.url });
    } catch (err: any) {
      console.error("[STRIPE] create-checkout error:", err?.message || err);
      return res.status(500).json({ message: "Could not create checkout session. Please try again." });
    }
  });

  // Billing & Subscription Agent (Phase 4) — user-initiated cancellations and
  // plan management route through Stripe's own hosted Billing Portal.
  // Stripe executes the cancellation itself; this agent never does.
  app.post("/api/users/:userId/stripe/create-portal-session", async (req, res) => {
    const userId = req.params.userId;
    const stripeKey = process.env.STRIPE_SECRET_KEY;

    if (!stripeKey) {
      return res.status(503).json({
        message: "Payment processing is not configured. Please contact support.",
        configError: true,
      });
    }

    try {
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      if (!user.stripeCustomerId) {
        return res.status(400).json({ message: "No billing account found for this user yet." });
      }

      const Stripe = (await import("stripe")).default;
      const stripe = new Stripe(stripeKey, { apiVersion: "2025-04-30.basil" } as any);
      const baseUrl = process.env.APP_BASE_URL || `${req.protocol}://${req.get("host")}`;

      const session = await stripe.billingPortal.sessions.create({
        customer: user.stripeCustomerId,
        return_url: `${baseUrl}/profile`,
      });

      return res.json({ url: session.url });
    } catch (err: any) {
      console.error("[STRIPE] create-portal-session error:", err?.message || err);
      return res.status(500).json({ message: "Could not open the billing portal. Please try again." });
    }
  });

  // ─── Store Receipt Validation (Apple / Google) ───
  // These endpoints are ready to plug in native app store receipt validation.
  // The native app sends a receipt, the server validates with the store,
  // and updates the user's subscription state accordingly.

  app.post("/api/users/:userId/validate-receipt", async (req, res) => {
    try {
      const userId = req.params.userId;
      const { platform, receipt, productId } = req.body;

      if (!platform || !["APPLE", "GOOGLE"].includes(platform)) {
        return res.status(400).json({ message: "platform must be 'APPLE' or 'GOOGLE'" });
      }
      if (!receipt) {
        return res.status(400).json({ message: "receipt is required" });
      }

      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      // TODO: Implement actual store validation when native app is built
      // For Apple: Send receipt to Apple's verifyReceipt endpoint
      // For Google: Use Google Play Developer API to verify purchase token
      //
      // For now, return the current subscription state without modifying it.
      // When implementing:
      // 1. Validate receipt with store
      // 2. Extract expiration date, trial status, cancellation status
      // 3. Call validateReceiptUpdate() from subscriptionEngine
      // 4. Update user in database

      const effective = deriveEffectiveState(user);

      return res.json({
        validated: false,
        message: "Receipt validation not yet implemented for native stores.",
        subscriptionState: effective.subscriptionState,
        subscriptionTier: effective.subscriptionTier,
        platform,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Receipt validation error" });
    }
  });

  app.post("/api/users/:userId/sync-subscription", async (req, res) => {
    try {
      const userId = req.params.userId;
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const effective = deriveEffectiveState(user);

      if (effective.subscriptionState !== user.subscriptionState || effective.subscriptionTier !== user.subscriptionTier) {
        await storage.updateUser(userId, {
          subscriptionState: effective.subscriptionState,
          subscriptionTier: effective.subscriptionTier,
        } as any);
      }

      return res.json({
        subscriptionState: effective.subscriptionState,
        subscriptionTier: effective.subscriptionTier,
        badge: getSubscriptionBadge({ ...user, ...effective } as any),
        trialDaysRemaining: getTrialDaysRemaining(user),
        featureLimits: getFeatureLimits({ ...user, ...effective } as any),
        platform: user.subscriptionPlatform || null,
      });
    } catch (err) {
      console.error(err);
      return res.status(500).json({ message: "Sync error" });
    }
  });

  // --- 3-Day Grounding Journal ---

  // Pacing gate (server/journalPacing.ts): evening opens 8h after that day's
  // morning or at 9 PM local, whichever is first; the next day's morning opens
  // at 4 AM local the day after the previous evening. The browser sends its IANA time zone; fall back to the
  // user's stored one, then UTC.
  // What Jai needs from outside the journal itself: the weakest Heartbeat from
  // the user's latest assessment (full locked name) and their opening
  // intention (their goal for the 3 days).
  async function journalAssessmentContext(
    userId: string,
    entries: { session: string; prompts: unknown }[],
  ): Promise<{ weakestHeartbeat: { name: string; score: number } | null; intention: string | null }> {
    const assessment = await storage.getLatestAssessment(userId).catch(() => undefined);
    const key = assessment?.weakestHeartbeat || "";
    const name = (HEARTBEAT_NAMES as Record<string, string>)[key];
    const score = (assessment?.heartbeatScores as Record<string, number> | undefined)?.[key];
    const intentionEntry = entries.find((e) => e.session === "intention");
    const intention = ((intentionEntry?.prompts as { response?: string }[] | undefined)?.[0]?.response ?? "").trim();
    return {
      weakestHeartbeat: name && typeof score === "number" ? { name, score } : null,
      intention: intention || null,
    };
  }

  // Mirror a journal session to `entries` so Calendar/Memory Bank shows it —
  // the journal has its own table, but Calendar only reads from `entries`.
  // 7-Day Rebuild has its own table (rebuild_instances), but Calendar/Memory
  // only reads from `entries` — same reasoning as mirrorJournalToCalendar below.
  async function mirrorRebuildToCalendar(
    userId: string, instanceNumber: number, session: "morning" | "afternoon",
    reflection: string | undefined, localDate: string | undefined, step?: string | null,
  ) {
    try {
      await storage.createEntry({
        userId,
        goalId: null,
        date: localDate || todayStr(),
        summary: `7-Day Rebuild — Day ${instanceNumber} ${session === "morning" ? "Morning" : "Afternoon"}${reflection ? `: ${reflection.slice(0, 160)}` : ""}${step ? ` · Next step: ${step}` : ""}`,
        mood: "neutral",
      });
    } catch (calErr) {
      console.error("[REBUILD] calendar_entry_error:", (calErr as Error).message);
    }
  }

  // Mirror a new goal version to Calendar/Memory so the original (and every
  // version in between) stays visible even after a refinement or a drift —
  // never just a silent overwrite.
  async function mirrorGoalVersionToCalendar(
    userId: string, statement: string, label: "initial" | "refined" | "drifted", previous: string | undefined,
  ) {
    try {
      const summary = label === "initial"
        ? `Your starting goal: ${statement}`
        : `Goal ${label === "refined" ? "refined" : "updated"}: ${statement}${previous ? ` (was: ${previous})` : ""}`;
      await storage.createEntry({ userId, goalId: null, date: todayStr(), summary, mood: "neutral" });
    } catch (calErr) {
      console.error("[GOAL_VERSION] calendar_entry_error:", (calErr as Error).message);
    }
  }

  async function mirrorJournalToCalendar(userId: string, dayNumber: number, session: string, keyTheme: string | null | undefined, localDate: string | undefined, nextStep?: string | null) {
    const sessionLabel = session === "morning" ? "Morning" : session === "evening" ? "Evening" : "Grounding Statement";
    try {
      await storage.createEntry({
        userId,
        goalId: null,
        date: localDate || todayStr(),
        summary: `Grounding Journal — Day ${dayNumber} ${sessionLabel}${keyTheme ? `: ${keyTheme}` : ""}${nextStep ? ` · Your small step: ${nextStep}` : ""}`,
        mood: "neutral",
      });
    } catch (calErr) {
      console.error("[JOURNAL] calendar_entry_error:", (calErr as Error).message);
    }
  }

  // Everything Jai sees from earlier sessions when writing a reflection:
  // earlier days (with their answers, for the growth arc), today's morning
  // (answers plus the follow-up where they often set a step), last night's
  // step, and the latest step for the grounding statement.
  function journalReflectionContext(
    previous: GroundingJournalEntry[], dayNumber: number, session: string,
  ) {
    // An answer that raised a safety check isn't carried into later days.
    const answers = (e: GroundingJournalEntry) => {
      const rs = ((e.prompts as { prompt: string; response: string }[]) ?? []).map((p) => p.response).filter(Boolean);
      const flagged = e.safetyTier ? new Set(flaggedResponses(rs)) : new Set<string>();
      return rs.filter((r) => !flagged.has(r)).join(" / ");
    };
    const morning = session === "evening" ? previous.find((e) => e.dayNumber === dayNumber && e.session === "morning") : undefined;
    const latestStep = [...previous].filter((e) => e.session === "evening" && e.nextStep).sort((a, b) => b.dayNumber - a.dayNumber)[0]?.nextStep ?? null;
    return {
      previousEntries: previous.filter((e) => e.session !== "intention").map((e) => ({
        dayNumber: e.dayNumber,
        session: e.session,
        keyTheme: e.keyTheme,
        valueNamed: e.valueNamed,
        releasePoint: e.releasePoint,
        jaeReflection: e.jaeReflection,
        answers: answers(e).slice(0, 300),
        followUp: e.userFollowUpResponse ? `${e.jaeFollowUpQuestion ?? ""} → ${e.userFollowUpResponse}`.slice(0, 300) : null,
        nextStep: e.nextStep,
      })),
      todayMorningPrompts: morning?.prompts as { prompt: string; response: string }[] | undefined,
      todayMorningFollowUp: morning?.userFollowUpResponse
        ? { question: morning.jaeFollowUpQuestion ?? "", answer: morning.userFollowUpResponse, jaiReply: morning.jaeFollowUpReply }
        : null,
      yesterdayStep: session === "morning"
        ? previous.find((e) => e.dayNumber === dayNumber - 1 && e.session === "evening")?.nextStep ?? null
        : null,
      lockedStep: session === "grounding_statement" ? latestStep : null,
    };
  }

  // A journal entry whose safety response is still waiting on the user's
  // reply (or on Jai's answer to it) holds the journal in place.
  function awaitingSafetyReply(e: { safetyTier?: string | null; safetyThread?: unknown }): boolean {
    if (!e.safetyTier) return false;
    const thread = (Array.isArray(e.safetyThread) ? e.safetyThread : []) as SafetyThreadMessage[];
    const lastUser = thread.map((m) => m.from).lastIndexOf("user");
    return lastUser === -1 || !thread.slice(lastUser + 1).some((m) => m.from === "jae");
  }

  async function journalTimeZone(userId: string, sent: unknown): Promise<string> {
    if (isValidTimeZone(sent)) return sent;
    const user = await storage.getUser(userId);
    const stored = (user as any)?.userTimezone;
    return isValidTimeZone(stored) ? stored : "UTC";
  }

  app.get("/api/users/:userId/grounding-journal", async (req, res) => {
    const entries = await storage.getGroundingJournalEntries(req.params.userId);
    const user = await storage.getUser(req.params.userId);
    const gate = computeJournalGate(entries, new Date(), await journalTimeZone(req.params.userId, req.query.tz));
    // While an evening is waiting, offer the times the user can commit to.
    const waitingMorning = gate.locked?.session === "evening" && gate.unlocksAt
      ? entries.find((e) => e.dayNumber === gate.locked!.day && e.session === "morning")
      : undefined;
    return res.json({
      entries,
      completed: user?.groundingJournalCompleted ?? false,
      lockedSession: gate.locked,
      unlocksAt: gate.unlocksAt,
      reflectionChoices: waitingMorning ? reflectionChoices(new Date(gate.unlocksAt!)).map((d) => d.toISOString()) : [],
      reflectionPlannedAt: waitingMorning?.reflectionPlannedAt ?? null,
      canSkipWait: isPacingTester(user?.email, process.env.JOURNAL_PACING_SKIP_EMAILS),
    });
  });

  // One submission per journal session at a time: a double tap waits for
  // the first, then gets the saved entry back (one entry, one Memory card).
  const journalLocks = new Map<string, Promise<void>>();
  app.post("/api/users/:userId/grounding-journal/entry", async (req, res, next) => {
    const key = `${req.params.userId}:${req.body?.dayNumber}:${req.body?.session}`;
    while (journalLocks.has(key)) await journalLocks.get(key);
    let done!: () => void;
    const lock = new Promise<void>((r) => { done = r; });
    journalLocks.set(key, lock);
    const release = () => { if (journalLocks.get(key) === lock) { journalLocks.delete(key); done(); } };
    res.on("finish", release);
    res.on("close", release);
    next();
  });
  app.post("/api/users/:userId/grounding-journal/entry", async (req, res) => {
    try {
      const userId = req.params.userId;
      const { dayNumber, session, prompts, localDate, userTimezone } = req.body as {
        dayNumber: 1 | 2 | 3;
        session: "intention" | "morning" | "evening" | "grounding_statement";
        prompts: { prompt: string; response: string }[];
        localDate?: string;
        userTimezone?: string;
      };

      const existingEntries = await storage.getGroundingJournalEntries(userId);
      const gate = computeJournalGate(existingEntries, new Date(), await journalTimeZone(userId, userTimezone));
      const gateUser = await storage.getUser(userId);
      if (isEntryBlocked(gate, dayNumber, session) && !isPacingTester(gateUser?.email, process.env.JOURNAL_PACING_SKIP_EMAILS)) {
        return res.status(403).json({
          message: "This session isn't open yet.",
          code: "SESSION_LOCKED",
          lockedSession: gate.locked,
          unlocksAt: gate.unlocksAt,
        });
      }

      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const pendingSafety = existingEntries.find(awaitingSafetyReply);
      if (pendingSafety) {
        return res.status(409).json({
          message: "Jai is waiting to hear back from you first.",
          code: "SAFETY_REPLY_PENDING",
          entryId: pendingSafety.id,
        });
      }

      // ─── Trust & Safety Agent (Agent 01) — screens journal responses too ───
      // Persists what the user wrote either way (it's real journal content and
      // matters for the audit trail) but replaces Jai's reflection with the
      // safe response and skips the reflection AI call. The prompts and their
      // goal ride along as context so "too frustrated" can be read against
      // what they were asked.
      const journalText = (prompts || []).map((p) => p.response).filter(Boolean).join("\n");
      const goalForSafety = (await journalAssessmentContext(userId, existingEntries)).intention;
      const journalSafety = journalText
        ? await evaluateMessage(userId, journalText, [
            ...(goalForSafety ? [{ sender: "user", text: `(My goal for these 3 days: ${goalForSafety})` }] : []),
            ...(prompts || []).map((p) => ({ sender: "jae", text: `Journal prompt: ${p.prompt}` })),
          ], "grounding_journal")
        : null;
      const safetyReflection: string | null = journalSafety?.triggered ? journalSafety.responseText : null;
      const safetyFields = journalSafety?.triggered
        ? {
            safetyTier: journalSafety.tier,
            safetyEventId: journalSafety.eventId,
            safetyThread: [{ from: "jae", text: journalSafety.responseText! }] as SafetyThreadMessage[],
          }
        : { safetyTier: null, safetyEventId: null, safetyThread: [] as SafetyThreadMessage[] };
      const safetyPayload = journalSafety?.triggered
        ? { safetyTriggered: true, safetyTier: journalSafety.tier, safetyThread: safetyFields.safetyThread }
        : {};

      const dayThemes: Record<number, "RESET" | "REFOCUS" | "REBUILD"> = { 1: "RESET", 2: "REFOCUS", 3: "REBUILD" };
      const previousEntries = await storage.getGroundingJournalEntries(userId);

      // Save opening intention without an AI call
      if (session === "intention") {
        const existing = previousEntries.find((e) => e.session === "intention");
        if (existing) return res.json({ entry: existing, jae: { reflection: "", followUpQuestion: null } });
        const entry = await storage.createGroundingJournalEntry({
          userId, dayNumber, session, prompts,
          jaeReflection: safetyReflection, jaeFollowUpQuestion: null, userFollowUpResponse: null,
          keyTheme: null, releasePoint: null, valueNamed: null, possibleFirstSeed: null,
          isComplete: true, reflectionPlannedAt: null, focusSummary: null, jaeFollowUpReply: null,
          ...safetyFields, nextStep: null,
        });
        return res.json({
          entry,
          jae: { reflection: safetyReflection ?? "", followUpQuestion: null, ...safetyPayload },
          ...safetyPayload,
        });
      }

      // Prevent duplicate sessions — return existing entry if already submitted
      // (skipped on a safety trigger so it always gets a fresh flag + response)
      const duplicate = safetyReflection ? undefined : previousEntries.find((e) => e.dayNumber === dayNumber && e.session === session);
      if (duplicate) {
        return res.json({
          entry: duplicate,
          jae: {
            reflection: duplicate.jaeReflection ?? "",
            followUpQuestion: duplicate.jaeFollowUpQuestion ?? null,
            keyTheme: duplicate.keyTheme ?? null,
            valueNamed: duplicate.valueNamed ?? null,
            releasePoint: duplicate.releasePoint ?? null,
            possibleFirstSeed: duplicate.possibleFirstSeed ?? null,
            nextStep: duplicate.nextStep ?? "",
          },
        });
      }

      const todayMorningEntry =
        session === "evening"
          ? previousEntries.find((e) => e.dayNumber === dayNumber && e.session === "morning")
          : undefined;

      const journalJaiContext = await journalAssessmentContext(userId, previousEntries);

      const jaeResponse = safetyReflection
        ? { reflection: safetyReflection, followUpQuestion: "", keyTheme: "", releasePoint: "", valueNamed: "", possibleFirstSeed: "", nextStep: "" }
        : await generateJournalReflection({
            userName: user.name || "friend",
            dayNumber,
            dayTheme: dayThemes[dayNumber],
            session,
            prompts,
            ...journalReflectionContext(previousEntries, dayNumber, session),
            ...journalJaiContext,
          });

      // Thin answers: nothing to tag (see allThin).
      if (!safetyReflection && allThin(prompts)) {
        Object.assign(jaeResponse, { keyTheme: "", valueNamed: "", releasePoint: "" });
      }

      const entry = await storage.createGroundingJournalEntry({
        userId,
        dayNumber,
        session,
        prompts,
        jaeReflection: jaeResponse.reflection,
        jaeFollowUpQuestion: jaeResponse.followUpQuestion,
        userFollowUpResponse: null,
        keyTheme: jaeResponse.keyTheme || null,
        releasePoint: jaeResponse.releasePoint || null,
        valueNamed: jaeResponse.valueNamed || null,
        possibleFirstSeed: jaeResponse.possibleFirstSeed || null,
        isComplete: true,
        reflectionPlannedAt: null,
        focusSummary: session === "morning" && !safetyReflection ? ((jaeResponse as any).focusSummary || null) : null,
        jaeFollowUpReply: null,
        ...safetyFields,
        nextStep: session === "evening" && jaeResponse.nextStep ? jaeResponse.nextStep : null,
      });

      // Anger at Jai or the app: kept as app feedback, apart from goal data.
      const appFeedback = (jaeResponse as any).appFeedback || (safetyReflection ? "" : angerAtJaiFrom(prompts));
      if (appFeedback) {
        await storage.createSupportInquiry({ userId, text: `[Journal Day ${dayNumber} ${session}] ${appFeedback}`.slice(0, 500), outcome: "app_feedback" }).catch(() => {});
      }

      // Mirror to the entries table so Calendar/Memory Bank shows journal
      // activity — the journal has its own table, but Calendar only reads
      // from `entries`. Skipped on a safety trigger: there's no real theme to
      // summarize, and this keeps the crisis disclosure out of Calendar/Memory
      // Bank's normal-activity surface.
      if (!safetyReflection) {
        await mirrorJournalToCalendar(userId, dayNumber, session, jaeResponse.keyTheme, localDate, session === "evening" ? jaeResponse.nextStep : null);
      }

      // Kept the reflection time they chose this morning → bonus water. A
      // "happy" entry is how water is counted everywhere else (1 unit each).
      let commitmentKept: { plannedAt: string; arrivedAt: string } | null = null;
      if (!safetyReflection && session === "evening" && todayMorningEntry?.reflectionPlannedAt
          && isCommitmentKept(todayMorningEntry.reflectionPlannedAt, new Date())) {
        commitmentKept = { plannedAt: new Date(todayMorningEntry.reflectionPlannedAt).toISOString(), arrivedAt: new Date().toISOString() };
        try {
          await storage.createEntry({
            userId,
            goalId: null,
            date: localDate || todayStr(),
            summary: `Kept your word: reflected at the time you chose (Day ${dayNumber})`,
            mood: "happy",
            waterUnits: 1,
          });
        } catch (bonusErr) {
          console.error("[JOURNAL] commitment_bonus_error:", (bonusErr as Error).message);
        }
      }

      return res.json({
        entry,
        jae: { ...jaeResponse, ...safetyPayload },
        ...(commitmentKept ? { commitmentKept } : {}),
        ...safetyPayload,
      });
    } catch (err: any) {
      console.error("[JOURNAL] entry error:", err);
      return res.status(500).json({ message: "Journal entry error" });
    }
  });

  // Their Grounding Statement in one line (Jai's draft, as is or edited),
  // kept on the statement entry; the recap shows it instead of the answers.
  app.patch("/api/users/:userId/grounding-journal/statement", async (req, res) => {
    try {
      const userId = req.params.userId;
      const text = String(req.body?.text ?? "").trim().slice(0, 400);
      if (!text) return res.status(400).json({ message: "Statement is empty." });
      const entry = (await storage.getGroundingJournalEntries(userId)).find((e) => e.session === "grounding_statement");
      if (!entry) return res.status(404).json({ message: "Grounding statement not found." });
      const prompts = ((entry.prompts as { prompt: string; response: string }[]) ?? []).filter((p) => p.prompt !== STATEMENT_PROMPT);
      await storage.updateGroundingJournalEntry(entry.id, { prompts: [...prompts, { prompt: STATEMENT_PROMPT, response: text }] } as any);
      return res.json({ statement: text });
    } catch (err) {
      console.error("[JOURNAL] statement_error:", err);
      return res.status(500).json({ message: "Could not save your statement." });
    }
  });

  // The user picked a different small step (one of Jai's options, or their
  // own words). Updates the evening entry and its Memory line.
  app.patch("/api/users/:userId/grounding-journal/next-step", async (req, res) => {
    try {
      const userId = req.params.userId;
      const { entryId, nextStep } = req.body as { entryId: string; nextStep: string };
      const step = String(nextStep ?? "").trim().slice(0, 300);
      if (!step) return res.status(400).json({ message: "Step is empty." });
      const entries = await storage.getGroundingJournalEntries(userId);
      const entry = entries.find((e) => e.id === entryId && e.session === "evening");
      if (!entry) return res.status(404).json({ message: "Evening entry not found." });
      await storage.updateGroundingJournalEntry(entry.id, { nextStep: step } as any);
      const prefix = `Grounding Journal — Day ${entry.dayNumber} Evening`;
      const memory = (await storage.getEntries(userId)).find((m) => m.summary.startsWith(prefix) && m.summary.includes(" · Your small step: "));
      if (memory) await storage.updateEntry(memory.id, { summary: `${memory.summary.split(" · Your small step: ")[0]} · Your small step: ${step}` });
      return res.json({ nextStep: step });
    } catch (err) {
      console.error("[JOURNAL] next_step_error:", err);
      return res.status(500).json({ message: "Could not save your step." });
    }
  });

  // Save when the user will come back to reflect tonight. Must be one of the
  // offered choices for that day's evening, and the evening not yet done.
  app.patch("/api/users/:userId/grounding-journal/reflection-plan", async (req, res) => {
    try {
      const userId = req.params.userId;
      const { dayNumber, plannedAt, userTimezone } = req.body as { dayNumber: number; plannedAt: string; userTimezone?: string };
      const entries = await storage.getGroundingJournalEntries(userId);
      const morning = entries.find((e) => e.dayNumber === dayNumber && e.session === "morning");
      if (!morning?.createdAt) return res.status(400).json({ message: "Morning focus not saved yet." });
      if (entries.some((e) => e.dayNumber === dayNumber && e.session === "evening")) {
        return res.status(409).json({ message: "Evening reflection already done." });
      }
      const opensAt = eveningOpensAt(new Date(morning.createdAt), await journalTimeZone(userId, userTimezone));
      const choice = reflectionChoices(opensAt).find((d) => d.toISOString() === new Date(plannedAt).toISOString());
      if (!choice) return res.status(400).json({ message: "Pick one of the offered times." });
      const updated = await storage.updateGroundingJournalEntry(morning.id, { reflectionPlannedAt: choice } as any);
      return res.json({ reflectionPlannedAt: updated?.reflectionPlannedAt ?? choice });
    } catch (err) {
      console.error("[JOURNAL] reflection_plan_error:", err);
      return res.status(500).json({ message: "Could not save your time." });
    }
  });

  // The user's reply after a safety response. Jai always answers; once he
  // has, the journal can move on. If they clearly say there's no risk, the
  // session's normal reflection follows so the day isn't lost.
  app.post("/api/users/:userId/grounding-journal/safety-reply", async (req, res) => {
    try {
      const { userId } = req.params;
      const { entryId, reply, localDate } = req.body as { entryId: string; reply: string; localDate?: string };
      const text = (reply ?? "").trim();
      if (!text) return res.status(400).json({ message: "Write a reply first." });
      const entries = await storage.getGroundingJournalEntries(userId);
      const entry = entries.find((e) => e.id === entryId);
      if (!entry) return res.status(403).json({ message: "Forbidden" });
      if (!entry.safetyTier) return res.status(400).json({ message: "No safety check on this entry." });

      const thread = (Array.isArray(entry.safetyThread) ? entry.safetyThread : []) as SafetyThreadMessage[];
      const prompts = (entry.prompts as { prompt: string; response: string }[]) ?? [];
      const context = await journalAssessmentContext(userId, entries);
      const { outcome, responseText } = await evaluateSafetyReply(userId, {
        eventId: entry.safetyEventId,
        tier: entry.safetyTier as SafetyTier,
        thread,
        triggerText: prompts.map((p) => p.response).filter(Boolean).join("\n"),
        reply: text,
        goal: context.intention,
        surface: "grounding_journal",
      });
      const newThread: SafetyThreadMessage[] = [...thread, { from: "user", text }, { from: "jae", text: responseText }];
      let updates: Record<string, unknown> = { safetyThread: newThread };
      let jae: Record<string, unknown> | null = null;

      // Clarified, and the reflection hasn't been written yet → write it now.
      const reflectionPending = entry.session !== "intention" && thread.length > 0 && entry.jaeReflection === thread[0].text;
      if (outcome === "clarified_no_risk" && reflectionPending) {
        const user = await storage.getUser(userId);
        const previous = entries.filter((e) => e.id !== entry.id && e.createdAt && entry.createdAt && new Date(e.createdAt) < new Date(entry.createdAt));
        const session = entry.session as "morning" | "evening" | "grounding_statement";
        const dayNumber = entry.dayNumber as 1 | 2 | 3;
        const r = await generateJournalReflection({
          userName: user?.name || "friend",
          dayNumber,
          dayTheme: ({ 1: "RESET", 2: "REFOCUS", 3: "REBUILD" } as const)[dayNumber],
          session,
          prompts,
          ...journalReflectionContext(previous, dayNumber, session),
          ...context,
          safetyClarified: text,
        });
        updates = {
          ...updates,
          jaeReflection: r.reflection,
          jaeFollowUpQuestion: r.followUpQuestion,
          keyTheme: r.keyTheme || null,
          releasePoint: r.releasePoint || null,
          valueNamed: r.valueNamed || null,
          possibleFirstSeed: r.possibleFirstSeed || null,
          focusSummary: session === "morning" ? (r.focusSummary || null) : null,
          nextStep: session === "evening" && r.nextStep ? r.nextStep : null,
        };
        jae = { ...r };
        await mirrorJournalToCalendar(userId, dayNumber, session, r.keyTheme, localDate, session === "evening" ? r.nextStep : null);
      }

      const updated = await storage.updateGroundingJournalEntry(entry.id, updates as any);
      return res.json({ entry: updated, reply: responseText, outcome, safetyThread: newThread, jae });
    } catch (err) {
      console.error("[JOURNAL] safety_reply_error:", err);
      return res.status(500).json({ message: "Couldn't send that — please try again." });
    }
  });

  app.patch("/api/users/:userId/grounding-journal/follow-up", async (req, res) => {
    try {
      const { userId } = req.params;
      const { entryId, followUpResponse, localDate } = req.body as { entryId: string; followUpResponse: string; localDate?: string };
      // Verify the entry belongs to this user before updating
      const entries = await storage.getGroundingJournalEntries(userId);
      if (!entries.find((e) => e.id === entryId)) {
        return res.status(403).json({ message: "Forbidden" });
      }
      const entry = entries.find((e) => e.id === entryId)!;
      const answer = (followUpResponse ?? "").trim();
      let reply = "";
      // Follow-up answers go through the same safety screen as the session.
      const followUpSafety = answer
        ? await evaluateMessage(userId, answer, [
            { sender: "jae", text: entry.jaeReflection ?? "" },
            { sender: "jae", text: entry.jaeFollowUpQuestion ?? "" },
          ], "grounding_journal")
        : null;
      if (followUpSafety?.triggered) {
        const safetyThread: SafetyThreadMessage[] = [{ from: "jae", text: followUpSafety.responseText! }];
        const updated = await storage.updateGroundingJournalEntry(entryId, {
          userFollowUpResponse: followUpResponse,
          safetyTier: followUpSafety.tier,
          safetyEventId: followUpSafety.eventId,
          safetyThread,
        } as any);
        return res.json({ entry: updated, reply: "", safetyTriggered: true, safetyTier: followUpSafety.tier, safetyThread });
      }
      // Last night's step, when they said it only partly happened or not yet:
      // Jai's question was what got in the way, so his reply adapts the step.
      const stepCheck = ((entry.prompts as { prompt: string; response: string }[]) ?? [])
        .find((p) => p.prompt.startsWith(STEP_CHECK_PREFIX));
      const missedStep = stepCheck && !/^yes/i.test(stepCheck.response)
        ? { step: stepCheck.prompt.slice(STEP_CHECK_PREFIX.length).replace(/\s*Did you get to it\?$/, "").trim(), status: stepCheck.response }
        : null;
      // "You got it backwards": fix the noticed line and say what changed.
      let fixed: Record<string, string> = {};
      const feeling = answer ? fixFeeling(answer, entry.jaeReflection ?? "") : null;
      if (feeling) { fixed = { jaeReflection: feeling.reflection }; reply = feeling.reply; }
      else if (answer && CORRECTS.test(answer) && (entry.keyTheme || entry.valueNamed || entry.releasePoint)) {
        const f = await fixNoticed(answer, entry).catch(() => null);
        if (f?.field) { fixed = { [f.field]: f.newValue }; reply = f.reply; }
      }
      if (answer && !reply) {
        const user = await storage.getUser(userId);
        reply = await generateFollowUpAck({
          userName: user?.name || "friend",
          question: entry.jaeFollowUpQuestion ?? "",
          answer,
          missedStep,
          reflection: entry.jaeReflection,
          ...(await journalAssessmentContext(userId, entries)),
        });
      }
      const updated = await storage.updateGroundingJournalEntry(entryId, {
        userFollowUpResponse: followUpResponse,
        ...(reply ? { jaeFollowUpReply: reply } : {}),
        ...fixed,
      } as any);
      // Jai's reply goes to Memory too (once per entry; not the generic
      // fallback line, which says nothing about them). After a missed step,
      // their own answer about what got in the way is saved with it.
      const realReply = reply && reply !== FOLLOW_UP_ACK_FALLBACK ? reply : "";
      if ((realReply || (missedStep && answer)) && !entry.jaeFollowUpReply) {
        const label = entry.session === "morning" ? "Morning" : entry.session === "evening" ? "Evening" : "Grounding Statement";
        const summary = missedStep
          ? `Grounding Journal — Day ${entry.dayNumber} ${label}, what got in the way of last night's step: ${answer}${realReply ? ` · Jai: ${realReply}` : ""}`
          : `Grounding Journal — Day ${entry.dayNumber} ${label}, Jai: ${realReply}`;
        try {
          await storage.createEntry({
            userId,
            goalId: null,
            date: localDate || todayStr(),
            summary,
            mood: "neutral",
          });
        } catch (memErr) {
          console.error("[JOURNAL] follow_up_memory_error:", (memErr as Error).message);
        }
      }
      return res.json({ entry: updated, reply });
    } catch (err) {
      return res.status(500).json({ message: "Follow-up save error" });
    }
  });

  app.post("/api/users/:userId/grounding-journal/complete", async (req, res) => {
    try {
      const userId = req.params.userId;
      const user = await storage.updateUser(userId, { groundingJournalCompleted: true } as any);
      return res.json({ completed: true, user });
    } catch (err) {
      return res.status(500).json({ message: "Completion error" });
    }
  });

  // ─── 7-Day Rebuild ───────────────────────────────────────────────────────────
  // REBUILD_INSTANCE_COUNT is the single source of truth for "7" — imported from
  // the content config on the client. Server uses the same constant here.
  const REBUILD_INSTANCE_COUNT = 7;

  // GET status — returns all instance rows (creates them on first visit)
  // 24-hour unlock gate: a "locked" instance becomes "unlocked" once its
  // predecessor has been "completed" for at least REBUILD_UNLOCK_HOURS.
  // Checked lazily on every GET so no cron/scheduler is needed.
  const REBUILD_UNLOCK_HOURS = 24;

  // Paid access gate: everyone pays the one-time Rebuild price once. Users who already finished the
  // Rebuild before it was paid keep access (grandfathered).
  function hasRebuildAccess(user: { hasPaidRebuild?: boolean | null; hasCompletedRebuild?: boolean | null }): boolean {
    return !!(user.hasPaidRebuild || user.hasCompletedRebuild);
  }

  // Pacing testers (same allowlist the Grounding Journal uses) skip the wait
  // entirely — a locked instance unlocks the moment its predecessor is
  // completed, no 24-hour delay. Mirrors isPacingTester's role in the
  // Journal's own gate (journalPacing.ts / routes.ts canSkipWait).
  function isRebuildPacingTester(email: string | null | undefined): boolean {
    return isPacingTester(email, process.env.JOURNAL_PACING_SKIP_EMAILS);
  }

  async function applyRebuildUnlockGate(
    userId: string,
    instances: RebuildInstance[],
    isTester: boolean
  ): Promise<{ instances: RebuildInstance[]; locked: { instanceNumber: number } | null; unlocksAt: string | null }> {
    const byNumber = new Map(instances.map((i) => [i.instanceNumber, i]));
    const now = Date.now();
    let locked: { instanceNumber: number } | null = null;
    let unlocksAt: string | null = null;
    for (const instance of instances) {
      if (instance.status !== "locked") continue;
      const prev = byNumber.get(instance.instanceNumber - 1);
      if (!prev || prev.status !== "completed" || !prev.completedAt) continue;
      const opensAt = new Date(new Date(prev.completedAt).getTime() + REBUILD_UNLOCK_HOURS * 60 * 60 * 1000);
      if (isTester || now >= opensAt.getTime()) {
        const updated = await storage.updateRebuildInstance(userId, instance.instanceNumber, { status: "unlocked" });
        if (updated) byNumber.set(instance.instanceNumber, updated);
      } else if (locked === null) {
        // First still-waiting instance only — later ones are waiting on this
        // one, not on their own timer yet, so they get no timestamp.
        locked = { instanceNumber: instance.instanceNumber };
        unlocksAt = opensAt.toISOString();
      }
    }
    return {
      instances: Array.from(byNumber.values()).sort((a, b) => a.instanceNumber - b.instanceNumber),
      locked,
      unlocksAt,
    };
  }

  app.get("/api/users/:userId/rebuild", async (req, res) => {
    try {
      const { userId } = req.params;
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      let instances = await storage.initRebuildInstances(userId, REBUILD_INSTANCE_COUNT);
      const isTester = isRebuildPacingTester(user.email);
      const gate = await applyRebuildUnlockGate(userId, instances, isTester);
      await storage.updateUser(userId, { lastRebuildActivityAt: new Date() } as any);

      return res.json({
        instances: gate.instances,
        hasPaidRebuild: hasRebuildAccess(user),
        hasCompletedRebuild: (user as any).hasCompletedRebuild ?? false,
        lastRebuildActivityAt: (user as any).lastRebuildActivityAt ?? null,
        unlockHours: REBUILD_UNLOCK_HOURS,
        locked: gate.locked,
        unlocksAt: gate.unlocksAt,
        canSkipWait: isTester,
      });
    } catch (err) {
      return res.status(500).json({ message: "Rebuild status error" });
    }
  });

  // POST reflect — submit Jai questions for an instance, get Jai response back
  app.post("/api/users/:userId/rebuild/:n/reflect", async (req, res) => {
    try {
      const userId = req.params.userId;
      const instanceNumber = parseInt(req.params.n);
      const { prompts, characterTrack, chapterNumber, stageNumber, day7GoalPlan, session, morningStep, stepStatus, whatGotInTheWay } = req.body as {
        prompts: { prompt: string; response: string }[];
        characterTrack?: "male" | "female" | "neutral";
        chapterNumber?: number;
        stageNumber?: number;
        day7GoalPlan?: Record<string, any>;
        session?: "morning" | "afternoon";
        morningStep?: string;
        stepStatus?: "yes" | "partly" | "not_yet";
        whatGotInTheWay?: string;
      };

      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      if (!hasRebuildAccess(user)) {
        return res.status(402).json({ message: "The 7-Day Rebuild requires purchase.", paymentRequired: true });
      }

      // ─── Trust & Safety Agent (Agent 01) — screens rebuild reflections too ───
      const rebuildText = (prompts || []).map((p) => p.response).filter(Boolean).join("\n");
      if (rebuildText) {
        const rebuildSafety = await evaluateMessage(userId, rebuildText, [], "rebuild");
        if (rebuildSafety.triggered && rebuildSafety.responseText) {
          return res.json({
            jae: { reflection: rebuildSafety.responseText, followUpQuestion: null },
            safetyTriggered: true,
          });
        }
      }

      const instance = await storage.getRebuildInstance(userId, instanceNumber);
      if (!instance || instance.status === "locked") {
        return res.status(403).json({ message: "This instance is not yet unlocked." });
      }

      const TYPE_MAP: Record<number, RebuildInstanceType> = {
        1: "clarity", 2: "consistency", 3: "mindset",
        4: "adaptation", 5: "courage", 6: "practice", 7: "integration",
      };

      // Build prior memory context from earlier instances
      const allInstances = await storage.getRebuildInstances(userId);
      const priorMemory: Record<string, any> = {};
      allInstances
        .filter((i) => i.instanceNumber < instanceNumber && i.status === "completed")
        .forEach((i) => Object.assign(priorMemory, i.memoryData ?? {}));
      // Same-day carry: this instance's own already-saved memoryData (e.g. the
      // morning session's answers, or Day 1's just-confirmed Why Statement)
      // must reach this same instance's afternoon call — the filter above
      // only ever looks at EARLIER instances, so instance N can't see its own
      // data through it.
      Object.assign(priorMemory, instance.memoryData ?? {});
      // Rebuild Day 1 picks up where the Grounding Journal left off.
      if (instanceNumber === 1) {
        const journal = await storage.getGroundingJournalEntries(userId);
        const seed = journal.find((e) => e.session === "grounding_statement")?.possibleFirstSeed;
        const lastStep = journal.filter((e) => e.session === "evening" && e.nextStep).sort((a, b) => b.dayNumber - a.dayNumber)[0]?.nextStep;
        if (seed) priorMemory["Grounding Journal first seed"] = seed;
        if (lastStep) priorMemory["Last small step from the Grounding Journal"] = lastStep;
      }

      // Assessment context + the confirmed Day 1 goal/why, so Jai's reply
      // connects to the user's actual stake, not just today's isolated answer.
      const latestAssessment = await storage.getLatestAssessment(userId);
      const weakestHeartbeat = latestAssessment?.weakestHeartbeat || undefined;
      const weakestScore = weakestHeartbeat
        ? (latestAssessment?.heartbeatScores as Record<string, number> | undefined)?.[weakestHeartbeat]
        : undefined;
      const savedGoal = priorMemory.goalStatement as string | undefined;
      const savedWhy = (priorMemory.confirmedWhyStatement || priorMemory.whyStatement) as string | undefined;

      const jaeResponse = await generateRebuildReflection({
        userName: user.name || "friend",
        instanceNumber,
        instanceType: TYPE_MAP[instanceNumber],
        prompts,
        priorMemory,
        weakestHeartbeat,
        weakestScore,
        savedGoal,
        savedWhy,
        session,
        morningStep,
        stepStatus,
        whatGotInTheWay,
        characterTrack,
        chapterNumber,
        stageNumber,
        day7GoalPlan,
      });

      // Mark in_progress on first reflect call
      if (instance.status === "unlocked") {
        await storage.updateRebuildInstance(userId, instanceNumber, { status: "in_progress" });
      }

      return res.json({ jae: jaeResponse });
    } catch (err: any) {
      console.error("[REBUILD] reflect error:", err?.message);
      return res.status(500).json({ message: "Rebuild reflection error" });
    }
  });

  // POST complete — Jai flow done; unlock next instance (or finish rebuild)
  app.post("/api/users/:userId/rebuild/:n/complete", async (req, res) => {
    try {
      const userId = req.params.userId;
      const instanceNumber = parseInt(req.params.n);
      const { memoryData, day7Stages, session, sessionReflection, sessionStep, stepStatus, whatGotInTheWay, localDate } = req.body as {
        memoryData?: Record<string, any>;
        day7Stages?: Record<string, any>;
        session?: "morning" | "afternoon";
        sessionReflection?: string;
        sessionStep?: string;
        stepStatus?: "yes" | "partly" | "not_yet";
        whatGotInTheWay?: string;
        localDate?: string;
      };

      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      if (!hasRebuildAccess(user)) {
        return res.status(402).json({ message: "The 7-Day Rebuild requires purchase.", paymentRequired: true });
      }

      const instance = await storage.getRebuildInstance(userId, instanceNumber);
      if (!instance) return res.status(404).json({ message: "Instance not found" });

      // Days 1-5, morning/afternoon split: a day only completes (and the 24h
      // gate only starts) once BOTH sessions are done. memoryData here merges
      // (never replaces) so the afternoon's save can't wipe the morning's.
      if (session && instanceNumber >= 1 && instanceNumber <= 5) {
        const prevState = (instance.sessionState as RebuildSessionState) ?? {};
        const update: Partial<RebuildSessionState> =
          session === "morning"
            ? { morningDone: true, morningStep: sessionStep }
            : { afternoonDone: true, stepStatus, whatGotInTheWay, afternoonStep: sessionStep };
        const newState = mergeSessionState(prevState, update);
        const dayDone = isDayFullyDone(newState);

        await storage.updateRebuildInstance(userId, instanceNumber, {
          memoryData: { ...((instance.memoryData as Record<string, any>) ?? {}), ...(memoryData ?? {}) },
          sessionState: newState,
          status: dayDone ? "completed" : instance.status === "unlocked" ? "in_progress" : instance.status,
          completedAt: dayDone ? new Date() : instance.completedAt,
        });

        if (dayDone && instanceNumber === REBUILD_INSTANCE_COUNT) {
          await storage.updateUser(userId, { hasCompletedRebuild: true } as any);
        }

        await mirrorRebuildToCalendar(userId, instanceNumber, session, sessionReflection, localDate, sessionStep);

        // Day 1's morning goal answer is the same evolving goal the results
        // walkthrough first captured — version it instead of letting it sit
        // as a second, disconnected "goal" field.
        if (instanceNumber === 1 && session === "morning" && typeof memoryData?.goalStatement === "string" && memoryData.goalStatement.trim()) {
          const goalResult = await saveGoalVersion(storage, userId, memoryData.goalStatement, "rebuild_day1_bridge");
          if (goalResult.isNewStatement) {
            await mirrorGoalVersionToCalendar(userId, goalResult.version.statement, goalResult.version.label as any, goalResult.previous?.statement);
          }
        }

        return res.json({
          completed: dayDone,
          sessionState: newState,
          nextUnlocksAt: dayDone && instanceNumber < REBUILD_INSTANCE_COUNT
            ? new Date(Date.now() + REBUILD_UNLOCK_HOURS * 60 * 60 * 1000).toISOString()
            : null,
        });
      }

      // Day 7 intermediate stage save: only complete when all 6 stages (0–5) are present
      if (instanceNumber === 7 && day7Stages) {
        const allDone = [0, 1, 2, 3, 4, 5].every((n) => (day7Stages as any)[n] === true);
        if (!allDone) {
          await storage.updateRebuildInstance(userId, instanceNumber, {
            memoryData: mergeRebuildMemory(instanceNumber, instance.memoryData, memoryData),
            day7Stages: { ...((instance.day7Stages as Record<string, any>) ?? {}), ...day7Stages },
          });
          return res.json({ completed: false, nextUnlocksAt: null });
        }
      }

      await storage.updateRebuildInstance(userId, instanceNumber, {
        status: "completed",
        completedAt: new Date(),
        memoryData: mergeRebuildMemory(instanceNumber, instance.memoryData, memoryData),
        day7Stages: day7Stages ?? instance.day7Stages,
      });

      // Next instance stays "locked" until REBUILD_UNLOCK_HOURS has passed —
      // enforced lazily by applyRebuildUnlockGate() on the next GET /rebuild.
      if (instanceNumber === REBUILD_INSTANCE_COUNT) {
        // Instance 7 complete = full Rebuild done; set pricing flag
        await storage.updateUser(userId, { hasCompletedRebuild: true } as any);
      }

      return res.json({
        completed: true,
        nextUnlocksAt: instanceNumber < REBUILD_INSTANCE_COUNT
          ? new Date(Date.now() + REBUILD_UNLOCK_HOURS * 60 * 60 * 1000).toISOString()
          : null,
      });
    } catch (err: any) {
      console.error("[REBUILD] complete error:", err?.message);
      return res.status(500).json({ message: "Rebuild completion error" });
    }
  });

  // PATCH day5-followup — update follow_up_status in instance 5 memory
  app.patch("/api/users/:userId/rebuild/5/followup", async (req, res) => {
    try {
      const { userId } = req.params;
      const { followUpStatus } = req.body as { followUpStatus: "pending" | "confirmed" | "not_done" };
      const instance = await storage.getRebuildInstance(userId, 5);
      if (!instance) return res.status(404).json({ message: "Instance 5 not found" });
      const updated = await storage.updateRebuildInstance(userId, 5, {
        memoryData: { ...(instance.memoryData as any ?? {}), followUpStatus },
      });
      return res.json({ instance: updated });
    } catch (err) {
      return res.status(500).json({ message: "Follow-up update error" });
    }
  });

  // POST day1 why-bridge draft — generates (does not save) one combined Why
  // Statement from Day 1's three answers + the user's assessment focus.
  app.post("/api/users/:userId/rebuild/1/why-bridge", async (req, res) => {
    try {
      const { userId } = req.params;
      const { goalStatement, whyStatement, identityStatement } = req.body as {
        goalStatement: string; whyStatement: string; identityStatement: string;
      };
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      const latestAssessment = await storage.getLatestAssessment(userId);
      const weakestHeartbeat = latestAssessment?.weakestHeartbeat || undefined;
      const weakestScore = weakestHeartbeat
        ? (latestAssessment?.heartbeatScores as Record<string, number> | undefined)?.[weakestHeartbeat]
        : undefined;
      const result = await generateDay1WhyBridge({
        userName: user.name || "friend",
        goalStatement: goalStatement || "",
        whyStatement: whyStatement || "",
        identityStatement: identityStatement || "",
        weakestHeartbeat,
        weakestScore,
      });
      return res.json(result);
    } catch (err: any) {
      console.error("[REBUILD] why-bridge error:", err?.message);
      return res.status(500).json({ message: "Why-bridge error" });
    }
  });

  // PATCH day1 why-bridge confirm — saves the user's confirmed/edited Why
  // Statement, which every later day and Home read from priorMemory.
  app.patch("/api/users/:userId/rebuild/1/why-bridge", async (req, res) => {
    try {
      const { userId } = req.params;
      const { confirmedWhyStatement } = req.body as { confirmedWhyStatement: string };
      if (!confirmedWhyStatement || !confirmedWhyStatement.trim()) {
        return res.status(400).json({ message: "confirmedWhyStatement is required" });
      }
      const instance = await storage.getRebuildInstance(userId, 1);
      if (!instance) return res.status(404).json({ message: "Instance 1 not found" });
      const updated = await storage.updateRebuildInstance(userId, 1, {
        memoryData: { ...(instance.memoryData as any ?? {}), confirmedWhyStatement: confirmedWhyStatement.trim() },
      });
      return res.json({ instance: updated });
    } catch (err) {
      return res.status(500).json({ message: "Why-bridge save error" });
    }
  });

  // POST assessment results-walkthrough save — the goal statement from "What
  // are you working toward?" and the fact the walkthrough was viewed.
  app.post("/api/users/:userId/assessment/walkthrough", async (req, res) => {
    try {
      const { userId } = req.params;
      const { goalStatement } = req.body as { goalStatement?: string };
      const latest = await storage.getLatestAssessment(userId);
      if (!latest) return res.status(404).json({ message: "No assessment found" });
      const updated = await storage.updateAssessment(latest.id, {
        goalStatement: goalStatement?.trim() || latest.goalStatement || null,
        walkthroughViewedAt: new Date(),
      } as any);

      let goalVersion: Awaited<ReturnType<typeof saveGoalVersion>> | null = null;
      if (goalStatement?.trim()) {
        goalVersion = await saveGoalVersion(storage, userId, goalStatement, "assessment_walkthrough");
        if (goalVersion.isNewStatement) {
          await mirrorGoalVersionToCalendar(userId, goalVersion.version.statement, goalVersion.version.label as any, goalVersion.previous?.statement);
        }
      }

      return res.json({ assessment: updated, goalVersion: goalVersion?.version ?? null });
    } catch (err: any) {
      console.error("[ASSESSMENT] walkthrough save error:", err?.message);
      return res.status(500).json({ message: "Walkthrough save error" });
    }
  });

  // GET goal version history — oldest first, nothing ever overwritten.
  app.get("/api/users/:userId/goal-versions", async (req, res) => {
    try {
      const { userId } = req.params;
      const versions = await storage.getGoalVersions(userId);
      return res.json({ versions });
    } catch (err: any) {
      console.error("[GOAL_VERSION] list error:", err?.message);
      return res.status(500).json({ message: "Goal version list error" });
    }
  });

  // POST a manual goal edit — e.g. from Home's "edit your goal" control.
  // Always creates a new version; never overwrites the one before it.
  app.post("/api/users/:userId/goal-versions", async (req, res) => {
    try {
      const { userId } = req.params;
      const { statement } = req.body as { statement?: string };
      if (!statement || !statement.trim()) {
        return res.status(400).json({ message: "statement is required" });
      }
      const result = await saveGoalVersion(storage, userId, statement, "manual_edit");
      if (result.isNewStatement) {
        await mirrorGoalVersionToCalendar(userId, result.version.statement, result.version.label as any, result.previous?.statement);
      }
      return res.json({ version: result.version, previous: result.previous ?? null, isNewStatement: result.isNewStatement });
    } catch (err: any) {
      console.error("[GOAL_VERSION] create error:", err?.message);
      return res.status(500).json({ message: "Goal version save error" });
    }
  });

  // ─── Export Data ───
  app.get("/api/users/:userId/export-data", async (req, res) => {
    try {
      const userId = req.params.userId;
      const [user, goals, entries, assessment, journalEntries] = await Promise.all([
        storage.getUser(userId),
        storage.getAllGoals(userId),
        storage.getEntries(userId),
        storage.getLatestAssessment(userId),
        storage.getGroundingJournalEntries(userId),
      ]);
      if (!user) return res.status(404).json({ message: "User not found" });

      const safeUser = {
        name: user.name,
        email: user.email,
        createdAt: user.createdAt,
        goals: user.goals,
        struggles: user.struggles,
        commitmentLevel: user.commitmentLevel,
        streak: user.streak,
        treeStage: user.treeStage,
        waterLevel: user.waterLevel,
        subscriptionTier: user.subscriptionTier,
        groundingJournalCompleted: user.groundingJournalCompleted,
      };

      const payload = {
        exportedAt: new Date().toISOString(),
        user: safeUser,
        assessment: assessment || null,
        goals,
        entries,
        journalEntries,
      };

      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename="mustard-seed-export-${new Date().toISOString().slice(0, 10)}.json"`);
      return res.json(payload);
    } catch (err) {
      console.error("[EXPORT] export error:", err);
      return res.status(500).json({ message: "Export failed" });
    }
  });

  // ─── Reset Progress ───
  app.post("/api/users/:userId/reset-progress", async (req, res) => {
    try {
      const userId = req.params.userId;
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const updated = await storage.updateUser(userId, {
        waterLevel: 30,
        treeStage: 1,
        streak: 0,
        previousStreak: 0,
        driftMarkers: 0,
        consecutiveIOCount: 0,
        cBurnActive: 0,
      } as any);

      await storage.createMessage({
        userId,
        text: "Your progress tree has been reset. Every journey has a fresh start — your goals, journal, and history are still here. Let's grow again. 🌱",
        sender: "jae",
        messageType: "text",
        status: "sent",
      });

      return res.json({ message: "Progress reset", user: updated });
    } catch (err) {
      console.error("[RESET] reset error:", err);
      return res.status(500).json({ message: "Reset failed" });
    }
  });

  // ─── Start over from scratch — HARDAWAYAI test accounts only ───
  // Lets the founder re-run the whole new-user flow (assessment, journal,
  // goal setup) on the same login. Only ever touches the signed-in user's
  // own data (the :userId ownership check above).
  app.post("/api/users/:userId/start-over", async (req, res) => {
    try {
      const userId = String(req.params.userId);
      const user = await storage.getUser(userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      if (!canStartOver(user.email)) return res.status(403).json({ message: "Forbidden" });
      await storage.startOver(userId);
      console.log(`[START_OVER] wiped user ${userId.slice(0, 8)}***`);
      return res.json({ message: "Account reset to brand new" });
    } catch (err) {
      console.error("[START_OVER] error:", err);
      return res.status(500).json({ message: "Start over failed" });
    }
  });

  // ─── 7-Day Rebuild access — founder-only grant/revoke ──────────────────────
  // For comps, testers, and refunds. Body: { granted: boolean } (default true).
  app.post("/api/admin/users/:userId/rebuild-access", requireAdminKey, async (req, res) => {
    try {
      const userId = String(req.params.userId);
      const granted = req.body?.granted !== false;
      const user = await storage.updateUser(userId, { hasPaidRebuild: granted } as any);
      if (!user) return res.status(404).json({ message: "User not found" });
      console.log(`[ADMIN] Rebuild access ${granted ? "granted" : "revoked"} for user ${userId.slice(0, 8)}***`);
      return res.json({ userId, hasPaidRebuild: granted });
    } catch (err) {
      return res.status(500).json({ message: "Rebuild access update failed" });
    }
  });

  // ─── Jai Quality Supervisor (Agent 02) — founder-only admin surface ───────
  // Flags drift only; never edits Jai's core prompt or any content directly.

  // Safety log: every flag, its tier, and what happened after.
  app.get("/api/admin/safety-events", requireAdminKey, async (req, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "200"), 10) || 200, 1), 1000);
      const events = await storage.getAllSafetyEvents(limit);
      const users = new Map<string, { name: string | null; email: string | null }>();
      for (const id of Array.from(new Set(events.map((e) => e.userId)))) {
        const u = await storage.getUser(id);
        users.set(id, { name: u?.name ?? null, email: u?.email ?? null });
      }
      return res.json({
        events: events.map((e) => ({
          date: e.createdAt,
          userId: e.userId,
          userName: users.get(e.userId)?.name ?? null,
          userEmail: users.get(e.userId)?.email ?? null,
          surface: e.surface,
          triggerText: e.triggeringMessage,
          tier: e.tier ?? "clear",
          category: e.category,
          responseType: e.responseType,
          outcome: e.outcome ?? (e.responseType === "backtrack_followup" ? "backtrack_followup" : "no_reply_yet"),
          alertSent: e.alertSent,
        })),
      });
    } catch (err) {
      console.error("[ADMIN] safety_events_error:", err);
      return res.status(500).json({ message: "Could not load safety events." });
    }
  });

  app.get("/api/admin/quality/style-guide", requireAdminKey, async (_req, res) => {
    try {
      const guide = await getActiveStyleGuide();
      return res.json(guide);
    } catch (err) {
      console.error("[QUALITY] style-guide fetch error:", err);
      return res.status(500).json({ message: "Failed to load style guide" });
    }
  });

  app.post("/api/admin/quality/style-guide/approve", requireAdminKey, async (req, res) => {
    try {
      const { id } = req.body as { id?: string };
      const target = id ? { id } : await storage.getLatestStyleGuideDraft();
      if (!target) return res.status(404).json({ message: "No draft style guide to approve" });
      const approved = await storage.approveStyleGuide(target.id);
      return res.json({ approved });
    } catch (err) {
      console.error("[QUALITY] style-guide approve error:", err);
      return res.status(500).json({ message: "Failed to approve style guide" });
    }
  });

  app.post("/api/admin/quality/check", requireAdminKey, async (req, res) => {
    try {
      const { text, source, sourceRef } = req.body as {
        text?: string;
        source?: "jai_sample" | "content_repurposing" | "curriculum";
        sourceRef?: string;
      };
      if (!text || !source) return res.status(400).json({ message: "text and source are required" });
      const result = await checkContent(text, source, sourceRef);
      return res.json(result);
    } catch (err) {
      console.error("[QUALITY] check error:", err);
      return res.status(500).json({ message: "Quality check failed" });
    }
  });

  app.post("/api/admin/quality/sample", requireAdminKey, async (req, res) => {
    try {
      const { poolSize, sampleSize } = req.body as { poolSize?: number; sampleSize?: number };
      const summary = await runRollingSample(poolSize ?? 200, sampleSize ?? 20);
      return res.json(summary);
    } catch (err) {
      console.error("[QUALITY] sample run error:", err);
      return res.status(500).json({ message: "Sample run failed" });
    }
  });

  app.get("/api/admin/quality/flags", requireAdminKey, async (req, res) => {
    try {
      const parsedLimit = req.query.limit ? parseInt(String(req.query.limit)) : NaN;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : undefined;
      const flags = await storage.getOpenQualityFlags(limit);
      return res.json({ flags });
    } catch (err) {
      console.error("[QUALITY] flags fetch error:", err);
      return res.status(500).json({ message: "Failed to load flags" });
    }
  });

  // ─── Support & Onboarding Agent (Agent 03) — founder-only admin surface ──
  app.get("/api/admin/support/weekly-report", requireAdminKey, async (req, res) => {
    try {
      const windowDays = req.query.days ? parseInt(String(req.query.days)) : NaN;
      const report = await generateWeeklyStuckReport(Number.isFinite(windowDays) ? windowDays : undefined);
      return res.json(report);
    } catch (err) {
      console.error("[SUPPORT] weekly-report error:", err);
      return res.status(500).json({ message: "Failed to generate weekly report" });
    }
  });

  // ─── Billing & Subscription Agent (Agent 04) — founder-only admin surface ─
  // Flags/reports only — no refund, discount, price change, or manual
  // subscription override lives anywhere in this agent.
  app.post("/api/admin/billing/reconcile", requireAdminKey, async (_req, res) => {
    try {
      const result = await runReconciliation();
      return res.json(result);
    } catch (err) {
      console.error("[BILLING] reconcile error:", err);
      return res.status(500).json({ message: "Reconciliation failed" });
    }
  });

  app.get("/api/admin/billing/report", requireAdminKey, async (req, res) => {
    try {
      const parsedDays = req.query.days ? parseInt(String(req.query.days)) : NaN;
      const windowDays = Number.isFinite(parsedDays) ? parsedDays : undefined;
      const report = await generateBillingReport(windowDays);
      return res.json(report);
    } catch (err) {
      console.error("[BILLING] report error:", err);
      return res.status(500).json({ message: "Failed to generate billing report" });
    }
  });

  // ─── Content Repurposing Agent (Agent 05) — founder-only admin surface ───
  // Every draft is queued only — zero autopublish, no exceptions.
  app.post("/api/admin/content/generate", requireAdminKey, async (req, res) => {
    try {
      const { sourceExcerpt, sourceType } = req.body as {
        sourceExcerpt?: string;
        sourceType?: "video_transcript" | "rebuild_script";
      };
      if (!sourceExcerpt || !sourceType) {
        return res.status(400).json({ message: "sourceExcerpt and sourceType are required" });
      }
      const draft = await createContentDraft(sourceExcerpt, sourceType);
      return res.json({ draft });
    } catch (err) {
      console.error("[CONTENT] generate error:", err);
      return res.status(500).json({ message: "Content generation failed" });
    }
  });

  app.get("/api/admin/content/drafts", requireAdminKey, async (req, res) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      const drafts = await listContentDrafts(status);
      return res.json({ drafts });
    } catch (err) {
      console.error("[CONTENT] list drafts error:", err);
      return res.status(500).json({ message: "Failed to load drafts" });
    }
  });

  app.post("/api/admin/content/drafts/:id/review", requireAdminKey, async (req, res) => {
    try {
      const { decision, note } = req.body as { decision?: "approved" | "rejected"; note?: string };
      if (decision !== "approved" && decision !== "rejected") {
        return res.status(400).json({ message: "decision must be 'approved' or 'rejected'" });
      }
      const draft = await reviewContentDraft(String(req.params.id), decision, note);
      if (!draft) return res.status(404).json({ message: "Draft not found" });
      return res.json({ draft });
    } catch (err: any) {
      console.error("[CONTENT] review error:", err);
      return res.status(400).json({ message: err?.message || "Review failed" });
    }
  });

  app.get("/api/admin/content/calendar", requireAdminKey, async (_req, res) => {
    try {
      const entries = await listCalendarEntries();
      return res.json({ entries });
    } catch (err) {
      console.error("[CONTENT] calendar list error:", err);
      return res.status(500).json({ message: "Failed to load calendar" });
    }
  });

  app.post("/api/admin/content/calendar", requireAdminKey, async (req, res) => {
    try {
      const { title, notes, plannedDate, contentDraftId } = req.body as {
        title?: string; notes?: string; plannedDate?: string; contentDraftId?: string;
      };
      if (!title) return res.status(400).json({ message: "title is required" });
      const entry = await addCalendarEntry(title, notes ?? "", plannedDate, contentDraftId);
      return res.json({ entry });
    } catch (err) {
      console.error("[CONTENT] calendar create error:", err);
      return res.status(500).json({ message: "Failed to create calendar entry" });
    }
  });

  app.patch("/api/admin/content/calendar/:id", requireAdminKey, async (req, res) => {
    try {
      const { status } = req.body as { status?: "idea" | "drafted" | "approved" };
      if (!status) return res.status(400).json({ message: "status is required" });
      const entry = await updateCalendarEntryStatus(String(req.params.id), status);
      if (!entry) return res.status(404).json({ message: "Calendar entry not found" });
      return res.json({ entry });
    } catch (err) {
      console.error("[CONTENT] calendar update error:", err);
      return res.status(500).json({ message: "Failed to update calendar entry" });
    }
  });

  // ─── Retention & Engagement Agent (Agent 06) — founder-only admin surface ─
  app.get("/api/admin/retention/segments", requireAdminKey, async (_req, res) => {
    try {
      const segments = await getSegmentSnapshot();
      return res.json({ segments });
    } catch (err) {
      console.error("[RETENTION] segments error:", err);
      return res.status(500).json({ message: "Failed to compute segments" });
    }
  });

  app.get("/api/admin/retention/lift-report", requireAdminKey, async (req, res) => {
    try {
      const parsedDays = req.query.days ? parseInt(String(req.query.days)) : NaN;
      const windowDays = Number.isFinite(parsedDays) ? parsedDays : undefined;
      const report = await generateEngagementLiftReport(windowDays);
      return res.json(report);
    } catch (err) {
      console.error("[RETENTION] lift-report error:", err);
      return res.status(500).json({ message: "Failed to generate lift report" });
    }
  });

  // ─── Analytics & Reporting Agent (Agent 07) — founder-only, read-only ─────
  app.get("/api/admin/analytics/funnel", requireAdminKey, async (_req, res) => {
    try {
      return res.json(await computeFunnelSnapshot());
    } catch (err) {
      console.error("[ANALYTICS] funnel error:", err);
      return res.status(500).json({ message: "Failed to compute funnel snapshot" });
    }
  });

  app.get("/api/admin/analytics/cohorts", requireAdminKey, async (req, res) => {
    try {
      const parsedMonths = req.query.months ? parseInt(String(req.query.months)) : NaN;
      const monthsBack = Number.isFinite(parsedMonths) ? parsedMonths : undefined;
      const cohorts = await computeCohortRetention(monthsBack);
      return res.json({ cohorts });
    } catch (err) {
      console.error("[ANALYTICS] cohorts error:", err);
      return res.status(500).json({ message: "Failed to compute cohort retention" });
    }
  });

  app.post("/api/admin/analytics/check-anomalies", requireAdminKey, async (_req, res) => {
    try {
      const results = await runAnomalyCheck();
      return res.json({ results });
    } catch (err) {
      console.error("[ANALYTICS] anomaly check error:", err);
      return res.status(500).json({ message: "Anomaly check failed" });
    }
  });

  app.get("/api/admin/analytics/weekly-digest", requireAdminKey, async (_req, res) => {
    try {
      const digest = await generateWeeklyDigest();
      return res.json(digest);
    } catch (err) {
      console.error("[ANALYTICS] weekly-digest error:", err);
      return res.status(500).json({ message: "Failed to generate weekly digest" });
    }
  });

  // ─── Curriculum Production Agent (Agent 08) — founder-only admin surface ─
  // Nothing finalizes on its own; every module is still recorded on camera
  // by the founder.
  app.post("/api/admin/curriculum/draft", requireAdminKey, async (req, res) => {
    try {
      const { forDay, heartbeatFocus, brief } = req.body as { forDay?: number; heartbeatFocus?: string; brief?: string };
      if (!forDay || !heartbeatFocus) {
        return res.status(400).json({ message: "forDay and heartbeatFocus are required" });
      }
      const draft = await draftCurriculumModule(forDay, heartbeatFocus, brief ?? "");
      return res.json({ draft });
    } catch (err) {
      console.error("[CURRICULUM] draft error:", err);
      return res.status(500).json({ message: "Curriculum draft generation failed" });
    }
  });

  app.get("/api/admin/curriculum/drafts", requireAdminKey, async (req, res) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      const drafts = await listCurriculumDrafts(status);
      return res.json({ drafts });
    } catch (err) {
      console.error("[CURRICULUM] list drafts error:", err);
      return res.status(500).json({ message: "Failed to load drafts" });
    }
  });

  app.post("/api/admin/curriculum/drafts/:id/review", requireAdminKey, async (req, res) => {
    try {
      const { decision, note } = req.body as { decision?: "approved" | "rejected"; note?: string };
      if (decision !== "approved" && decision !== "rejected") {
        return res.status(400).json({ message: "decision must be 'approved' or 'rejected'" });
      }
      const draft = await reviewCurriculumDraft(String(req.params.id), decision, note);
      if (!draft) return res.status(404).json({ message: "Draft not found" });
      return res.json({ draft });
    } catch (err: any) {
      console.error("[CURRICULUM] review error:", err);
      return res.status(400).json({ message: err?.message || "Review failed" });
    }
  });

  // ─── Funnel Optimization Agent (Agent 09) — founder-only admin surface ───
  // No test records traffic until approved by ID — enforced in
  // funnelOptimizationAgent.ts, not just here.
  app.post("/api/admin/funnel/tests", requireAdminKey, async (req, res) => {
    try {
      const { name, page, variants } = req.body as {
        name?: string; page?: "assessment" | "journal" | "subscription";
        variants?: { name: string; copy: string }[];
      };
      if (!name || !page || !Array.isArray(variants)) {
        return res.status(400).json({ message: "name, page, and variants are required" });
      }
      const result = await proposeTest(name, page, variants);
      return res.json(result);
    } catch (err: any) {
      console.error("[FUNNEL] propose test error:", err);
      return res.status(400).json({ message: err?.message || "Failed to propose test" });
    }
  });

  app.get("/api/admin/funnel/tests", requireAdminKey, async (_req, res) => {
    try {
      const tests = await listTests();
      return res.json({ tests });
    } catch (err) {
      console.error("[FUNNEL] list tests error:", err);
      return res.status(500).json({ message: "Failed to load tests" });
    }
  });

  app.get("/api/admin/funnel/tests/:id", requireAdminKey, async (req, res) => {
    try {
      const result = await getTestWithVariants(String(req.params.id));
      if (!result.test) return res.status(404).json({ message: "Test not found" });
      return res.json(result);
    } catch (err) {
      console.error("[FUNNEL] get test error:", err);
      return res.status(500).json({ message: "Failed to load test" });
    }
  });

  app.post("/api/admin/funnel/tests/:id/approve", requireAdminKey, async (req, res) => {
    try {
      const test = await approveTest(String(req.params.id));
      if (!test) return res.status(404).json({ message: "Test not found" });
      return res.json({ test });
    } catch (err: any) {
      console.error("[FUNNEL] approve error:", err);
      return res.status(400).json({ message: err?.message || "Approval failed" });
    }
  });

  app.post("/api/admin/funnel/tests/:id/impression", requireAdminKey, async (req, res) => {
    try {
      const { variantId } = req.body as { variantId?: string };
      if (!variantId) return res.status(400).json({ message: "variantId is required" });
      await recordImpression(String(req.params.id), variantId);
      return res.json({ ok: true });
    } catch (err: any) {
      console.error("[FUNNEL] impression error:", err);
      return res.status(400).json({ message: err?.message || "Failed to record impression" });
    }
  });

  app.post("/api/admin/funnel/tests/:id/conversion", requireAdminKey, async (req, res) => {
    try {
      const { variantId } = req.body as { variantId?: string };
      if (!variantId) return res.status(400).json({ message: "variantId is required" });
      await recordConversion(String(req.params.id), variantId);
      return res.json({ ok: true });
    } catch (err: any) {
      console.error("[FUNNEL] conversion error:", err);
      return res.status(400).json({ message: err?.message || "Failed to record conversion" });
    }
  });

  app.get("/api/admin/funnel/tests/:id/significance", requireAdminKey, async (req, res) => {
    try {
      const result = await checkSignificance(String(req.params.id));
      return res.json(result);
    } catch (err) {
      console.error("[FUNNEL] significance error:", err);
      return res.status(500).json({ message: "Failed to check significance" });
    }
  });

  app.post("/api/admin/funnel/tests/:id/conclude", requireAdminKey, async (req, res) => {
    try {
      const result = await concludeTest(String(req.params.id));
      return res.json(result);
    } catch (err) {
      console.error("[FUNNEL] conclude error:", err);
      return res.status(500).json({ message: "Failed to conclude test" });
    }
  });

  // ─── Technical & Release Ops Agent (Agent 10) — founder-only admin surface ─
  // No production deploy authority anywhere here — staging and verification
  // only, matching how the founder already works.
  app.post("/api/admin/release/items", requireAdminKey, async (req, res) => {
    try {
      const { type, title, description } = req.body as { type?: "bug" | "feature"; title?: string; description?: string };
      if (!type || !title) return res.status(400).json({ message: "type and title are required" });
      const item = await logItem(type, title, description ?? "");
      return res.json({ item });
    } catch (err) {
      console.error("[RELEASE_OPS] log item error:", err);
      return res.status(500).json({ message: "Failed to log item" });
    }
  });

  app.get("/api/admin/release/items", requireAdminKey, async (req, res) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      const items = await listReleaseItems(status);
      return res.json({ items });
    } catch (err) {
      console.error("[RELEASE_OPS] list items error:", err);
      return res.status(500).json({ message: "Failed to load items" });
    }
  });

  app.post("/api/admin/release/items/:id/stage", requireAdminKey, async (req, res) => {
    try {
      const item = await stageItem(String(req.params.id));
      if (!item) return res.status(404).json({ message: "Item not found" });
      return res.json({ item });
    } catch (err: any) {
      console.error("[RELEASE_OPS] stage error:", err);
      return res.status(400).json({ message: err?.message || "Failed to stage item" });
    }
  });

  app.post("/api/admin/release/items/:id/verify", requireAdminKey, async (req, res) => {
    try {
      const { checks } = req.body as { checks?: { name: string; passed: boolean; detail?: string }[] };
      if (!Array.isArray(checks) || checks.length === 0) {
        return res.status(400).json({ message: "checks (a non-empty array) is required" });
      }
      const item = await verifyItem(String(req.params.id), checks);
      if (!item) return res.status(404).json({ message: "Item not found" });
      return res.json({ item });
    } catch (err: any) {
      console.error("[RELEASE_OPS] verify error:", err);
      return res.status(400).json({ message: err?.message || "Failed to verify item" });
    }
  });

  app.post("/api/admin/release/items/:id/ship", requireAdminKey, async (req, res) => {
    try {
      const { changelogSummary } = req.body as { changelogSummary?: string };
      if (!changelogSummary) return res.status(400).json({ message: "changelogSummary is required" });
      const result = await markShipped(String(req.params.id), changelogSummary);
      return res.json(result);
    } catch (err: any) {
      console.error("[RELEASE_OPS] ship error:", err);
      return res.status(400).json({ message: err?.message || "Failed to mark item shipped" });
    }
  });

  app.post("/api/admin/release/items/:id/reject", requireAdminKey, async (req, res) => {
    try {
      const { reason } = req.body as { reason?: string };
      const item = await rejectItem(String(req.params.id), reason ?? "");
      if (!item) return res.status(404).json({ message: "Item not found" });
      return res.json({ item });
    } catch (err) {
      console.error("[RELEASE_OPS] reject error:", err);
      return res.status(500).json({ message: "Failed to reject item" });
    }
  });

  app.get("/api/admin/release/changelog", requireAdminKey, async (req, res) => {
    try {
      const parsedLimit = req.query.limit ? parseInt(String(req.query.limit)) : NaN;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : undefined;
      const entries = await getChangelog(limit);
      return res.json({ entries });
    } catch (err) {
      console.error("[RELEASE_OPS] changelog error:", err);
      return res.status(500).json({ message: "Failed to load changelog" });
    }
  });

  // ─── Mustard Seed Chief of Staff Agent (Agent 11) — founder-only admin surface ─
  // Routing and prioritization only — grants no agent new authority, and
  // never resolves a conflict itself.
  app.get("/api/admin/chief-of-staff/queue", requireAdminKey, async (_req, res) => {
    try {
      const queue = await getMasterQueue();
      return res.json(queue);
    } catch (err) {
      console.error("[CHIEF_OF_STAFF] queue error:", err);
      return res.status(500).json({ message: "Failed to load master queue" });
    }
  });

  app.post("/api/admin/chief-of-staff/route", requireAdminKey, async (req, res) => {
    try {
      const { description } = req.body as { description?: string };
      if (!description) return res.status(400).json({ message: "description is required" });
      const result = await routeIncomingTask(description);
      return res.json(result);
    } catch (err) {
      console.error("[CHIEF_OF_STAFF] route error:", err);
      return res.status(500).json({ message: "Routing failed" });
    }
  });

  app.get("/api/admin/chief-of-staff/conflicts", requireAdminKey, async (_req, res) => {
    try {
      const flags = await checkForConflicts();
      return res.json({ flags });
    } catch (err) {
      console.error("[CHIEF_OF_STAFF] conflicts error:", err);
      return res.status(500).json({ message: "Conflict check failed" });
    }
  });

  return httpServer;
}
