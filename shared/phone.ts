export const PHONE_AUDIO_RATE = 16000;
export const PHONE_AUDIO_FRAME_BYTES = 640; // 20ms @ 16kHz mono PCM16

export type PhoneCallPhase =
  | "idle"
  | "ringing"
  | "offhook"
  | "dialing"
  | "alerting"
  | "active"
  | "holding"
  | "incoming"
  | "waiting"
  | "disconnecting"
  | "disconnected"
  | "unknown";

export interface ImsDisconnectCause {
  code: number;
  extraCode: number;
  message: string | null;
}

export interface PhoneCallState {
  state: "idle" | "ringing" | "offhook" | "unknown";
  number: string;
  callId?: string;
  simSlot: number | null;
  subscriptionId: number | null;
  at: number;
  phase?: PhoneCallPhase;
  precise?: boolean;
  foreground?: string;
  background?: string;
  ringing?: string;
  disconnectCause?: number | null;
  preciseDisconnectCause?: number | null;
  imsDisconnectCause?: ImsDisconnectCause | null;
}

export interface SimCardInfo {
  id: number;
  slot: number;
  displayName: string;
  carrierName: string;
  number: string;
  iccid: string;
  mcc: string;
  mnc: string;
  active: boolean;
  signalLevel: number | null;
  signalDbm: number | null;
  networkType: string;
  serviceState: string;
  phoneAccountReady?: boolean;
  iwlanRegistered?: boolean | null;
  imsRegistered?: boolean | null;
  imsRegistrationTech?: string;
  wifiCallingEnabled?: boolean | null;
  wifiCallingRegistered?: boolean | null;
}

export interface SwitchCapability {
  method: string;
  available: boolean;
  locked: boolean | null;
  reason: string;
}

export interface SwitchSimResult {
  ok: boolean;
  matched: boolean;
  slot: number;
  activeSubId: number | null;
  activeIccid: string;
  detail: string;
  sims: SimCardInfo[];
}

export interface PhoneStatus {
  transportId: string;
  serial: string;
  manufacturer: string;
  model: string;
  androidVersion: string;
  sdkVersion: number;
  batteryLevel: number | null;
  batteryCharging: boolean;
  batteryTemperatureC?: number | null;
  call: PhoneCallState;
  sims: SimCardInfo[];
  simsUnavailable?: boolean;
  defaultVoiceSubId: number | null;
  defaultSmsSubId: number | null;
  bridgeMode?: "live" | "adb";
  mediaActive?: boolean;
  switchCapability?: SwitchCapability;
  updatedAt: number;
}

export interface SmsReceiptItem {
  id: string;
  part: number;
  parts: number;
  resultCode: number;
  deliveryStatus?: number;
  phase: "sent" | "delivered";
}

export interface PhoneAudioDiagnostics {
  receivedFrames: number;
  receivedNonSilent: number;
  writtenFrames: number;
  writtenNonSilent: number;
  queueDrops: number;
  receivedLevel: number;
  writtenLevel: number;
  gate: string;
  mode: number;
  route: number;
  output: number;
  outputFlags: number;
  profileVerified: boolean;
  session: number;
  txReopens: number;
}

export interface SmsMessageItem {
  id: number;
  threadId: number;
  number: string;
  body: string;
  date: number;
  type: number; // 1=inbox, 2=sent, 3=draft, 4=outbox, 5=failed, 6=queued
  subscriptionId: number;
  read: boolean;
}

export interface CallLogItem {
  id: number;
  number: string;
  name: string;
  date: number;
  duration: number; // seconds
  type: number; // 1=incoming, 2=outgoing, 3=missed, 4=voicemail, 5=rejected, 6=blocked
  subscriptionId: number | null;
}

export interface SmsSendResult {
  ok: boolean;
  mode: "direct" | "composer";
  subscriptionId: number | null;
  parts?: number;
  requestId?: string;
  message?: string;
}

export const PHONE_CALL_LABELS: Record<PhoneCallPhase, string> = {
  idle: "空闲",
  ringing: "来电振铃",
  offhook: "通话中",
  dialing: "正在拨号",
  alerting: "对方响铃中",
  active: "已接通",
  holding: "通话保持中",
  incoming: "来电振铃",
  waiting: "来电等待",
  disconnecting: "正在挂断",
  disconnected: "已挂断",
  unknown: "状态未知",
};

export function callPhaseLabel(call: PhoneCallState): string {
  const key = call.phase ?? call.state;
  return PHONE_CALL_LABELS[key] ?? PHONE_CALL_LABELS[call.state] ?? "状态未知";
}

export function normalizePhoneNumber(raw: string): string {
  return raw.trim().replace(/[\s()-]+/g, "");
}

export function isValidDialNumber(raw: string): boolean {
  const cleaned = normalizePhoneNumber(raw);
  return /^\+?[0-9*#]{1,24}$/.test(cleaned);
}

export function isValidSmsNumber(raw: string): boolean {
  const cleaned = normalizePhoneNumber(raw);
  return /^\+?[0-9]{3,24}$/.test(cleaned);
}

/**
 * Parses `adb shell content query` output safely even when text columns (like SMS body)
 * contain commas, equals signs, newlines, or substrings that resemble later column names.
 * When `freeTextKey` is provided, columns before it are located left-to-right and columns
 * after it are located right-to-left via `lastIndexOf`, preventing false boundary splits.
 */
export function parseContentQueryRows(
  output: string,
  keys: readonly string[],
  freeTextKey?: string,
): Record<string, string>[] {
  const trimmed = output.trim();
  if (!trimmed || /^No result found\.?$/i.test(trimmed)) return [];

  const firstKey = keys[0];
  const rowSplitter = firstKey
    ? new RegExp(`(?:^|\\r?\\n)Row:\\s*\\d+\\s+(?=${firstKey}=)`)
    : /(?:^|\r?\n)Row:\s*\d+\s+/;
  const chunks = trimmed.split(rowSplitter).filter(Boolean);
  const rows: Record<string, string>[] = [];
  const freeIndex = freeTextKey ? keys.indexOf(freeTextKey) : -1;

  for (const chunk of chunks) {
    const record: Record<string, string> = {};
    const positions: Array<{ key: string; start: number; valueStart: number }> = [];

    if (freeIndex >= 0) {
      // Left-to-right up to and including freeTextKey
      let cursor = 0;
      for (let i = 0; i <= freeIndex; i++) {
        const key = keys[i]!;
        const prefix = positions.length === 0 ? `${key}=` : `, ${key}=`;
        const idx =
          positions.length === 0 && chunk.startsWith(prefix)
            ? 0
            : chunk.indexOf(prefix, cursor);
        if (idx === -1) continue;
        const valueStart = idx + prefix.length;
        positions.push({ key, start: idx, valueStart });
        cursor = valueStart;
      }

      // Right-to-left for columns after freeTextKey so `, date=` inside body never splits early
      const trailing: Array<{ key: string; start: number; valueStart: number }> = [];
      let rightBound = chunk.length;
      for (let i = keys.length - 1; i > freeIndex; i--) {
        const key = keys[i]!;
        const prefix = `, ${key}=`;
        const idx = chunk.lastIndexOf(prefix, rightBound - 1);
        if (idx === -1 || idx < cursor) continue;
        trailing.unshift({ key, start: idx, valueStart: idx + prefix.length });
        rightBound = idx;
      }
      positions.push(...trailing);
    } else {
      let cursor = 0;
      for (const key of keys) {
        const prefix = positions.length === 0 ? `${key}=` : `, ${key}=`;
        const idx =
          positions.length === 0 && chunk.startsWith(prefix)
            ? 0
            : chunk.indexOf(prefix, cursor);
        if (idx === -1) continue;
        const valueStart = idx + prefix.length;
        positions.push({ key, start: idx, valueStart });
        cursor = valueStart;
      }
    }

    for (let i = 0; i < positions.length; i++) {
      const current = positions[i]!;
      const next = positions[i + 1];
      const rawValue = chunk.slice(
        current.valueStart,
        next ? next.start : chunk.length,
      );
      const value = rawValue.replace(/\r+$/, "");
      record[current.key] = value === "NULL" ? "" : value;
    }

    if (Object.keys(record).length > 0) {
      rows.push(record);
    }
  }

  return rows;
}

export const SMS_QUERY_KEYS = [
  "_id",
  "thread_id",
  "address",
  "body",
  "date",
  "type",
  "sub_id",
  "read",
] as const;

export function parseSmsMessages(output: string): SmsMessageItem[] {
  const rows = parseContentQueryRows(output, SMS_QUERY_KEYS, "body");
  const items: SmsMessageItem[] = [];
  for (const row of rows) {
    const id = Number.parseInt(row._id ?? "", 10);
    if (!Number.isFinite(id) || id <= 0) continue;
    const threadId = Number.parseInt(row.thread_id ?? "0", 10);
    const date = Number.parseInt(row.date ?? "0", 10);
    const type = Number.parseInt(row.type ?? "1", 10);
    const subId = Number.parseInt(row.sub_id ?? "-1", 10);
    items.push({
      id,
      threadId: Number.isFinite(threadId) ? threadId : 0,
      number: (row.address ?? "").trim(),
      body: row.body ?? "",
      date: Number.isFinite(date) ? date : 0,
      type: Number.isFinite(type) ? type : 1,
      subscriptionId: Number.isFinite(subId) ? subId : -1,
      read: row.read === "1",
    });
  }
  return items.sort((a, b) => b.date - a.date || b.id - a.id);
}

export const CALL_LOG_QUERY_KEYS = [
  "_id",
  "number",
  "name",
  "date",
  "duration",
  "type",
  "subscription_id",
] as const;

export function parseCallLog(output: string): CallLogItem[] {
  const rows = parseContentQueryRows(output, CALL_LOG_QUERY_KEYS, "name");
  const items: CallLogItem[] = [];
  for (const row of rows) {
    const id = Number.parseInt(row._id ?? "", 10);
    if (!Number.isFinite(id) || id <= 0) continue;
    const date = Number.parseInt(row.date ?? "0", 10);
    const duration = Number.parseInt(row.duration ?? "0", 10);
    const type = Number.parseInt(row.type ?? "1", 10);
    const subRaw = (row.subscription_id ?? "").trim();
    const parsedSub = /^\d+$/.test(subRaw) ? Number.parseInt(subRaw, 10) : null;
    items.push({
      id,
      number: (row.number ?? "").trim(),
      name: (row.name ?? "").trim(),
      date: Number.isFinite(date) ? date : 0,
      duration: Number.isFinite(duration) ? Math.max(0, duration) : 0,
      type: Number.isFinite(type) ? type : 1,
      subscriptionId: parsedSub,
    });
  }
  return items.sort((a, b) => b.date - a.date || b.id - a.id);
}

export interface SlotSignalInfo {
  level: number | null;
  dbm: number | null;
  networkType: string;
  serviceState: string;
}

export function parseTelephonyRegistry(
  output: string,
  now = Date.now(),
): {
  call: PhoneCallState;
  signalBySlot: Map<number, SlotSignalInfo>;
} {
  const signalBySlot = new Map<number, SlotSignalInfo>();
  let callState: PhoneCallPhase = "idle";
  let callNumber = "";
  let callSlot: number | null = null;
  let observedCallState = false;

  // Split by Phone Id=N sections if present (multi-SIM devices)
  const sections = output.split(/(?=Phone Id=\d+)/);
  for (const section of sections) {
    const slotMatch = section.match(/^Phone Id=(\d+)/);
    const slot = slotMatch ? Number.parseInt(slotMatch[1]!, 10) : 0;

    const stateMatch = section.match(/mCallState=(\d+)/);
    const numMatch = section.match(/mCallIncomingNumber=([^\r\n]*)/);
    if (stateMatch) {
      observedCallState = true;
      const code = Number.parseInt(stateMatch[1]!, 10);
      const parsedNumber = (numMatch?.[1] ?? "").trim();
      const mapped: PhoneCallPhase =
        code === 1 ? "ringing" : code === 2 ? "offhook" : code === 0 ? "idle" : "unknown";
      // Prefer active/ringing slot over idle slot
      if (
        mapped === "ringing" ||
        (mapped === "offhook" && callState !== "ringing") ||
        (callSlot === null && mapped === "idle")
      ) {
        callState = mapped;
        callNumber = parsedNumber && parsedNumber !== "null" ? parsedNumber : "";
        callSlot = mapped === "idle" ? null : slot;
      }
    }

    // Signal level & dBm
    let level: number | null = null;
    const levelMatch =
      section.match(/mSignalStrength=[^\n]*?\blevel=(\d)/i) ??
      section.match(/SignalStrength:\{[^\n]*?\blevel=(\d)/i);
    if (levelMatch) {
      const parsed = Number.parseInt(levelMatch[1]!, 10);
      if (parsed >= 0 && parsed <= 4) level = parsed;
    }

    let dbm: number | null = null;
    const dbmMatch = section.match(/\b(?:rsrp|ssRsrp|dbm)=(-\d{2,3})\b/i);
    if (dbmMatch) {
      const parsed = Number.parseInt(dbmMatch[1]!, 10);
      if (parsed < 0 && parsed > -150) dbm = parsed;
    }

    // Service state & RAT
    let serviceState = "unknown";
    if (/mVoiceRegState=0\b|\bIN_SERVICE\b/.test(section)) {
      serviceState = "in_service";
    } else if (/mVoiceRegState=1\b|\bOUT_OF_SERVICE\b/.test(section)) {
      serviceState = "out_of_service";
    } else if (/mVoiceRegState=2\b|\bEMERGENCY_ONLY\b/.test(section)) {
      serviceState = "emergency_only";
    } else if (/mVoiceRegState=3\b|\bPOWER_OFF\b/.test(section)) {
      serviceState = "power_off";
    }

    let networkType = "UNKNOWN";
    if (/\bNR_SA\b|\bNR_NSA\b|\baccessNetworkTechnology=NR\b|\bNR\b/.test(section)) {
      networkType = "5G";
    } else if (/\bLTE_CA\b|\bLTE\b/.test(section)) {
      networkType = "4G";
    } else if (/\bIWLAN\b/.test(section)) {
      networkType = "Wi-Fi";
    } else if (/\bHSPAP?\b|\bUMTS\b|\bWCDMA\b/.test(section)) {
      networkType = "3G";
    } else if (/\bEDGE\b|\bGPRS\b|\bGSM\b/.test(section)) {
      networkType = "2G";
    }

    if (slotMatch || level !== null || serviceState !== "unknown") {
      signalBySlot.set(slot, { level, dbm, networkType, serviceState });
    }
  }

  return {
    call: {
      state: observedCallState ? callState : "unknown",
      number: callNumber,
      simSlot: callSlot,
      subscriptionId: null,
      at: now,
    },
    signalBySlot,
  };
}

function readAttr(block: string, key: string): string {
  // Matches key=value up to next `, key=` / ` key=` / `}` / newline
  const re = new RegExp(
    `\\b${key}=([^}\\r\\n]*?)(?=,\\s*[a-zA-Z_][a-zA-Z0-9_]*=|\\s+[a-zA-Z_][a-zA-Z0-9_]*=|\\s*}|$)`,
  );
  const m = block.match(re);
  if (!m) return "";
  const val = m[1]!.trim().replace(/,\s*$/, "").replace(/^"(.*)"$/, "$1");
  return val === "null" ? "" : val;
}

export function parseSubscriptions(output: string): {
  sims: SimCardInfo[];
  defaultVoiceSubId: number | null;
  defaultSmsSubId: number | null;
} {
  const voiceMatch = output.match(/defaultVoiceSubId\s*=\s*(\d+)/i);
  const smsMatch = output.match(/defaultSmsSubId\s*=\s*(\d+)/i);
  const defaultVoiceSubId = voiceMatch ? Number.parseInt(voiceMatch[1]!, 10) : null;
  const defaultSmsSubId = smsMatch ? Number.parseInt(smsMatch[1]!, 10) : null;

  const simsById = new Map<number, SimCardInfo>();
  const blockMatches = output.matchAll(
    /\{[^{}]*\}|\[SubscriptionInfo(?:Internal)?:(?:[^\[\]\r\n]|\[[^\[\]\r\n]*\])*\]/g,
  );
  for (const match of blockMatches) {
    const block = match[0].slice(1, -1);
    const id = Number.parseInt(readAttr(block, "id"), 10);
    if (!Number.isFinite(id) || id <= 0) continue;

    const slotRaw = readAttr(block, "simSlotIndex");
    const slot = slotRaw !== "" ? Number.parseInt(slotRaw, 10) : -1;
    const displayName = readAttr(block, "displayName");
    const carrierName = readAttr(block, "carrierName");
    const iccid = readAttr(block, "iccId");
    const number = readAttr(block, "number");
    const mcc = readAttr(block, "mcc");
    const mnc = readAttr(block, "mnc");
    const active = slot >= 0;

    const existing = simsById.get(id);
    if (!existing || (active && !existing.active)) {
      simsById.set(id, {
        id,
        slot,
        displayName: displayName || carrierName || `SIM ${slot >= 0 ? slot + 1 : id}`,
        carrierName,
        number,
        iccid,
        mcc,
        mnc,
        active,
        signalLevel: null,
        signalDbm: null,
        networkType: "UNKNOWN",
        serviceState: active ? "unknown" : "inactive",
      });
    }
  }

  const sims = [...simsById.values()].sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.slot !== b.slot) return a.slot - b.slot;
    return a.id - b.id;
  });

  return { sims, defaultVoiceSubId, defaultSmsSubId };
}

export function parseServiceCallParcelOk(output: string): { ok: boolean; error?: string } {
  const trimmed = output.trim();
  if (!trimmed) return { ok: false, error: "设备未返回结果" };
  if (/SecurityException|Permission Denial|IllegalArgumentException|NullPointerException|RemoteException|Error/i.test(trimmed)) {
    return { ok: false, error: trimmed.slice(0, 200) };
  }
  // A successful void Binder call returns `Result: Parcel(00000000    '....')`
  if (/Result:\s*Parcel\(\s*00000000\b/i.test(trimmed)) {
    return { ok: true };
  }
  return { ok: false, error: trimmed.slice(0, 200) };
}

export function extractVerificationCode(body: string): string | null {
  if (!body) return null;
  const hasHint =
    /(验证码|校验码|动态码|动态密码|确认码|安全码|口令|code|otp|passcode|pin|verify|verification)/i.test(
      body,
    );
  if (!hasHint) return null;
  const patterns = [
    /(?:验证码|校验码|动态码|动态密码|确认码|安全码|口令|code|otp|passcode|pin)\s*(?:为|是|:|：|is)?\s*[「【\["'(\s]*([0-9]{4,8})/i,
    /\b([0-9]{4,8})\b(?=[^0-9]{0,20}(?:验证码|校验码|动态码|有效|minutes|mins|code|otp))/i,
    /(?<![0-9+-])\b([0-9]{4,8})\b(?![0-9-])/,
  ];
  for (const re of patterns) {
    const m = body.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

export function formatRelativeTime(ts: number, nowTs = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return "";
  const now = new Date(nowTs);
  const d = new Date(ts);
  const diffMs = nowTs - ts;
  if (diffMs >= 0 && diffMs < 60_000) return "刚刚";
  if (diffMs >= 0 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;

  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfTarget = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfTarget) / 86_400_000);

  if (dayDiff === 0) return `${hh}:${mm}`;
  if (dayDiff === 1) return `昨天 ${hh}:${mm}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatCallDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "未接通";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}小时${m % 60}分`;
  }
  return m > 0 ? `${m}分${s}秒` : `${s}秒`;
}
