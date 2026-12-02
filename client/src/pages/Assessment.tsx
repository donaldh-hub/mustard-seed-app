import { useState, useEffect } from "react";
import { motion } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { AlertCircle, Crown, ChevronRight, ChevronDown, Loader2 } from "lucide-react";
import { useLocation } from "wouter";
import { useStore } from "@/lib/store";
import { api } from "@/lib/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UpgradePrompt } from "@/components/UpgradePrompt";
import JaeAvatar from "@assets/jai-avatar.png";

// The Five Heartbeats' locked names — never shortened.
const HEARTBEAT_LABELS: Record<string, string> = {
  clarity: "Clarity of Vision & Why",
  consistency: "Small Steps + Consistency",
  mindset: "Mindset over Method",
  adaptation: "Feedback & Adaptation",
  courage: "Courageous Action",
};

// Day order 1-5 — the results walkthrough's "how the five connect" step
// walks them in this same order, not score order.
const HEARTBEAT_ORDER = ["clarity", "consistency", "mindset", "adaptation", "courage"];

// What each Heartbeat means, kept goal-neutral (works for fitness, a garden,
// a manuscript, a cleaning business — anything).
const HEARTBEAT_MEANING: Record<string, string> = {
  clarity: "Knowing exactly what you're building and why it actually matters to you — not the version you'd say out loud to someone else.",
  consistency: "The smallest repeatable action, done on your worst days, not just your best ones.",
  mindset: "What you tell yourself when it's hard decides whether you keep going or quietly stop.",
  adaptation: "Looking honestly at what's working and what isn't, then actually adjusting — not just noticing.",
  courage: "Doing the uncomfortable thing anyway, because insight alone changes nothing.",
};

// How each Heartbeat feeds the next one in the cycle (Courage closes the
// loop back into Clarity — the same wrap the 7-Day Rebuild uses).
const HEARTBEAT_BRIDGE: Record<string, string> = {
  clarity: "Once you know your why, Small Steps + Consistency is what turns it into daily motion.",
  consistency: "Showing up repeatedly is what eventually runs into a hard day — that's where Mindset over Method takes over.",
  mindset: "The right mindset keeps you in the game long enough to actually look at what's working — Feedback & Adaptation.",
  adaptation: "An honest adjustment still has to be acted on — that's Courageous Action.",
  courage: "Every courageous step changes what you know about yourself, which sharpens your Clarity of Vision & Why all over again.",
};

function heartbeatScoreContext(score: number): string {
  if (score >= 4) return "a real strength for you right now";
  if (score >= 2.5) return "solid, with real room to grow";
  return "where you have the most room to grow";
}

const QUESTIONS = [
  "I have a clear picture of what I want to achieve right now.",
  "I take at least one small action daily toward my goals.",
  "I stay consistent even when motivation dips.",
  "I believe growth comes more from effort than talent.",
  "I adjust when things don't go as planned instead of quitting.",
  "I face discomfort knowing it leads to growth.",
  "I give myself grace when I fall short.",
  "I track or reflect on my progress each week.",
  "I surround myself with people or tools that hold me accountable.",
  "I feel proud of how I'm showing up lately.",
];

const SCALE_LABELS = [
  "Strongly Disagree",
  "Disagree",
  "Slightly Disagree",
  "Slightly Agree",
  "Agree",
  "Strongly Agree",
];

const STAGE_EMOJI: Record<string, string> = {
  seed: "🌱",
  sprout: "🌿",
  growth: "🌳",
  bloom: "🌸",
};

export default function Assessment() {
  const [answers, setAnswers] = useState<(number | null)[]>(Array(10).fill(null));
  const [result, setResult] = useState<any>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [, setLocation] = useLocation();
  const userId = useStore((s) => s.userId);
  const completeOnboarding = useStore((s) => s.completeOnboarding);
  const qc = useQueryClient();
  const [showUpgrade, setShowUpgrade] = useState(false);

  // Results walkthrough (right after the assessment, for every user):
  // 0 = your picture, 1 = how the five connect, 2 = what are you working
  // toward, 3 = one button into the Journal or the Rebuild.
  const [walkthroughStep, setWalkthroughStep] = useState(0);
  const [expandedHeartbeat, setExpandedHeartbeat] = useState<string | null>(null);
  const [goalInput, setGoalInput] = useState("");
  const [goalSaving, setGoalSaving] = useState(false);
  const [goalError, setGoalError] = useState<string | null>(null);

  const { data: existingAssessment } = useQuery({
    queryKey: ["assessment", userId],
    queryFn: () => api.getAssessment(userId!),
    enabled: !!userId,
  });
  const { data: user } = useQuery({
    queryKey: ["user", userId],
    queryFn: () => api.getUser(userId!),
    enabled: !!userId,
  });
  // First assessment is free; retaking it (Monthly Recalibration) is Premium.
  const retakeLocked = !!existingAssessment && user?.featureLimits?.monthlyRecalibration === false;

  const allAnswered = answers.every((a) => a !== null);

  const handleSelect = (qIndex: number, value: number) => {
    const updated = [...answers];
    updated[qIndex] = value;
    setAnswers(updated);
  };

  const handleSubmit = async () => {
    if (!allAnswered || submitting || !userId) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const assessmentResult = await api.submitAssessment(userId, answers as number[]);
      localStorage.setItem("assessmentResult", JSON.stringify(assessmentResult));
      setResult(assessmentResult);

      qc.invalidateQueries({ queryKey: ["assessment", userId] });
      qc.invalidateQueries({ queryKey: ["user", userId] });

      completeOnboarding();
      // No auto-redirect — the results walkthrough below needs the user to
      // actually stay on this screen, not get pulled to /home after 3.5s.
    } catch (e) {
      console.error(e);
      setSubmitError("Something went wrong. Please try again.");
      setSubmitting(false);
    }
  };

  const handleRetake = () => {
    setAnswers(Array(10).fill(null));
    setResult(null);
    setSubmitting(false);
    setWalkthroughStep(0);
    setExpandedHeartbeat(null);
    setGoalInput("");
    setGoalError(null);
  };

  async function handleSaveGoalAndContinue() {
    if (!userId || goalSaving || !goalInput.trim()) return;
    setGoalSaving(true);
    setGoalError(null);
    try {
      await api.assessmentWalkthrough(userId, goalInput.trim());
      setWalkthroughStep(3);
    } catch {
      setGoalError("Something went wrong saving that. Please try again.");
    } finally {
      setGoalSaving(false);
    }
  }

  if (result) {
    const stageName = result.stage.charAt(0).toUpperCase() + result.stage.slice(1);
    const heartbeatScores: Record<string, number> = result.heartbeatScores ?? {};
    const weakestKey: string | undefined = result.weakestHeartbeat || undefined;
    const strongestKey = HEARTBEAT_ORDER.reduce<string | undefined>((best, k) => {
      if (heartbeatScores[k] === undefined) return best;
      if (!best || heartbeatScores[k] > heartbeatScores[best]) return k;
      return best;
    }, undefined);
    const weakestLabel = weakestKey ? (HEARTBEAT_LABELS[weakestKey] ?? weakestKey) : null;
    const strongestLabel = strongestKey ? (HEARTBEAT_LABELS[strongestKey] ?? strongestKey) : null;

    return (
      <div className="h-full overflow-y-auto bg-background">
        <div className="max-w-lg mx-auto px-5 py-8 pb-24 space-y-6">
          {/* Step progress */}
          <div className="flex gap-1.5">
            {[0, 1, 2, 3].map((s) => (
              <div key={s} className={`h-1.5 flex-1 rounded-full ${s <= walkthroughStep ? "bg-primary" : "bg-muted"}`} />
            ))}
          </div>

          <motion.div
            key={walkthroughStep}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22 }}
            className="space-y-5"
            data-testid="result-box"
          >
            {/* ── Step 1: your picture ── */}
            {walkthroughStep === 0 && (
              <div className="space-y-5">
                <div className="flex gap-3 items-start">
                  <img src={JaeAvatar} className="w-9 h-9 rounded-full object-cover border-2 border-white shadow shrink-0" alt="Jai" />
                  <div className="bg-white rounded-2xl rounded-tl-sm p-4 border border-border/40 shadow-sm flex-1 space-y-1">
                    <p className="text-sm text-foreground leading-relaxed">
                      Here's your picture. You scored {result.totalScore}/50 — that puts you at{" "}
                      <span className="font-semibold">{stageName} {STAGE_EMOJI[result.stage] || ""}</span>.
                      {strongestLabel && <> Right now, <span className="font-semibold">{strongestLabel}</span> is where you're strongest.</>}
                      {weakestLabel && <> <span className="font-semibold">{weakestLabel}</span> is your focus area — not a weakness, just where the next real growth is.</>}
                    </p>
                  </div>
                </div>

                <div className="bg-white rounded-2xl p-5 border border-border/40 shadow-sm space-y-4">
                  {HEARTBEAT_ORDER.map((key) => {
                    const score = heartbeatScores[key];
                    if (score === undefined) return null;
                    return (
                      <div key={key} className="space-y-1" data-testid={`heartbeat-score-${key}`}>
                        <div className="flex items-center justify-between text-sm">
                          <span className="font-medium text-foreground">{HEARTBEAT_LABELS[key]}</span>
                          <span className="text-muted-foreground">{score}/5</span>
                        </div>
                        <div className="h-2 rounded-full bg-muted overflow-hidden">
                          <div
                            className={`h-full rounded-full ${key === weakestKey ? "bg-orange-400" : key === strongestKey ? "bg-primary" : "bg-primary/50"}`}
                            style={{ width: `${Math.min(100, (score / 5) * 100)}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>

                <p className="text-xs text-muted-foreground/70 text-center">
                  🌱 Seed 0-15 | 🌿 Sprout 16-30 | 🌳 Growth 31-45 | 🌸 Bloom 46-50
                </p>

                <Button className="w-full rounded-full h-12" onClick={() => setWalkthroughStep(1)} data-testid="button-walkthrough-next-1">
                  See how the five connect <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Step 2: how the five connect ── */}
            {walkthroughStep === 1 && (
              <div className="space-y-5">
                <div className="flex gap-3 items-start">
                  <img src={JaeAvatar} className="w-9 h-9 rounded-full object-cover border-2 border-white shadow shrink-0" alt="Jai" />
                  <div className="bg-white rounded-2xl rounded-tl-sm p-4 border border-border/40 shadow-sm flex-1">
                    <p className="text-sm text-foreground leading-relaxed">
                      These five don't work alone — each one feeds the next. Tap each to see what it means, what your score says, and how it leads into the one after it.
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  {HEARTBEAT_ORDER.map((key) => {
                    const score = heartbeatScores[key];
                    const isOpen = expandedHeartbeat === key;
                    return (
                      <div key={key} className="bg-white rounded-xl border border-border/40 shadow-sm overflow-hidden" data-testid={`heartbeat-tap-${key}`}>
                        <button
                          className="w-full flex items-center justify-between p-4 text-left"
                          onClick={() => setExpandedHeartbeat(isOpen ? null : key)}
                        >
                          <span className="text-sm font-semibold text-foreground">{HEARTBEAT_LABELS[key]}</span>
                          <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform ${isOpen ? "rotate-180" : ""}`} />
                        </button>
                        {isOpen && (
                          <div className="px-4 pb-4 space-y-2 text-sm text-muted-foreground leading-relaxed">
                            <p>{HEARTBEAT_MEANING[key]}</p>
                            {score !== undefined && (
                              <p className="text-foreground">
                                Your score: <span className="font-semibold">{score}/5</span> — {heartbeatScoreContext(score)}.
                              </p>
                            )}
                            <p className="italic">{HEARTBEAT_BRIDGE[key]}</p>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <Button className="w-full rounded-full h-12" onClick={() => setWalkthroughStep(2)} data-testid="button-walkthrough-next-2">
                  Continue <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Step 3: what are you working toward ── */}
            {walkthroughStep === 2 && (
              <div className="space-y-5">
                <div className="flex gap-3 items-start">
                  <img src={JaeAvatar} className="w-9 h-9 rounded-full object-cover border-2 border-white shadow shrink-0" alt="Jai" />
                  <div className="bg-white rounded-2xl rounded-tl-sm p-4 border border-border/40 shadow-sm flex-1">
                    <p className="text-sm text-foreground leading-relaxed">What are you working toward right now?</p>
                  </div>
                </div>
                <Textarea
                  placeholder="In your own words..."
                  value={goalInput}
                  onChange={(e) => setGoalInput(e.target.value)}
                  className="resize-none rounded-xl min-h-[90px]"
                  data-testid="input-walkthrough-goal"
                />
                {goalInput.trim() && weakestLabel && (
                  <div className="bg-[#1a3a2a]/5 rounded-xl p-4 border border-[#1a3a2a]/10">
                    <p className="text-sm text-foreground/80 leading-relaxed">
                      "{goalInput.trim()}" — and right now, <span className="font-semibold">{weakestLabel}</span> is where that's most likely to stall for you. That's exactly what the focus area means: not a flaw, just the place to put your attention first.
                    </p>
                  </div>
                )}
                {goalError && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{goalError}</p>}
                <Button
                  className="w-full rounded-full h-12"
                  disabled={!goalInput.trim() || goalSaving}
                  onClick={handleSaveGoalAndContinue}
                  data-testid="button-walkthrough-save-goal"
                >
                  {goalSaving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                  Continue <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Step 4: one button forward ── */}
            {walkthroughStep === 3 && (
              <div className="space-y-5 text-center py-4">
                <div className="text-5xl">{STAGE_EMOJI[result.stage] || "🌱"}</div>
                <div className="space-y-2">
                  <h2 className="font-serif text-xl font-bold text-foreground">You showed up and told the truth.</h2>
                  <p className="text-sm text-muted-foreground leading-relaxed">
                    That's the whole first step. Everything from here builds on what you just named.
                  </p>
                </div>
                <Button
                  className="w-full rounded-full h-12"
                  onClick={() => setLocation((user as any)?.groundingJournalCompleted ? "/rebuild" : "/journal")}
                  data-testid="button-walkthrough-continue"
                >
                  {(user as any)?.groundingJournalCompleted ? "Go to your 7-Day Rebuild" : "Start your Grounding Journal"}
                  <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
                <button
                  className="text-sm text-muted-foreground hover:text-foreground block w-full"
                  onClick={() => setLocation("/home")}
                >
                  Back to Home
                </button>
              </div>
            )}
          </motion.div>

          {walkthroughStep === 0 && (
            <Button
              onClick={handleRetake}
              variant="ghost"
              className="w-full rounded-full text-xs text-muted-foreground"
              data-testid="button-retake"
            >
              Retake Assessment
            </Button>
          )}
        </div>
      </div>
    );
  }


  if (retakeLocked) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-8 bg-background">
        <div className="w-full max-w-md bg-white rounded-2xl shadow-sm border border-border/50 p-8 text-center space-y-4" data-testid="recalibration-locked">
          <Crown className="w-8 h-8 mx-auto text-amber-500" />
          <h2 className="text-xl font-serif font-semibold text-foreground">Monthly Recalibration</h2>
          <p className="text-sm text-muted-foreground">
            You've already taken your Five Heartbeats assessment. Retaking it to see how each heartbeat has moved is part of Premium.
          </p>
          <div className="flex flex-col gap-2">
            <Button className="rounded-full" onClick={() => setShowUpgrade(true)} data-testid="button-upgrade-recalibration">
              See Premium
            </Button>
            <Button variant="ghost" className="rounded-full" onClick={() => setLocation("/home")}>
              Back to Home
            </Button>
          </div>
        </div>
        <UpgradePrompt feature="monthly_recalibration" show={showUpgrade} onClose={() => setShowUpgrade(false)} />
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="max-w-lg mx-auto p-6 pb-32 space-y-8">
        <div className="text-center space-y-2 pt-4">
          <h1 className="text-3xl font-serif font-semibold text-foreground" data-testid="text-title">
            Self Check-In
          </h1>
          <p className="text-muted-foreground text-sm">
            No overthinking — answer based on how true this feels TODAY.
          </p>
        </div>

        <div className="bg-white/80 rounded-xl p-3 border border-border/30 text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 justify-center">
          {SCALE_LABELS.map((label, i) => (
            <span key={i}>
              <span className="font-semibold text-foreground">{i}</span> = {label}
            </span>
          ))}
        </div>

        <div className="space-y-6">
          {QUESTIONS.map((q, qIndex) => (
            <div
              key={qIndex}
              className="bg-white rounded-xl p-4 border border-border/30 shadow-sm space-y-3"
              data-testid={`question-${qIndex + 1}`}
            >
              <p className="text-sm font-medium text-foreground leading-relaxed">
                <span className="text-primary font-semibold mr-1">{qIndex + 1}.</span>
                {q}
              </p>
              <div className="flex gap-2">
                {[0, 1, 2, 3, 4, 5].map((val) => (
                  <button
                    key={val}
                    onClick={() => handleSelect(qIndex, val)}
                    className={`flex-1 h-10 rounded-lg text-sm font-semibold transition-all ${
                      answers[qIndex] === val
                        ? "bg-primary text-primary-foreground shadow-md scale-105"
                        : "bg-muted/50 text-muted-foreground hover:bg-primary/10 hover:text-primary"
                    }`}
                    data-testid={`button-q${qIndex + 1}-${val}`}
                  >
                    {val}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>

        <Button
          onClick={handleSubmit}
          disabled={!allAnswered || submitting}
          className="w-full rounded-full h-12 text-base font-medium"
          size="lg"
          data-testid="button-submit-assessment"
        >
          {submitting ? "Submitting..." : "Submit Assessment"}
        </Button>

        {submitError && (
          <div className="flex flex-col items-center gap-2 mt-2" data-testid="text-submit-error">
            <div className="flex items-center gap-1.5 text-red-600 text-sm">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{submitError}</span>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="rounded-full text-xs"
              onClick={handleSubmit}
              data-testid="button-retry-assessment"
            >
              Retry
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
