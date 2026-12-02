import { useState, useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { useStore } from "@/lib/store";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  ChevronRight, CheckCircle2, Lock, Play, ArrowLeft, Loader2, AlertCircle, Copy,
} from "lucide-react";
import { BillingIntervalToggle, type BillingInterval } from "@/components/BillingIntervalToggle";
import { RebuildPurchaseCard } from "@/components/RebuildPurchaseCard";
import { GraduateRateNote } from "@/components/GraduateRateNote";
import JaeAvatar from "@assets/jai-avatar.png";
import { renderInlineMarkdown } from "@/lib/inlineMarkdown";
import { SyncedVideoPlayer } from "@/components/SyncedVideoPlayer";
import {
  REBUILD_INSTANCES,
  REBUILD_AUDIO_SYNC,
  REBUILD_OVERVIEW_VIDEO_URL,
  REBUILD_OVERVIEW_AUDIO_URL,
  DAY7_STAGES,
  JORDAN_CHAPTERS,
  jordanText,
  WELCOME_BACK_GAP_HOURS,
  SUBSCRIPTION_NUDGE_INSTANCES,
  type CharacterTrack,
  type RebuildAudioSync,
} from "@/content/rebuildContent";
import {
  restoreDay7Progress,
  buildDay7Plan,
  day7PlanToText,
  type Day7PlanItem,
} from "@shared/rebuildDay7";
import {
  carriedStepFromPreviousDay,
  type RebuildSessionState,
} from "@shared/rebuildSession";

// ─── Types ────────────────────────────────────────────────────────────────────

type View = "overview" | "instance" | "subscription";
type Phase =
  | "welcome-back"
  | "video"
  | "morning"
  | "day1-bridge"
  | "morning-complete"
  | "afternoon"
  | "day6-bridge"
  | "day5-followup"
  | "day6-character"
  | "day6-chapters"
  | "day7-stages"
  | "day7-plan"
  | "complete";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const STATUS_LABEL: Record<string, string> = {
  locked: "Locked",
  unlocked: "Ready",
  in_progress: "In Progress",
  completed: "Complete",
};

function instanceHasGap(lastActivityAt: string | null): boolean {
  if (!lastActivityAt) return false;
  const gapMs = Date.now() - new Date(lastActivityAt).getTime();
  return gapMs > WELCOME_BACK_GAP_HOURS * 60 * 60 * 1000;
}

// "Opens in 6h" / "Opens in 20m" / "Opens soon" for a still-locked day's card.
function formatUnlockWait(unlocksAt: string): string {
  const ms = new Date(unlocksAt).getTime() - Date.now();
  if (ms <= 0) return "Opens soon";
  const hours = Math.ceil(ms / (60 * 60 * 1000));
  if (hours >= 1) return `Opens in ${hours}h`;
  const minutes = Math.max(1, Math.ceil(ms / (60 * 1000)));
  return `Opens in ${minutes}m`;
}

// The user's local calendar date (YYYY-MM-DD), for saving a Rebuild session
// to Memory/Calendar on the day it actually happened for them, not UTC's.
function localDateString(): string {
  const d = new Date();
  const tzOffsetMs = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - tzOffsetMs).toISOString().slice(0, 10);
}

function injectMemory(question: string, priorMemory: Record<string, any>): string {
  return question
    .replace("{day1Why}", priorMemory.whyStatement ?? "your stated why")
    .replace("{day2Min}", priorMemory.nonNegotiableMinimum ?? "your non-negotiable minimum")
    .replace("{day3Reframe}", priorMemory.reframedTruth ?? "your reframed truth")
    .replace("{day4Adjustment}", priorMemory.chosenAdjustment ?? "your chosen adjustment")
    .replace("{day5Action}", priorMemory.committed24hrStep ?? "the action you named");
}

// ─── Overview video (single video + single combined narration track) ──────────

function OverviewVideo() {
  const isPlaceholder = REBUILD_OVERVIEW_VIDEO_URL.startsWith("PLACEHOLDER");
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [started, setStarted] = useState(false);

  if (isPlaceholder) {
    return (
      <div className="w-full aspect-video bg-[#1a3a2a] rounded-2xl flex flex-col items-center justify-center gap-3 text-white">
        <Play className="w-10 h-10 text-[#c8a84b] opacity-80" />
        <p className="text-sm text-stone-300 text-center px-6">Overview video coming soon.</p>
      </div>
    );
  }

  function handleStart() {
    setStarted(true);
    videoRef.current?.play().catch(() => {});
    audioRef.current?.play().catch(() => {});
  }

  return (
    <div className="w-full aspect-video rounded-2xl overflow-hidden shadow-lg relative bg-black">
      <video ref={videoRef} src={REBUILD_OVERVIEW_VIDEO_URL} muted playsInline controls={started} className="w-full h-full object-contain" />
      <audio ref={audioRef} src={REBUILD_OVERVIEW_AUDIO_URL} />
      {!started && (
        <button
          onClick={handleStart}
          className="absolute inset-0 flex items-center justify-center bg-black/40 hover:bg-black/30 transition-colors text-white"
          aria-label="Play overview video"
        >
          <span className="w-16 h-16 rounded-full bg-white/20 backdrop-blur flex items-center justify-center">
            <Play className="w-8 h-8 ml-1" fill="currentColor" />
          </span>
        </button>
      )}
    </div>
  );
}

// ─── Jai message bubble ───────────────────────────────────────────────────────

function JaeBubble({ text }: { text: string }) {
  return (
    <div className="flex gap-3 items-start">
      <img src={JaeAvatar} className="w-9 h-9 rounded-full object-cover border-2 border-white shadow shrink-0" alt="Jai" />
      <div className="bg-white rounded-2xl rounded-tl-sm p-4 border border-border/40 shadow-sm flex-1">
        <p className="text-sm text-foreground leading-relaxed">{renderInlineMarkdown(text)}</p>
      </div>
    </div>
  );
}

// ─── Answer box for Jai's trailing question ──────────────────────────────────
// Every question Jai asks gets a bound answer box, and the answer is
// acknowledged (a short static line — no extra model round-trip) and saved
// before the user can continue.

function FollowUpBox({
  question, value, onChange, acknowledged, onAcknowledge, onContinue, saving, continueLabel,
}: {
  question: string;
  value: string;
  onChange: (v: string) => void;
  acknowledged: boolean;
  onAcknowledge: () => void;
  onContinue: () => void;
  saving: boolean;
  continueLabel: string;
}) {
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium text-primary px-1">{question}</p>
      <Textarea
        placeholder="Your answer..."
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={acknowledged}
        className="resize-none rounded-xl min-h-[80px]"
      />
      {acknowledged && (
        <p className="text-xs text-muted-foreground px-1 italic">Noted — thank you for answering.</p>
      )}
      <Button
        className="w-full rounded-xl h-12"
        disabled={saving || (!acknowledged && !value.trim())}
        onClick={acknowledged ? onContinue : onAcknowledge}
      >
        {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
        {acknowledged ? continueLabel : "Save my answer"}
        <ChevronRight className="w-4 h-4 ml-1" />
      </Button>
    </div>
  );
}

// ─── Day 7 one-page plan ──────────────────────────────────────────────────────

function Day7Plan({ items }: { items: Day7PlanItem[] }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(day7PlanToText(items));
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard can be blocked (older browsers, some in-app webviews); the plan stays on screen.
    }
  }

  return (
    <div className="space-y-4" data-testid="day7-plan">
      <div className="text-center space-y-1">
        <h2 className="font-serif text-xl font-bold text-foreground">Your one-page plan</h2>
        <p className="text-sm text-muted-foreground">Everything you built today, in your own words.</p>
      </div>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground text-center">We couldn't find your Day 7 answers.</p>
      ) : (
        <div className="bg-white rounded-2xl p-5 border border-border/40 shadow-sm space-y-4">
          {items.map((item) => (
            <div key={item.stageNumber} className="space-y-1" data-testid={`day7-plan-item-${item.stageNumber}`}>
              <p className="text-xs font-bold text-primary uppercase tracking-wider">{item.label}</p>
              <p className="text-sm text-foreground leading-relaxed whitespace-pre-line">{item.answer}</p>
              {item.earlier && (
                <p className="text-xs text-muted-foreground leading-relaxed">Earlier this week: {item.earlier}</p>
              )}
            </div>
          ))}
        </div>
      )}
      {items.length > 0 && (
        <Button variant="outline" className="w-full rounded-xl h-11" onClick={handleCopy} data-testid="day7-plan-copy">
          <Copy className="w-4 h-4 mr-2" />
          {copied ? "Copied" : "Copy my plan"}
        </Button>
      )}
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function SevenDayRebuild() {
  const userId = useStore((s) => s.userId);
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();

  // Returning from Stripe checkout: the webhook may land a few seconds after
  // the redirect, so poll briefly until the purchase shows up.
  const [returnedFromPurchase] = useState(() => new URLSearchParams(window.location.search).get("purchased") === "1");
  const [purchasePollExpired, setPurchasePollExpired] = useState(false);
  useEffect(() => {
    if (!returnedFromPurchase) return;
    const t = setTimeout(() => setPurchasePollExpired(true), 60_000);
    return () => clearTimeout(t);
  }, [returnedFromPurchase]);

  const { data: rebuildData, isLoading } = useQuery({
    queryKey: ["rebuild", userId],
    queryFn: () => api.getRebuild(userId!),
    enabled: !!userId,
    refetchInterval: (query) =>
      returnedFromPurchase && !purchasePollExpired && !query.state.data?.hasPaidRebuild ? 2000 : false,
  });
  const hasPaidRebuild = !!rebuildData?.hasPaidRebuild;
  const confirmingPurchase = returnedFromPurchase && !purchasePollExpired && !hasPaidRebuild;
  const purchaseNotYetConfirmed = returnedFromPurchase && purchasePollExpired && !hasPaidRebuild;
  // Finding: no confirmation after returning from checkout. Once the webhook
  // lands and hasPaidRebuild flips true, say so plainly instead of just
  // silently swapping the purchase card for the day list.
  const [purchaseConfirmedDismissed, setPurchaseConfirmedDismissed] = useState(false);
  const purchaseJustConfirmed = returnedFromPurchase && hasPaidRebuild && !purchaseConfirmedDismissed;

  // Goal history — a new version every time it changes, never overwritten.
  const { data: goalVersionsData } = useQuery({
    queryKey: ["goal-versions", userId],
    queryFn: () => api.getGoalVersions(userId!),
    enabled: !!userId,
  });
  const goalVersionsList = goalVersionsData?.versions ?? [];
  const currentGoalVersion = goalVersionsList[goalVersionsList.length - 1];
  const priorGoalVersions = goalVersionsList.slice(0, -1);
  const [editingGoal, setEditingGoal] = useState(false);
  const [goalEditText, setGoalEditText] = useState("");
  const [goalSaving, setGoalSaving] = useState(false);
  const [showGoalHistory, setShowGoalHistory] = useState(false);

  async function handleSaveGoalEdit() {
    if (!userId || goalSaving || !goalEditText.trim()) return;
    setGoalSaving(true);
    try {
      await api.saveGoalVersion(userId, goalEditText.trim());
      await queryClient.invalidateQueries({ queryKey: ["goal-versions", userId] });
      setEditingGoal(false);
    } catch {
      // Stay in the editor — the user's typed text isn't lost, they can retry.
    } finally {
      setGoalSaving(false);
    }
  }

  const [view, setView] = useState<View>("overview");
  const [currentInstanceNum, setCurrentInstanceNum] = useState<number | null>(null);
  const [phase, setPhase] = useState<Phase>("video");

  // Jai conversation state
  const [responses, setResponses] = useState<Record<string, string>>({});
  const [jaeReply, setJaeReply] = useState<any>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Every Jai question gets a bound, acknowledged answer box.
  const [followUpAnswer, setFollowUpAnswer] = useState("");
  const [followUpAcknowledged, setFollowUpAcknowledged] = useState(false);

  // Instances 1-5: morning/afternoon session state for the CURRENT instance.
  const [sessionState, setSessionState] = useState<RebuildSessionState>({});
  const [stepStatus, setStepStatus] = useState<"yes" | "partly" | "not_yet" | null>(null);
  const [whatGotInTheWay, setWhatGotInTheWay] = useState("");

  // Day 1 bridge: Jai's draft Why Statement, editable before confirming.
  const [whyBridgeDraft, setWhyBridgeDraft] = useState("");
  const [whyBridgeEdited, setWhyBridgeEdited] = useState("");

  // Day 6
  const [characterTrack, setCharacterTrack] = useState<CharacterTrack>("neutral");
  const [chapterIndex, setChapterIndex] = useState(0);
  const [chapterJaeReplies, setChapterJaeReplies] = useState<any[]>([]);

  // Day 7
  const [day7StageIndex, setDay7StageIndex] = useState(0);
  const [day7Memory, setDay7Memory] = useState<Record<string, any>>({});
  const [day7StagesCompleted, setDay7StagesCompleted] = useState<Record<number, boolean>>({});

  // Memory accumulator (filled as user answers, sent on complete)
  const [memoryData, setMemoryData] = useState<Record<string, any>>({});

  // Billing period for the post-Rebuild subscribe CTA
  const [billingInterval, setBillingInterval] = useState<BillingInterval>("month");
  const { data: stripeConfig } = useQuery({ queryKey: ["stripe-config"], queryFn: () => api.getStripeConfig() });

  const instances: any[] = rebuildData?.instances ?? [];
  const lastActivityAt = rebuildData?.lastRebuildActivityAt ?? null;
  const currentConfig = REBUILD_INSTANCES.find((c) => c.instanceNumber === currentInstanceNum);

  // Build prior memory from completed instances
  const priorMemory: Record<string, any> = {};
  instances
    .filter((i) => i.status === "completed")
    .forEach((i) => Object.assign(priorMemory, i.memoryData ?? {}));

  // ── Enter an instance ──────────────────────────────────────────────────────

  function enterInstance(n: number) {
    const inst = instances.find((i) => i.instanceNumber === n);
    if (!hasPaidRebuild || !inst || inst.status === "locked") return;

    setCurrentInstanceNum(n);
    setView("instance");
    setResponses({});
    setJaeReply(null);
    setError(null);
    setChapterIndex(0);
    setChapterJaeReplies([]);
    setDay7StageIndex(0);
    setDay7Memory({});
    setDay7StagesCompleted({});
    setMemoryData({});
    setFollowUpAnswer("");
    setFollowUpAcknowledged(false);
    setStepStatus(null);
    setWhatGotInTheWay("");
    setWhyBridgeDraft("");
    setWhyBridgeEdited("");
    const instSessionState = (inst.sessionState as RebuildSessionState) ?? {};
    setSessionState(instSessionState);

    // Determine starting phase
    const hasGap = instanceHasGap(lastActivityAt);
    if (inst.status === "completed") {
      setPhase("complete");
    } else if (hasGap && inst.status === "in_progress") {
      setPhase("welcome-back");
    } else if (instSessionState.morningDone && !instSessionState.afternoonDone) {
      // Morning's already done (today or an earlier sitting) — resume at the
      // afternoon check-in instead of re-running the video/morning questions.
      setPhase("afternoon");
    } else {
      setPhase("video");
    }

    // Restore Day 7 progress: saved stage answers AND which stages are done.
    // Without the answers, the next save would overwrite the stages already finished.
    if (n === 7) {
      const restored = restoreDay7Progress(DAY7_STAGES, inst);
      setDay7Memory(restored.day7Memory);
      setDay7StagesCompleted(restored.stagesCompleted);
      setDay7StageIndex(restored.nextStageIndex);
      setMemoryData((inst.memoryData as Record<string, any>) ?? {});
    }

    // Restore Day 6 character track
    if (n === 6 && inst.memoryData?.characterTrack) {
      setCharacterTrack(inst.memoryData.characterTrack);
    }
  }

  // ── Morning session: submit the day's 3 questions (instances 1–5) ────────
  // Day 1 is special: instead of a normal Jai reply, the three answers go
  // into the Day 1 bridge (draft Why Statement) first.

  async function handleMorningReflect() {
    if (!userId || !currentConfig || saving) return;
    setSaving(true);
    setError(null);
    try {
      const prompts = currentConfig.questions.slice(0, 3).map((q) => ({
        prompt: q,
        response: responses[q] ?? "",
      }));
      const newMemory: Record<string, any> = {};
      currentConfig.memoryFields.forEach((field, i) => {
        newMemory[field] = prompts[i]?.response ?? "";
      });

      if (currentInstanceNum === 1) {
        const { draftWhyStatement } = await api.rebuildWhyBridgeDraft(userId, {
          goalStatement: responses[currentConfig.questions[0]] ?? "",
          whyStatement: responses[currentConfig.questions[1]] ?? "",
          identityStatement: responses[currentConfig.questions[2]] ?? "",
        });
        setWhyBridgeDraft(draftWhyStatement);
        setWhyBridgeEdited(draftWhyStatement);
        setMemoryData(newMemory);
        setPhase("day1-bridge");
        return;
      }

      const { jae } = await api.rebuildReflect(userId, currentInstanceNum!, { prompts, session: "morning" });
      setJaeReply(jae);
      setFollowUpAnswer("");
      setFollowUpAcknowledged(false);
      if (currentInstanceNum === 5) newMemory.followUpStatus = "pending";
      setMemoryData(newMemory);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Day 1 bridge: confirm/edit the draft Why Statement, then get Jai's ───
  // actual morning reply (recognize + connect + name the Heartbeat + a step).

  async function handleConfirmWhyBridge() {
    if (!userId || !currentConfig || saving || !whyBridgeEdited.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const confirmed = whyBridgeEdited.trim();
      await api.rebuildWhyBridgeConfirm(userId, confirmed);
      setMemoryData((m) => ({ ...m, confirmedWhyStatement: confirmed }));

      const prompts = currentConfig.questions.slice(0, 3).map((q) => ({
        prompt: q,
        response: responses[q] ?? "",
      }));
      const { jae } = await api.rebuildReflect(userId, 1, { prompts, session: "morning" });
      setJaeReply(jae);
      setFollowUpAnswer("");
      setFollowUpAcknowledged(false);
      setPhase("morning");
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Morning session: close out, save, and either go to the afternoon ─────
  // check-in now or let the user come back to it later (resumed automatically
  // by enterInstance via sessionState.morningDone).

  async function handleMorningComplete() {
    if (!userId || saving) return;
    setSaving(true);
    setError(null);
    try {
      const finalMemory = {
        ...memoryData,
        ...(followUpAnswer.trim() ? { morningFollowUpAnswer: followUpAnswer.trim() } : {}),
      };
      const result = await api.rebuildComplete(userId, currentInstanceNum!, {
        memoryData: finalMemory,
        session: "morning",
        sessionReflection: jaeReply?.reflection ?? "",
        sessionStep: jaeReply?.step ?? "",
        localDate: localDateString(),
      });
      setSessionState((result.sessionState as RebuildSessionState) ?? {});
      queryClient.invalidateQueries({ queryKey: ["rebuild", userId] });
      setJaeReply(null);
      setResponses({});
      setPhase("morning-complete");
    } catch {
      setError("Could not save progress. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Afternoon session: step check-in, then Jai's close-out reflection ────

  async function handleAfternoonReflect() {
    if (!userId || !currentInstanceNum || saving || !stepStatus) return;
    setSaving(true);
    setError(null);
    try {
      const prompts = [
        { prompt: "Did you do this morning's step?", response: stepStatus },
        ...(whatGotInTheWay.trim() ? [{ prompt: "What got in the way?", response: whatGotInTheWay.trim() }] : []),
      ];
      const { jae } = await api.rebuildReflect(userId, currentInstanceNum, {
        prompts,
        session: "afternoon",
        morningStep: sessionState.morningStep ?? "",
        stepStatus,
        whatGotInTheWay: whatGotInTheWay.trim() || undefined,
      });
      setJaeReply(jae);
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleAfternoonComplete() {
    if (!userId || !currentInstanceNum || saving || !stepStatus) return;
    setSaving(true);
    setError(null);
    try {
      const result = await api.rebuildComplete(userId, currentInstanceNum, {
        memoryData,
        session: "afternoon",
        sessionReflection: jaeReply?.reflection ?? "",
        sessionStep: jaeReply?.step ?? "",
        stepStatus,
        whatGotInTheWay: whatGotInTheWay.trim() || undefined,
        localDate: localDateString(),
      });
      setSessionState((result.sessionState as RebuildSessionState) ?? {});
      queryClient.invalidateQueries({ queryKey: ["rebuild", userId] });
      if (currentInstanceNum === 5) {
        setMemoryData((m) => ({ ...m, followUpStatus: "pending" }));
      }
      setPhase("complete");
    } catch {
      setError("Could not save progress. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Complete an instance ──────────────────────────────────────────────────

  async function handleComplete(extraMemory?: Record<string, any>) {
    if (!userId) return;
    setSaving(true);
    try {
      const finalMemory = { ...memoryData, ...(extraMemory ?? {}) };
      await api.rebuildComplete(userId, currentInstanceNum!, { memoryData: finalMemory });
      queryClient.invalidateQueries({ queryKey: ["rebuild", userId] });

      // [FLAGGED] After Day 7 the buyer sees their one-page plan first, then
      // "Continue" opens the subscription screen. Move setView("subscription")
      // (in the day7-plan phase below) to change placement.
      if (currentInstanceNum === 7) {
        setPhase("day7-plan");
      } else {
        setPhase("complete");
      }
    } catch {
      setError("Could not save progress. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Day 6: submit a chapter answer ───────────────────────────────────────

  async function handleChapterSubmit() {
    if (!userId || saving) return;
    setSaving(true);
    setError(null);
    try {
      const chapter = JORDAN_CHAPTERS[chapterIndex];
      const answer = responses[`chapter-${chapterIndex}`] ?? "";
      const { jae } = await api.rebuildReflect(userId, 6, {
        prompts: [{ prompt: chapter.prompt, response: answer }],
        characterTrack,
        chapterNumber: chapter.number,
      });
      setChapterJaeReplies((prev) => [...prev, { chapterNumber: chapter.number, jae }]);

      if (chapterIndex < JORDAN_CHAPTERS.length - 1) {
        setChapterIndex((i) => i + 1);
      } else {
        // All chapters done — move to bridge question
        setPhase("day6-bridge");
      }
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Day 6: submit bridge question ────────────────────────────────────────

  async function handleDay6BridgeSubmit() {
    if (!userId || saving) return;
    setSaving(true);
    setError(null);
    try {
      const bridgeQ = currentConfig!.questions[4];
      const answer = responses[bridgeQ] ?? "";
      const { jae } = await api.rebuildReflect(userId, 6, {
        prompts: [{ prompt: bridgeQ, response: answer }],
        characterTrack,
      });
      setJaeReply(jae);
      setFollowUpAnswer("");
      setFollowUpAcknowledged(false);
      setMemoryData({
        characterTrack,
        chapterAnswers: JORDAN_CHAPTERS.map((_, i) => responses[`chapter-${i}`] ?? ""),
        hardestHeartbeat: answer,
      });
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Day 7: submit a stage (get Jai response) ─────────────────────────────

  async function handleDay7StageSubmit() {
    if (!userId || saving) return;
    setSaving(true);
    setError(null);
    try {
      const stage = DAY7_STAGES[day7StageIndex];
      const answer = responses[`stage-${stage.stageNumber}`] ?? "";
      const { jae } = await api.rebuildReflect(userId, 7, {
        prompts: [{ prompt: stage.question, response: answer }],
        stageNumber: stage.stageNumber,
        day7GoalPlan: day7Memory,
      });

      const newDay7Memory = { ...day7Memory, [stage.memoryField]: answer };
      setDay7Memory(newDay7Memory);

      const newStagesCompleted = { ...day7StagesCompleted, [stage.stageNumber]: true };
      setDay7StagesCompleted(newStagesCompleted);

      setJaeReply(jae);
      // User sees Jai's response, then clicks advance (handleDay7StageAdvance)
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Day 7: advance after reading Jai's response ───────────────────────────

  async function handleDay7StageAdvance() {
    if (!userId || saving) return;
    setSaving(true);
    try {
      // Persist incremental progress (server guards against premature completion)
      await api.rebuildComplete(userId, 7, {
        memoryData: day7Memory,
        day7Stages: day7StagesCompleted,
      }).catch(() => {});

      if (day7StageIndex < DAY7_STAGES.length - 1) {
        setDay7StageIndex((i) => i + 1);
        setJaeReply(null);
      } else {
        await handleComplete(day7Memory);
      }
    } catch {
      setError("Could not save progress. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // ── Day 5 follow-up check-in ─────────────────────────────────────────────

  async function handleDay5Followup(status: "confirmed" | "not_done") {
    if (!userId) return;
    await api.rebuildDay5Followup(userId, status).catch(() => {});
    queryClient.invalidateQueries({ queryKey: ["rebuild", userId] });
    setPhase("complete");
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────────────────────────────────

  if (isLoading) {
    return (
      <div className="h-full flex items-center justify-center">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
      </div>
    );
  }

  // ── Subscription screen (after Day 7) ─────────────────────────────────────
  // [FLAGGED] This is the default placement (immediately after Day 7 closing message).
  // To move it, change where setView("subscription") is called in handleComplete.
  if (view === "subscription") {
    return (
      <div className="h-full overflow-y-auto bg-background">
        <div className="max-w-lg mx-auto px-5 py-12 flex flex-col items-center text-center gap-6">
          <div className="text-5xl">🌳</div>
          <div className="space-y-2">
            <h1 className="font-serif text-2xl font-bold text-foreground">You kept the promise.</h1>
            <p className="text-sm text-muted-foreground leading-relaxed max-w-xs mx-auto">
              Seven instances. Five Heartbeats. One plan that's actually yours. That's the Rebuild.
            </p>
          </div>
          <div className="bg-white rounded-2xl p-6 border border-border/40 shadow-sm w-full text-left space-y-3">
            <p className="font-semibold text-foreground">What comes next:</p>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Jai will keep walking with you — daily coaching, photo progress, memory that carries
              forward, weekly reviews. Everything you've built this week is the foundation.
            </p>
            <p className="text-sm text-muted-foreground">
              Subscribe to keep growing. Cancel anytime.
            </p>
          </div>
          <GraduateRateNote className="w-full" />
          {stripeConfig?.annualAvailable && (
            <BillingIntervalToggle value={billingInterval} onChange={setBillingInterval} className="w-full" />
          )}
          <Button
            className="w-full rounded-full h-12 text-base font-bold"
            style={{ background: "linear-gradient(180deg, #F5D060 0%, #E8B828 100%)", color: "#1a1a1a" }}
            onClick={async () => {
              try {
                const { url } = await api.createStripeCheckout(userId!, billingInterval);
                if (url) window.location.href = url;
              } catch {
                setLocation("/profile");
              }
            }}
          >
            Keep Growing — Subscribe
          </Button>
          <button
            className="text-sm text-muted-foreground hover:text-foreground"
            onClick={() => setLocation("/home")}
          >
            Maybe later
          </button>
        </div>
      </div>
    );
  }

  // ── Overview ───────────────────────────────────────────────────────────────
  if (view === "overview") {
    return (
      <div className="h-full overflow-y-auto bg-background">
        <div className="max-w-lg mx-auto px-5 py-8 pb-24 space-y-6">
          <div className="flex items-center gap-3">
            <button onClick={() => setLocation("/home")} className="p-2 rounded-xl hover:bg-muted/50">
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div>
              <p className="text-xs font-semibold text-primary uppercase tracking-wider">7-Day Rebuild</p>
              <h1 className="font-serif text-xl font-bold text-foreground">Your Journey</h1>
            </div>
          </div>

          {/* Overview video — shown before the program has been started, and to anyone who hasn't bought it */}
          {(!hasPaidRebuild || !instances.some((i) => i.status !== "locked")) && (
            <OverviewVideo />
          )}

          {purchaseJustConfirmed && (
            <div className="flex items-start gap-2 p-3 rounded-xl bg-emerald-50 border border-emerald-200" data-testid="rebuild-purchase-confirmed">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <div className="flex-1">
                <p className="text-xs font-medium text-emerald-800">You're in — payment confirmed.</p>
                <p className="text-xs text-emerald-700/80 mt-0.5">Day 1 is ready whenever you are.</p>
              </div>
              <button
                onClick={() => setPurchaseConfirmedDismissed(true)}
                className="text-emerald-700/50 hover:text-emerald-900 text-sm leading-none px-1"
                aria-label="Dismiss"
              >
                ×
              </button>
            </div>
          )}

          {purchaseNotYetConfirmed && (
            <div className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200" data-testid="rebuild-purchase-delayed">
              <AlertCircle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
              <p className="text-xs text-amber-700">
                We haven't received confirmation from Stripe yet. If you were charged, please don't buy again.
                Refresh in a minute, or email support@mustardseeddap.com and we'll sort it out.
              </p>
            </div>
          )}

          {!hasPaidRebuild && (
            <RebuildPurchaseCard
              userId={userId!}
              purchaseAvailable={!!stripeConfig?.rebuildPurchaseAvailable}
              confirming={confirmingPurchase}
            />
          )}

          {/* Your goal — a new version every time it changes, never overwritten */}
          {currentGoalVersion && (
            <div className="bg-white rounded-2xl p-4 border border-border/40 shadow-sm space-y-3" data-testid="card-rebuild-goal">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-primary uppercase tracking-wider">Your Goal</p>
                {!editingGoal && (
                  <button
                    className="text-xs text-muted-foreground hover:text-foreground underline"
                    onClick={() => { setGoalEditText(currentGoalVersion.statement); setEditingGoal(true); }}
                    data-testid="button-edit-goal"
                  >
                    Edit
                  </button>
                )}
              </div>
              {!editingGoal ? (
                <p className="text-sm text-foreground leading-relaxed">{currentGoalVersion.statement}</p>
              ) : (
                <div className="space-y-2">
                  <Textarea
                    value={goalEditText}
                    onChange={(e) => setGoalEditText(e.target.value)}
                    className="resize-none rounded-xl min-h-[80px]"
                  />
                  <div className="flex gap-2">
                    <Button size="sm" className="flex-1 rounded-xl" disabled={!goalEditText.trim() || goalSaving} onClick={handleSaveGoalEdit}>
                      {goalSaving ? <Loader2 className="w-4 h-4 animate-spin mr-1" /> : null}
                      Save
                    </Button>
                    <Button size="sm" variant="outline" className="flex-1 rounded-xl" onClick={() => setEditingGoal(false)} disabled={goalSaving}>
                      Cancel
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    This won't replace your earlier goal — it stays below, and this becomes a new entry.
                  </p>
                </div>
              )}
              {priorGoalVersions.length > 0 && (
                <div>
                  <button
                    className="text-xs text-muted-foreground hover:text-foreground underline"
                    onClick={() => setShowGoalHistory((v) => !v)}
                    data-testid="button-goal-history-toggle"
                  >
                    {showGoalHistory ? "Hide" : "See"} your goal history ({priorGoalVersions.length})
                  </button>
                  {showGoalHistory && (
                    <div className="mt-2 space-y-2">
                      {[...priorGoalVersions].reverse().map((v) => (
                        <div key={v.id} className="text-xs text-muted-foreground border-l-2 border-border/40 pl-2">
                          <span className="font-medium text-foreground/70">
                            {v.label === "initial" ? "Your original goal" : v.label === "refined" ? "Refined" : "Earlier goal"}:
                          </span>{" "}
                          {v.statement}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Day 5 follow-up prompt if pending */}
          {(() => {
            const inst5 = instances.find((i) => i.instanceNumber === 5);
            const followUpStatus = (inst5?.memoryData as any)?.followUpStatus;
            if (inst5?.status === "completed" && followUpStatus === "pending") {
              return (
                <div className="bg-amber-50 border border-amber-200 rounded-2xl p-5 space-y-3">
                  <div className="flex items-center gap-2">
                    <img src={JaeAvatar} className="w-8 h-8 rounded-full object-cover" alt="Jai" />
                    <p className="text-sm font-semibold text-amber-800">Jai checking in</p>
                  </div>
                  <p className="text-sm text-amber-900">
                    On Day 5, you committed to taking a specific action in 24 hours. Did you do it?
                  </p>
                  <div className="flex gap-3">
                    <Button size="sm" className="flex-1 rounded-xl" onClick={() => handleDay5Followup("confirmed")}>
                      Yes, I did it
                    </Button>
                    <Button size="sm" variant="outline" className="flex-1 rounded-xl" onClick={() => handleDay5Followup("not_done")}>
                      Not yet
                    </Button>
                  </div>
                </div>
              );
            }
            return null;
          })()}

          {/* Instance cards */}
          <div className="space-y-3">
            {REBUILD_INSTANCES.map((config) => {
              const inst = instances.find((i) => i.instanceNumber === config.instanceNumber);
              const status: string = hasPaidRebuild ? (inst?.status ?? "locked") : "locked";
              const isLocked = status === "locked";
              const isComplete = status === "completed";
              const isActive = status === "unlocked" || status === "in_progress";
              const waitingOnTimer = isLocked && rebuildData?.locked?.instanceNumber === config.instanceNumber && !!rebuildData?.unlocksAt;
              const statusLabel = waitingOnTimer ? formatUnlockWait(rebuildData!.unlocksAt!) : STATUS_LABEL[status];

              return (
                <motion.button
                  key={config.instanceNumber}
                  disabled={isLocked}
                  onClick={() => enterInstance(config.instanceNumber)}
                  whileTap={!isLocked ? { scale: 0.98 } : undefined}
                  className={`w-full text-left rounded-2xl p-5 border transition-all ${
                    isLocked
                      ? "bg-muted/30 border-border/30 opacity-60 cursor-not-allowed"
                      : isComplete
                      ? "bg-primary/5 border-primary/20"
                      : "bg-white border-border/40 shadow-sm hover:border-primary/40"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-3">
                      <div className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold ${
                        isComplete ? "bg-primary text-primary-foreground"
                          : isActive ? "bg-[#c8a84b] text-stone-900"
                          : "bg-muted text-muted-foreground"
                      }`}>
                        {isComplete ? <CheckCircle2 className="w-5 h-5" /> : config.instanceNumber}
                      </div>
                      <div>
                        <p className="text-sm font-semibold text-foreground leading-tight">{config.title}</p>
                        {config.heartbeat && (
                          <p className="text-xs text-muted-foreground mt-0.5">{config.heartbeat}</p>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={`text-xs font-medium ${
                        isComplete ? "text-primary" : isActive ? "text-[#8a6f1f]" : "text-muted-foreground"
                      }`}>
                        {statusLabel}
                      </span>
                      {isLocked && <Lock className="w-3.5 h-3.5 text-muted-foreground" />}
                      {!isLocked && <ChevronRight className="w-4 h-4 text-muted-foreground" />}
                    </div>
                  </div>
                </motion.button>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  // ── Instance view ──────────────────────────────────────────────────────────
  if (!currentConfig) return null;

  const isCourage = currentConfig.type === "courage";
  const isPractice = currentConfig.type === "practice";
  const isIntegration = currentConfig.type === "integration";

  // What yesterday afternoon's step was, if there was one — shown at the top
  // of this morning's questions, in past framing.
  const previousInstanceSessionState = instances.find(
    (i) => i.instanceNumber === (currentInstanceNum ?? 0) - 1
  )?.sessionState as RebuildSessionState | undefined;
  const carriedStep = carriedStepFromPreviousDay(previousInstanceSessionState);

  const day7PlanItems = isIntegration
    ? buildDay7Plan(DAY7_STAGES, day7Memory, priorMemory)
    : [];

  const allAnswered = currentConfig.questions.slice(0, 3).every(
    (q) => (responses[q] ?? "").trim().length > 1
  );

  return (
    <div className="h-full overflow-y-auto bg-background">
      <div className="max-w-lg mx-auto px-5 py-8 pb-24 space-y-6">

        {/* Header */}
        <div className="flex items-center gap-3">
          <button onClick={() => { setView("overview"); setCurrentInstanceNum(null); }} className="p-2 rounded-xl hover:bg-muted/50">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <p className="text-xs font-semibold text-primary uppercase tracking-wider">7-Day Rebuild</p>
            <h1 className="font-serif text-lg font-bold text-foreground leading-tight">{currentConfig.title}</h1>
          </div>
        </div>

        <AnimatePresence mode="wait">
          <motion.div
            key={phase + (isPractice ? `-ch${chapterIndex}` : "") + (isIntegration ? `-st${day7StageIndex}` : "")}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.22 }}
            className="space-y-5"
          >

            {/* ── Welcome back ── */}
            {phase === "welcome-back" && (
              <div className="space-y-5">
                <JaeBubble text={`Welcome back — good to see you. You're picking up right where you left off, with ${currentConfig.title}. Life happens, and that's exactly what this is built for. No catching up to do, no penalty for the gap. Let's keep going.`} />
                <Button
                  className="w-full rounded-xl h-12"
                  onClick={() => {
                    // A finished day reopens on its done screen (Day 7: the plan), not a re-run
                    // that would save over the answers already given. A day whose morning is
                    // done but afternoon isn't resumes at the afternoon check-in, not the video.
                    const inst = instances.find((i) => i.instanceNumber === currentInstanceNum);
                    const state = (inst?.sessionState as RebuildSessionState) ?? {};
                    setPhase(
                      inst?.status === "completed"
                        ? "complete"
                        : state.morningDone && !state.afternoonDone
                        ? "afternoon"
                        : "video"
                    );
                  }}
                >
                  Continue <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Video phase ── */}
            {phase === "video" && (
              <div className="space-y-5">
                <p className="text-sm text-muted-foreground">{currentConfig.subtitle}</p>
                <SyncedVideoPlayer
                  url={currentConfig.videoUrl}
                  audioSync={currentConfig.videoHasEmbeddedAudio ? undefined : REBUILD_AUDIO_SYNC[currentConfig.instanceNumber]}
                  hasEmbeddedAudio={currentConfig.videoHasEmbeddedAudio}
                  onReady={() => setPhase(isPractice ? "day6-character" : isIntegration ? "day7-stages" : "morning")}
                  comingSoonText="Video coming soon — slide deck is being recorded."
                  skipLabel="Skip to Jai conversation"
                />
                <Button
                  className="w-full rounded-xl h-12"
                  onClick={() => setPhase(isPractice ? "day6-character" : isIntegration ? "day7-stages" : "morning")}
                >
                  {isPractice ? "Choose Jordan's look →" : isIntegration ? "Start building your plan →" : "I'm ready — talk to Jai"}
                  <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Day 6: character choice ── */}
            {phase === "day6-character" && (
              <div className="space-y-5">
                <JaeBubble text="One thing's different this time: you get to choose. How would you like to picture Jordan for Season 2?" />
                <div className="grid grid-cols-3 gap-3">
                  {(["male", "female", "neutral"] as CharacterTrack[]).map((t) => (
                    <button
                      key={t}
                      onClick={() => setCharacterTrack(t)}
                      className={`rounded-xl py-3 text-sm font-medium border transition-all capitalize ${
                        characterTrack === t
                          ? "bg-primary text-primary-foreground border-primary"
                          : "bg-white border-border hover:border-primary/40"
                      }`}
                    >
                      {t === "neutral" ? "Neutral (they/them)" : t === "male" ? "He / Him" : "She / Her"}
                    </button>
                  ))}
                </div>
                <Button
                  className="w-full rounded-xl h-12"
                  onClick={() => {
                    setMemoryData((m) => ({ ...m, characterTrack }));
                    setPhase("day6-chapters");
                  }}
                >
                  Start Jordan's story <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Day 6: chapters ── */}
            {phase === "day6-chapters" && (() => {
              const chapter = JORDAN_CHAPTERS[chapterIndex];
              const prevReply = chapterJaeReplies[chapterIndex - 1];
              return (
                <div className="space-y-5">
                  <div className="bg-[#1a3a2a]/5 rounded-xl p-4 border border-[#1a3a2a]/10">
                    <p className="text-xs font-bold text-primary uppercase tracking-wider mb-2">
                      Chapter {chapter.number} of {JORDAN_CHAPTERS.length}
                    </p>
                    <p className="text-sm text-foreground leading-relaxed">
                      {jordanText(chapter.story, characterTrack)}
                    </p>
                  </div>

                  {prevReply && (
                    <JaeBubble text={prevReply.jae?.reflection ?? ""} />
                  )}

                  <div className="space-y-2">
                    <label className="text-sm font-medium text-foreground">{chapter.prompt}</label>
                    <Textarea
                      placeholder="Which Heartbeat do you see here?"
                      value={responses[`chapter-${chapterIndex}`] ?? ""}
                      onChange={(e) => setResponses((r) => ({ ...r, [`chapter-${chapterIndex}`]: e.target.value }))}
                      className="resize-none rounded-xl min-h-[80px]"
                    />
                  </div>

                  {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}

                  <Button
                    className="w-full rounded-xl h-12"
                    disabled={!(responses[`chapter-${chapterIndex}`] ?? "").trim() || saving}
                    onClick={handleChapterSubmit}
                  >
                    {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                    {chapterIndex < JORDAN_CHAPTERS.length - 1 ? "Next chapter" : "Bridge question"}
                    <ChevronRight className="w-4 h-4 ml-1" />
                  </Button>
                </div>
              );
            })()}

            {/* ── Morning session (instances 1–5) ── */}
            {phase === "morning" && (
              <div className="space-y-5">
                {!jaeReply ? (
                  <div className="space-y-5">
                    {carriedStep && (
                      <JaeBubble text={`Yesterday afternoon you planned: "${carriedStep}" — keep that in mind as you answer today's questions.`} />
                    )}
                    {currentConfig.questions.slice(0, 3).map((q, i) => (
                      <div key={i} className="space-y-2">
                        <label className="text-sm font-medium text-foreground leading-snug">{q}</label>
                        <Textarea
                          placeholder="Take your time..."
                          value={responses[q] ?? ""}
                          onChange={(e) => setResponses((r) => ({ ...r, [q]: e.target.value }))}
                          className="resize-none rounded-xl min-h-[85px]"
                        />
                      </div>
                    ))}
                    {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                    <Button
                      className="w-full rounded-xl h-12"
                      disabled={!allAnswered || saving}
                      onClick={handleMorningReflect}
                    >
                      {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                      {currentInstanceNum === 1 ? "Save & Continue" : "Save & Hear from Jai"}
                      <ChevronRight className="w-4 h-4 ml-1" />
                    </Button>
                  </div>
                ) : (
                  // Jai has responded — this morning's reflection, the Heartbeat, and one step.
                  <div className="space-y-5">
                    <JaeBubble text={jaeReply.reflection ?? ""} />
                    {/* Day 5 breadcrumb nudge */}
                    {isCourage && jaeReply.breadcrumb && (
                      <div className="bg-[#1a3a2a]/5 rounded-xl p-4 border border-[#1a3a2a]/10">
                        <p className="text-sm text-foreground/80 italic leading-relaxed">{jaeReply.breadcrumb}</p>
                      </div>
                    )}
                    {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                    {jaeReply.followUpQuestion ? (
                      <FollowUpBox
                        question={jaeReply.followUpQuestion}
                        value={followUpAnswer}
                        onChange={setFollowUpAnswer}
                        acknowledged={followUpAcknowledged}
                        onAcknowledge={() => setFollowUpAcknowledged(true)}
                        onContinue={handleMorningComplete}
                        saving={saving}
                        continueLabel="Continue"
                      />
                    ) : (
                      <Button className="w-full rounded-xl h-12" disabled={saving} onClick={handleMorningComplete}>
                        {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                        Continue <ChevronRight className="w-4 h-4 ml-1" />
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* ── Day 1 bridge: confirm/edit the draft Why Statement ── */}
            {phase === "day1-bridge" && (
              <div className="space-y-5">
                <JaeBubble text="Here's how I'd put your goal, your why, and who you're becoming into one statement — in your own words. Change anything that doesn't sound like you yet." />
                <div className="space-y-2">
                  <label className="text-sm font-medium text-foreground">Your Why Statement</label>
                  <Textarea
                    value={whyBridgeEdited}
                    onChange={(e) => setWhyBridgeEdited(e.target.value)}
                    className="resize-none rounded-xl min-h-[110px]"
                  />
                </div>
                {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                <Button
                  className="w-full rounded-xl h-12"
                  disabled={!whyBridgeEdited.trim() || saving}
                  onClick={handleConfirmWhyBridge}
                >
                  {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                  Confirm & Continue <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Morning complete: continue now, or come back this afternoon ── */}
            {phase === "morning-complete" && (
              <div className="space-y-5 text-center py-6">
                <CheckCircle2 className="w-14 h-14 text-primary mx-auto" />
                <div className="space-y-2">
                  <h2 className="font-serif text-xl font-bold text-foreground">This morning's session — done.</h2>
                  <p className="text-sm text-muted-foreground">
                    Come back this afternoon for a quick check-in on today's step.
                  </p>
                </div>
                <Button className="w-full rounded-xl h-12" onClick={() => setPhase("afternoon")}>
                  Continue to this afternoon's check-in <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
                <button
                  className="text-sm text-muted-foreground hover:text-foreground"
                  onClick={() => { setView("overview"); setCurrentInstanceNum(null); }}
                >
                  Back to overview — I'll come back this afternoon
                </button>
              </div>
            )}

            {/* ── Afternoon session (instances 1–5): step check-in, then close-out ── */}
            {phase === "afternoon" && (
              <div className="space-y-5">
                {!stepStatus ? (
                  <div className="space-y-4">
                    <JaeBubble
                      text={
                        sessionState.morningStep
                          ? `This morning you planned: "${sessionState.morningStep}" — did you do it?`
                          : "Did you do this morning's step?"
                      }
                    />
                    <div className="flex gap-2">
                      {([
                        { v: "yes", label: "Yes" },
                        { v: "partly", label: "Partly" },
                        { v: "not_yet", label: "Not yet" },
                      ] as const).map((o) => (
                        <Button
                          key={o.v}
                          variant="outline"
                          className="flex-1 rounded-xl h-12"
                          onClick={() => setStepStatus(o.v)}
                        >
                          {o.label}
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : !jaeReply ? (
                  <div className="space-y-4">
                    {(stepStatus === "partly" || stepStatus === "not_yet") && (
                      <div className="space-y-2">
                        <label className="text-sm font-medium text-foreground">What got in the way?</label>
                        <Textarea
                          placeholder="Be honest..."
                          value={whatGotInTheWay}
                          onChange={(e) => setWhatGotInTheWay(e.target.value)}
                          className="resize-none rounded-xl min-h-[85px]"
                        />
                      </div>
                    )}
                    {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                    <Button
                      className="w-full rounded-xl h-12"
                      disabled={saving || ((stepStatus === "partly" || stepStatus === "not_yet") && !whatGotInTheWay.trim())}
                      onClick={handleAfternoonReflect}
                    >
                      {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                      Continue <ChevronRight className="w-4 h-4 ml-1" />
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-5">
                    <JaeBubble text={jaeReply.reflection ?? ""} />
                    {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                    <Button className="w-full rounded-xl h-12" disabled={saving} onClick={handleAfternoonComplete}>
                      {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                      {`Day ${currentInstanceNum} Complete`}
                      <ChevronRight className="w-4 h-4 ml-1" />
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* ── Day 6 bridge question (after the 4 chapters) ── */}
            {phase === "day6-bridge" && (
              <div className="space-y-5">
                {!jaeReply ? (
                  <div className="space-y-4">
                    <JaeBubble text="You've followed Jordan through all four chapters. Now one question — this one's about you." />
                    <div className="space-y-2">
                      <label className="text-sm font-medium text-foreground">
                        {currentConfig.questions[4]}
                      </label>
                      <Textarea
                        placeholder="Be honest..."
                        value={responses[currentConfig.questions[4]] ?? ""}
                        onChange={(e) => setResponses((r) => ({ ...r, [currentConfig.questions[4]]: e.target.value }))}
                        className="resize-none rounded-xl min-h-[90px]"
                      />
                    </div>
                    {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                    <Button
                      className="w-full rounded-xl h-12"
                      disabled={!(responses[currentConfig.questions[4]] ?? "").trim() || saving}
                      onClick={handleDay6BridgeSubmit}
                    >
                      {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                      Save & Hear from Jai <ChevronRight className="w-4 h-4 ml-1" />
                    </Button>
                  </div>
                ) : (
                  // Jai has responded
                  <div className="space-y-5">
                    <JaeBubble text={jaeReply.reflection ?? ""} />
                    {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                    {jaeReply.followUpQuestion ? (
                      <FollowUpBox
                        question={jaeReply.followUpQuestion}
                        value={followUpAnswer}
                        onChange={setFollowUpAnswer}
                        acknowledged={followUpAcknowledged}
                        onAcknowledge={() => setFollowUpAcknowledged(true)}
                        onContinue={() => handleComplete({ day6FollowUpAnswer: followUpAnswer.trim() })}
                        saving={saving}
                        continueLabel="Day 6 Complete"
                      />
                    ) : (
                      <Button className="w-full rounded-xl h-12" disabled={saving} onClick={() => handleComplete()}>
                        {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                        Day 6 Complete <ChevronRight className="w-4 h-4 ml-1" />
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* ── Day 7: stages ── */}
            {phase === "day7-stages" && (() => {
              if (day7StageIndex >= DAY7_STAGES.length) {
                return (
                  <div className="space-y-5 py-6">
                    <CheckCircle2 className="w-14 h-14 text-primary mx-auto" />
                    <Day7Plan items={day7PlanItems} />
                    <Button className="w-full rounded-xl h-12" disabled={saving} onClick={() => handleComplete()}>
                      {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                      Finish the Rebuild <ChevronRight className="w-4 h-4 ml-1" />
                    </Button>
                  </div>
                );
              }

              const stage = DAY7_STAGES[day7StageIndex];
              const questionText = injectMemory(stage.question, { ...priorMemory, ...day7Memory });

              return (
                <div className="space-y-5">
                  {/* Stage progress */}
                  <div className="flex gap-1.5">
                    {DAY7_STAGES.map((s) => (
                      <div key={s.stageNumber} className={`h-1.5 flex-1 rounded-full ${
                        day7StagesCompleted[s.stageNumber] ? "bg-primary" : s.stageNumber === stage.stageNumber ? "bg-primary/40" : "bg-muted"
                      }`} />
                    ))}
                  </div>

                  <div>
                    <p className="text-xs font-bold text-primary uppercase tracking-wider">{stage.title}</p>
                    <p className="text-xs text-muted-foreground">{stage.heartbeat}</p>
                  </div>

                  {!jaeReply ? (
                    <>
                      <div className="space-y-2">
                        <label className="text-sm font-medium text-foreground leading-snug">{questionText}</label>
                        <Textarea
                          placeholder="Take your time..."
                          value={responses[`stage-${stage.stageNumber}`] ?? ""}
                          onChange={(e) => setResponses((r) => ({ ...r, [`stage-${stage.stageNumber}`]: e.target.value }))}
                          className="resize-none rounded-xl min-h-[100px]"
                        />
                      </div>
                      {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                      <Button
                        className="w-full rounded-xl h-12"
                        disabled={!(responses[`stage-${stage.stageNumber}`] ?? "").trim() || saving}
                        onClick={handleDay7StageSubmit}
                      >
                        {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                        Save & Hear from Jai <ChevronRight className="w-4 h-4 ml-1" />
                      </Button>
                    </>
                  ) : (
                    <div className="space-y-5">
                      <JaeBubble text={jaeReply.stageSynthesis ?? jaeReply.reflection ?? ""} />
                      {error && <p className="text-sm text-red-500 flex items-center gap-1"><AlertCircle className="w-4 h-4" />{error}</p>}
                      <Button
                        className="w-full rounded-xl h-12"
                        disabled={saving}
                        onClick={handleDay7StageAdvance}
                      >
                        {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                        {day7StageIndex < DAY7_STAGES.length - 1 ? "Next stage" : "Finish Rebuild"}
                        <ChevronRight className="w-4 h-4 ml-1" />
                      </Button>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* ── Day 7: the one-page plan, right after the last stage ── */}
            {phase === "day7-plan" && (
              <div className="space-y-5 py-6">
                <CheckCircle2 className="w-14 h-14 text-primary mx-auto" />
                <Day7Plan items={day7PlanItems} />
                <Button className="w-full rounded-xl h-12" onClick={() => setView("subscription")}>
                  Continue <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Day 7 revisited after finishing: show the plan again ── */}
            {phase === "complete" && isIntegration && (
              <div className="space-y-5 py-6">
                <Day7Plan items={day7PlanItems} />
                <Button className="w-full rounded-xl h-12" onClick={() => { setView("overview"); setCurrentInstanceNum(null); }}>
                  Back to overview <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

            {/* ── Instance complete ── */}
            {phase === "complete" && !isIntegration && (
              <div className="space-y-5 text-center py-6">
                <CheckCircle2 className="w-14 h-14 text-primary mx-auto" />
                <div className="space-y-2">
                  <h2 className="font-serif text-xl font-bold text-foreground">{currentConfig.title} — done.</h2>
                  <p className="text-sm text-muted-foreground">{currentConfig.subtitle}</p>
                </div>
                {currentInstanceNum! < REBUILD_INSTANCES.length && (
                  <p className="text-xs text-muted-foreground">
                    {rebuildData?.canSkipWait
                      ? `Day ${currentInstanceNum! + 1} is unlocked already (tester).`
                      : `Day ${currentInstanceNum! + 1} unlocks in 24 hours.`}
                  </p>
                )}
                <Button className="w-full rounded-xl h-12" onClick={() => { setView("overview"); setCurrentInstanceNum(null); }}>
                  Back to overview <ChevronRight className="w-4 h-4 ml-1" />
                </Button>
              </div>
            )}

          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
