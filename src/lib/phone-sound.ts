// Lightweight Web Audio chimes for incoming call & new SMS alerts.
let ctx: AudioContext | null = null;

function ensureContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtx) return null;
  if (!ctx || ctx.state === "closed") ctx = new AudioCtx();
  if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
  return ctx;
}

function beep(freq: number, durationMs: number, delayMs = 0, gainValue = 0.08) {
  const audio = ensureContext();
  if (!audio) return;
  try {
    const start = audio.currentTime + delayMs / 1000;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(gainValue, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + durationMs / 1000);
    osc.connect(gain);
    gain.connect(audio.destination);
    osc.start(start);
    osc.stop(start + durationMs / 1000 + 0.02);
  } catch {
    // Ignore autoplay restrictions before user gesture.
  }
}

export function playPhoneAlertSound(kind: "incoming_call" | "sms" | "offline") {
  if (kind === "incoming_call") {
    beep(660, 220, 0, 0.12);
    beep(880, 260, 260, 0.12);
    beep(660, 220, 620, 0.12);
  } else if (kind === "sms") {
    beep(784, 140, 0, 0.08);
    beep(1046, 180, 160, 0.08);
  } else {
    beep(440, 220, 0, 0.09);
    beep(330, 280, 240, 0.09);
  }
}

export function describeMicrophoneError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "麦克风权限被拒绝，请在浏览器地址栏允许麦克风访问";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "未检测到可用麦克风设备";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "麦克风正被其他应用占用或无法启动";
  }
  return error instanceof Error ? error.message : String(error);
}
