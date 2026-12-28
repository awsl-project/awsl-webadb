import { Card } from "./ui/card";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  ArrowLeftRight,
  Battery,
  BatteryCharging,
  Bell,
  BellOff,
  Check,
  Copy,
  Delete,
  ExternalLink,
  Filter,
  Headphones,
  History,
  MessageSquare,
  MessageSquarePlus,
  Mic,
  MicOff,
  Pencil,
  Phone,
  PhoneCall,
  PhoneIncoming,
  PhoneMissed,
  PhoneOff,
  PhoneOutgoing,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Send,
  Settings,
  Smartphone,
  Trash2,
  Volume1,
  Volume2,
  X,
} from "lucide-react";
import { LOCAL_NODE_ID, normalizeNodeId } from "../../shared/nodes";
import {
  callPhaseLabel,
  extractVerificationCode,
  formatCallDuration,
  formatRelativeTime,
  isValidDialNumber,
  isValidSmsNumber,
  normalizePhoneNumber,
  type CallLogItem,
  type PhoneAudioDiagnostics,
  type PhoneCallState,
  type PhoneStatus,
  type SimCardInfo,
  type SmsMessageItem,
  type SmsReceiptItem,
  type SmsSendResult,
  type SwitchSimResult,
} from "../../shared/phone";
import { isMeshNodeId, nodeFetch } from "../lib/node-transport";
import { createPhoneAudioEngine, type PhoneAudioEngine } from "../lib/phone-audio";
import { playPhoneAlertSound } from "../lib/phone-sound";
import { formatError } from "../utils";
import { DevicePrompt } from "./DevicePrompt";

type PhoneTab = "dialer" | "sms" | "calls" | "status";
type BridgeState = "connecting" | "live" | "adb";
type AudioPhase = "idle" | "connecting" | "active";

interface SimAliasEntry {
  label?: string;
  number?: string;
}

interface CustomEsimPreset {
  id: string;
  label: string;
  iccid: string;
  slot: number;
}

interface SmsThreadItem {
  key: string;
  number: string;
  latest: SmsMessageItem;
  count: number;
}

interface ThreadReceiptTracker {
  requestId: string;
  parts: number;
  sent: Record<number, number>; // part -> resultCode (-1 = RESULT_OK)
  delivered: Record<number, number>; // part -> deliveryStatus (0 = OK, >=64 = failed)
}

function applyReceiptToTracker(
  tracker: ThreadReceiptTracker,
  receipt: SmsReceiptItem,
): ThreadReceiptTracker {
  const updated: ThreadReceiptTracker = {
    ...tracker,
    parts: Math.max(tracker.parts, receipt.parts || 1),
    sent: { ...tracker.sent },
    delivered: { ...tracker.delivered },
  };
  if (receipt.phase === "sent") {
    updated.sent[receipt.part] = receipt.resultCode;
  } else if (receipt.phase === "delivered") {
    updated.delivered[receipt.part] =
      typeof receipt.deliveryStatus === "number"
        ? receipt.deliveryStatus
        : receipt.resultCode === -1
          ? 0
          : 64;
  }
  return updated;
}

function summarizeThreadReceipt(tracker: ThreadReceiptTracker | undefined): {
  label: string;
  tone: "ok" | "danger" | "accent" | "muted";
} | null {
  if (!tracker) return null;
  const total = Math.max(1, tracker.parts);
  const sentCodes = Object.values(tracker.sent);
  const deliveredStatuses = Object.values(tracker.delivered);

  if (sentCodes.some((code) => code !== -1)) {
    return { label: "发送失败", tone: "danger" };
  }
  if (deliveredStatuses.some((status) => status >= 64)) {
    return { label: "送达失败", tone: "danger" };
  }
  const deliveredOk = deliveredStatuses.filter((status) => status === 0).length;
  if (deliveredOk >= total) {
    return { label: "已送达", tone: "ok" };
  }
  const sentOk = sentCodes.filter((code) => code === -1).length;
  if (sentOk >= total) {
    return {
      label: deliveredStatuses.length > 0 ? "等待送达" : "已发送",
      tone: "ok",
    };
  }
  if (sentOk > 0) {
    return { label: `发送中 (${sentOk}/${total})`, tone: "accent" };
  }
  return { label: "等待回执…", tone: "muted" };
}

interface PhoneAlert {
  id: string;
  kind: "call" | "sms";
  title: string;
  body: string;
  number?: string;
}

interface Props {
  nodeId?: string;
  transportId: string;
  serial: string;
  onConnect: () => void;
  onNotify?: (message: string, tone?: "info" | "success" | "error") => void;
}

const SIM_ALIAS_STORAGE = "webadb.phone-sim-aliases.v1";
const ESIM_PRESETS_STORAGE = "webadb.phone-esim-presets.v1";
const SOUND_STORAGE = "webadb.phone-sound.v1";

const DIAL_KEYS: ReadonlyArray<{ k: string; sub: string }> = [
  { k: "1", sub: "" },
  { k: "2", sub: "ABC" },
  { k: "3", sub: "DEF" },
  { k: "4", sub: "GHI" },
  { k: "5", sub: "JKL" },
  { k: "6", sub: "MNO" },
  { k: "7", sub: "PQRS" },
  { k: "8", sub: "TUV" },
  { k: "9", sub: "WXYZ" },
  { k: "*", sub: "" },
  { k: "0", sub: "+" },
  { k: "#", sub: "" },
];

const POLL_OPTIONS = [
  { label: "3 秒", ms: 3000 },
  { label: "5 秒", ms: 5000 },
  { label: "10 秒", ms: 10000 },
  { label: "手动", ms: 0 },
] as const;

function readSimAliases(deviceKey: string): Record<string, SimAliasEntry> {
  if (!deviceKey) return {};
  try {
    const all = JSON.parse(localStorage.getItem(SIM_ALIAS_STORAGE) ?? "{}") as Record<
      string,
      Record<string, SimAliasEntry>
    >;
    return all[deviceKey] ?? {};
  } catch {
    return {};
  }
}

function writeSimAliases(deviceKey: string, map: Record<string, SimAliasEntry>) {
  if (!deviceKey) return;
  try {
    const all = JSON.parse(localStorage.getItem(SIM_ALIAS_STORAGE) ?? "{}") as Record<
      string,
      Record<string, SimAliasEntry>
    >;
    all[deviceKey] = map;
    localStorage.setItem(SIM_ALIAS_STORAGE, JSON.stringify(all));
  } catch {}
}

function readEsimPresets(deviceKey: string): CustomEsimPreset[] {
  if (!deviceKey) return [];
  try {
    const all = JSON.parse(localStorage.getItem(ESIM_PRESETS_STORAGE) ?? "{}") as Record<
      string,
      CustomEsimPreset[]
    >;
    return Array.isArray(all[deviceKey]) ? all[deviceKey]! : [];
  } catch {
    return [];
  }
}

function writeEsimPresets(deviceKey: string, list: CustomEsimPreset[]) {
  if (!deviceKey) return;
  try {
    const all = JSON.parse(localStorage.getItem(ESIM_PRESETS_STORAGE) ?? "{}") as Record<
      string,
      CustomEsimPreset[]
    >;
    all[deviceKey] = list;
    localStorage.setItem(ESIM_PRESETS_STORAGE, JSON.stringify(all));
  } catch {}
}

function readSoundEnabled(): boolean {
  try {
    return localStorage.getItem(SOUND_STORAGE) !== "0";
  } catch {
    return true;
  }
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function formatTimer(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function SignalBars({ level }: { level: number | null }) {
  const filled = level ?? 0;
  return (
    <span className="pl-signal-bars" aria-hidden="true">
      {[1, 2, 3, 4].map((bar) => (
        <span
          key={bar}
          className={`pl-signal-bars__bar ${bar <= filled ? "pl-signal-bars__bar--on" : ""}`}
          style={{ height: `${bar * 2.5 + 1}px` }}
        />
      ))}
    </span>
  );
}

function serviceStateLabel(state: string): string {
  switch (state) {
    case "in_service":
      return "正常服务";
    case "out_of_service":
      return "无服务";
    case "emergency_only":
      return "仅紧急呼叫";
    case "power_off":
      return "已关闭";
    case "inactive":
      return "未激活";
    default:
      return "未知";
  }
}

export function PhoneLinkPanel({
  nodeId = LOCAL_NODE_ID,
  transportId,
  serial,
  onConnect,
  onNotify,
}: Props) {
  const deviceKey = serial || transportId;
  const [tab, setTab] = useState<PhoneTab>("dialer");
  const [pollMs, setPollMs] = useState<number>(5000);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(readSoundEnabled);
  const soundEnabledRef = useRef(soundEnabled);
  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
    try {
      localStorage.setItem(SOUND_STORAGE, soundEnabled ? "1" : "0");
    } catch {}
  }, [soundEnabled]);

  // Real-time PhoneBridge WebSocket & Audio state
  const [bridgeState, setBridgeState] = useState<BridgeState>("connecting");
  const [bridgeError, setBridgeError] = useState("");
  const resumeBridgeRef = useRef<(() => void) | null>(null);
  const [audioPhase, setAudioPhase] = useState<AudioPhase>("idle");
  const [audioMuted, setAudioMuted] = useState(false);
  const audioMutedRef = useRef(false);
  const [audioNotice, setAudioNotice] = useState("");
  const [audioDiag, setAudioDiag] = useState<PhoneAudioDiagnostics | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const audioEngineRef = useRef<PhoneAudioEngine | null>(null);
  const audioSendEnabledRef = useRef(false);
  const observedPreRingStateRef = useRef<"unknown" | "idle" | "offhook">("unknown");
  const pendingWaitingAudioRef = useRef<{
    engine: PhoneAudioEngine;
    ws: WebSocket;
    targetCallId: string;
    mode: "waiting" | "normal";
    answerSucceeded: boolean;
    confirmedForeground: boolean;
    invalidated: boolean;
  } | null>(null);
  const mountedRef = useRef(true);
  const opTokenRef = useRef(0);
  const busyOpIdRef = useRef(0);
  const statusEpochRef = useRef(0);
  const statusLoadIdRef = useRef(0);
  const transportEpochRef = useRef(0);
  const smsLoadIdRef = useRef(0);
  const callsLoadIdRef = useRef(0);
  const smsFetchSeqRef = useRef(0);
  const activeSmsSnapshotFetchesRef = useRef(0);
  const liveSmsSeqRef = useRef(0);
  const recentLiveSmsRef = useRef<Array<{ seq: number; item: SmsMessageItem }>>([]);

  useEffect(() => {
    audioMutedRef.current = audioMuted;
  }, [audioMuted]);

  useEffect(() => {
    mountedRef.current = true;
    opTokenRef.current += 1;
    busyOpIdRef.current += 1;
    statusEpochRef.current += 1;
    statusLoadIdRef.current += 1;
    transportEpochRef.current += 1;
    smsLoadIdRef.current += 1;
    callsLoadIdRef.current += 1;
    smsFetchSeqRef.current += 1;
    activeSmsSnapshotFetchesRef.current = 0;
    lastSmsIdRef.current = 0;
    lastCallStateRef.current = "idle";
    lastAlertCallInfoRef.current = null;
    smsLoadedRef.current = false;
    callsLoadedRef.current = false;
    replyDraftVersionsRef.current = {};
    composeDraftVersionRef.current += 1;
    composeOpenRef.current = false;
    receiptsByRequestIdRef.current.clear();
    liveSmsSeqRef.current = 0;
    recentLiveSmsRef.current = [];
    audioSendEnabledRef.current = false;
    observedPreRingStateRef.current = "unknown";
    pendingWaitingAudioRef.current = null;
    setCallAction(null);
    setStatus(null);
    setSelectedSubId(null);
    setComposeSubId(null);
    setReplySubId(null);
    replyThreadInitRef.current = null;
    setStatusLoading(false);
    setStatusError("");
    setCallSnapshotSource("stale");
    setAudioDiag(null);
    setAlert(null);
    setSmsList([]);
    setSmsNextId(0);
    setSmsLoading(false);
    setSmsError("");
    setSmsSimFilter(null);
    setActiveThread(null);
    setComposeOpen(false);
    setComposeSending(false);
    setComposeFeedback("");
    setComposeConfirmKey("");
    setReplyDrafts({});
    setReplySending(false);
    setReplyFeedback("");
    setReplyConfirmKey("");
    setReceiptsByThread({});
    setCalls([]);
    setCallsNextId(0);
    setCallsLoading(false);
    setCallsError("");
    setCallsSimFilter(null);
    return () => {
      mountedRef.current = false;
      opTokenRef.current += 1;
      busyOpIdRef.current += 1;
      statusEpochRef.current += 1;
      statusLoadIdRef.current += 1;
      transportEpochRef.current += 1;
      smsLoadIdRef.current += 1;
      callsLoadIdRef.current += 1;
    };
  }, [transportId, nodeId]);

  // Status & SIM state
  const [status, setStatus] = useState<PhoneStatus | null>(null);
  const [callSnapshotSource, setCallSnapshotSource] = useState<"live" | "adb" | "stale">("stale");
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState("");
  const [simAliases, setSimAliases] = useState<Record<string, SimAliasEntry>>(() =>
    readSimAliases(deviceKey),
  );
  const [editingSimId, setEditingSimId] = useState<number | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editNumber, setEditNumber] = useState("");

  // eSIM remote switching state
  const [esimPresets, setEsimPresets] = useState<CustomEsimPreset[]>(() =>
    readEsimPresets(deviceKey),
  );
  const [addingEsim, setAddingEsim] = useState(false);
  const [newEsimLabel, setNewEsimLabel] = useState("");
  const [newEsimIccid, setNewEsimIccid] = useState("");
  const [newEsimSlot, setNewEsimSlot] = useState<number>(1);
  const [switchConfirmKey, setSwitchConfirmKey] = useState("");
  const [inactiveSimSlots, setInactiveSimSlots] = useState<Record<number, number>>({});
  const [switchingIccid, setSwitchingIccid] = useState("");
  const [switchElapsed, setSwitchElapsed] = useState(0);
  const [switchMessage, setSwitchMessage] = useState("");

  // Dialer state
  const [dialNumber, setDialNumber] = useState("");
  const [selectedSubId, setSelectedSubId] = useState<number | null>(null);
  const [dialConfirm, setDialConfirm] = useState(false);
  const [callAction, setCallAction] = useState<"dial" | "answer" | "hangup" | null>(null);
  const dialBusy = callAction !== null;
  const [dialFeedback, setDialFeedback] = useState("");
  const [callElapsedSec, setCallElapsedSec] = useState(0);
  const callActiveSinceRef = useRef<number | null>(null);

  // SMS state
  const [smsList, setSmsList] = useState<SmsMessageItem[]>([]);
  const [smsNextId, setSmsNextId] = useState(0);
  const [smsLoading, setSmsLoading] = useState(false);
  const [smsError, setSmsError] = useState("");
  const [smsSearchOpen, setSmsSearchOpen] = useState(false);
  const [smsQuery, setSmsQuery] = useState("");
  const [smsSimFilter, setSmsSimFilter] = useState<number | null>(null);
  const [activeThread, setActiveThread] = useState<string | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeNumber, setComposeNumber] = useState("");
  const [composeBody, setComposeBody] = useState("");
  const [composeSubId, setComposeSubId] = useState<number | null>(null);
  const [composeConfirmKey, setComposeConfirmKey] = useState("");
  const [composeSending, setComposeSending] = useState(false);
  const [composeFeedback, setComposeFeedback] = useState("");
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [replySubId, setReplySubId] = useState<number | null>(null);
  const [replyConfirmKey, setReplyConfirmKey] = useState("");
  const [replySending, setReplySending] = useState(false);
  const [replyFeedback, setReplyFeedback] = useState("");

  const replyDraftVersionsRef = useRef<Record<string, number>>({});
  const composeDraftVersionRef = useRef(0);
  const composeOpenRef = useRef(false);
  composeOpenRef.current = composeOpen;
  const tabRef = useRef(tab);
  tabRef.current = tab;

  const replyBody = activeThread ? (replyDrafts[activeThread] ?? "") : "";
  const setReplyBodyForActive = (value: string) => {
    if (!activeThread) return;
    replyDraftVersionsRef.current[activeThread] =
      (replyDraftVersionsRef.current[activeThread] ?? 0) + 1;
    setReplyDrafts((prev) => ({ ...prev, [activeThread]: value }));
  };
  const openCompose = (initialNumber?: string) => {
    composeDraftVersionRef.current += 1;
    composeOpenRef.current = true;
    if (initialNumber !== undefined) setComposeNumber(initialNumber);
    setComposeFeedback("");
    setComposeConfirmKey("");
    setComposeOpen(true);
  };
  const closeCompose = () => {
    composeDraftVersionRef.current += 1;
    composeOpenRef.current = false;
    setComposeOpen(false);
    setComposeFeedback("");
    setComposeConfirmKey("");
  };
  const updateComposeNumber = (value: string) => {
    composeDraftVersionRef.current += 1;
    setComposeNumber(value);
    setComposeConfirmKey("");
  };
  const updateComposeBody = (value: string) => {
    composeDraftVersionRef.current += 1;
    setComposeBody(value);
    setComposeConfirmKey("");
  };
  const currentReplySig = `${activeThread ?? ""}|${replySubId ?? ""}|${replyBody}`;
  const replyConfirm = Boolean(replyConfirmKey && replyConfirmKey === currentReplySig);
  const currentComposeSig = `${normalizePhoneNumber(composeNumber)}|${composeSubId ?? ""}|${composeBody}`;
  const composeConfirm = Boolean(composeConfirmKey && composeConfirmKey === currentComposeSig);
  const [receiptsByThread, setReceiptsByThread] = useState<
    Record<string, ThreadReceiptTracker>
  >({});
  const receiptsByRequestIdRef = useRef<Map<string, SmsReceiptItem[]>>(new Map());
  const smsLoadedRef = useRef(false);
  const callsLoadedRef = useRef(false);
  const replyThreadInitRef = useRef<string | null>(null);
  const latestCallRef = useRef<PhoneCallState | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const threadEndRef = useRef<HTMLDivElement | null>(null);

  // Calls state
  const [calls, setCalls] = useState<CallLogItem[]>([]);
  const [callsNextId, setCallsNextId] = useState(0);
  const [callsLoading, setCallsLoading] = useState(false);
  const [callsError, setCallsError] = useState("");
  const [callsFilterOpen, setCallsFilterOpen] = useState(false);
  const [callsSimFilter, setCallsSimFilter] = useState<number | null>(null);

  // Live alerts
  const [alert, setAlert] = useState<PhoneAlert | null>(null);
  const lastSmsIdRef = useRef<number>(0);
  const lastCallStateRef = useRef<string>("idle");
  const lastAlertCallInfoRef = useRef<{
    key: string;
    number: string;
    simSlot: number | null;
    alertId: string;
  } | null>(null);
  const adbAlertSeqRef = useRef(0);
  const lastCallSigRef = useRef<string>("");
  const confirmTimersRef = useRef<Record<string, number>>({});

  useEffect(() => {
    latestCallRef.current = status?.call ?? null;
    const c = status?.call;
    // Use stable callId when present so same-call `at` timestamp updates never cancel mic auth
    const sig = c
      ? c.callId
        ? `${c.state}|${c.callId}`
        : `${c.state}|${c.number}|${c.at}`
      : "";
    if (lastCallSigRef.current && sig !== lastCallSigRef.current) {
      // Invalidate any pending dial/answer waiting for mic permission when call state/instance changes
      opTokenRef.current += 1;
    }
    lastCallSigRef.current = sig;
  }, [status?.call]);

  useEffect(() => {
    setSimAliases(readSimAliases(deviceKey));
    setEsimPresets(readEsimPresets(deviceKey));
    setInactiveSimSlots({});
    setSwitchConfirmKey("");
  }, [deviceKey]);

  useEffect(() => {
    if (!switchingIccid) {
      setSwitchElapsed(0);
      return;
    }
    const started = Date.now();
    const id = window.setInterval(() => {
      setSwitchElapsed(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [switchingIccid]);

  const apiRequest = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const response = await nodeFetch(nodeId, path, init);
      const data = (await response.json().catch(() => ({}))) as T & {
        message?: string;
      };
      if (!response.ok) {
        throw new Error(data.message || `请求失败 (${response.status})`);
      }
      return data;
    },
    [nodeId],
  );

  // Stop browser audio cleanly
  const stopCallAudio = useCallback(() => {
    pendingWaitingAudioRef.current = null;
    audioSendEnabledRef.current = false;
    audioEngineRef.current?.stop();
    audioEngineRef.current = null;
    setAudioPhase("idle");
    setAudioMuted(false);
    setAudioNotice("");
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ t: "media_stop" }));
    }
  }, []);

  const cancelPreparedAudio = useCallback((engine: PhoneAudioEngine | null) => {
    if (!engine) return;
    if (pendingWaitingAudioRef.current?.engine === engine) {
      pendingWaitingAudioRef.current = null;
    }
    engine.stop();
    if (audioEngineRef.current === engine) {
      audioEngineRef.current = null;
      audioSendEnabledRef.current = false;
      setAudioPhase("idle");
    }
  }, []);

  const commitAudioEngine = useCallback((engine: PhoneAudioEngine, ws: WebSocket) => {
    if (
      !mountedRef.current ||
      audioEngineRef.current !== engine ||
      !engine.isRunning() ||
      wsRef.current !== ws ||
      ws.readyState !== WebSocket.OPEN
    ) {
      engine.stop();
      if (audioEngineRef.current === engine) {
        audioEngineRef.current = null;
        audioSendEnabledRef.current = false;
        setAudioPhase("idle");
      }
      return false;
    }
    audioSendEnabledRef.current = true;
    ws.send(JSON.stringify({ t: "media_start" }));
    return true;
  }, []);

  // Start bidirectional browser call audio over /ws/phone
  const startCallAudio = useCallback(
    async (options?: { deferMediaStart?: boolean }) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        throw new Error("实时桥接未连接，无法建立浏览器双向语音");
      }
      // Always stop any previous engine before creating a new one so no MediaStream/AudioContext leaks
      pendingWaitingAudioRef.current = null;
      audioSendEnabledRef.current = false;
      audioEngineRef.current?.stop();
      audioEngineRef.current = null;
      setAudioPhase("connecting");
      setAudioNotice("");
      const engine = createPhoneAudioEngine((pcm) => {
        if (audioSendEnabledRef.current && ws.readyState === WebSocket.OPEN) {
          ws.send(pcm);
        }
      });
      // Apply current UI mute state before start() so the first captured frame matches UI
      engine.setMuted(audioMutedRef.current);
      audioEngineRef.current = engine;
      try {
        await engine.start();
        if (
          !mountedRef.current ||
          audioEngineRef.current !== engine ||
          !engine.isRunning() ||
          wsRef.current !== ws ||
          ws.readyState !== WebSocket.OPEN
        ) {
          engine.stop();
          if (audioEngineRef.current === engine) {
            audioEngineRef.current = null;
            audioSendEnabledRef.current = false;
            setAudioPhase("idle");
          }
          return null;
        }
        if (options?.deferMediaStart) {
          return { engine, ws };
        }
        return commitAudioEngine(engine, ws) ? { engine, ws } : null;
      } catch (error) {
        engine.stop();
        if (audioEngineRef.current === engine) {
          audioEngineRef.current = null;
          audioSendEnabledRef.current = false;
          setAudioPhase("idle");
        }
        const msg = formatError(error);
        setAudioNotice(msg);
        throw new Error(msg);
      }
    },
    [commitAudioEngine],
  );

  const toggleAudioMute = useCallback(() => {
    setAudioMuted((prev) => {
      const next = !prev;
      audioEngineRef.current?.setMuted(next);
      return next;
    });
  }, []);

  const recaptureMic = useCallback(async () => {
    try {
      await audioEngineRef.current?.recapture();
      setAudioNotice("已重新采集麦克风");
      window.setTimeout(() => setAudioNotice(""), 2000);
    } catch (error) {
      setAudioNotice(formatError(error));
    }
  }, []);

  const sims = useMemo(() => status?.sims ?? [], [status?.sims]);
  const activeSims = useMemo(
    () => status?.simsUnavailable ? [] : sims.filter((s) => s.active && s.id > 0),
    [sims, status?.simsUnavailable],
  );
  const dialSim = activeSims.find((s) => s.id === selectedSubId);
  const canCompose = activeSims.some((s) => s.id === composeSubId);
  const canReply = activeSims.some((s) => s.id === replySubId);

  const simDisplayLabel = useCallback(
    (sim: SimCardInfo) => {
      const alias = simAliases[String(sim.id)];
      if (alias?.label?.trim()) return alias.label.trim();
      return sim.displayName || sim.carrierName || `SIM ${sim.slot >= 0 ? sim.slot + 1 : sim.id}`;
    },
    [simAliases],
  );

  const simDisplayNumber = useCallback(
    (sim: SimCardInfo) => {
      const alias = simAliases[String(sim.id)];
      return alias?.number?.trim() || sim.number || "";
    },
    [simAliases],
  );

  const formatSubTag = useCallback(
    (subId: number | null | undefined) => {
      if (!subId || subId <= 0) return "";
      const matched = sims.find((s) => s.id === subId);
      if (matched) return simDisplayLabel(matched);
      return `SIM #${subId}`;
    },
    [sims, simDisplayLabel],
  );

  const onlySimId = activeSims.length === 1 ? activeSims[0]!.id : null;
  const voiceDefault = activeSims.find((s) => s.id === status?.defaultVoiceSubId)?.id ?? onlySimId;
  const smsDefault = activeSims.find((s) => s.id === status?.defaultSmsSubId)?.id ?? onlySimId;

  useEffect(() => {
    if (selectedSubId === null) setSelectedSubId(voiceDefault);
    if (composeSubId === null) setComposeSubId(smsDefault);
  }, [selectedSubId, composeSubId, voiceDefault, smsDefault]);

  const syncIncomingCallAlert = useCallback(
    (nextCall: PhoneCallState, isLive: boolean) => {
      const prevState = lastCallStateRef.current;
      // Track the last actually-observed non-ringing state ("unknown" if panel opened while already ringing)
      if (nextCall.state === "idle") {
        observedPreRingStateRef.current = "idle";
      } else if (nextCall.state === "offhook") {
        observedPreRingStateRef.current = "offhook";
      }

      // Resolve any deferred answer audio capture once target call is confirmed foreground (or invalidated)
      const pendingAudio = pendingWaitingAudioRef.current;
      if (pendingAudio) {
        if (nextCall.state === "ringing") {
          if (
            pendingAudio.targetCallId &&
            nextCall.callId &&
            nextCall.callId !== pendingAudio.targetCallId
          ) {
            pendingAudio.invalidated = true;
            cancelPreparedAudio(pendingAudio.engine);
          } else if (nextCall.phase === "waiting" || nextCall.foreground === "active") {
            // Late precise callback revealed an active foreground call A -> require holding confirmation
            pendingAudio.mode = "waiting";
          } else if (
            nextCall.precise &&
            nextCall.ringing === "incoming" &&
            nextCall.foreground === "idle"
          ) {
            // Precise callback confirmed THIS ringing call is a normal incoming call (not idle from another SIM)
            pendingAudio.mode = "normal";
          }
        } else if (nextCall.state === "offhook") {
          if (pendingAudio.mode === "normal") {
            if (pendingAudio.answerSucceeded) {
              pendingWaitingAudioRef.current = null;
              commitAudioEngine(pendingAudio.engine, pendingAudio.ws);
            } else {
              pendingAudio.confirmedForeground = true;
            }
          } else if (
            nextCall.precise &&
            nextCall.foreground === "active" &&
            nextCall.background === "holding"
          ) {
            if (pendingAudio.answerSucceeded) {
              pendingWaitingAudioRef.current = null;
              commitAudioEngine(pendingAudio.engine, pendingAudio.ws);
            } else {
              pendingAudio.confirmedForeground = true;
            }
          } else if (
            !nextCall.precise ||
            (nextCall.ringing !== "waiting" && nextCall.ringing !== "incoming")
          ) {
            // Waiting/unconfirmed call ended or could not be distinguished from existing call A
            pendingAudio.invalidated = true;
            cancelPreparedAudio(pendingAudio.engine);
          }
        } else {
          pendingAudio.invalidated = true;
          cancelPreparedAudio(pendingAudio.engine);
        }
      }

      lastCallStateRef.current = nextCall.state;

    if (nextCall.state !== "ringing" || (isLive && !nextCall.callId)) {
      lastAlertCallInfoRef.current = null;
      setAlert((prev) => (prev?.kind === "call" ? null : prev));
      return;
    }

    const prevInfo = lastAlertCallInfoRef.current;
    const body = nextCall.number || "未知来电";

    if (nextCall.callId) {
      const callKey = `id:${nextCall.callId}`;
      const alertId = `call-${callKey}`;
      const isNewRinging =
        prevState !== "ringing" || !prevInfo || prevInfo.key !== callKey;

      if (isNewRinging) {
        lastAlertCallInfoRef.current = {
          key: callKey,
          number: nextCall.number,
          simSlot: nextCall.simSlot,
          alertId,
        };
        if (soundEnabledRef.current) playPhoneAlertSound("incoming_call");
        setAlert({
          id: alertId,
          kind: "call",
          title: "收到来电",
          body,
          number: nextCall.number,
        });
        return;
      }

      lastAlertCallInfoRef.current = {
        ...prevInfo,
        number: nextCall.number || prevInfo.number,
        simSlot: nextCall.simSlot ?? prevInfo.simSlot,
      };
      setAlert((prev) =>
        prev && prev.kind === "call" && prev.id === alertId
          ? { ...prev, body, number: nextCall.number }
          : prev,
      );
      return;
    }

    // ADB polling mode (no callId): track continuous ringing state instead of polling timestamp `at`
    const numberChanged = Boolean(
      prevInfo && prevInfo.number && nextCall.number && prevInfo.number !== nextCall.number,
    );
    const slotChanged = Boolean(
      prevInfo &&
        prevInfo.simSlot !== null &&
        nextCall.simSlot !== null &&
        prevInfo.simSlot !== nextCall.simSlot,
    );
    const isNewRinging =
      prevState !== "ringing" ||
      !prevInfo ||
      prevInfo.key !== "adb" ||
      numberChanged ||
      slotChanged;

    if (isNewRinging) {
      const alertId = `call-adb-${++adbAlertSeqRef.current}`;
      lastAlertCallInfoRef.current = {
        key: "adb",
        number: nextCall.number,
        simSlot: nextCall.simSlot,
        alertId,
      };
      if (soundEnabledRef.current) playPhoneAlertSound("incoming_call");
      setAlert({
        id: alertId,
        kind: "call",
        title: "收到来电",
        body,
        number: nextCall.number,
      });
      return;
    }

    // Continuous same ADB ringing call: update only if banner is still visible, never re-open or replay sound
    lastAlertCallInfoRef.current = {
      ...prevInfo,
      number: nextCall.number || prevInfo.number,
      simSlot: nextCall.simSlot ?? prevInfo.simSlot,
    };
    const activeAlertId = prevInfo.alertId;
    setAlert((prev) =>
      prev && prev.kind === "call" && prev.id === activeAlertId
        ? { ...prev, body, number: nextCall.number }
        : prev,
    );
  }, [cancelPreparedAudio, commitAudioEngine]);

  const loadStatus = useCallback(
    async (silent = false) => {
      if (!transportId) return;
      const reqEpoch = ++statusEpochRef.current;
      const loadId = !silent ? ++statusLoadIdRef.current : 0;
      if (!silent) setStatusLoading(true);
      try {
        const params = new URLSearchParams({ transportId });
        const next = await apiRequest<PhoneStatus>(
          `/api/device/phone/status?${params.toString()}`,
        );
        if (!mountedRef.current || statusEpochRef.current !== reqEpoch) return;
        setStatusError("");
        setStatus(next);
        setCallSnapshotSource(next.bridgeMode === "live" ? "live" : "adb");
        syncIncomingCallAlert(next.call, next.bridgeMode === "live");
      } catch (error) {
        if (mountedRef.current && statusEpochRef.current === reqEpoch) {
          setStatusError(formatError(error));
          setStatus((prev) => prev && { ...prev, simsUnavailable: true });
          // Invalidate stale ADB snapshot on status query failure so user cannot answer an outdated ring
          setCallSnapshotSource((prev) => (prev === "adb" ? "stale" : prev));
        }
      } finally {
        if (!silent && mountedRef.current && statusLoadIdRef.current === loadId) {
          setStatusLoading(false);
        }
      }
    },
    [transportId, apiRequest, syncIncomingCallAlert],
  );

  const loadSms = useCallback(
    async ({ beforeId = 0, silent = false, mergeOnly = false } = {}) => {
      if (!transportId) return;
      const reqTransportEpoch = transportEpochRef.current;
      const isSnapshotFetch = beforeId === 0 && !mergeOnly;
      const reqSmsFetchSeq = isSnapshotFetch ? ++smsFetchSeqRef.current : 0;
      const reqLiveSmsSeq = liveSmsSeqRef.current;
      const loadId = !silent ? ++smsLoadIdRef.current : 0;
      if (isSnapshotFetch) activeSmsSnapshotFetchesRef.current += 1;
      if (!silent) setSmsLoading(true);
      setSmsError("");
      try {
        const params = new URLSearchParams({ transportId, limit: "80" });
        if (beforeId > 0) params.set("beforeId", String(beforeId));
        const res = await apiRequest<{ messages: SmsMessageItem[]; nextId: number }>(
          `/api/device/phone/sms?${params.toString()}`,
        );
        if (!mountedRef.current || transportEpochRef.current !== reqTransportEpoch) return;
        if (reqSmsFetchSeq > 0 && smsFetchSeqRef.current !== reqSmsFetchSeq) return;
        const arrivedDuringFetch = isSnapshotFetch
          ? recentLiveSmsRef.current
              .filter((entry) => entry.seq > reqLiveSmsSeq)
              .map((entry) => entry.item)
          : [];
        setSmsList((prev) => {
          const merged =
            beforeId > 0 || mergeOnly
              ? [...prev, ...res.messages]
              : [...arrivedDuringFetch, ...res.messages];
          return [...new Map(merged.map((m) => [m.id, m])).values()].sort(
            (a, b) => b.date - a.date || b.id - a.id,
          );
        });
        if (!mergeOnly || beforeId > 0 || !smsLoadedRef.current) {
          setSmsNextId(res.nextId || 0);
        }
        smsLoadedRef.current = true;
        const newest = res.messages[0];
        if (newest && beforeId === 0) {
          if (lastSmsIdRef.current > 0 && newest.id > lastSmsIdRef.current && newest.type === 1) {
            if (soundEnabledRef.current) playPhoneAlertSound("sms");
            setAlert({
              id: `sms-${newest.id}`,
              kind: "sms",
              title: `新短信 · ${newest.number || "未知号码"}`,
              body: newest.body,
              number: newest.number,
            });
          }
          lastSmsIdRef.current = Math.max(lastSmsIdRef.current, newest.id);
        }
      } catch (error) {
        if (mountedRef.current && transportEpochRef.current === reqTransportEpoch) {
          setSmsError(formatError(error));
        }
      } finally {
        if (isSnapshotFetch && transportEpochRef.current === reqTransportEpoch) {
          activeSmsSnapshotFetchesRef.current = Math.max(
            0,
            activeSmsSnapshotFetchesRef.current - 1,
          );
          if (
            activeSmsSnapshotFetchesRef.current === 0 &&
            recentLiveSmsRef.current.length > 50
          ) {
            recentLiveSmsRef.current.splice(0, recentLiveSmsRef.current.length - 50);
          }
        }
        if (!silent && mountedRef.current && smsLoadIdRef.current === loadId) {
          setSmsLoading(false);
        }
      }
    },
    [transportId, apiRequest],
  );

  const loadCalls = useCallback(
    async ({ beforeId = 0, silent = false, mergeOnly = false } = {}) => {
      if (!transportId) return;
      const reqTransportEpoch = transportEpochRef.current;
      const loadId = !silent ? ++callsLoadIdRef.current : 0;
      if (!silent) setCallsLoading(true);
      setCallsError("");
      try {
        const params = new URLSearchParams({ transportId, limit: "50" });
        if (beforeId > 0) params.set("beforeId", String(beforeId));
        const res = await apiRequest<{ calls: CallLogItem[]; nextId: number }>(
          `/api/device/phone/calls?${params.toString()}`,
        );
        if (!mountedRef.current || transportEpochRef.current !== reqTransportEpoch) return;
        setCalls((prev) => {
          const merged =
            beforeId > 0 || mergeOnly ? [...prev, ...res.calls] : res.calls;
          return [...new Map(merged.map((c) => [c.id, c])).values()].sort(
            (a, b) => b.date - a.date || b.id - a.id,
          );
        });
        if (!mergeOnly || beforeId > 0 || !callsLoadedRef.current) {
          setCallsNextId(res.nextId || 0);
        }
        callsLoadedRef.current = true;
      } catch (error) {
        if (mountedRef.current && transportEpochRef.current === reqTransportEpoch) {
          setCallsError(formatError(error));
        }
      } finally {
        if (!silent && mountedRef.current && callsLoadIdRef.current === loadId) {
          setCallsLoading(false);
        }
      }
    },
    [transportId, apiRequest],
  );

  // Connect real-time /ws/phone WebSocket (supports both local and remote HTTP nodes)
  useEffect(() => {
    if (!transportId) return;
    const targetNodeId = normalizeNodeId(nodeId);
    if (isMeshNodeId(targetNodeId)) {
      setBridgeState("adb");
      setBridgeError("");
      return;
    }

    let timer = 0;
    let retryDelay = 1000;
    let liveSince: number | null = null;
    let probing = false;
    let needsCatchUp = document.hidden;
    setBridgeError("");

    const wsPath =
      targetNodeId === LOCAL_NODE_ID
        ? "/ws/phone"
        : `/ws/nodes/${encodeURIComponent(targetNodeId)}/phone`;
    const url = new URL(wsPath, location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("transportId", transportId);

    const detach = () => {
      window.clearTimeout(timer);
      liveSince = null;
      probing = false;
      const ws = wsRef.current;
      wsRef.current = null;
      if (!ws) return;
      ws.onmessage = ws.onclose = ws.onerror = null;
      ws.close();
    };

    const disconnect = () => {
      if (liveSince !== null && Date.now() - liveSince >= 20_000) retryDelay = 1000;
      detach();
      needsCatchUp = true;
      statusEpochRef.current += 1;
      observedPreRingStateRef.current = "unknown";
      setBridgeState("adb");
      setCallSnapshotSource("stale");
      stopCallAudio();
      if (document.hidden || !navigator.onLine) return;
      timer = window.setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30_000);
    };

    const probe = () => {
      if (liveSince === null || probing || document.hidden) return;
      const ws = wsRef.current;
      if (ws?.readyState !== WebSocket.OPEN) return disconnect();
      probing = true;
      window.clearTimeout(timer);
      timer = window.setTimeout(disconnect, 5000);
      ws.send(JSON.stringify({ t: "ping" }));
    };

    const scheduleProbe = () => {
      probing = false;
      window.clearTimeout(timer);
      timer = window.setTimeout(probe, 20_000);
    };

    const onMessage = (event: MessageEvent) => {
      if (event.data instanceof ArrayBuffer) {
        audioEngineRef.current?.playDownlink(event.data);
        return;
      }
      if (typeof event.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.t === "pong") {
        if (probing) scheduleProbe();
        return;
      }

      if (msg.t === "bridge") {
        if (!msg.connected) {
          if (typeof msg.error === "string") setBridgeError(msg.error);
          disconnect();
          return;
        }
        statusEpochRef.current += 1;
        observedPreRingStateRef.current = "unknown";
        liveSince = Date.now();
        scheduleProbe();
        setBridgeState("live");
        setBridgeError("");
        if (needsCatchUp) {
          needsCatchUp = false;
          void loadSms({ silent: true, mergeOnly: true });
          void loadCalls({ silent: true, mergeOnly: true });
        }
        return;
      }

      if (msg.t === "status" && msg.data) {
        statusEpochRef.current += 1;
        const next = msg.data as PhoneStatus;
        setStatusError("");
        setStatus(next);
        setCallSnapshotSource("live");
        syncIncomingCallAlert(next.call, true);
        return;
      }

      if (msg.t === "event") {
        const ev = String(msg.event ?? "");
        const data = (msg.data as Record<string, unknown>) ?? {};

        if (ev === "call") {
          statusEpochRef.current += 1;
          const nextCall = data as unknown as PhoneCallState;
          const prevCallState = lastCallStateRef.current;
          setStatus((prev) => (prev ? { ...prev, call: nextCall, updatedAt: Date.now() } : prev));
          setCallSnapshotSource("live");
          syncIncomingCallAlert(nextCall, true);
          if (nextCall.state === "idle" && prevCallState !== "idle") {
            stopCallAudio();
            void loadCalls({ silent: true, mergeOnly: true });
          }
          return;
        }

        if (ev === "sms") {
          const item = data as unknown as SmsMessageItem;
          if (item && typeof item.id === "number") {
            const seq = ++liveSmsSeqRef.current;
            recentLiveSmsRef.current.push({ seq, item });
            if (
              activeSmsSnapshotFetchesRef.current === 0 &&
              recentLiveSmsRef.current.length > 50
            ) {
              recentLiveSmsRef.current.splice(0, recentLiveSmsRef.current.length - 50);
            }
            setSmsList((prev) =>
              [item, ...prev.filter((m) => m.id !== item.id)].sort(
                (a, b) => b.date - a.date || b.id - a.id,
              ),
            );
            if (item.id > lastSmsIdRef.current && item.type === 1) {
              if (soundEnabledRef.current) playPhoneAlertSound("sms");
              setAlert({
                id: `sms-${item.id}`,
                kind: "sms",
                title: `新短信 · ${item.number || "未知号码"}`,
                body: item.body,
                number: item.number,
              });
            }
            lastSmsIdRef.current = Math.max(lastSmsIdRef.current, item.id);
          }
          return;
        }

        if (ev === "sms_status") {
          const receipt = data as unknown as SmsReceiptItem;
          // Record synchronously so HTTP send response always sees early receipts regardless of React batching
          if (receipt.id) {
            const map = receiptsByRequestIdRef.current;
            const list = map.get(receipt.id) ?? [];
            list.push(receipt);
            map.set(receipt.id, list);
            if (map.size > 50) {
              const oldestKey = map.keys().next().value;
              if (oldestKey) map.delete(oldestKey);
            }
          }
          setReceiptsByThread((prev) => {
            let matched = false;
            const next: Record<string, ThreadReceiptTracker> = { ...prev };
            for (const [threadKey, tracker] of Object.entries(prev)) {
              if (tracker.requestId !== receipt.id) continue;
              matched = true;
              next[threadKey] = applyReceiptToTracker(tracker, receipt);
            }
            return matched ? next : prev;
          });
          if (receipt.phase === "sent" && receipt.resultCode === -1) {
            void loadSms({ silent: true, mergeOnly: true });
          }
          return;
        }

        if (ev === "media") {
          if (data.active) {
            setAudioPhase("active");
            setAudioNotice("");
          } else {
            audioEngineRef.current?.stop();
            audioEngineRef.current = null;
            setAudioPhase("idle");
            setAudioMuted(false);
            if (typeof data.error === "string" && data.error) {
              setAudioNotice(data.error);
            }
          }
          return;
        }

        if (ev === "media_diagnostics") {
          setAudioDiag(data as unknown as PhoneAudioDiagnostics);
        }
      }
    };

    function connect() {
      if (document.hidden || wsRef.current) return;
      window.clearTimeout(timer);
      setBridgeState("connecting");
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;
      ws.onmessage = onMessage;
      ws.onerror = ws.onclose = disconnect;
      timer = window.setTimeout(disconnect, 30_000);
    }

    const resume = () => {
      if (document.hidden) {
        if (liveSince !== null) {
          window.clearTimeout(timer);
          probing = false;
        }
        return;
      }
      if (!wsRef.current) connect();
      else probe();
    };

    resumeBridgeRef.current = resume;
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("online", resume);
    window.addEventListener("focus", resume);
    connect();

    return () => {
      resumeBridgeRef.current = null;
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("focus", resume);
      detach();
      observedPreRingStateRef.current = "unknown";
      pendingWaitingAudioRef.current = null;
      audioSendEnabledRef.current = false;
      audioEngineRef.current?.stop();
      audioEngineRef.current = null;
    };
  }, [transportId, nodeId, stopCallAudio, loadCalls, loadSms, syncIncomingCallAlert]);

  useEffect(() => {
    resumeBridgeRef.current?.();
  }, [tab]);

  // Initial HTTP data load
  useEffect(() => {
    if (!transportId) return;
    lastSmsIdRef.current = 0;
    lastCallStateRef.current = "idle";
    lastAlertCallInfoRef.current = null;
    smsLoadedRef.current = false;
    callsLoadedRef.current = false;
    void loadStatus();
    void loadSms();
    void loadCalls();
  }, [transportId, loadStatus, loadSms, loadCalls]);

  // Periodic polling only when NOT on live WebSocket bridge (merges incrementally to preserve older pages)
  useEffect(() => {
    if (!transportId || pollMs <= 0 || bridgeState === "live") return;
    const id = window.setInterval(() => {
      void loadStatus(true);
      if (tab === "sms") void loadSms({ silent: true, mergeOnly: true });
    }, pollMs);
    return () => window.clearInterval(id);
  }, [transportId, pollMs, bridgeState, tab, loadStatus, loadSms]);

  // ESC key steps back from SMS subpages before closing panel
  useEffect(() => {
    if (tab !== "sms" || (!activeThread && !composeOpen)) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (composeOpen) {
          closeCompose();
        } else if (activeThread) {
          setActiveThread(null);
          setReplyFeedback("");
          setReplyConfirmKey("");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [tab, activeThread, composeOpen]);

  // Clear two-tap confirmation timers
  useEffect(() => {
    setDialConfirm(false);
    if (callAction === "dial" && !dialSim) opTokenRef.current += 1;
  }, [dialNumber, dialSim?.id, callAction]);

  useEffect(() => {
    if (!canCompose) setComposeConfirmKey("");
    if (!canReply) setReplyConfirmKey("");
  }, [canCompose, canReply]);

  useEffect(
    () => () => {
      for (const timerId of Object.values(confirmTimersRef.current)) {
        window.clearTimeout(timerId);
      }
      confirmTimersRef.current = {};
    },
    [],
  );

  const scheduleConfirmReset = (slot: "dial" | "reply" | "compose" | "switch", reset: () => void) => {
    const existing = confirmTimersRef.current[slot];
    if (existing) window.clearTimeout(existing);
    confirmTimersRef.current[slot] = window.setTimeout(() => {
      delete confirmTimersRef.current[slot];
      reset();
    }, 4000);
  };

  // Call state & live call duration timer
  const call = status?.call ?? {
    state: "unknown" as const,
    number: "",
    simSlot: null,
    subscriptionId: null,
    at: 0,
  };
  const inCall = call.state === "ringing" || call.state === "offhook" || audioPhase !== "idle";
  const canAnswerCurrentCall =
    call.state === "ringing" &&
    !dialBusy &&
    (callSnapshotSource === "adb"
      ? bridgeState !== "live" && Boolean(call.number)
      : callSnapshotSource === "live" && Boolean(call.callId));
  const isCallAnswered =
    call.foreground === "active" || (!call.precise && call.state === "offhook");

  useEffect(() => {
    if (!isCallAnswered) {
      callActiveSinceRef.current = null;
      setCallElapsedSec(0);
      return;
    }
    if (!callActiveSinceRef.current) {
      callActiveSinceRef.current = Date.now();
    }
    const id = window.setInterval(() => {
      if (callActiveSinceRef.current) {
        setCallElapsedSec(Math.floor((Date.now() - callActiveSinceRef.current) / 1000));
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [isCallAnswered]);

  const handleDial = async () => {
    if (!dialSim || !isValidDialNumber(dialNumber) || dialBusy) return;
    if (!dialConfirm) {
      setDialConfirm(true);
      scheduleConfirmReset("dial", () => setDialConfirm(false));
      return;
    }
    const opToken = opTokenRef.current;
    const busyId = ++busyOpIdRef.current;
    setDialConfirm(false);
    setCallAction("dial");
    setDialFeedback("");
    let preparedAudio: { engine: PhoneAudioEngine; ws: WebSocket } | null = null;
    const cancelDialAudio = () => cancelPreparedAudio(preparedAudio?.engine ?? null);
    try {
      if (bridgeState === "live" && audioPhase === "idle") {
        setDialFeedback("正在建立双向语音通道…");
        try {
          preparedAudio = await startCallAudio({ deferMediaStart: true });
        } catch (audioErr) {
          if (!mountedRef.current || opTokenRef.current !== opToken) return;
          // Allow dialing even if browser mic is unavailable, but inform user
          setAudioNotice(formatError(audioErr));
        }
      }
      if (!mountedRef.current || opTokenRef.current !== opToken) {
        cancelDialAudio();
        return;
      }
      await apiRequest("/api/device/phone/call/dial", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transportId,
          number: normalizePhoneNumber(dialNumber),
          subscriptionId: dialSim.id,
          slot: dialSim.slot,
        }),
      });
      if (!mountedRef.current || busyOpIdRef.current !== busyId) {
        cancelDialAudio();
        return;
      }
      if (preparedAudio) {
        commitAudioEngine(preparedAudio.engine, preparedAudio.ws);
      }
      setDialFeedback("已发起呼叫");
      onNotify?.(`正在呼叫 ${dialNumber.trim()}`, "success");
      window.setTimeout(() => {
        if (mountedRef.current) void loadStatus(true);
      }, 700);
    } catch (error) {
      cancelDialAudio();
      if (!mountedRef.current || busyOpIdRef.current !== busyId) return;
      const msg = formatError(error);
      setDialFeedback(msg);
      onNotify?.(msg, "error");
    } finally {
      if (mountedRef.current && busyOpIdRef.current === busyId) setCallAction(null);
    }
  };

  const handleCallAction = async (action: "answer" | "hangup") => {
    if (action === "hangup") {
      // Immediately invalidate any pending dial/answer waiting on mic authorization
      opTokenRef.current += 1;
    }
    const opToken = opTokenRef.current;
    const busyId = ++busyOpIdRef.current;
    const targetRingNumber = call.number;
    const targetRingAt = call.at;
    const targetCallId = call.callId || "";
    const hadExistingAudio =
      audioPhase !== "idle" && Boolean(audioEngineRef.current?.isRunning());
    const isWaitingCall =
      call.phase === "waiting" ||
      call.foreground === "active" ||
      observedPreRingStateRef.current === "offhook";
    // On coarse-only devices, only auto-start browser voice when we explicitly observed "idle"
    // before ringing started; if another call was active OR pre-ring state is unknown (panel opened
    // while already ringing), keep voice manual so mic audio never leaks into an existing call.
    const coarseRequiresManualVoice =
      !call.precise && observedPreRingStateRef.current !== "idle";
    const canAutoStartAnswerAudio =
      bridgeState === "live" &&
      !hadExistingAudio &&
      !coarseRequiresManualVoice &&
      (!isWaitingCall || Boolean(call.precise));
    if (action === "answer" && !canAnswerCurrentCall) {
      setDialFeedback("来电状态同步中，暂无法接听");
      return;
    }
    setCallAction(action);
    setDialFeedback("");
    let preparedAudio: { engine: PhoneAudioEngine; ws: WebSocket } | null = null;
    let pendingWaitingEntry: {
      engine: PhoneAudioEngine;
      ws: WebSocket;
      targetCallId: string;
      mode: "waiting" | "normal";
      answerSucceeded: boolean;
      confirmedForeground: boolean;
      invalidated: boolean;
    } | null = null;
    try {
      if (action === "hangup") {
        stopCallAudio();
      } else if (action === "answer" && canAutoStartAnswerAudio) {
        setDialFeedback("正在申请麦克风权限…");
        try {
          preparedAudio = await startCallAudio({ deferMediaStart: true });
        } catch (audioErr) {
          if (!mountedRef.current || opTokenRef.current !== opToken) return;
          setAudioNotice(formatError(audioErr));
        }
      } else if (
        action === "answer" &&
        bridgeState === "live" &&
        !hadExistingAudio &&
        (isWaitingCall || coarseRequiresManualVoice)
      ) {
        setAudioNotice("请确认来电接通后手动开启网页语音");
      }
      if (!mountedRef.current || opTokenRef.current !== opToken) {
        if (action === "answer") cancelPreparedAudio(preparedAudio?.engine ?? null);
        return;
      }
      if (action === "answer") {
        const cur = latestCallRef.current;
        if (
          !cur ||
          cur.state !== "ringing" ||
          (targetCallId ? (cur.callId || "") !== targetCallId : cur.number !== targetRingNumber || cur.at !== targetRingAt)
        ) {
          cancelPreparedAudio(preparedAudio?.engine ?? null);
          setDialFeedback("原来电已结束，已取消接听");
          return;
        }
        // Re-evaluate waiting/pre-ring status using the LATEST snapshot after mic permission
        // and track the target callId BEFORE sending /call/answer.
        if (preparedAudio) {
          const curIsWaiting =
            cur.phase === "waiting" ||
            cur.foreground === "active" ||
            observedPreRingStateRef.current === "offhook";
          const curConfirmedNoActiveCall =
            Boolean(
              cur.precise && cur.ringing === "incoming" && cur.foreground === "idle",
            ) || observedPreRingStateRef.current === "idle";
          const needsForegroundConfirm = curIsWaiting || !curConfirmedNoActiveCall;
          if (!cur.precise && needsForegroundConfirm) {
            cancelPreparedAudio(preparedAudio.engine);
            preparedAudio = null;
            setAudioNotice("请确认来电接通后手动开启网页语音");
          } else {
            pendingWaitingEntry = {
              engine: preparedAudio.engine,
              ws: preparedAudio.ws,
              targetCallId,
              mode: needsForegroundConfirm ? "waiting" : "normal",
              answerSucceeded: false,
              confirmedForeground: false,
              invalidated: false,
            };
            pendingWaitingAudioRef.current = pendingWaitingEntry;
          }
        }
      }
      await apiRequest(`/api/device/phone/call/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transportId,
          ...(action === "answer" && targetCallId ? { callId: targetCallId } : {}),
          ...(action === "answer" && !targetCallId
            ? { expectedNumber: targetRingNumber, expectedSlot: call.simSlot }
            : {}),
        }),
      });
      if (!mountedRef.current || busyOpIdRef.current !== busyId) {
        if (action === "answer") cancelPreparedAudio(preparedAudio?.engine ?? null);
        return;
      }
      if (action === "answer" && preparedAudio && pendingWaitingEntry) {
        if (
          pendingWaitingEntry.invalidated ||
          pendingWaitingAudioRef.current !== pendingWaitingEntry
        ) {
          cancelPreparedAudio(preparedAudio.engine);
        } else {
          pendingWaitingEntry.answerSucceeded = true;
          if (
            pendingWaitingEntry.mode === "normal" ||
            pendingWaitingEntry.confirmedForeground
          ) {
            pendingWaitingAudioRef.current = null;
            commitAudioEngine(preparedAudio.engine, preparedAudio.ws);
          }
        }
      }
      onNotify?.(action === "answer" ? "已接听来电" : "已挂断通话", "info");
      window.setTimeout(() => {
        if (!mountedRef.current) return;
        void loadStatus(true);
        if (action === "hangup") void loadCalls({ silent: true, mergeOnly: true });
      }, 600);
    } catch (error) {
      if (action === "answer") cancelPreparedAudio(preparedAudio?.engine ?? null);
      if (!mountedRef.current || busyOpIdRef.current !== busyId) return;
      const msg = formatError(error);
      setDialFeedback(msg);
      onNotify?.(msg, "error");
      if (action === "hangup") void loadStatus(true);
    } finally {
      if (mountedRef.current && busyOpIdRef.current === busyId) setCallAction(null);
    }
  };

  const handleCallControl = async (action: "mute" | "vol-up" | "vol-down") => {
    if (action === "mute" && audioPhase === "active") {
      toggleAudioMute();
      return;
    }
    try {
      await apiRequest("/api/device/phone/call/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transportId, action }),
      });
    } catch (error) {
      onNotify?.(formatError(error), "error");
    }
  };

  const handleDialKey = (key: string) => {
    if (key === "del") {
      setDialNumber((prev) => prev.slice(0, -1));
      return;
    }
    if (dialNumber.length < 24) {
      setDialNumber((prev) => prev + key);
    }
    if (call.state === "offhook" && /^[0-9*#]$/.test(key)) {
      void apiRequest("/api/device/phone/call/dtmf", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transportId, digit: key }),
      }).catch(() => undefined);
    }
  };

  // SMS grouping & filtering
  const filteredSms = useMemo(() => {
    const q = smsQuery.trim().toLowerCase();
    return smsList.filter((m) => {
      if (smsSimFilter !== null && m.subscriptionId !== smsSimFilter) return false;
      if (q && !m.body.toLowerCase().includes(q) && !m.number.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [smsList, smsQuery, smsSimFilter]);

  const smsThreads = useMemo<SmsThreadItem[]>(() => {
    const map = new Map<string, SmsThreadItem>();
    for (const m of filteredSms) {
      const key = m.number?.trim() || `#${m.id}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { key, number: m.number || "", latest: m, count: 1 });
      } else {
        existing.count += 1;
        if (m.date > existing.latest.date || (m.date === existing.latest.date && m.id > existing.latest.id)) {
          existing.latest = m;
        }
      }
    }
    return [...map.values()].sort(
      (a, b) => b.latest.date - a.latest.date || b.latest.id - a.latest.id,
    );
  }, [filteredSms]);

  const threadMessages = useMemo(() => {
    if (!activeThread) return [];
    if (activeThread.startsWith("#")) {
      return smsList.filter((m) => `#${m.id}` === activeThread);
    }
    const normalized = normalizePhoneNumber(activeThread);
    return smsList
      .filter(
        (m) =>
          m.number === activeThread ||
          (normalized && normalizePhoneNumber(m.number) === normalized),
      )
      .sort((a, b) => a.date - b.date || a.id - b.id);
  }, [activeThread, smsList]);
  const activeThreadHasAddress = Boolean(activeThread && !activeThread.startsWith("#"));

  useEffect(() => {
    if (!activeThread) {
      replyThreadInitRef.current = null;
      return;
    }
    if (replyThreadInitRef.current === activeThread && replySubId !== null) return;
    replyThreadInitRef.current = activeThread;
    const latest = threadMessages.at(-1);
    const previousSim = activeSims.find((s) => s.id === latest?.subscriptionId);
    setReplySubId(previousSim?.id ?? smsDefault);
  }, [activeThread, activeSims, replySubId, smsDefault, threadMessages]);

  useEffect(() => {
    if (!activeThread) return;
    window.setTimeout(() => {
      threadEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
    }, 30);
  }, [activeThread, threadMessages.length]);

  const handleCopyCode = async (key: string, code: string) => {
    const ok = await copyText(code);
    if (ok) {
      setCopiedKey(key);
      onNotify?.(`已复制验证码 ${code}`, "success");
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? "" : curr));
      }, 1800);
    }
  };

  const sendSms = async (
    targetNumber: string,
    text: string,
    subId: number | null,
    mode: "auto" | "composer",
    callbacks: {
      setSending: (v: boolean) => void;
      setFeedback: (v: string) => void;
      onSuccess: () => void;
    },
  ) => {
    const reqTransportEpoch = transportEpochRef.current;
    callbacks.setSending(true);
    callbacks.setFeedback("");
    const normalizedTarget = normalizePhoneNumber(targetNumber);
    try {
      const res = await apiRequest<SmsSendResult>("/api/device/phone/sms/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transportId,
          number: normalizedTarget,
          body: text,
          subscriptionId: subId ?? undefined,
          mode,
        }),
      });
      if (!mountedRef.current || transportEpochRef.current !== reqTransportEpoch) return;
      if (res.requestId && normalizedTarget) {
        const reqId = res.requestId;
        const parts = res.parts ?? 1;
        setReceiptsByThread((prev) => {
          let tracker: ThreadReceiptTracker = {
            requestId: reqId,
            parts,
            sent: {},
            delivered: {},
          };
          const buffered = receiptsByRequestIdRef.current.get(reqId) ?? [];
          for (const r of buffered) {
            tracker = applyReceiptToTracker(tracker, r);
          }
          return {
            ...prev,
            [normalizedTarget]: tracker,
          };
        });
      }
      callbacks.setFeedback(res.message || "短信已发送");
      onNotify?.(res.message || "短信已发送", res.mode === "direct" ? "success" : "info");
      callbacks.onSuccess();
      window.setTimeout(() => {
        if (mountedRef.current && transportEpochRef.current === reqTransportEpoch) {
          void loadSms({ silent: true, mergeOnly: true });
        }
      }, 1200);
    } catch (error) {
      if (!mountedRef.current || transportEpochRef.current !== reqTransportEpoch) return;
      const msg = formatError(error);
      callbacks.setFeedback(msg);
      onNotify?.(msg, "error");
    } finally {
      if (mountedRef.current && transportEpochRef.current === reqTransportEpoch) {
        callbacks.setSending(false);
      }
    }
  };

  const handleSendReply = async (mode: "auto" | "composer" = "auto") => {
    if (mode === "auto" && !canReply) return;
    if (!activeThread || !activeThreadHasAddress || !replyBody.trim() || replySending) return;
    if (mode === "auto" && !replyConfirm) {
      const sig = currentReplySig;
      setReplyConfirmKey(sig);
      scheduleConfirmReset("reply", () => setReplyConfirmKey((curr) => (curr === sig ? "" : curr)));
      return;
    }
    const targetThread = activeThread;
    const submittedDraftVersion = replyDraftVersionsRef.current[targetThread] ?? 0;
    setReplyConfirmKey("");
    await sendSms(targetThread, replyBody, canReply ? replySubId : null, mode, {
      setSending: setReplySending,
      setFeedback: setReplyFeedback,
      onSuccess: () => {
        if ((replyDraftVersionsRef.current[targetThread] ?? 0) !== submittedDraftVersion) {
          return;
        }
        setReplyDrafts((prev) => {
          const next = { ...prev };
          delete next[targetThread];
          return next;
        });
      },
    });
  };

  const handleSendCompose = async (mode: "auto" | "composer" = "auto") => {
    if (mode === "auto" && !canCompose) return;
    if (!isValidSmsNumber(composeNumber) || !composeBody.trim() || composeSending) return;
    if (mode === "auto" && !composeConfirm) {
      const sig = currentComposeSig;
      setComposeConfirmKey(sig);
      scheduleConfirmReset("compose", () => setComposeConfirmKey((curr) => (curr === sig ? "" : curr)));
      return;
    }
    const submittedDraftVersion = composeDraftVersionRef.current;
    const submittedTarget = normalizePhoneNumber(composeNumber);
    setComposeConfirmKey("");
    await sendSms(composeNumber, composeBody, canCompose ? composeSubId : null, mode, {
      setSending: setComposeSending,
      setFeedback: setComposeFeedback,
      onSuccess: () => {
        if (
          tabRef.current !== "sms" ||
          !composeOpenRef.current ||
          composeDraftVersionRef.current !== submittedDraftVersion
        ) {
          return;
        }
        composeDraftVersionRef.current += 1;
        composeOpenRef.current = false;
        setComposeBody("");
        setComposeOpen(false);
        setActiveThread(submittedTarget);
      },
    });
  };

  const filteredCalls = useMemo(() => {
    if (callsSimFilter === null) return calls;
    return calls.filter((c) => c.subscriptionId === callsSimFilter);
  }, [calls, callsSimFilter]);

  const saveSimAlias = (simId: number) => {
    const next = {
      ...simAliases,
      [String(simId)]: {
        label: editLabel.trim() || undefined,
        number: editNumber.trim() || undefined,
      },
    };
    setSimAliases(next);
    writeSimAliases(deviceKey, next);
    setEditingSimId(null);
    onNotify?.("已保存卡槽备注", "success");
  };

  const handleAddEsimPreset = () => {
    const iccid = newEsimIccid.trim();
    if (!/^[0-9]{18,22}$/.test(iccid)) {
      onNotify?.("请输入合法的 18–22 位 ICCID", "error");
      return;
    }
    const label = newEsimLabel.trim() || `eSIM …${iccid.slice(-6)}`;
    const next = [
      ...esimPresets.filter((p) => p.iccid !== iccid),
      { id: crypto.randomUUID(), label, iccid, slot: newEsimSlot },
    ];
    setEsimPresets(next);
    writeEsimPresets(deviceKey, next);
    setNewEsimLabel("");
    setNewEsimIccid("");
    setAddingEsim(false);
    onNotify?.(`已保存 eSIM 预设「${label}」`, "success");
  };

  const handleRemoveEsimPreset = (id: string) => {
    const next = esimPresets.filter((p) => p.id !== id);
    setEsimPresets(next);
    writeEsimPresets(deviceKey, next);
  };

  const handleSwitchEsim = async (iccid: string, targetLabel: string, slot: number) => {
    if (switchingIccid) return;
    if (slot < 0) {
      onNotify?.("请先选择目标卡槽", "error");
      return;
    }
    const confirmKey = `${iccid}:${slot}`;
    if (switchConfirmKey !== confirmKey) {
      setSwitchConfirmKey(confirmKey);
      scheduleConfirmReset("switch", () =>
        setSwitchConfirmKey((curr) => (curr === confirmKey ? "" : curr)),
      );
      return;
    }
    setSwitchConfirmKey("");
    setSwitchingIccid(iccid);
    setSwitchMessage("");
    try {
      const res = await apiRequest<SwitchSimResult>("/api/device/phone/sim/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transportId,
          expectedIccid: iccid,
          targetLabel,
          slot,
          timeoutMs: 45000,
        }),
      });
      const msg = res.matched
        ? `已成功切换到「${targetLabel}」并确认 ICCID 激活`
        : res.detail || "已触发切卡，请等待 30–45 秒运营商注网后刷新查看";
      setSwitchMessage(msg);
      onNotify?.(msg, res.matched ? "success" : "info");
      if (res.sims?.length) {
        setStatus((prev) => (prev ? { ...prev, sims: res.sims, simsUnavailable: false, updatedAt: Date.now() } : prev));
      } else {
        void loadStatus(true);
      }
    } catch (error) {
      const msg = formatError(error);
      setSwitchMessage(msg);
      onNotify?.(msg, "error");
    } finally {
      setSwitchingIccid("");
    }
  };

  if (!transportId) {
    return (
      <DevicePrompt
        description="连接 Android 设备后即可直接拨打电话、双向语音通话、收发短信与查看通话记录。"
        onConnect={onConnect}
      />
    );
  }

  const needsSim = (tab === "dialer" && !dialSim) ||
    (tab === "sms" && (composeOpen ? !canCompose : activeThreadHasAddress && !canReply));

  return (
    <div className="pl-root">
      {/* Persistent active-call bar when on other tabs */}
      {inCall && tab !== "dialer" && (
        <div
          className="pl-active-call-bar"
          role="button"
          tabIndex={0}
          onClick={() => setTab("dialer")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") setTab("dialer");
          }}
        >
          <span>
            {callPhaseLabel(call)}
            {call.number
              ? ` · ${call.number}`
              : call.state === "ringing"
                ? " · 未知来电"
                : ""}
            {isCallAnswered ? ` · ${formatTimer(callElapsedSec)}` : ""}
          </span>
          <button
            type="button"
            className="pl-btn pl-btn--danger pl-btn--sm"
            onClick={(e) => {
              e.stopPropagation();
              void handleCallAction("hangup");
            }}
          >
            挂断
          </button>
        </div>
      )}

      {alert && (
        <button
          type="button"
          className={`pl-alert-bar ${alert.kind === "sms" ? "pl-alert-bar--sms" : ""}`}
          onClick={() => {
            if (alert.kind === "call") {
              setTab("dialer");
            } else {
              setTab("sms");
              if (alert.number) setActiveThread(alert.number);
            }
            setAlert(null);
          }}
        >
          {alert.kind === "call" ? <PhoneCall size={16} /> : <MessageSquare size={16} />}
          <div className="pl-alert-bar__body">
            <div className="pl-alert-bar__title">{alert.title}</div>
            <div className="pl-alert-bar__sub">{alert.body}</div>
          </div>
          <span
            className="pl-icon-btn"
            role="button"
            aria-label="关闭提醒"
            onClick={(e) => {
              e.stopPropagation();
              setAlert(null);
            }}
          >
            <X size={14} />
          </span>
        </button>
      )}

      {status && needsSim && (
        <p className="pl-muted px-3 py-1" role="status">
          {status.simsUnavailable
            ? "暂时无法读取 SIM 卡，请在状态页刷新"
            : activeSims.length ? "请选择可用的 SIM 卡" : "暂无可用的 SIM 卡"}
        </p>
      )}
      <div className="pl-main">
        {/* TAB 1: DIALER */}
        {tab === "dialer" && (
          <>
            <div className="pl-toolbar">
              <div className="pl-toolbar__title">
                <span
                  className={`pl-pill ${
                    bridgeState === "live"
                      ? "pl-pill--ok"
                      : bridgeState === "connecting"
                        ? "pl-pill--accent"
                        : "pl-pill--warn"
                  }`}
                >
                  <span className="pl-dot" />
                  {bridgeState === "live"
                    ? "实时桥接"
                    : bridgeState === "connecting"
                      ? "连接中…"
                      : "ADB 模式"}
                </span>
                {status?.model && <span className="pl-muted truncate">{status.model}</span>}
              </div>
              <div className="pl-toolbar__actions">
                <button
                  type="button"
                  className="pl-icon-btn"
                  aria-label="刷新状态"
                  title="刷新状态"
                  disabled={statusLoading}
                  onClick={() => void loadStatus()}
                >
                  <RefreshCw size={16} className={statusLoading ? "animate-spin" : ""} />
                </button>
              </div>
            </div>

            <div className="pl-dialer">
              {activeSims.length > 0 && (
                <div className="pl-chip-strip" role="radiogroup" aria-label="选择拨号 SIM 卡">
                  {activeSims.map((sim) => {
                    const selected = sim.id === selectedSubId;
                    const num = simDisplayNumber(sim);
                    return (
                      <button
                        key={sim.id}
                        type="button"
                        role="radio"
                        disabled={dialBusy}
                        aria-checked={selected}
                        className={`pl-sim-chip ${selected ? "pl-sim-chip--selected" : ""}`}
                        onClick={() => setSelectedSubId(sim.id)}
                      >
                        <SignalBars level={sim.signalLevel} />
                        <span>{simDisplayLabel(sim)}</span>
                        {num && <span className="pl-mono pl-muted">{num}</span>}
                      </button>
                    );
                  })}
                </div>
              )}

              {statusError && (
                <p className="pl-muted" style={{ color: "var(--pl-danger)" }} role="alert">
                  {statusError}
                </p>
              )}

              {inCall && (
                <Card className="pl-call-stage" aria-live="polite">
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="pl-pill pl-pill--ok">{callPhaseLabel(call)}</span>
                    {isCallAnswered && (
                      <span className="pl-pill pl-mono">{formatTimer(callElapsedSec)}</span>
                    )}
                  </div>
                  <div className="pl-call-stage__number pl-mono">
                    {call.state === "ringing"
                      ? call.number || "未知来电"
                      : call.number || dialNumber || "通话中"}
                  </div>
                  {call.subscriptionId && (
                    <span className="pl-muted">{formatSubTag(call.subscriptionId)}</span>
                  )}
                  <span className="pl-muted" style={{ fontSize: 12 }}>
                    {audioPhase === "connecting"
                      ? "正在建立双向语音通道…"
                      : audioPhase === "active"
                        ? isCallAnswered
                          ? audioDiag?.gate === "open"
                            ? "双向语音已接通"
                            : `语音就绪（${audioDiag?.gate || "等待路由"}）`
                          : "对方响铃中（接通后自动开麦）"
                        : bridgeState === "live"
                          ? "当前使用手机本机音频"
                          : "ADB 控制模式（音频在手机端）"}
                  </span>
                  {audioNotice && (
                    <span className="pl-muted" style={{ color: "var(--pl-warn)", fontSize: 12 }} role="alert">
                      {audioNotice}
                    </span>
                  )}

                  <div className="pl-call-stage__actions">
                    {call.state === "ringing" && (
                      <button
                        type="button"
                        className="pl-btn pl-btn--ok"
                        disabled={!canAnswerCurrentCall}
                        onClick={() => void handleCallAction("answer")}
                      >
                        <PhoneCall size={16} /> 接听
                      </button>
                    )}
                    <button
                      type="button"
                      className="pl-btn pl-btn--danger"
                      disabled={dialBusy}
                      onClick={() => void handleCallAction("hangup")}
                    >
                      <PhoneOff size={16} /> 挂断
                    </button>
                    {bridgeState === "live" && audioPhase === "idle" && call.state === "offhook" && (
                      <button
                        type="button"
                        className="pl-btn pl-btn--ghost pl-btn--sm"
                        onClick={() => void startCallAudio().catch(() => undefined)}
                      >
                        <Headphones size={14} /> 浏览器语音
                      </button>
                    )}
                    {audioPhase === "active" && (
                      <>
                        <button
                          type="button"
                          className="pl-btn pl-btn--ghost pl-btn--sm"
                          aria-pressed={audioMuted}
                          onClick={toggleAudioMute}
                        >
                          {audioMuted ? <MicOff size={14} /> : <Mic size={14} />}
                          {audioMuted ? "取消静音" : "静音"}
                        </button>
                        <button
                          type="button"
                          className="pl-btn pl-btn--ghost pl-btn--sm"
                          title="重新采集麦克风"
                          onClick={() => void recaptureMic()}
                        >
                          <RefreshCw size={14} />
                        </button>
                      </>
                    )}
                    {audioPhase === "idle" && (
                      <>
                        <button
                          type="button"
                          className="pl-btn pl-btn--ghost pl-btn--sm"
                          onClick={() => void handleCallControl("mute")}
                        >
                          <MicOff size={14} /> 静音
                        </button>
                        <button
                          type="button"
                          className="pl-btn pl-btn--ghost pl-btn--sm"
                          onClick={() => void handleCallControl("vol-down")}
                          aria-label="音量减"
                        >
                          <Volume1 size={14} />
                        </button>
                        <button
                          type="button"
                          className="pl-btn pl-btn--ghost pl-btn--sm"
                          onClick={() => void handleCallControl("vol-up")}
                          aria-label="音量加"
                        >
                          <Volume2 size={14} />
                        </button>
                      </>
                    )}
                  </div>
                </Card>
              )}

              <div className="pl-dial-display">
                <input
                  type="tel"
                  className="pl-dial-input pl-mono"
                  aria-label="输入对方号码"
                  placeholder="输入号码"
                  maxLength={24}
                  value={dialNumber}
                  onChange={(e) => setDialNumber(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && isValidDialNumber(dialNumber) && !inCall) {
                      void handleDial();
                    }
                  }}
                />
                {dialFeedback && (
                  <span className="pl-muted" role="status">
                    {dialFeedback}
                  </span>
                )}
              </div>

              <div className="pl-dialpad" aria-label="拨号键盘">
                {DIAL_KEYS.map((item) => (
                  <button
                    key={item.k}
                    type="button"
                    className="pl-dialpad__key"
                    aria-label={item.k}
                    onClick={() => handleDialKey(item.k)}
                  >
                    <span className="pl-dialpad__num">{item.k}</span>
                    {item.sub && <span className="pl-dialpad__sub">{item.sub}</span>}
                  </button>
                ))}
              </div>

              <div className="pl-dial-cta" style={{ alignItems: "center", gap: 12 }}>
                <button
                  type="button"
                  className="pl-btn pl-btn--ghost"
                  style={{ width: 46, height: 46, padding: 0, fontSize: 20 }}
                  aria-label="输入加号 +"
                  title="输入国际区号 +"
                  onClick={() => handleDialKey("+")}
                >
                  +
                </button>
                <button
                  type="button"
                  className={`pl-btn pl-dial-cta__btn ${dialConfirm ? "pl-btn--pending" : "pl-btn--ok"}`}
                  disabled={!dialSim || dialBusy || !isValidDialNumber(dialNumber) || inCall}
                  onClick={() => void handleDial()}
                >
                  <Phone size={18} />
                  {dialConfirm ? "再次点击确认呼叫" : "呼叫"}
                </button>
                <button
                  type="button"
                  className="pl-btn pl-btn--ghost"
                  style={{ width: 46, height: 46, padding: 0 }}
                  aria-label="退格"
                  title="退格"
                  disabled={!dialNumber}
                  onClick={() => handleDialKey("del")}
                >
                  <Delete size={18} />
                </button>
              </div>
            </div>
          </>
        )}

        {/* TAB 2: SMS - THREAD SUBPAGE */}
        {tab === "sms" && activeThread && !composeOpen && (
          <div className="pl-subpage">
            <div className="pl-toolbar">
              <div className="pl-toolbar__title">
                <button
                  type="button"
                  className="pl-icon-btn"
                  aria-label="返回短信列表"
                  onClick={() => {
                    setActiveThread(null);
                    setReplyFeedback("");
                    setReplyConfirmKey("");
                  }}
                >
                  <ArrowLeft size={18} />
                </button>
                <span className="pl-mono truncate">
                  {activeThreadHasAddress ? activeThread : "未知发件人"}
                </span>
              </div>
              <div className="pl-toolbar__actions">
                {activeThreadHasAddress && (
                  <button
                    type="button"
                    className="pl-icon-btn"
                    title="拨打此号码"
                    aria-label="拨打此号码"
                    onClick={() => {
                      setDialNumber(activeThread);
                      setTab("dialer");
                    }}
                  >
                    <Phone size={16} />
                  </button>
                )}
                <button
                  type="button"
                  className="pl-icon-btn"
                  title="刷新会话"
                  aria-label="刷新会话"
                  disabled={smsLoading}
                  onClick={() => void loadSms()}
                >
                  <RefreshCw size={16} className={smsLoading ? "animate-spin" : ""} />
                </button>
              </div>
            </div>

            <div className="pl-thread-messages">
              {threadMessages.length === 0 ? (
                <div className="pl-empty">暂无此号码的短信记录</div>
              ) : (
                threadMessages.map((msg) => {
                  const isOut = msg.type === 2 || msg.type === 4 || msg.type === 6;
                  const otp = !isOut ? extractVerificationCode(msg.body) : null;
                  const copyId = `thread-${msg.id}`;
                  const tag = formatSubTag(msg.subscriptionId);
                  return (
                    <div
                      key={msg.id}
                      className={`pl-bubble-wrap ${isOut ? "pl-bubble-wrap--out" : "pl-bubble-wrap--in"}`}
                    >
                      <div className={`pl-bubble ${isOut ? "pl-bubble--out" : "pl-bubble--in"}`}>
                        {msg.body}
                      </div>
                      {otp && (
                        <button
                          type="button"
                          className={`pl-otp-btn ${copiedKey === copyId ? "pl-otp-btn--copied" : ""}`}
                          onClick={() => void handleCopyCode(copyId, otp)}
                        >
                          {copiedKey === copyId ? <Check size={12} /> : <Copy size={12} />}
                          {copiedKey === copyId ? `已复制 ${otp}` : `复制验证码 ${otp}`}
                        </button>
                      )}
                      <div className="pl-bubble-meta">
                        <span>{formatRelativeTime(msg.date)}</span>
                        {tag && <span>· {tag}</span>}
                        {msg.type === 5 && (
                          <span style={{ color: "var(--pl-danger)" }}>· 发送失败</span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
              <div ref={threadEndRef} />
            </div>

            {activeThreadHasAddress && (
              <div className="pl-reply-bar">
              {activeSims.length > 0 && (
                <div className="pl-chip-strip">
                  {activeSims.map((sim) => (
                    <button
                      key={sim.id}
                      type="button"
                      className={`pl-sim-chip ${replySubId === sim.id ? "pl-sim-chip--selected" : ""}`}
                      onClick={() => setReplySubId(sim.id)}
                    >
                      {simDisplayLabel(sim)}
                    </button>
                  ))}
                </div>
              )}
              {(() => {
                const receiptSummary = activeThreadHasAddress
                  ? summarizeThreadReceipt(
                      receiptsByThread[normalizePhoneNumber(activeThread!)],
                    )
                  : null;
                if (!replyFeedback && !receiptSummary) return null;
                return (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    {replyFeedback && (
                      <span className="pl-muted" role="status" style={{ fontSize: 12 }}>
                        {replyFeedback}
                      </span>
                    )}
                    {receiptSummary && (
                      <span
                        className={`pl-pill ${
                          receiptSummary.tone === "ok"
                            ? "pl-pill--ok"
                            : receiptSummary.tone === "danger"
                              ? "pl-pill--danger"
                              : receiptSummary.tone === "accent"
                                ? "pl-pill--accent"
                                : ""
                        }`}
                      >
                        {receiptSummary.label}
                      </span>
                    )}
                  </div>
                );
              })()}
              <div className="pl-reply-row">
                <textarea
                  className="pl-textarea"
                  rows={2}
                  placeholder="输入回复内容…"
                  value={replyBody}
                  onChange={(e) => {
                    setReplyBodyForActive(e.target.value);
                    setReplyConfirmKey("");
                  }}
                />
                <button
                  type="button"
                  className={`pl-btn ${replyConfirm ? "pl-btn--pending" : ""}`}
                  disabled={!canReply || replySending || !replyBody.trim()}
                  onClick={() => void handleSendReply("auto")}
                  title={replyConfirm ? "再次点击确认发送" : "发送短信"}
                >
                  <Send size={15} />
                  {replyConfirm ? "确认" : "发送"}
                </button>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span className="pl-muted" style={{ fontSize: 11 }}>
                  {replyBody.length} 字
                </span>
                <button
                  type="button"
                  className="pl-btn pl-btn--ghost pl-btn--sm"
                  disabled={replySending || !replyBody.trim()}
                  onClick={() => void handleSendReply("composer")}
                  title="在手机短信应用中打开并预填内容"
                >
                  <ExternalLink size={12} /> 在手机端发送
                </button>
              </div>
            </div>
            )}
          </div>
        )}

        {/* TAB 2: SMS - COMPOSE SUBPAGE */}
        {tab === "sms" && composeOpen && (
          <div className="pl-subpage">
            <div className="pl-toolbar">
              <div className="pl-toolbar__title">
                <button
                  type="button"
                  className="pl-icon-btn"
                  aria-label="返回"
                  onClick={closeCompose}
                >
                  <ArrowLeft size={18} />
                </button>
                <span>写新短信</span>
              </div>
            </div>

            <div className="pl-compose-form">
              {activeSims.length > 0 && (
                <div className="pl-field">
                  <label>发信卡槽</label>
                  <div className="pl-chip-strip">
                    {activeSims.map((sim) => (
                      <button
                        key={sim.id}
                        type="button"
                        className={`pl-sim-chip ${composeSubId === sim.id ? "pl-sim-chip--selected" : ""}`}
                        onClick={() => setComposeSubId(sim.id)}
                      >
                        <SignalBars level={sim.signalLevel} />
                        {simDisplayLabel(sim)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="pl-field">
                <label htmlFor="pl-compose-number">接收号码</label>
                <input
                  id="pl-compose-number"
                  type="tel"
                  className="pl-input pl-mono"
                  placeholder="例如 10086 或 +8613800138000"
                  value={composeNumber}
                  onChange={(e) => updateComposeNumber(e.target.value)}
                />
              </div>

              <div className="pl-field">
                <label htmlFor="pl-compose-body">短信正文（{composeBody.length} 字）</label>
                <textarea
                  id="pl-compose-body"
                  className="pl-textarea"
                  rows={5}
                  placeholder="输入短信内容…"
                  value={composeBody}
                  onChange={(e) => updateComposeBody(e.target.value)}
                />
              </div>

              {composeFeedback && (
                <p className="pl-muted" role="status">
                  {composeFeedback}
                </p>
              )}

              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className={`pl-btn ${composeConfirm ? "pl-btn--pending" : ""}`}
                  style={{ flex: 1 }}
                  disabled={
                    !canCompose || composeSending || !isValidSmsNumber(composeNumber) || !composeBody.trim()
                  }
                  onClick={() => void handleSendCompose("auto")}
                >
                  <Send size={15} />
                  {composeConfirm ? "再次点击确认发送" : "发送短信"}
                </button>
                <button
                  type="button"
                  className="pl-btn pl-btn--ghost"
                  disabled={
                    composeSending || !isValidSmsNumber(composeNumber) || !composeBody.trim()
                  }
                  onClick={() => void handleSendCompose("composer")}
                  title="在手机短信应用中打开并预填内容"
                >
                  <ExternalLink size={15} /> 手机端发
                </button>
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: SMS - THREAD LIST */}
        {tab === "sms" && !activeThread && !composeOpen && (
          <>
            <div className="pl-toolbar">
              <div className="pl-toolbar__title">
                <span>短信会话</span>
                {smsThreads.length > 0 && <span className="pl-pill">{smsThreads.length}</span>}
              </div>
              <div className="pl-toolbar__actions">
                <button
                  type="button"
                  className={`pl-icon-btn ${smsSearchOpen || smsQuery || smsSimFilter !== null ? "pl-icon-btn--active" : ""}`}
                  aria-label="搜索与筛选短信"
                  title="搜索与筛选"
                  onClick={() => setSmsSearchOpen((v) => !v)}
                >
                  <Search size={16} />
                </button>
                <button
                  type="button"
                  className="pl-icon-btn"
                  aria-label="刷新短信"
                  title="刷新短信"
                  disabled={smsLoading}
                  onClick={() => void loadSms()}
                >
                  <RefreshCw size={16} className={smsLoading ? "animate-spin" : ""} />
                </button>
                <button
                  type="button"
                  className="pl-icon-btn pl-icon-btn--active"
                  aria-label="写新短信"
                  title="写新短信"
                  onClick={() => openCompose()}
                >
                  <MessageSquarePlus size={16} />
                </button>
              </div>
            </div>

            {smsSearchOpen && (
              <div className="pl-search-drawer">
                <div className="pl-search-row">
                  <input
                    type="search"
                    className="pl-input"
                    placeholder="搜索号码或短信内容…"
                    value={smsQuery}
                    onChange={(e) => setSmsQuery(e.target.value)}
                  />
                  {(smsQuery || smsSimFilter !== null) && (
                    <button
                      type="button"
                      className="pl-icon-btn"
                      aria-label="清除筛选"
                      onClick={() => {
                        setSmsQuery("");
                        setSmsSimFilter(null);
                      }}
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>
                {sims.length > 1 && (
                  <div className="pl-chip-strip">
                    <button
                      type="button"
                      className={`pl-sim-chip ${smsSimFilter === null ? "pl-sim-chip--selected" : ""}`}
                      onClick={() => setSmsSimFilter(null)}
                    >
                      全部卡
                    </button>
                    {sims.map((sim) => (
                      <button
                        key={sim.id}
                        type="button"
                        className={`pl-sim-chip ${smsSimFilter === sim.id ? "pl-sim-chip--selected" : ""}`}
                        onClick={() => setSmsSimFilter(sim.id)}
                      >
                        {simDisplayLabel(sim)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {smsError && (
              <p className="pl-muted" style={{ padding: "10px 14px", color: "var(--pl-danger)" }} role="alert">
                {smsError}
              </p>
            )}

            {!smsThreads.length ? (
              <div className="pl-empty">
                {smsLoading
                  ? "正在读取设备短信…"
                  : smsNextId > 0 && (smsQuery.trim() || smsSimFilter !== null)
                    ? "已加载的记录中没有匹配项"
                    : "暂无短信记录"}
              </div>
            ) : (
              <ul className="pl-feed-list">
                {smsThreads.map((thread) => {
                  const latest = thread.latest;
                  const otp = latest.type === 1 ? extractVerificationCode(latest.body) : null;
                  const copyId = `list-${latest.id}`;
                  const subTag = formatSubTag(latest.subscriptionId);
                  return (
                    <li
                      key={thread.key}
                      className="pl-feed-row pl-feed-row--clickable"
                      onClick={() => setActiveThread(thread.number || thread.key)}
                    >
                      <div className="pl-feed-row__top">
                        <span className="pl-feed-row__title">
                          <span className="pl-mono">{thread.number || "未知号码"}</span>
                          {subTag && <span className="pl-pill">{subTag}</span>}
                          {thread.count > 1 && (
                            <span className="pl-muted" style={{ fontSize: 11 }}>
                              ({thread.count})
                            </span>
                          )}
                        </span>
                        <span className="pl-feed-row__time">
                          {formatRelativeTime(latest.date)}
                        </span>
                      </div>
                      <div className="pl-sms-preview">
                        {latest.type === 2 ? "我：" : ""}
                        {latest.body}
                      </div>
                      {otp && (
                        <button
                          type="button"
                          className={`pl-otp-btn ${copiedKey === copyId ? "pl-otp-btn--copied" : ""}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCopyCode(copyId, otp);
                          }}
                        >
                          {copiedKey === copyId ? <Check size={12} /> : <Copy size={12} />}
                          {copiedKey === copyId ? `已复制 ${otp}` : `验证码 ${otp}`}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {smsNextId > 0 && (
              <div className="pl-load-more">
                <button
                  type="button"
                  className="pl-btn pl-btn--ghost pl-btn--sm"
                  disabled={smsLoading}
                  onClick={() => void loadSms({ beforeId: smsNextId })}
                >
                  加载更早短信
                </button>
              </div>
            )}
          </>
        )}

        {/* TAB 3: CALL HISTORY */}
        {tab === "calls" && (
          <>
            <div className="pl-toolbar">
              <div className="pl-toolbar__title">
                <span>通话记录</span>
                {filteredCalls.length > 0 && <span className="pl-pill">{filteredCalls.length}</span>}
              </div>
              <div className="pl-toolbar__actions">
                {sims.length > 1 && (
                  <button
                    type="button"
                    className={`pl-icon-btn ${callsFilterOpen || callsSimFilter !== null ? "pl-icon-btn--active" : ""}`}
                    aria-label="按卡筛选"
                    title="按卡筛选"
                    onClick={() => setCallsFilterOpen((v) => !v)}
                  >
                    <Filter size={16} />
                  </button>
                )}
                <button
                  type="button"
                  className="pl-icon-btn"
                  aria-label="刷新通话记录"
                  title="刷新通话记录"
                  disabled={callsLoading}
                  onClick={() => void loadCalls()}
                >
                  <RefreshCw size={16} className={callsLoading ? "animate-spin" : ""} />
                </button>
              </div>
            </div>

            {callsFilterOpen && sims.length > 1 && (
              <div className="pl-search-drawer">
                <div className="pl-chip-strip">
                  <button
                    type="button"
                    className={`pl-sim-chip ${callsSimFilter === null ? "pl-sim-chip--selected" : ""}`}
                    onClick={() => setCallsSimFilter(null)}
                  >
                    全部卡
                  </button>
                  {sims.map((sim) => (
                    <button
                      key={sim.id}
                      type="button"
                      className={`pl-sim-chip ${callsSimFilter === sim.id ? "pl-sim-chip--selected" : ""}`}
                      onClick={() => setCallsSimFilter(sim.id)}
                    >
                      {simDisplayLabel(sim)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {callsError && (
              <p className="pl-muted" style={{ padding: "10px 14px", color: "var(--pl-danger)" }} role="alert">
                {callsError}
              </p>
            )}

            {!filteredCalls.length ? (
              <div className="pl-empty">
                {callsLoading
                  ? "正在读取通话记录…"
                  : callsNextId > 0 && callsSimFilter !== null
                    ? "已加载的记录中没有匹配项"
                    : "暂无通话记录"}
              </div>
            ) : (
              <ul className="pl-feed-list">
                {filteredCalls.map((c) => {
                  const missed = c.type === 3 || c.type === 5 || c.type === 6;
                  const incoming = c.type === 1;
                  const subTag = formatSubTag(c.subscriptionId);
                  return (
                    <li key={c.id} className="pl-feed-row">
                      <div className="pl-feed-row__top">
                        <span className="pl-feed-row__title">
                          {missed ? (
                            <PhoneMissed size={15} style={{ color: "var(--pl-danger)", flexShrink: 0 }} />
                          ) : incoming ? (
                            <PhoneIncoming size={15} style={{ color: "var(--pl-ok)", flexShrink: 0 }} />
                          ) : (
                            <PhoneOutgoing size={15} style={{ color: "var(--pl-accent)", flexShrink: 0 }} />
                          )}
                          <span
                            className={c.name ? "" : "pl-mono"}
                            style={missed ? { color: "var(--pl-danger)" } : undefined}
                          >
                            {c.name || c.number || "未知号码"}
                          </span>
                          {subTag && <span className="pl-pill">{subTag}</span>}
                        </span>
                        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
                          <span className="pl-feed-row__time" style={{ marginRight: 4 }}>
                            {formatRelativeTime(c.date)}
                          </span>
                          {c.number && (
                            <>
                              <button
                                type="button"
                                className="pl-icon-btn"
                                title="回拨"
                                aria-label={`回拨 ${c.number}`}
                                onClick={() => {
                                  setDialNumber(c.number);
                                  setTab("dialer");
                                }}
                              >
                                <Phone size={14} />
                              </button>
                              <button
                                type="button"
                                className="pl-icon-btn"
                                title="发短信"
                                aria-label={`发短信给 ${c.number}`}
                                onClick={() => {
                                  openCompose(c.number);
                                  setActiveThread(null);
                                  setTab("sms");
                                }}
                              >
                                <MessageSquare size={14} />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="pl-muted" style={{ fontSize: 12 }}>
                        {c.name && c.number ? <span className="pl-mono">{c.number} · </span> : null}
                        {missed
                          ? c.type === 5
                            ? "已拒接"
                            : "未接来电"
                          : incoming
                            ? "呼入"
                            : "呼出"}{" "}
                        · {formatCallDuration(c.duration)}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {callsNextId > 0 && (
              <div className="pl-load-more">
                <button
                  type="button"
                  className="pl-btn pl-btn--ghost pl-btn--sm"
                  disabled={callsLoading}
                  onClick={() => void loadCalls({ beforeId: callsNextId })}
                >
                  加载更早通话
                </button>
              </div>
            )}
          </>
        )}

        {/* TAB 4: STATUS & SIM SETTINGS */}
        {tab === "status" && (
          <>
            <div className="pl-toolbar">
              <div className="pl-toolbar__title">
                <span>设备与 SIM 状态</span>
              </div>
              <div className="pl-toolbar__actions">
                <button
                  type="button"
                  className="pl-icon-btn"
                  aria-label="刷新全部状态"
                  title="刷新全部状态"
                  disabled={statusLoading}
                  onClick={() => {
                    void loadStatus();
                    void loadSms();
                    void loadCalls();
                  }}
                >
                  <RefreshCw size={16} className={statusLoading ? "animate-spin" : ""} />
                </button>
              </div>
            </div>

            <div className="pl-status-wrap">
              <Card className="pl-card">
                <div className="pl-card__head">
                  <div className="pl-card__title">
                    <Smartphone size={16} />
                    <span>
                      {status
                        ? `${status.manufacturer !== "—" ? `${status.manufacturer} ` : ""}${status.model}`
                        : "正在读取设备…"}
                    </span>
                  </div>
                  {status?.batteryLevel !== null && status?.batteryLevel !== undefined && (
                    <span className="pl-pill pl-pill--ok">
                      {status.batteryCharging ? <BatteryCharging size={12} /> : <Battery size={12} />}
                      {status.batteryLevel}%
                      {typeof status.batteryTemperatureC === "number"
                        ? ` · ${status.batteryTemperatureC.toFixed(1)}°C`
                        : ""}
                    </span>
                  )}
                </div>
                <div className="pl-muted pl-mono" style={{ fontSize: 12 }}>
                  {serial || status?.serial}
                  {status?.androidVersion && status.androidVersion !== "—"
                    ? ` · Android ${status.androidVersion} (API ${status.sdkVersion})`
                    : ""}
                </div>

                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                  <span
                    className={`pl-pill ${
                      bridgeState === "live" ? "pl-pill--ok" : "pl-pill--warn"
                    }`}
                  >
                    <Radio size={12} />
                    {bridgeState === "live"
                      ? "实时桥接已连接（双向语音 + 精准信令）"
                      : bridgeState === "connecting"
                        ? "正在连接实时桥接…"
                        : "ADB 兼容模式（仅信令控制）"}
                  </span>
                  {!isMeshNodeId(normalizeNodeId(nodeId)) && bridgeState === "adb" && (
                    <button
                      type="button"
                      className="pl-btn pl-btn--ghost pl-btn--sm"
                      onClick={() => resumeBridgeRef.current?.()}
                    >
                      重试实时桥接
                    </button>
                  )}
                </div>
                {bridgeError && (
                  <p className="pl-muted" style={{ fontSize: 12, color: "var(--pl-warn)" }}>
                    桥接回退原因：{bridgeError}
                  </p>
                )}

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingTop: 6, borderTop: "1px solid var(--pl-divider)" }}>
                  <span style={{ fontSize: 13, fontWeight: 500 }}>来电与新短信提示音</span>
                  <button
                    type="button"
                    className={`pl-sim-chip ${soundEnabled ? "pl-sim-chip--selected" : ""}`}
                    onClick={() => {
                      const next = !soundEnabled;
                      setSoundEnabled(next);
                      if (next) playPhoneAlertSound("sms");
                    }}
                  >
                    {soundEnabled ? <Bell size={13} /> : <BellOff size={13} />}
                    {soundEnabled ? "已开启" : "已静音"}
                  </button>
                </div>

                {bridgeState !== "live" && (
                  <div className="pl-field" style={{ marginTop: 4 }}>
                    <label>ADB 轮询频率</label>
                    <div className="pl-chip-strip">
                      {POLL_OPTIONS.map((opt) => (
                        <button
                          key={opt.ms}
                          type="button"
                          className={`pl-sim-chip ${pollMs === opt.ms ? "pl-sim-chip--selected" : ""}`}
                          onClick={() => setPollMs(opt.ms)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </Card>

              <Card className="pl-card">
                <div className="pl-card__head">
                  <div className="pl-card__title">SIM 卡与 eSIM 切换（{sims.length}）</div>
                  <button
                    type="button"
                    className="pl-btn pl-btn--ghost pl-btn--sm"
                    onClick={() => setAddingEsim((v) => !v)}
                  >
                    <Plus size={13} /> 添加 eSIM
                  </button>
                </div>

                {status?.switchCapability && (
                  <p
                    className="pl-muted"
                    style={{
                      fontSize: 12,
                      color: status.switchCapability.available ? undefined : "var(--pl-warn)",
                    }}
                  >
                    {status.switchCapability.reason}
                  </p>
                )}

                {switchingIccid && (
                  <div className="pl-switch-progress" role="status">
                    <div className="pl-switch-progress__head">
                      <span>正在通过 STK 切换 eSIM（…{switchingIccid.slice(-6)}）</span>
                      <span className="pl-mono">{switchElapsed}s</span>
                    </div>
                    <div className="pl-switch-progress__track">
                      <div
                        className="pl-switch-progress__bar"
                        style={{ width: `${Math.min(95, 12 + switchElapsed * 2.2)}%` }}
                      />
                    </div>
                  </div>
                )}

                {switchMessage && !switchingIccid && (
                  <p className="pl-muted" style={{ fontSize: 12 }} role="status">
                    {switchMessage}
                  </p>
                )}

                {addingEsim && (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                      padding: 10,
                      borderRadius: 12,
                      background: "var(--oh-bg)",
                    }}
                  >
                    <input
                      type="text"
                      className="pl-input"
                      placeholder="eSIM 名称（如 VOXI / 备用海外卡）"
                      value={newEsimLabel}
                      onChange={(e) => setNewEsimLabel(e.target.value)}
                    />
                    <input
                      type="text"
                      className="pl-input pl-mono"
                      placeholder="18–22 位完整 ICCID"
                      value={newEsimIccid}
                      onChange={(e) => setNewEsimIccid(e.target.value)}
                    />
                    <div className="pl-chip-strip">
                      {[0, 1].map((slotIdx) => (
                        <button
                          key={slotIdx}
                          type="button"
                          className={`pl-sim-chip ${newEsimSlot === slotIdx ? "pl-sim-chip--selected" : ""}`}
                          onClick={() => setNewEsimSlot(slotIdx)}
                        >
                          卡槽 {slotIdx + 1}
                        </button>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        type="button"
                        className="pl-btn pl-btn--sm"
                        onClick={handleAddEsimPreset}
                      >
                        保存预设
                      </button>
                      <button
                        type="button"
                        className="pl-btn pl-btn--ghost pl-btn--sm"
                        onClick={() => setAddingEsim(false)}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}

                {status?.simsUnavailable ? (
                  <p className="pl-muted">暂时无法读取 SIM 卡，请刷新后重试</p>
                ) : sims.length === 0 ? (
                  <p className="pl-muted">未检测到 SIM 卡订阅信息</p>
                ) : (
                  sims.map((sim) => {
                    const editing = editingSimId === sim.id;
                    const displayNum = simDisplayNumber(sim);
                    const canSwitch =
                      !sim.active &&
                      /^[0-9]{18,22}$/.test(sim.iccid) &&
                      bridgeState === "live" &&
                      !inCall &&
                      status?.switchCapability?.available !== false;
                    const targetSlot =
                      sim.slot >= 0 ? sim.slot : (inactiveSimSlots[sim.id] ?? -1);
                    const simConfirmKey =
                      targetSlot >= 0 ? `${sim.iccid}:${targetSlot}` : "";
                    const isSimConfirming = Boolean(
                      simConfirmKey && switchConfirmKey === simConfirmKey,
                    );
                    return (
                      <div
                        key={sim.id}
                        style={{
                          paddingTop: 10,
                          borderTop: "1px solid var(--pl-divider)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        <div className="pl-card__head">
                          <div className="pl-card__title">
                            <SignalBars level={sim.signalLevel} />
                            <span>{simDisplayLabel(sim)}</span>
                            <span className={`pl-pill ${sim.active ? "pl-pill--ok" : "pl-pill--warn"}`}>
                              {sim.active ? `卡槽 ${sim.slot + 1}` : "未激活"}
                            </span>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                            {canSwitch && (
                              <button
                                type="button"
                                className={`pl-btn pl-btn--sm ${
                                  isSimConfirming ? "pl-btn--pending" : "pl-btn--ghost"
                                }`}
                                disabled={Boolean(switchingIccid) || targetSlot < 0}
                                title={targetSlot < 0 ? "请先在下方选择目标卡槽" : undefined}
                                onClick={() =>
                                  void handleSwitchEsim(
                                    sim.iccid,
                                    simDisplayLabel(sim),
                                    targetSlot,
                                  )
                                }
                              >
                                <ArrowLeftRight size={12} />
                                {isSimConfirming ? `确认切至卡槽 ${targetSlot + 1}` : "切换"}
                              </button>
                            )}
                            <button
                              type="button"
                              className="pl-icon-btn"
                              title="编辑备注与号码"
                              aria-label="编辑备注与号码"
                              onClick={() => {
                                if (editing) {
                                  setEditingSimId(null);
                                } else {
                                  setEditingSimId(sim.id);
                                  setEditLabel(simDisplayLabel(sim));
                                  setEditNumber(displayNum);
                                }
                              }}
                            >
                              <Pencil size={14} />
                            </button>
                          </div>
                        </div>

                        {canSwitch && sim.slot < 0 && (
                          <div className="pl-chip-strip" style={{ alignItems: "center" }}>
                            <span className="pl-muted" style={{ fontSize: 11 }}>
                              目标卡槽：
                            </span>
                            {[0, 1].map((slotIdx) => (
                              <button
                                key={slotIdx}
                                type="button"
                                className={`pl-sim-chip ${
                                  targetSlot === slotIdx ? "pl-sim-chip--selected" : ""
                                }`}
                                onClick={() => {
                                  setInactiveSimSlots((prev) => ({
                                    ...prev,
                                    [sim.id]: slotIdx,
                                  }));
                                  setSwitchConfirmKey("");
                                }}
                              >
                                卡槽 {slotIdx + 1}
                              </button>
                            ))}
                          </div>
                        )}

                        <div className="pl-muted" style={{ fontSize: 12 }}>
                          号码：<span className="pl-mono">{displayNum || "系统未上报（可点右侧编辑绑定）"}</span>
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                          <span className="pl-pill">{serviceStateLabel(sim.serviceState)}</span>
                          {sim.networkType !== "UNKNOWN" && (
                            <span className="pl-pill pl-pill--accent">{sim.networkType}</span>
                          )}
                          {sim.signalDbm !== null && (
                            <span className="pl-pill pl-mono">{sim.signalDbm} dBm</span>
                          )}
                          {sim.imsRegistered && (
                            <span className="pl-pill pl-pill--ok">
                              IMS {sim.imsRegistrationTech ? sim.imsRegistrationTech.toUpperCase() : "已注册"}
                            </span>
                          )}
                          {sim.wifiCallingRegistered && (
                            <span className="pl-pill pl-pill--ok">VoWiFi</span>
                          )}
                          {sim.iccid && (
                            <span className="pl-pill pl-mono">ICCID …{sim.iccid.slice(-6)}</span>
                          )}
                        </div>

                        {editing && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
                            <input
                              type="text"
                              className="pl-input"
                              placeholder="卡片备注名（如 主卡 / 海外卡）"
                              value={editLabel}
                              onChange={(e) => setEditLabel(e.target.value)}
                            />
                            <input
                              type="tel"
                              className="pl-input pl-mono"
                              placeholder="绑定本机号码（可选）"
                              value={editNumber}
                              onChange={(e) => setEditNumber(e.target.value)}
                            />
                            <div style={{ display: "flex", gap: 8 }}>
                              <button
                                type="button"
                                className="pl-btn pl-btn--sm"
                                onClick={() => saveSimAlias(sim.id)}
                              >
                                保存
                              </button>
                              <button
                                type="button"
                                className="pl-btn pl-btn--ghost pl-btn--sm"
                                onClick={() => setEditingSimId(null)}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}

                {esimPresets.map((preset) => {
                  const alreadyActive = sims.some((s) => s.active && s.iccid === preset.iccid);
                  const presetConfirmKey = `${preset.iccid}:${preset.slot}`;
                  const isPresetConfirming = switchConfirmKey === presetConfirmKey;
                  return (
                    <div
                      key={preset.id}
                      style={{
                        paddingTop: 10,
                        borderTop: "1px solid var(--pl-divider)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div className="pl-card__title">
                          <span>{preset.label}</span>
                          <span className={`pl-pill ${alreadyActive ? "pl-pill--ok" : ""}`}>
                            {alreadyActive ? "当前激活" : `卡槽 ${preset.slot + 1}`}
                          </span>
                        </div>
                        <div className="pl-muted pl-mono" style={{ fontSize: 11 }}>
                          ICCID …{preset.iccid.slice(-8)}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        {!alreadyActive && (
                          <button
                            type="button"
                            className={`pl-btn pl-btn--sm ${
                              isPresetConfirming ? "pl-btn--pending" : "pl-btn--ghost"
                            }`}
                            disabled={
                              Boolean(switchingIccid) ||
                              bridgeState !== "live" ||
                              inCall ||
                              status?.switchCapability?.available === false
                            }
                            onClick={() =>
                              void handleSwitchEsim(preset.iccid, preset.label, preset.slot)
                            }
                          >
                            <ArrowLeftRight size={12} />
                            {isPresetConfirming ? `确认切至卡槽 ${preset.slot + 1}` : "切换"}
                          </button>
                        )}
                        <button
                          type="button"
                          className="pl-icon-btn"
                          title="删除预设"
                          aria-label="删除预设"
                          onClick={() => handleRemoveEsimPreset(preset.id)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </Card>

              {audioDiag && (
                <Card className="pl-card">
                  <div className="pl-card__head">
                    <div className="pl-card__title">
                      <Activity size={15} />
                      <span>通话音频诊断</span>
                    </div>
                    <span
                      className={`pl-pill ${audioDiag.profileVerified ? "pl-pill--ok" : "pl-pill--warn"}`}
                    >
                      {audioDiag.profileVerified ? "INCALL_MUSIC 已校验" : audioDiag.gate}
                    </span>
                  </div>
                  <div className="pl-diag-grid pl-mono">
                    <div className="pl-diag-item">
                      <span className="pl-muted">门控</span>
                      <span>{audioDiag.gate}</span>
                    </div>
                    <div className="pl-diag-item">
                      <span className="pl-muted">Output</span>
                      <span>{audioDiag.output}</span>
                    </div>
                    <div className="pl-diag-item">
                      <span className="pl-muted">Flags</span>
                      <span>0x{(audioDiag.outputFlags >>> 0).toString(16)}</span>
                    </div>
                    <div className="pl-diag-item">
                      <span className="pl-muted">重开</span>
                      <span>{audioDiag.txReopens}</span>
                    </div>
                    <div className="pl-diag-item">
                      <span className="pl-muted">收到帧</span>
                      <span>{audioDiag.receivedFrames}</span>
                    </div>
                    <div className="pl-diag-item">
                      <span className="pl-muted">写入帧</span>
                      <span>{audioDiag.writtenFrames}</span>
                    </div>
                  </div>
                </Card>
              )}
            </div>
          </>
        )}
      </div>

      {/* BOTTOM 4-TAB BAR */}
      <nav className="pl-bottom-nav" aria-label="WebADB 电话导航栏">
        <button
          type="button"
          className={`pl-nav-btn ${tab === "dialer" ? "pl-nav-btn--active" : ""}`}
          onClick={() => setTab("dialer")}
        >
          <Phone size={19} />
          <span>电话</span>
          {inCall && <span className="pl-nav-badge" aria-label="通话中" />}
        </button>
        <button
          type="button"
          className={`pl-nav-btn ${tab === "sms" ? "pl-nav-btn--active" : ""}`}
          onClick={() => setTab("sms")}
        >
          <MessageSquare size={19} />
          <span>短信</span>
        </button>
        <button
          type="button"
          className={`pl-nav-btn ${tab === "calls" ? "pl-nav-btn--active" : ""}`}
          onClick={() => setTab("calls")}
        >
          <History size={19} />
          <span>通话</span>
        </button>
        <button
          type="button"
          className={`pl-nav-btn ${tab === "status" ? "pl-nav-btn--active" : ""}`}
          onClick={() => setTab("status")}
        >
          <Settings size={19} />
          <span>状态</span>
        </button>
      </nav>
    </div>
  );
}
