import type { Adb } from "@yume-chan/adb";
import {
  dePacketizeRtpPackets,
  GccBandwidthEstimator,
  H264Packetizer,
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RTCRtpHeaderExtensionParameters,
  RTCSessionDescription,
  type RtpPacket,
  useAbsSendTime,
  useH264,
  useNACK,
  usePLI,
  useSdesMid,
  useTransportWideCC,
  useTWCC,
  type RTCRtpSender,
  type SentInfo,
  type TransportWideCC,
} from "werift";
import { addFlexfec, FlexfecEncoder, flexfecType } from "./flexfec";
import { DEFAULT_ICE_SERVERS } from "../shared/mesh/protocol";

/** Tells the browser how long to hold frames back. */
const PLAYOUT_DELAY_URI =
  "http://www.webrtc.org/experiments/rtp-hdrext/playout-delay";
/** Round trips below this mean the same local network, which takes a whole frame at once. */
const NEAR_MS = 20;
const CONNECT_TIMEOUT_MS = 12_000;
/** Mobile networks can take most of a second to answer a STUN request. */
const GATHER_TIMEOUT_MS = 1_500;
const DISCONNECT_GRACE_MS = 5_000;
export const RTC_MIN_BITRATE = 300_000;
export const RTC_START_BITRATE = 4_000_000;
export const RTC_MAX_BITRATE = 12_000_000;

/** Packet travel times on a steady network vary by one or two milliseconds. */
const SPREAD_MS = 5;
/** On shorter round trips, sending a packet again is quick enough. */
const REPAIR_MS = 40;
const REPAIR_BITRATE = 1_500_000;
const RESEND_MS = 250;
const WINDOW_MS = 400;
/** Longest wait for a webcam packet; after that a new key frame is quicker. */
const MAX_WAIT_MS = 400;
const MAX_CAMERA_DELAY_MS = 250;
const PROBE_INTERVAL_MS = 3000;
const DISPLAY_SIDES = [
  { side: 1920, min: 2_200_000 },
  { side: 1280, min: 900_000 },
  { side: 854, min: 0 },
];

export interface DisplaySession extends RtcSession {
  /** Starts or stops the phone encoder; the connection stays ready in between. */
  /** `order` lets a request that was overtaken by a newer one be ignored. */
  setActive: (active: boolean, latency?: unknown, order?: unknown) => void;
}

export interface RtcSession {
  id: string;
  answer: string;
  closed: Promise<void>;
  close: () => void;
}

/** Splits the encoder socket into access units: [u8 key][i64 pts][i32 length][bytes]. */
export class EncodedUnitReader {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array) {
    this.buffer = this.buffer.length
      ? Buffer.concat([this.buffer, chunk])
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const units: { key: boolean; pts: bigint; bytes: Buffer }[] = [];
    let offset = 0;
    while (this.buffer.length - offset >= 13) {
      const length = this.buffer.readInt32BE(offset + 9);
      if (length < 1 || length > 8 * 1024 * 1024)
        throw new Error("手机端视频数据无效");
      if (this.buffer.length - offset < 13 + length) break;
      units.push({
        key: this.buffer[offset] === 1,
        pts: this.buffer.readBigInt64BE(offset + 1),
        bytes: Buffer.from(
          this.buffer.subarray(offset + 13, offset + 13 + length),
        ),
      });
      offset += 13 + length;
    }
    if (offset) this.buffer = this.buffer.subarray(offset);
    return units;
  }
}

interface CameraFrame {
  key: boolean;
  bytes: Buffer;
  /** RTP time of the picture, 90 per millisecond. */
  timestamp: number;
}

/**
 * Rebuilds H.264 access units from RTP. Waits briefly for reordered or retransmitted packets,
 * then gives up on the damaged part and resumes at the next key frame.
 */
export class RtpFrameAssembler {
  private packets = new Map<number, { packet: RtpPacket; at: number }>();
  private next?: number;
  private frame: RtpPacket[] = [];
  private broken = true;

  private skippedAt = new Map<number, number>();

  constructor(private maxWaitMs = 100) {}

  push(packet: RtpPacket, now = performance.now()) {
    const frames: CameraFrame[] = [];
    let lost = false;
    const sequence = packet.header.sequenceNumber;
    this.next ??= sequence;
    // Later than everything already consumed, modulo the 16-bit sequence space.
    if (((sequence - this.next) & 0xffff) < 0x8000)
      this.packets.set(sequence, { packet, at: now });
    // It came after all, only later than expected: this network needs more time.
    const skipped = this.skippedAt.get(sequence);
    if (skipped !== undefined) {
      this.skippedAt.delete(sequence);
      this.maxWaitMs = Math.max(this.maxWaitMs, Math.min(MAX_WAIT_MS, (now - skipped) * 1.25));
    }
    while (this.packets.size) {
      const entry = this.packets.get(this.next);
      if (!entry) {
        let oldest = Infinity;
        let nearest = 0xffff;
        for (const [number, item] of this.packets) {
          oldest = Math.min(oldest, item.at);
          nearest = Math.min(nearest, (number - this.next) & 0xffff);
        }
        if (now - oldest < this.maxWaitMs && this.packets.size < 512) break;
        for (const [number, at] of this.skippedAt)
          if (now - at > 2000) this.skippedAt.delete(number);
        for (let i = 0; i < Math.min(nearest, 100); i++)
          this.skippedAt.set((this.next + i) & 0xffff, oldest);
        this.next = (this.next + nearest) & 0xffff;
        this.frame = [];
        this.broken = lost = true;
        continue;
      }
      this.packets.delete(this.next);
      this.next = (this.next + 1) & 0xffff;
      const current = entry.packet;
      if (!current.payload.length) continue; // bandwidth probe padding
      if (
        this.frame.length &&
        this.frame[0]!.header.timestamp !== current.header.timestamp
      )
        this.frame = [];
      this.frame.push(current);
      if (!current.header.marker) continue;
      const packets = this.frame;
      this.frame = [];
      try {
        const { data, isKeyframe } = dePacketizeRtpPackets(
          "MPEG4/ISO/AVC",
          packets,
        );
        if (this.broken && !isKeyframe) {
          lost = true;
          continue;
        }
        this.broken = false;
        if (data.length)
          frames.push({
            key: isKeyframe,
            bytes: data,
            timestamp: current.header.timestamp,
          });
      } catch {
        this.broken = lost = true;
      }
    }
    return { frames, lost };
  }
}

/**
 * How much the travel time of packets varies. Unlike the jitter in receiver reports, this leaves
 * out the uneven rhythm of the encoder.
 */
export class ArrivalSpread {
  private readonly sentAt = new Map<number, number>();
  private travel: { at: number; time: number }[] = [];

  sent(sequence: number, at: number) {
    this.sentAt.set(sequence & 0xffff, at);
    if (this.sentAt.size > 5000)
      this.sentAt.delete(this.sentAt.keys().next().value!);
  }

  /** The clocks differ, so only differences between travel times mean something. */
  arrived(
    packets: { sequenceNumber: number; received: boolean; receivedAtMs: number }[],
    now = performance.now(),
  ) {
    for (const packet of packets) {
      const at = this.sentAt.get(packet.sequenceNumber & 0xffff);
      if (at === undefined || !packet.received) continue;
      this.sentAt.delete(packet.sequenceNumber & 0xffff);
      this.travel.push({ at: now, time: packet.receivedAtMs - at });
    }
    this.travel = this.travel.filter(({ at }) => now - at < 2000);
    if (this.travel.length < 50) return undefined;
    const times = this.travel.map(({ time }) => time).sort((a, b) => a - b);
    const part = (share: number) => times[Math.floor((times.length - 1) * share)]!;
    return part(0.95) - part(0.05);
  }
}

/**
 * werift paces packets one timer tick at a time, and Bun's 1 ms timers fire late, so a busy
 * picture overflowed its 48-packet queue. A rate of 0 turns that off; FrameSender paces instead.
 */
class UnpacedEstimator extends GccBandwidthEstimator {
  private readonly arrivals = new ArrivalSpread();
  /** Called with the spread of packet travel times whenever the browser reports arrivals. */
  spread?: (milliseconds: number) => void;
  /** Called when packets did not arrive, also when repair data makes up for them. */
  lost?: () => void;

  override rtpPacketSent(info: SentInfo) {
    this.arrivals.sent(info.wideSeq, info.sentAtMs);
    super.rtpPacketSent(info);
  }

  override receiveTWCC(feedback: TransportWideCC) {
    const packets = feedback.packetResults;
    if (packets.some(({ received }) => !received)) this.lost?.();
    const spread = this.arrivals.arrived(packets);
    if (spread !== undefined) this.spread?.(spread);
    super.receiveTWCC(feedback);
  }

  override getPacingBitrateBps() {
    return 0;
  }

  /**
   * Checks for free bandwidth with one short burst. Growth alone is about 8% a second. The
   * controller probes when its maximum rises, so lower it to the present rate first.
   */
  probeUp() {
    // Zero until the first feedback; the controller's own start-up probes are running then.
    if (!this.availableBitrate) return;
    const current = Math.max(RTC_MIN_BITRATE, this.availableBitrate);
    if (current >= RTC_MAX_BITRATE * 0.8) return;
    this.setBitrates(RTC_MIN_BITRATE, 0, current);
    this.setBitrates(
      RTC_MIN_BITRATE,
      0,
      Math.min(RTC_MAX_BITRATE, current * 2.5),
    );
  }
}

interface EncodedUnit {
  key: boolean;
  pts: bigint;
  bytes: Buffer;
}

/** Sends access units in order, spread over a few milliseconds, and skips ahead when late. */
export class FrameSender {
  private queue: EncodedUnit[] = [];
  private queuedBytes = 0;
  private sending = false;
  private needKey = true;
  private started = false;
  bitrate = RTC_START_BITRATE;
  near = false;

  constructor(
    private readonly packetize: (unit: EncodedUnit) => RtpPacket[],
    private readonly send: (packet: RtpPacket) => Promise<void>,
    private readonly requestKey: () => void,
  ) {}

  /** The path is ready; units captured while connecting go out first. */
  start() {
    this.started = true;
    void this.drain();
  }

  push(unit: EncodedUnit) {
    if (unit.key) {
      // Nothing before a key frame is needed any more.
      if (!this.started) this.clear();
      this.needKey = false;
    } else if (this.needKey) {
      this.requestKey();
      return;
    }
    this.queue.push(unit);
    this.queuedBytes += unit.bytes.length;
    // More than about 300 ms behind (but always room for one large key frame).
    if (
      this.queue.length > 2 &&
      this.queuedBytes > Math.max(150_000, (this.bitrate / 8) * 0.3)
    ) {
      this.reset();
      this.requestKey();
      return;
    }
    void this.drain();
  }

  /** Drops everything not sent yet and waits for a new key frame. */
  reset() {
    this.clear();
    this.needKey = true;
  }

  private clear() {
    this.queue = [];
    this.queuedBytes = 0;
  }

  private async drain() {
    if (this.sending || !this.started) return;
    this.sending = true;
    try {
      let credit = 0;
      let last = performance.now();
      while (this.queue.length) {
        const unit = this.queue.shift()!;
        this.queuedBytes -= unit.bytes.length;
        for (const packet of this.packetize(unit)) {
          // Five times the target rate, twice what libwebrtc uses, in bursts of at most 5 ms: a
          // large frame arrives a screen refresh earlier. A nearby browser gets it at once.
          const rate = (this.bitrate * (this.near ? 25 : 5)) / 8000;
          const burst = Math.max(12_000, rate * 5);
          while (true) {
            const now = performance.now();
            credit = Math.min(burst, credit + (now - last) * rate);
            last = now;
            if (credit > 0) break;
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          credit -= packet.payload.length;
          await this.send(packet);
        }
      }
    } finally {
      this.sending = false;
    }
  }
}

/**
 * Reacts to a sudden loss of bandwidth faster than the estimator: when many of the packets just
 * sent are reported missing, the rate that did get through becomes a limit, which then relaxes.
 * Mobile links deliver packets late or out of order, so one report alone does not count as loss,
 * and neither does anything while the picture needs far less than the rate it may use.
 */
export class LossGuard {
  private sent: { at: number; bytes: number }[] = [];
  private lost = new Map<number, number>();
  private reported = new Map<number, number>();
  private limit = Infinity;
  private changedAt = -Infinity;

  send(bytes: number, now = performance.now()) {
    this.sent.push({ at: now, bytes });
    while (now - this.sent[0]!.at > WINDOW_MS) this.sent.shift();
  }

  /** Returns true when the limit just dropped. */
  report(sequences: number[], target: number, now = performance.now()) {
    // Reports about packets sent before the last cut still trickle in.
    if (now - this.changedAt < WINDOW_MS) return false;
    for (const sequence of sequences)
      if (!this.reported.has(sequence)) this.reported.set(sequence, now);
      else if (!this.lost.has(sequence)) this.lost.set(sequence, now);
    for (const [sequence, at] of this.reported)
      if (now - at > 2000) this.reported.delete(sequence);
    for (const [sequence, at] of this.lost)
      if (now - at > WINDOW_MS) this.lost.delete(sequence);
    const recent = this.sent.filter((packet) => now - packet.at <= WINDOW_MS);
    const ratio = Math.min(0.9, this.lost.size / Math.max(1, recent.length));
    if (this.lost.size < 20 || ratio < 0.2) return false;
    const bits = recent.reduce((total, packet) => total + packet.bytes * 8, 0);
    const rate = (bits / WINDOW_MS) * 1000;
    if (rate < target * 0.5) return false;
    // One cut never takes more than two thirds: a short window can overstate the loss.
    this.limit = Math.max(
      RTC_MIN_BITRATE,
      Math.min(this.limit, target) / 3,
      rate * (1 - ratio) * 0.8,
    );
    this.changedAt = now;
    this.lost.clear();
    this.sent = [];
    return true;
  }

  /** A probe showed that the bandwidth is back. */
  release() {
    this.limit = Infinity;
  }

  /** Applies the limit to the estimator's rate and raises it by a quarter every second. */
  apply(estimate: number, now = performance.now()) {
    if (this.limit === Infinity) return estimate;
    if (now - this.changedAt > 1000) {
      this.limit *= 1.25;
      this.changedAt = now;
      if (this.limit > estimate * 1.5) this.limit = Infinity;
    }
    return Math.min(estimate, this.limit);
  }
}

/**
 * Notices packets the viewer still misses after they became too old to send again. Browsers wait
 * about three seconds before they ask for a key frame themselves.
 */
export class MissingPackets {
  private readonly since = new Map<number, number>();
  private askedAt = -Infinity;

  constructor(private readonly resendMs = RESEND_MS) {}

  /** Returns true when only a new key frame can repair the picture. */
  report(sequences: number[], now = performance.now()) {
    let beyondRepair = false;
    for (const sequence of sequences) {
      const first = this.since.get(sequence);
      if (first === undefined) this.since.set(sequence, now);
      else if (now - first > this.resendMs) beyondRepair = true;
    }
    for (const [sequence, first] of this.since)
      if (now - first > 5000) this.since.delete(sequence);
    if (!beyondRepair || now - this.askedAt < 700) return false;
    this.askedAt = now;
    return true;
  }
}

/**
 * Picks how long the browser holds frames back. A steady network needs nothing, and touches feel
 * best that way. Lost or uneven packets make the picture stop and jump, so frames then wait long
 * enough for a packet to be sent again.
 */
export class PlaybackBuffer {
  /** Milliseconds, a multiple of 10. */
  delay = 0;
  roundTrip = 0;
  bitrate = RTC_START_BITRATE;
  private lost = new Map<number, number>();
  private spread = 0;
  private lostAt = -Infinity;
  private neededAt = -Infinity;

  /** Packets the browser asked for again. */
  missing(sequences: number[], now = performance.now()) {
    for (const sequence of sequences)
      if (!this.lost.has(sequence)) this.lost.set(sequence, now);
    this.update(now);
  }

  /** Some packets did not arrive. */
  loss(now = performance.now()) {
    this.lostAt = now;
  }

  /**
   * Repair data costs bandwidth, so use it only where sending again takes long. A full link loses
   * packets too, and more data would make that worse.
   */
  repairs(now = performance.now()) {
    return (
      this.roundTrip >= REPAIR_MS &&
      this.bitrate >= REPAIR_BITRATE &&
      now - this.lostAt < 20_000
    );
  }

  /** How much packet travel times vary, in milliseconds. */
  uneven(spread: number, now = performance.now()) {
    this.spread = spread;
    this.update(now);
  }

  private update(now: number) {
    for (const [sequence, at] of this.lost)
      if (now - at > 5000) this.lost.delete(sequence);
    // Repair data travels right behind the picture; sending again takes a round trip.
    const again = this.repairs(now) ? 0 : this.roundTrip + 30;
    const repair = this.lost.size >= 3 ? Math.max(40, again) : 0;
    const uneven = this.spread > SPREAD_MS ? this.spread * 1.5 : 0;
    const wanted = Math.min(120, Math.ceil(Math.max(repair, uneven) / 10) * 10);
    if (wanted && wanted >= this.delay) {
      this.delay = wanted;
      this.neededAt = now;
    } else if (this.delay && now - this.neededAt > 8000) {
      // Shrinks in small steps: the picture runs slightly faster instead of jumping.
      this.delay = Math.max(wanted, this.delay - 20);
      this.neededAt = now - 7000;
    }
  }

  /** Shortest and longest delay, 12 bits each, in units of 10 ms. */
  get extension() {
    return this.delay
      ? Buffer.from([this.delay / 160, ((this.delay / 10) & 15) << 4, 50])
      : Buffer.alloc(3);
  }
}

/** Picks the longest side for a bitrate; steps down at once and back up only when it is stable. */
export class SizeLadder {
  side = DISPLAY_SIDES[0]!.side;
  private roomSince?: number;

  update(bitrate: number, now = performance.now()) {
    const current = DISPLAY_SIDES.findIndex((step) => step.side === this.side);
    const fit = DISPLAY_SIDES.findIndex((step) => bitrate >= step.min);
    if (fit > current) {
      this.side = DISPLAY_SIDES[fit]!.side;
      this.roomSince = undefined;
      return true;
    }
    if (!current || bitrate < DISPLAY_SIDES[current - 1]!.min * 1.4) {
      this.roomSince = undefined;
      return false;
    }
    this.roomSince ??= now;
    if (now - this.roomSince < 2000) return false;
    this.side = DISPLAY_SIDES[current - 1]!.side;
    this.roomSince = undefined;
    return true;
  }
}

/** A request for a lost packet arrives a round trip after it was sent, so keep packets longer. */
export function resendWindow(latency: unknown) {
  const roundTrip = typeof latency === "number" && latency > 0 ? latency : 0;
  return Math.round(Math.min(1000, Math.max(RESEND_MS, roundTrip * 1.6)));
}

function createPeer(
  created?: (estimator: UnpacedEstimator) => void,
  resendMs = RESEND_MS,
) {
  const feedback = [useNACK(), usePLI(), useTWCC()];
  return new RTCPeerConnection({
    iceServers: DEFAULT_ICE_SERVERS,
    iceUseIpv4: true,
    iceUseIpv6: false,
    iceStunGatherTimeout: GATHER_TIMEOUT_MS / 1000,
    codecs: {
      audio: [],
      video: [
        useH264({ rtcpFeedback: feedback }),
        new RTCRtpCodecParameters({ mimeType: "video/rtx", clockRate: 90_000 }),
      ],
    },
    headerExtensions: {
      audio: [],
      video: [
        useSdesMid(),
        useAbsSendTime(),
        useTransportWideCC(),
        new RTCRtpHeaderExtensionParameters({ uri: PLAYOUT_DELAY_URI }),
      ],
    },
    bandwidthEstimator: () => {
      const estimator = new UnpacedEstimator(RTC_START_BITRATE);
      estimator.setBitrates(
        RTC_MIN_BITRATE,
        RTC_START_BITRATE,
        RTC_MAX_BITRATE,
      );
      created?.(estimator);
      return estimator;
    },
    // Without limits, repeated requests for the same packets flood a link that is already full.
    retransmissionHistory: {
      maxPackets: 1024,
      durationMs: resendMs,
      minRetransmitIntervalMs: Math.round(resendMs / 3),
    },
  });
}

/** Ends the session when the peer never connects, fails, or stays disconnected. */
function watch(pc: RTCPeerConnection, cleanup: () => void) {
  let done = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    cleanup();
    void pc.close().catch(() => undefined);
    resolveClosed();
  };
  timer = setTimeout(close, CONNECT_TIMEOUT_MS);
  pc.connectionStateChange.subscribe((state) => {
    clearTimeout(timer);
    if (state === "failed" || state === "closed") close();
    else if (state !== "connected")
      timer = setTimeout(
        close,
        state === "disconnected" ? DISCONNECT_GRACE_MS : CONNECT_TIMEOUT_MS,
      );
  });
  return { id: crypto.randomUUID(), closed, close, isClosed: () => done };
}

/**
 * Candidates travel inside the SDP and none can follow, so wait for the first public address, but
 * not for every STUN server.
 */
export async function publicDescription(pc: RTCPeerConnection) {
  const until = performance.now() + GATHER_TIMEOUT_MS;
  while (
    pc.iceGatheringState !== "complete" &&
    !pc.localDescription?.sdp.includes("typ srflx") &&
    performance.now() < until
  )
    await new Promise((resolve) => setTimeout(resolve, 20));
  return pc.localDescription?.sdp;
}

async function answer(pc: RTCPeerConnection, offer: string) {
  await pc.setRemoteDescription(new RTCSessionDescription(offer, "offer"));
  if (pc.getTransceivers().length !== 1 || pc.getTransceivers()[0]!.kind !== "video")
    throw new Error("WebRTC 请求需要一路视频");
  return async () => {
    await pc.setLocalDescription(await pc.createAnswer());
    const sdp = await publicDescription(pc);
    if (!sdp) throw new Error("无法建立 WebRTC 连接");
    return sdp;
  };
}

/** werift has no repair data, so add it where packets have their final numbers. */
function sendRepairs(sender: RTCRtpSender, encoder: FlexfecEncoder, wanted: () => boolean) {
  const transport = sender.dtlsTransport;
  const send = transport.sendRtpWithMeta.bind(transport);
  transport.sendRtpWithMeta = async (payload, header) => {
    const repairs =
      header.ssrc === sender.ssrc ? encoder.add(header, payload, wanted()) : [];
    const sent = await send(payload, header);
    for (const repair of repairs) await send(repair.payload, repair.header);
    return sent;
  };
}

/**
 * Connects one browser to one phone display. The encoder runs only while the picture is wanted,
 * and its bitrate and size follow the network.
 */
export async function sendDisplay(
  offer: string,
  openEncoder: (bitrate: number, maxSide: number) => Promise<Adb.Socket>,
  latency?: unknown,
): Promise<DisplaySession> {
  const resendMs = resendWindow(latency);
  let estimator: UnpacedEstimator | undefined;
  const pc = createPeer((created) => {
    estimator = created;
  }, resendMs);
  let encoder: AbortController | undefined;
  let writer: ReturnType<Adb.Socket["writable"]["getWriter"]> | undefined;
  const session = watch(pc, () => encoder?.abort());
  try {
    const finish = await answer(pc, offer);
    const track = new MediaStreamTrack({ kind: "video" });
    const transceiver = pc.getTransceivers()[0]!;
    transceiver.setDirection("sendonly");
    await transceiver.sender.replaceTrack(track);
    const { sender } = transceiver;

    const command = (kind: number, value: number) => {
      if (!writer) return;
      const packet = Buffer.alloc(5);
      packet[0] = kind;
      packet.writeInt32BE(value, 1);
      const failing = encoder;
      void writer.write(packet).catch(() => failing?.abort());
    };
    let keyAt = -Infinity;
    const requestKey = () => {
      const now = performance.now();
      if (now - keyAt < 250) return;
      keyAt = now;
      command(2, 0);
    };
    sender.onKeyFrameRequest.subscribe(requestKey);

    const guard = new LossGuard();
    const missing = new MissingPackets(resendMs);
    const ladder = new SizeLadder();
    const playback = new PlaybackBuffer();
    if (typeof latency === "number") playback.roundTrip = latency;
    if (estimator)
      Object.assign(estimator, {
        spread: (milliseconds: number) => playback.uneven(milliseconds),
        lost: () => playback.loss(),
      });
    let estimate = RTC_START_BITRATE;
    let target = RTC_START_BITRATE;
    let changedAt = -Infinity;
    let calmSince = performance.now();
    const adapt = () => {
      const now = performance.now();
      playback.bitrate = guard.apply(estimate, now);
      // Leave room for RTP headers and retransmissions, and for repair data while it is sent.
      const share = playback.repairs(now) ? 0.78 : 0.9;
      const next = Math.round(
        Math.min(
          RTC_MAX_BITRATE,
          Math.max(RTC_MIN_BITRATE, playback.bitrate * share),
        ),
      );
      if (now - calmSince > PROBE_INTERVAL_MS) {
        calmSince = now;
        estimator?.probeUp();
      }
      if (ladder.update(next, now)) command(3, ladder.side);
      const drop = next < target * 0.9;
      if (drop) calmSince = now;
      if (!drop && (next < target * 1.08 || now - changedAt < 500)) return;
      target = frames.bitrate = next;
      changedAt = now;
      command(1, next);
    };
    sender.onAvailableBitrate.subscribe((bitrate) => {
      // Only a successful probe raises the estimate this much at once.
      if (bitrate > estimate * 1.3) guard.release();
      estimate = bitrate;
      adapt();
    });
    sender.onGenericNack.subscribe((nack) => {
      playback.missing(nack.lost);
      if (missing.report(nack.lost)) requestKey();
      if (!guard.report(nack.lost, target)) return;
      // What is still queued was made for the old rate.
      frames.reset();
      adapt();
      requestKey();
    });

    const packetizer = new H264Packetizer({
      maxPayloadSize: 1150,
      inputFormat: "annexb",
    });
    const frames = new FrameSender(
      (unit) =>
        packetizer.packetize(
          unit.bytes,
          Number(((unit.pts * 9n) / 100n) & 0xffffffffn),
          { isKeyframe: unit.key },
        ),
      (packet) => {
        guard.send(packet.payload.length);
        // Left alone, browsers always smooth video, which makes touches feel late.
        const playout = transceiver.headerExtensions.find(
          ({ uri }) => uri === PLAYOUT_DELAY_URI,
        );
        if (playout) {
          packet.header.extension = true;
          packet.header.extensions.push({
            id: playout.id,
            payload: playback.extension,
          });
        }
        return sender.sendRtp(packet);
      },
      requestKey,
    );
    const pump = async (signal: AbortSignal) => {
      const socket = await openEncoder(target, ladder.side);
      const output = socket.writable.getWriter();
      const stop = () => {
        void output.abort().catch(() => undefined);
        void Promise.resolve(socket.close()).catch(() => undefined);
      };
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      writer = output;
      const reader = socket.readable.getReader();
      const units = new EncodedUnitReader();
      while (!signal.aborted) {
        const part = await reader.read();
        if (part.done) return;
        if (signal.aborted) return;
        for (const unit of units.push(part.value)) frames.push(unit);
        adapt();
      }
    };
    let lastOrder = 0;
    const setActive = (active: boolean, latency?: unknown, order?: unknown) => {
      if (typeof order === "number") {
        if (order < lastOrder) return;
        lastOrder = order;
      }
      if (session.isClosed() || active === !!encoder) return;
      frames.reset();
      frames.near = typeof latency === "number" && latency < NEAR_MS;
      if (typeof latency === "number") playback.roundTrip = latency;
      if (!active) {
        const running = encoder;
        encoder = writer = undefined;
        running?.abort();
        return;
      }
      const current = (encoder = new AbortController());
      void pump(current.signal)
        .catch((error: unknown) => {
          if (!current.signal.aborted)
            console.error("WebRTC 应用画面中断", error);
        })
        .finally(() => {
          // The encoder ended by itself: the browser reconnects or falls back.
          if (encoder === current) session.close();
          else current.abort();
        });
    };
    pc.connectionStateChange.subscribe((state) => {
      if (state === "connected") frames.start();
    });
    let sdp = await finish();
    const repairType = flexfecType(offer);
    if (repairType !== undefined) {
      const repairSsrc = (sender.ssrc ^ 0x5a5a5a5a) >>> 0;
      sendRepairs(
        sender,
        new FlexfecEncoder(
          repairSsrc,
          repairType,
          new Set(
            transceiver.headerExtensions
              .filter(({ uri }) => /abs-send-time|transport-wide-cc/.test(uri))
              .map(({ id }) => id),
          ),
        ),
        () => playback.repairs(),
      );
      sdp = addFlexfec(sdp, sender.ssrc, repairSsrc, repairType);
    }
    return { answer: sdp, ...session, setActive };
  } catch (error) {
    session.close();
    throw error;
  }
}

/** Hands webcam frames to the phone one at a time, and skips to a key frame when it falls behind. */
export class CameraQueue {
  private queue: { key: boolean; bytes: Buffer }[] = [];
  private sending = false;
  private needKey = false;
  private skips = 0;
  private stopped = false;

  constructor(
    private readonly consume: (
      bytes: Buffer,
      key: boolean,
    ) => Promise<{ keyframe: boolean }>,
    private readonly askKey: () => void,
    private readonly failed: () => void,
  ) {}

  push(frames: { key: boolean; bytes: Buffer }[]) {
    this.queue.push(...frames);
    if (this.queue.length > 15) {
      // The phone is behind: skip ahead instead of adding delay.
      this.queue.length = 0;
      this.needKey = true;
      this.skips++;
      this.askKey();
    }
    void this.drain();
  }

  stop() {
    this.stopped = true;
    this.queue.length = 0;
  }

  private async drain() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length && !this.stopped) {
        const frame = this.queue.shift()!;
        if (this.needKey && !frame.key) {
          this.askKey();
          continue;
        }
        const { skips } = this;
        const { keyframe } = await this.consume(frame.bytes, frame.key);
        // Frames skipped while this one was on its way still need a key frame.
        if (keyframe || skips === this.skips) this.needKey = keyframe;
        if (keyframe) this.askKey();
      }
    } catch {
      this.failed();
    } finally {
      this.sending = false;
    }
  }
}

/**
 * Evens out webcam frames that arrive in bunches. The phone shows each frame at once, so this
 * holds them back about as long as the late ones need; on a steady network that is nothing.
 */
export class CameraPacer {
  private waiting: { frame: CameraFrame; at: number }[] = [];
  private late: { at: number; time: number }[] = [];
  private newest?: number;
  private captured = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly release: (frames: CameraFrame[]) => void) {}

  push(frames: CameraFrame[], now = performance.now()) {
    for (const frame of frames) {
      // The RTP clock wraps around about every 13 hours.
      this.captured += ((frame.timestamp - (this.newest ?? frame.timestamp)) | 0) / 90;
      this.newest = frame.timestamp;
      this.late.push({ at: now, time: now - this.captured });
      this.late = this.late.filter(({ at }) => now - at < 5000);
      const times = this.late.map(({ time }) => time).sort((a, b) => a - b);
      const usual = times[Math.floor((times.length - 1) * 0.97)]! - times[0]!;
      const delay = usual > 12 ? Math.min(MAX_CAMERA_DELAY_MS, usual) : 0;
      this.waiting.push({ frame, at: times[0]! + this.captured + delay });
    }
    this.flush(now);
  }

  stop() {
    clearTimeout(this.timer);
    this.waiting = [];
  }

  private flush(now = performance.now()) {
    clearTimeout(this.timer);
    let due = 0;
    // Timers fire up to a millisecond early or late.
    while (due < this.waiting.length && this.waiting[due]!.at <= now + 1) due++;
    if (due) this.release(this.waiting.splice(0, due).map(({ frame }) => frame));
    if (this.waiting.length)
      this.timer = setTimeout(() => this.flush(), this.waiting[0]!.at - now);
  }
}

/** Receives the browser webcam and hands over complete access units in order. */
export async function receiveCamera(
  offer: string,
  consume: (bytes: Buffer, key: boolean) => Promise<{ keyframe: boolean }>,
): Promise<RtcSession> {
  const pc = createPeer();
  const session = watch(pc, () => undefined);
  try {
    pc.onTrack.subscribe((track) => {
      const assembler = new RtpFrameAssembler();
      let askedAt = -Infinity;
      const askKey = () => {
        const now = performance.now();
        const ssrc = track.ssrc;
        if (ssrc === undefined || now - askedAt < 300) return;
        askedAt = now;
        void pc
          .getTransceivers()[0]
          ?.receiver.sendRtcpPLI(ssrc)
          .catch(() => undefined);
      };
      const queue = new CameraQueue(consume, askKey, session.close);
      const pacer = new CameraPacer((frames) => queue.push(frames));
      session.closed.then(() => {
        pacer.stop();
        queue.stop();
      });
      track.onReceiveRtp.subscribe((packet) => {
        const { frames, lost } = assembler.push(packet);
        if (lost) askKey();
        if (frames.length) pacer.push(frames);
      });
    });
    const finish = await answer(pc, offer);
    pc.getTransceivers()[0]?.setDirection("recvonly");
    return { answer: await finish(), ...session };
  } catch (error) {
    session.close();
    throw error;
  }
}
