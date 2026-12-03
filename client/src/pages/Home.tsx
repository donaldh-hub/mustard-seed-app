import { useState, useEffect, useRef } from "react";
import { useStore } from "@/lib/store";
import { Button } from "@/components/ui/button";
import { ChevronDown, ChevronUp, Droplets, MessageCircle, Target, Brain, BookOpen, Sprout, TreeDeciduous, Flame, ClipboardCheck, X, BookMarked } from "lucide-react";
import { motion } from "framer-motion";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { PRICING, formatUsd } from "@shared/pricing";
import { useLocation } from "wouter";
import { draftGoalTitle } from "@/lib/goalDraft";

function CircularProgressRing({
  percent,
  size = 52,
  strokeWidth = 4.5,
}: { percent: number; size?: number; strokeWidth?: number }) {
  const r = (size - strokeWidth) / 2;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - Math.min(100, Math.max(0, percent)) / 100);
  const cx = size / 2;

  return (
    <svg width={size} height={size} className="shrink-0 -rotate-90">
      <circle
        cx={cx} cy={cx} r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        className="text-orange-100"
      />
      <circle
        cx={cx} cy={cx} r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circ}
        strokeDashoffset={offset}
        className="text-orange-500 transition-all duration-700 ease-out"
      />
    </svg>
  );
}

const stageEmoji: Record<string, string> = { seed: "🌱", sprout: "🌿", growth: "🌳", bloom: "🌸" };

const HEARTBEAT_LABELS: Record<string, string> = {
  clarity: "Clarity of Vision & Why",
  consistency: "Small Steps + Consistency",
  mindset: "Mindset over Method",
  adaptation: "Feedback & Adaptation",
  courage: "Courageous Action",
};

const HEARTBEAT_ORDER = ["clarity", "consistency", "mindset", "adaptation", "courage"];

function focusMessage(weakest: string): string {
  const map: Record<string, string> = {
    clarity: "Get clear on your why — everything else follows from it.",
    consistency: "Small daily reps beat big occasional efforts.",
    mindset: "Your mindset shapes your results more than your method.",
    adaptation: "Listen to the feedback. Adjust. Keep moving.",
    courage: "Take the action you've been avoiding. Growth lives there.",
  };
  return map[weakest] || "Keep showing up. Consistency compounds.";
}

// Where the user is in the 3-Day Grounding Journal, for the Home card.
const JOURNAL_SESSIONS: Array<{ day: 1 | 2 | 3; session: "morning" | "evening" }> = [
  { day: 1, session: "morning" }, { day: 1, session: "evening" },
  { day: 2, session: "morning" }, { day: 2, session: "evening" },
  { day: 3, session: "morning" }, { day: 3, session: "evening" },
];

function journalCardText(journal: any): { title: string; subtitle: string } {
  const entries: any[] = journal?.entries ?? [];
  const done = (day: number, session: string) => entries.some((e) => e.dayNumber === day && e.session === session);
  const next = JOURNAL_SESSIONS.find((s) => !done(s.day, s.session));
  const started = entries.some((e) => e.session !== "intention");
  if (!started) {
    return { title: "Start Your 3-Day Grounding Journal", subtitle: "Your first conversation with Jai begins here." };
  }
  if (!next) {
    return { title: "Continue: Your Grounding Statement", subtitle: "The last step of your 3-Day Grounding Journal." };
  }
  const label = `Day ${next.day} ${next.session === "morning" ? "Morning" : "Evening"}`;
  const locked = journal?.lockedSession;
  const unlocksAt = journal?.unlocksAt ? new Date(journal.unlocksAt) : null;
  if (locked && locked.day === next.day && locked.session === next.session && unlocksAt && unlocksAt.getTime() > Date.now()) {
    const sameDay = unlocksAt.toDateString() === new Date().toDateString();
    const when = sameDay
      ? unlocksAt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : unlocksAt.toLocaleString(undefined, { weekday: "long", hour: "numeric", minute: "2-digit" });
    return { title: `${label} opens at ${when}`, subtitle: "Your 3-Day Grounding Journal. Live a little of the day first." };
  }
  return { title: `Continue: ${label}`, subtitle: "Your 3-Day Grounding Journal is waiting for you." };
}

export default function Home() {
  const userId = useStore((s) => s.userId);
  const progressSyncing = useStore((s) => s.progressSyncing);
  const [, setLocation] = useLocation();
  const [heartbeatsOpen, setHeartbeatsOpen] = useState(false);
  const prevStreakRef = useRef<number>(0);
  const [streakPulsing, setStreakPulsing] = useState(false);
  const [inactivityBannerDismissed, setInactivityBannerDismissed] = useState(() => {
    const key = `inactivity_banner_dismissed_${userId}`;
    const stored = sessionStorage.getItem(key);
    return stored ? Number(stored) > Date.now() - 3 * 60 * 60 * 1000 : false;
  });
  const todayStr = new Date().toLocaleDateString("en-CA");
  const [reassessmentBannerDismissed, setReassessmentBannerDismissed] = useState(() => {
    return localStorage.getItem(`reassessment_banner_dismissed_${userId}`) === todayStr;
  });

  useEffect(() => {
    if (!userId) setLocation("/");
  }, [userId]);

  const { data: stripeConfig } = useQuery({ queryKey: ["stripe-config"], queryFn: () => api.getStripeConfig() });
  const { data: user } = useQuery({
    queryKey: ["user", userId],
    queryFn: () => api.getUser(userId!),
    enabled: !!userId,
  });

  const { data: assessment, isLoading: assessmentLoading } = useQuery({
    queryKey: ["assessment", userId],
    queryFn: () => api.getAssessment(userId!),
    enabled: !!userId,
  });

  const { data: entries = [] } = useQuery({
    queryKey: ["entries", userId],
    queryFn: () => api.getEntries(userId!),
    enabled: !!userId,
  });

  const { data: consistency } = useQuery({
    queryKey: ["consistency", userId],
    queryFn: () => api.getConsistencySummary(userId!),
    enabled: !!userId,
  });

  const { data: garden } = useQuery({
    queryKey: ["garden", userId],
    queryFn: () => api.getGardenSummary(userId!),
    enabled: !!userId,
  });

  const { data: weeklyStatus } = useQuery({
    queryKey: ["weekly-review-status", userId],
    queryFn: () => api.getWeeklyReviewStatus(userId!),
    enabled: !!userId,
    refetchInterval: 60000,
  });

  const groundingJournalDone = !!(user as any)?.groundingJournalCompleted;
  const { data: journal } = useQuery({
    queryKey: ["grounding-journal", userId],
    queryFn: () => api.getGroundingJournal(userId!),
    enabled: !!userId && !groundingJournalDone,
  });
  // Not gated on Journal completion — a Home visitor who bought or already
  // started the Rebuild should see it here too, not just at /rebuild's own
  // URL (finding: Home ignored Rebuild progress and only showed the Journal).
  const { data: rebuild } = useQuery({
    queryKey: ["rebuild", userId],
    queryFn: () => api.getRebuild(userId!),
    enabled: !!userId,
  });

  useEffect(() => {
    if (!assessmentLoading && !assessment && userId) {
      setLocation("/assessment");
    }
  }, [assessment, assessmentLoading, userId]);

  // Consistency Streak = consecutive days showing up (journal session, verified
  // action, any entry), computed on the server from the same days as "Days
  // active", using this device's calendar day.
  const currentStreak: number = consistency?.currentStreak ?? user?.streak ?? 0;
  useEffect(() => {
    if (currentStreak > prevStreakRef.current) {
      setStreakPulsing(true);
      const t = setTimeout(() => setStreakPulsing(false), 900);
      prevStreakRef.current = currentStreak;
      return () => clearTimeout(t);
    }
    prevStreakRef.current = currentStreak;
  }, [currentStreak]);

  const { data: memoryCards = [] } = useQuery({
    queryKey: ["entries", userId, "cards"],
    queryFn: () => api.getMemoryCards(userId!),
    enabled: !!userId,
  });
  if (!userId || assessmentLoading) return null;
  if (!assessment) return null;

  const userName = user?.name || "there";
  // Google display names can carry suffixes and credentials ("Donald Hardaway,
  // Jr. MSL, LSSBB") — the report title uses the first name only.
  // A name that's really an email (typed into the Name field) reads as "Your Report".
  const firstName = (user?.name || "").includes("@") ? "Your" : (user?.name || "").trim().split(/[\s,]+/)[0] || "Your";
  const stage = assessment.stage
    ? assessment.stage.charAt(0).toUpperCase() + assessment.stage.slice(1)
    : "Seed";
  const emoji = assessment.stage ? (stageEmoji[assessment.stage] || "🌱") : "🌱";
  const assessmentDate = assessment.createdAt
    ? new Date(assessment.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : "—";

  const heartbeatScores: Record<string, number> = assessment.heartbeatScores || {};
  const weakest = assessment.weakestHeartbeat || "";
  const weakestScore = heartbeatScores[weakest] ?? 0;
  const goal = garden?.targeted?.title || garden?.untargeted?.title || "";

  // Recent Memory shows the distilled card line (server/memoryCards.ts), not
  // a raw chat message.
  const recentCard = (memoryCards as any[]).find((c) => c.kind !== "raw");
  const recentEntry = entries.length > 0
    ? entries.sort((a: any, b: any) => (b.createdAt > a.createdAt ? 1 : -1))[0]
    : null;

  // Inactivity reminder: only for targeted goals, only after first VA ever
  const hoursSinceLastVA = user?.lastVerifiedActionAt
    ? (Date.now() - new Date(user.lastVerifiedActionAt).getTime()) / 3600000
    : 0;
  const hasTargetedGoal = !!garden?.targeted;
  const show24hBanner = hasTargetedGoal && hoursSinceLastVA >= 24 && !inactivityBannerDismissed;

  // Streak state
  const previousStreak: number = consistency?.previousStreak ?? (user as any)?.previousStreak ?? 0;
  const activeToday: boolean = consistency?.activeToday ?? false;
  // Alive from yesterday but nothing logged yet today.
  const streakAtRisk = currentStreak >= 1 && !activeToday;
  // Had a streak before, missed a day, nothing new yet.
  const streakBroken = currentStreak === 0 && previousStreak > 0;
  const streakNewBegins = currentStreak === 1 && previousStreak > 0 && activeToday;

  // Reassessment reminder: based on user's cadence preference and time since last assessment
  const cadenceMonths = (user as any)?.assessmentReminderCadenceMonths ?? 3;
  const notifyAssessmentReminder = (user as any)?.notifyAssessmentReminder !== false;
  const daysSinceAssessment = assessment?.createdAt
    ? (Date.now() - new Date(assessment.createdAt).getTime()) / 86400000
    : 0;
  const reassessmentDue = notifyAssessmentReminder && cadenceMonths > 0 && daysSinceAssessment >= cadenceMonths * 30;
  const showReassessmentBanner = reassessmentDue && !reassessmentBannerDismissed;

  return (
    <div className="h-full flex flex-col bg-background">
      <div className="flex-1 overflow-y-auto pb-24">
        <header className="p-5 pb-3 bg-gradient-to-b from-primary/5 to-transparent">
          <h1 className="font-serif font-semibold text-xl" data-testid="text-user-name">{firstName === "Your" ? "Your Report" : `${firstName}'s Report`}</h1>
          <div className="flex items-center gap-2 mt-1">
            <span className="text-sm font-medium text-primary" data-testid="text-stage">
              {emoji} {stage}
            </span>
            <span className="text-xs text-muted-foreground">·</span>
            <span className="text-xs text-muted-foreground" data-testid="text-assessment-date">
              Assessed {assessmentDate}
            </span>
          </div>
        </header>

        <div className="px-5 space-y-4">
          {weeklyStatus?.pending && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              className="bg-amber-50 border border-amber-200 rounded-2xl p-4 shadow-sm cursor-pointer"
              onClick={() => setLocation("/weekly-review")}
              data-testid="banner-weekly-review"
            >
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-full bg-amber-100 flex items-center justify-center shrink-0">
                  <ClipboardCheck className="w-4.5 h-4.5 text-amber-600" />
                </div>
                <div className="flex-1">
                  <p className="text-sm font-semibold text-amber-900">Your Weekly Review is Ready</p>
                  <p className="text-xs text-amber-700/70 mt-0.5">Tap to view your progress report</p>
                </div>
              </div>
            </motion.div>
          )}

          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 shadow-sm cursor-pointer"
            onClick={() => setLocation("/journal")}
            data-testid="banner-grounding-journal"
          >
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-full bg-emerald-100 flex items-center justify-center shrink-0">
                <BookMarked className="w-4.5 h-4.5 text-emerald-700" />
              </div>
              <div className="flex-1">
                {(user as any)?.groundingJournalCompleted ? (
                  <>
                    <p className="text-sm font-semibold text-emerald-900">3-Day Grounding Journal</p>
                    <p className="text-xs text-emerald-700/70 mt-0.5">View your reflections</p>
                  </>
                ) : (
                  <>
                    <p className="text-sm font-semibold text-emerald-900" data-testid="text-journal-card-title">{journalCardText(journal).title}</p>
                    <p className="text-xs text-emerald-700/70 mt-0.5">{journalCardText(journal).subtitle}</p>
                    {(journal as any)?.canSkipWait && (journal as any)?.unlocksAt && (
                      <button
                        className="mt-1 text-xs text-emerald-800 underline"
                        onClick={(e) => { e.stopPropagation(); setLocation("/journal?skipWait=1"); }}
                        data-testid="btn-home-skip-wait"
                      >
                        Skip the wait (tester)
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          </motion.div>

          {rebuild && (() => {
            const completedCount = (rebuild.instances ?? []).filter((i: any) => i.status === "completed").length;
            return (
              <motion.div
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                className="bg-indigo-50 border border-indigo-200 rounded-2xl p-4 shadow-sm cursor-pointer"
                onClick={() => setLocation("/rebuild")}
                data-testid="banner-seven-day-rebuild"
              >
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full bg-indigo-100 flex items-center justify-center shrink-0">
                    <Sprout className="w-4.5 h-4.5 text-indigo-700" />
                  </div>
                  <div className="flex-1">
                    {rebuild.hasCompletedRebuild ? (
                      <>
                        <p className="text-sm font-semibold text-indigo-900">7-Day Rebuild</p>
                        <p className="text-xs text-indigo-700/70 mt-0.5">Revisit your plan</p>
                      </>
                    ) : !rebuild.hasPaidRebuild ? (
                      <>
                        <p className="text-sm font-semibold text-indigo-900">Start Your 7-Day Rebuild</p>
                        <p className="text-xs text-indigo-700/70 mt-0.5">
                          {stripeConfig?.rebuildPurchaseAvailable
                            ? `${formatUsd(PRICING.rebuildProgramCents)} one time. Graduates get Premium for ${formatUsd(PRICING.rebuildGradMonthlyCents)}/mo.`
                            : "Opens for purchase soon."}
                        </p>
                      </>
                    ) : (
                      <>
                        <p className="text-sm font-semibold text-indigo-900">Continue Your 7-Day Rebuild</p>
                        <p className="text-xs text-indigo-700/70 mt-0.5" data-testid="text-rebuild-progress">
                          {completedCount > 0
                            ? `${completedCount} of 7 days done — keep going.`
                            : "Build your Actionable Goal Plan, one day at a time."}
                        </p>
                      </>
                    )}
                  </div>
                </div>
              </motion.div>
            );
          })()}

          {showReassessmentBanner && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              className="bg-primary/5 border border-primary/20 rounded-2xl p-4 shadow-sm flex items-start gap-3"
              data-testid="banner-reassessment-reminder"
            >
              <div className="w-9 h-9 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                <ClipboardCheck className="w-4.5 h-4.5 text-primary" />
              </div>
              <div className="flex-1">
                <p className="text-sm font-semibold text-foreground">
                  It's been about {Math.floor(daysSinceAssessment)} days since your last check-in.
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">Want to take a fresh assessment?</p>
                <div className="flex gap-2 mt-2">
                  <Button
                    size="sm"
                    className="rounded-full h-8"
                    onClick={() => setLocation("/assessment")}
                    data-testid="button-retake-assessment-banner"
                  >
                    Retake Assessment
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="rounded-full h-8"
                    onClick={() => {
                      setReassessmentBannerDismissed(true);
                      localStorage.setItem(`reassessment_banner_dismissed_${userId}`, todayStr);
                    }}
                    data-testid="button-dismiss-reassessment-banner"
                  >
                    Not now
                  </Button>
                </div>
              </div>
            </motion.div>
          )}

          {show24hBanner && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              className="bg-orange-50 border border-orange-200 rounded-2xl px-4 py-3 shadow-sm flex items-center gap-3"
              data-testid="banner-inactivity-24h"
            >
              <Droplets className="w-4 h-4 text-orange-400 shrink-0" />
              <p className="flex-1 text-sm text-orange-900 font-medium leading-snug">
                Momentum waiting — one small step moves your goal forward.
              </p>
              <button
                onClick={() => {
                  setInactivityBannerDismissed(true);
                  sessionStorage.setItem(`inactivity_banner_dismissed_${userId}`, String(Date.now()));
                }}
                className="text-orange-400 hover:text-orange-600 shrink-0"
                data-testid="button-dismiss-inactivity-banner"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </motion.div>
          )}

          {!weeklyStatus?.pending && weeklyStatus?.lastSnapshot && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.02 }}
              className="bg-white rounded-2xl border border-border/50 p-4 shadow-sm"
              data-testid="card-last-review-snapshot"
            >
              <div className="flex items-center gap-2 mb-2">
                <ClipboardCheck className="w-4 h-4 text-primary" />
                <h2 className="text-sm font-semibold text-foreground">Last Weekly Review</h2>
                <span className="text-xs text-muted-foreground ml-auto">{weeklyStatus.lastSnapshot.date}</span>
              </div>
              <div className="flex items-center gap-4">
                {weeklyStatus.lastSnapshot.goalNet != null && (
                  <div>
                    <p className="text-xs text-muted-foreground">Goal Net</p>
                    <p className="text-sm font-mono font-semibold" data-testid="text-snapshot-goal-net">
                      {weeklyStatus.lastSnapshot.goalNet > 0 ? "+" : ""}{weeklyStatus.lastSnapshot.goalNet}
                      {weeklyStatus.lastSnapshot.metricType ? ` ${weeklyStatus.lastSnapshot.metricType}` : ""}
                    </p>
                  </div>
                )}
                {weeklyStatus.lastSnapshot.heartbeatSummary && (
                  <div>
                    <p className="text-xs text-muted-foreground">Heartbeats</p>
                    <p className="text-sm font-mono font-semibold tracking-wider" data-testid="text-snapshot-heartbeats">
                      {weeklyStatus.lastSnapshot.heartbeatSummary}
                    </p>
                  </div>
                )}
              </div>
            </motion.div>
          )}

          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.05 }}
            className="bg-white rounded-2xl border border-border/50 p-4 shadow-sm"
            data-testid="card-focus"
          >
            <div className="flex items-center gap-2 mb-2">
              <Target className="w-4 h-4 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">Focus Area</h2>
            </div>
            <p className="text-base font-medium" data-testid="text-weakest-heartbeat">{weakest ? (HEARTBEAT_LABELS[weakest] ?? weakest) : "—"}</p>
            <p className="text-xs text-muted-foreground mt-0.5" data-testid="text-weakest-score">Score: {weakestScore} / 5</p>
            <p className="text-sm text-foreground/80 mt-2 leading-relaxed" data-testid="text-focus-message">{focusMessage(weakest)}</p>
            <Button
              onClick={() => setLocation("/chat")}
              className="mt-3 w-full rounded-full"
              size="sm"
              data-testid="button-work-with-jae"
            >
              <MessageCircle className="w-4 h-4 mr-2" />
              Work with Jai
            </Button>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.1 }}
            className="bg-white rounded-2xl border border-border/50 p-4 shadow-sm"
            data-testid="card-goal"
          >
            <div className="flex items-center gap-2 mb-2">
              <Brain className="w-4 h-4 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">Goal</h2>
            </div>
            {goal ? (
              <>
                <p className="text-base font-semibold text-foreground truncate" data-testid="text-goal">{goal}</p>
                {(garden?.targeted?.emotionalWhy || garden?.untargeted?.emotionalWhy) && (
                  <p className="text-xs text-muted-foreground italic mt-1 leading-snug" data-testid="text-goal-why">
                    "{garden?.targeted?.emotionalWhy || garden?.untargeted?.emotionalWhy}"
                  </p>
                )}
              </>
            ) : draftGoalTitle(user) ? (
              // Worded with Jai but not planted yet (server/goalSetup.ts isDraft).
              <p className="text-sm text-muted-foreground" data-testid="text-goal-draft">
                <span className="font-medium text-foreground">Goal in progress:</span> {draftGoalTitle(user)}. Finish it with Jai and it's planted.
              </p>
            ) : (
              // No goal yet: Jai walks them into one (server/goalSetup.ts).
              <p className="text-sm text-muted-foreground" data-testid="text-no-goal">
                {(user as any)?.groundingJournalCompleted
                  ? "No active goal yet. Your water, your seed, and Jai's check-ins all grow from one. Jai can help you plant it in a couple of minutes."
                  : "No goal planted yet. Finish your 3-Day Journal, and Jai will help you turn what you named into your first goal."}
              </p>
            )}
            <Button
              onClick={async () => {
                if (goal) return setLocation("/chat");
                if (userId) await api.startGoalSetup(userId, "chat").catch(() => {});
                setLocation("/chat");
              }}
              variant="outline"
              className="mt-3 w-full rounded-full"
              size="sm"
              data-testid="button-refine-goal"
            >
              {goal ? "Refine Goal" : draftGoalTitle(user) ? "Finish with Jai" : "Plant my first goal with Jai"}
            </Button>
          </motion.div>

          {(garden?.targeted || garden?.untargeted) && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.12 }}
              className="bg-white rounded-2xl border border-border/50 p-4 shadow-sm"
              data-testid="card-active-goals"
            >
              <div className="flex items-center gap-2 mb-3">
                <TreeDeciduous className="w-4 h-4 text-green-600" />
                <h2 className="text-sm font-semibold text-foreground">Active Goals</h2>
              </div>
              <div className="space-y-2">
                {garden.targeted && (
                  <div className="flex items-center gap-3 bg-orange-50 rounded-xl px-3 py-3">
                    <div className="relative shrink-0">
                      <CircularProgressRing percent={Math.round(garden.targeted.percentComplete)} size={52} />
                      <span className="absolute inset-0 flex items-center justify-center text-[11px] font-bold text-orange-600" data-testid="text-home-targeted-pct">
                        {Math.round(garden.targeted.percentComplete)}%
                      </span>
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-semibold text-foreground truncate" data-testid="text-home-targeted-title">{garden.targeted.title}</p>
                      <p className="text-base font-bold text-orange-600 leading-tight" aria-hidden="true">
                        {Math.round(garden.targeted.percentComplete)}% complete
                      </p>
                      {garden.targeted.daysLeft !== null && (
                        <p className="text-[10px] text-muted-foreground">{garden.targeted.daysLeft}d left</p>
                      )}
                    </div>
                  </div>
                )}
                {garden.untargeted && (
                  <div className="flex items-center gap-2 bg-purple-50 rounded-xl px-3 py-2">
                    <Flame className="w-3.5 h-3.5 text-purple-500 shrink-0" />
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium truncate" data-testid="text-home-untargeted-title">{garden.untargeted.title}</p>
                      <p className="text-[10px] text-muted-foreground">{garden.untargeted.streakCount}d streak · {garden.untargeted.momentumScore}% momentum</p>
                    </div>
                  </div>
                )}
              </div>
              <Button
                onClick={() => setLocation("/progress")}
                variant="outline"
                className="mt-3 w-full rounded-full"
                size="sm"
                data-testid="button-view-growth"
              >
                View Growth Dashboard
              </Button>
            </motion.div>
          )}

          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.15 }}
            className="bg-white rounded-2xl border border-border/50 shadow-sm overflow-hidden"
            data-testid="card-heartbeats"
          >
            <button
              onClick={() => setHeartbeatsOpen(!heartbeatsOpen)}
              className="w-full flex items-center justify-between p-4 text-left"
              data-testid="button-toggle-heartbeats"
            >
              <div className="flex items-center gap-2">
                <Target className="w-4 h-4 text-primary" />
                <h2 className="text-sm font-semibold text-foreground">Five Heartbeats</h2>
              </div>
              {heartbeatsOpen ? (
                <ChevronUp className="w-4 h-4 text-muted-foreground" />
              ) : (
                <ChevronDown className="w-4 h-4 text-muted-foreground" />
              )}
            </button>
            {heartbeatsOpen && (
              <div className="px-4 pb-4 space-y-3">
                {HEARTBEAT_ORDER.map((key) => {
                  const score = heartbeatScores[key] ?? 0;
                  const isWeakest = key === weakest;
                  return (
                    <div
                      key={key}
                      className={`flex items-center justify-between py-2 px-3 rounded-xl ${isWeakest ? "bg-primary/10 border border-primary/30" : "bg-muted/30"}`}
                      data-testid={`heartbeat-row-${key}`}
                    >
                      <span className={`text-sm ${isWeakest ? "font-semibold text-primary" : "text-foreground"}`}>
                        {HEARTBEAT_LABELS[key]}
                        {isWeakest && <span className="ml-1 text-xs">(focus)</span>}
                      </span>
                      <span className={`text-sm font-mono font-medium ${isWeakest ? "text-primary" : "text-muted-foreground"}`}>
                        {score.toFixed(1)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.2 }}
            className="bg-white rounded-2xl border border-border/50 p-4 shadow-sm"
            data-testid="card-recent-memory"
          >
            <div className="flex items-center gap-2 mb-2">
              <BookOpen className="w-4 h-4 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">Recent Memory</h2>
            </div>
            {recentEntry ? (
              <div>
                <p className="text-xs text-muted-foreground" data-testid="text-memory-date">{recentEntry.date}</p>
                <p className="text-sm text-foreground mt-1" data-testid="text-memory-summary">
                  {recentCard ? `${recentCard.icon ? `${recentCard.icon} ` : ""}${recentCard.title}${recentCard.lines?.[0] ? `: ${recentCard.lines[0]}` : ""}` : recentEntry.summary}
                </p>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground italic" data-testid="text-no-memory">No memories yet</p>
            )}
            <Button
              onClick={() => setLocation("/calendar")}
              variant="outline"
              className="mt-3 w-full rounded-full"
              size="sm"
              data-testid="button-view-memory"
            >
              View Memory Bank
            </Button>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.25 }}
            className="relative overflow-hidden bg-white rounded-2xl border border-border/50 px-3.5 py-3 shadow-sm"
            data-testid="card-water-level"
          >
            {progressSyncing && (
              <div className="absolute inset-0 overflow-hidden rounded-2xl pointer-events-none z-10">
                <div className="animate-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/60 to-transparent" />
              </div>
            )}
            <div className="flex items-center gap-1.5 mb-1">
              <Droplets className="w-3.5 h-3.5 text-blue-500" />
              <h2 className="text-xs font-semibold text-foreground">Water Level</h2>
            </div>
            <p className="text-[10px] text-muted-foreground/80 mb-1.5">Habit momentum indicator.</p>
            <div className="flex items-end gap-1.5">
              <span className="text-2xl font-bold text-blue-600" data-testid="text-water-level">{consistency?.weeklyWaterLevelPercent ?? 0}</span>
              <span className="text-xs text-muted-foreground mb-0.5">/ 100</span>
            </div>
            <div className="mt-1.5 h-1.5 bg-blue-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-500 rounded-full transition-all duration-500"
                style={{ width: `${Math.min(consistency?.weeklyWaterLevelPercent ?? 0, 100)}%` }}
              />
            </div>
            <p className="text-[11px] text-muted-foreground mt-1.5" data-testid="text-water-days">
              Days active: {consistency?.weeklyActiveDays ?? 0} / 7
            </p>
            {consistency?.weeklyWaterLevelPercent === 100 && (
              <span className="inline-block mt-1.5 text-[11px] font-medium text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full" data-testid="badge-fully-watered">
                Fully watered this week.
              </span>
            )}
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3 }}
            className="relative overflow-hidden bg-white rounded-2xl border border-border/50 p-4 shadow-sm"
            data-testid="card-seed-stage"
          >
            {progressSyncing && (
              <div className="absolute inset-0 overflow-hidden rounded-2xl pointer-events-none z-10">
                <div className="animate-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/60 to-transparent" />
              </div>
            )}
            <div className="flex items-center gap-2 mb-1">
              <Sprout className="w-4 h-4 text-green-600" />
              <h2 className="text-sm font-semibold text-foreground">Seed Stage</h2>
            </div>
            <p className="text-[10px] text-muted-foreground/80 mb-2">Growth phase — long term.</p>
            <p className="text-lg font-semibold text-foreground" data-testid="text-seed-stage-name">
              {consistency?.seedStageName ?? "Seed"}
            </p>
            <p className="text-sm text-muted-foreground mt-0.5" data-testid="text-seed-stage-desc">
              {consistency?.seedStageDescription ?? "You've started. Protect the habit."}
            </p>
            <p className="text-xs text-muted-foreground/70 mt-2" data-testid="text-lifetime-days">
              {consistency?.lifetimeActiveDays ?? 0} lifetime active {(consistency?.lifetimeActiveDays ?? 0) === 1 ? "day" : "days"}
            </p>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{
              opacity: 1,
              y: 0,
              scale: streakPulsing ? [1, 1.04, 1] : 1,
            }}
            transition={{ delay: 0.35, scale: { duration: 0.45, ease: "easeInOut" } }}
            className={`relative overflow-hidden rounded-2xl px-3.5 py-3 shadow-sm border ${
              streakBroken
                ? "bg-white border-border/50"
                : streakAtRisk
                ? "bg-amber-50/80 border-amber-300"
                : "bg-white border-border/50"
            }`}
            data-testid="card-streak"
          >
            {progressSyncing && (
              <div className="absolute inset-0 overflow-hidden rounded-2xl pointer-events-none z-10">
                <div className="animate-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/60 to-transparent" />
              </div>
            )}
            <div className="flex items-center gap-1.5 mb-1">
              <Flame className={`w-3.5 h-3.5 ${streakAtRisk ? "text-amber-500" : streakBroken ? "text-muted-foreground/40" : "text-orange-500"}`} />
              <h2 className="text-xs font-semibold text-foreground">Consistency Streak</h2>
              {streakAtRisk && (
                <span className="ml-auto text-[9px] font-semibold text-amber-600 uppercase tracking-wide" data-testid="badge-streak-at-risk">At risk</span>
              )}
            </div>
            {streakNewBegins ? (
              <p className="text-sm font-medium text-primary mt-1" data-testid="text-streak-new">New streak begins today.</p>
            ) : streakBroken ? (
              <>
                <p className="text-2xl font-bold text-muted-foreground/40 leading-none" data-testid="text-streak-count">{currentStreak}</p>
                <p className="text-[11px] text-muted-foreground mt-1">Show up today to start a new one.</p>
              </>
            ) : (
              <>
                <div className="flex items-end gap-1.5">
                  <span className="text-2xl font-bold text-orange-500 leading-none" data-testid="text-streak-count">{currentStreak}</span>
                  <span className="text-xs text-muted-foreground mb-0.5">{currentStreak === 1 ? "day" : "days"}</span>
                </div>
                {streakAtRisk && (
                  <p className="text-[11px] text-amber-600 mt-1">Show up today to keep it going.</p>
                )}
              </>
            )}
          </motion.div>
        </div>
      </div>
    </div>
  );
}
