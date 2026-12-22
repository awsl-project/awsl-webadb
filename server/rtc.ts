import type { Adb } from "@yume-chan/adb";
import {
  dePacketizeRtpPackets,
  GccBandwidthEstimator,
  H264Packetizer,
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RTCSessionDescription,
  type RtpPacket,
  useAbsSendTime,
  useH264,
  useNACK,
  usePLI,
  useSdesMid,
  useTransportWideCC,
  useTWCC,
} from "werift";
import { DEFAULT_ICE_SERVERS } from "../shared/mesh/protocol";

const CONNECT_TIMEOUT_MS = 8_000;
const DISCONNECT_GRACE_MS = 5_000;
export const RTC_MIN_BITRATE = 300_000;
export const RTC_START_BITRATE = 4_000_000;
export const RTC_MAX_BITRATE = 12_000_000;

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

/**
 * Rebuilds H.264 access units from RTP. Waits briefly for reordered or retransmitted packets,
 * then gives up on the damaged part and resumes at the next key frame.
 */
export class RtpFrameAssembler {
  private packets = new Map<number, { packet: RtpPacket; at: number }>();
  private next?: number;
  private frame: RtpPacket[] = [];
  private broken = true;

  constructor(private readonly maxWaitMs = 100) {}

  push(packet: RtpPacket, now = performance.now()) {
    const frames: { key: boolean; bytes: Buffer }[] = [];
    let lost = false;
    const sequence = packet.header.sequenceNumber;
    this.next ??= sequence;
    // Later than everything already consumed, modulo the 16-bit sequence space.
    if (((sequence - this.next) & 0xffff) < 0x8000)
      this.packets.set(sequence, { packet, at: now });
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
        if (data.length) frames.push({ key: isKeyframe, bytes: data });
      } catch {
        this.broken = lost = true;
      }
    }
    return { frames, lost };
  }
}

/**
 * werift paces packets one timer tick at a time, and Bun's 1 ms timers fire late, so a busy
 * picture overflowed its 48-packet queue. A rate of 0 turns that off; FrameSender paces instead.
 */
class UnpacedEstimator extends GccBandwidthEstimator {
  override getPacingBitrateBps() {
    return 0;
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
      this.clear();
      this.needKey = true;
      this.requestKey();
      return;
    }
    void this.drain();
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
          // 2.5 times the target rate, as libwebrtc does, in bursts of at most 5 ms.
          const rate = (this.bitrate * 2.5) / 8000;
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

function createPeer() {
  const feedback = [useNACK(), usePLI(), useTWCC()];
  return new RTCPeerConnection({
    iceServers: DEFAULT_ICE_SERVERS,
    iceUseIpv4: true,
    iceUseIpv6: false,
    iceStunGatherTimeout: 1,
    codecs: {
      audio: [],
      video: [
        useH264({ rtcpFeedback: feedback }),
        new RTCRtpCodecParameters({ mimeType: "video/rtx", clockRate: 90_000 }),
      ],
    },
    headerExtensions: {
      audio: [],
      video: [useSdesMid(), useAbsSendTime(), useTransportWideCC()],
    },
    bandwidthEstimator: () => {
      const estimator = new UnpacedEstimator(RTC_START_BITRATE);
      estimator.setBitrates(
        RTC_MIN_BITRATE,
        RTC_START_BITRATE,
        RTC_MAX_BITRATE,
      );
      return estimator;
    },
    // Without limits, repeated requests for the same packets flood a link that is already full.
    retransmissionHistory: {
      maxPackets: 1024,
      durationMs: 250,
      minRetransmitIntervalMs: 80,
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

async function answer(pc: RTCPeerConnection, offer: string) {
  await pc.setRemoteDescription(new RTCSessionDescription(offer, "offer"));
  if (pc.getTransceivers().length !== 1 || pc.getTransceivers()[0]!.kind !== "video")
    throw new Error("WebRTC 请求需要一路视频");
  return async () => {
    await pc.setLocalDescription(await pc.createAnswer());
    // Candidates travel inside the answer. The local ones are there now; wait a little for the
    // public address, but not for every STUN server.
    if (
      pc.iceGatheringState !== "complete" &&
      !pc.localDescription?.sdp.includes("typ srflx")
    )
      await Promise.race([
        pc.iceGatheringStateChange.watch((state) => state === "complete"),
        new Promise((resolve) => setTimeout(resolve, 250)),
      ]).catch(() => undefined);
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw new Error("无法建立 WebRTC 连接");
    return sdp;
  };
}

/** Sends one phone display encoder to a browser and adapts its bitrate to the network. */
export async function sendDisplay(
  offer: string,
  openEncoder: (bitrate: number) => Promise<Adb.Socket>,
): Promise<RtcSession> {
  const pc = createPeer();
  let socket: Adb.Socket | undefined;
  let writer: ReturnType<Adb.Socket["writable"]["getWriter"]> | undefined;
  const session = watch(pc, () => {
    void writer?.abort().catch(() => undefined);
    void Promise.resolve(socket?.close()).catch(() => undefined);
  });
  try {
    const finish = await answer(pc, offer);
    const track = new MediaStreamTrack({ kind: "video" });
    const transceiver = pc.getTransceivers()[0]!;
    transceiver.setDirection("sendonly");
    await transceiver.sender.replaceTrack(track);
    const { sender } = transceiver;

    const command = (kind: number, value: number) => {
      if (!writer || session.isClosed()) return;
      const packet = Buffer.alloc(5);
      packet[0] = kind;
      packet.writeInt32BE(value, 1);
      void writer.write(packet).catch(session.close);
    };
    let keyAt = -Infinity;
    const requestKey = () => {
      const now = performance.now();
      if (now - keyAt < 250) return;
      keyAt = now;
      command(2, 0);
    };
    sender.onKeyFrameRequest.subscribe(requestKey);
    let target = RTC_START_BITRATE;
    let changedAt = -Infinity;
    sender.onAvailableBitrate.subscribe((estimate) => {
      // Leave room for RTP headers and retransmissions.
      const next = Math.round(
        Math.min(RTC_MAX_BITRATE, Math.max(RTC_MIN_BITRATE, estimate * 0.9)),
      );
      const now = performance.now();
      const drop = next < target * 0.9;
      if (!drop && (next < target * 1.08 || now - changedAt < 500)) return;
      target = frames.bitrate = next;
      changedAt = now;
      command(1, next);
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
      (packet) => sender.sendRtp(packet),
      requestKey,
    );
    const pump = async () => {
      socket = await openEncoder(target);
      if (session.isClosed()) {
        await socket.close();
        return;
      }
      writer = socket.writable.getWriter();
      const reader = socket.readable.getReader();
      const units = new EncodedUnitReader();
      while (true) {
        const part = await reader.read();
        if (part.done) return;
        for (const unit of units.push(part.value)) frames.push(unit);
      }
    };
    pc.connectionStateChange.subscribe((state) => {
      if (state === "connected") frames.start();
    });
    // The encoder starts while the path is still being set up, so its first picture is ready.
    void pump()
      .catch((error: unknown) => {
        if (!session.isClosed()) console.error("WebRTC 应用画面中断", error);
      })
      .finally(session.close);
    return { answer: await finish(), ...session };
  } catch (error) {
    session.close();
    throw error;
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
      const queue: { key: boolean; bytes: Buffer }[] = [];
      let sending = false;
      let needKey = false;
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
      const drain = async () => {
        if (sending) return;
        sending = true;
        try {
          while (queue.length && !session.isClosed()) {
            const frame = queue.shift()!;
            if (needKey && !frame.key) {
              askKey();
              continue;
            }
            needKey = (await consume(frame.bytes, frame.key)).keyframe;
            if (needKey) askKey();
          }
        } catch {
          session.close();
        } finally {
          sending = false;
        }
      };
      track.onReceiveRtp.subscribe((packet) => {
        const { frames, lost } = assembler.push(packet);
        if (lost) askKey();
        queue.push(...frames);
        if (queue.length > 15) {
          // The phone is behind: skip ahead instead of adding delay.
          queue.length = 0;
          needKey = true;
          askKey();
        }
        void drain();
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
