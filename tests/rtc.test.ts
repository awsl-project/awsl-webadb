import { expect, test } from "bun:test";
import {
  H264Packetizer,
  RTCPeerConnection,
  RTCSessionDescription,
  useH264,
  useNACK,
  usePLI,
  useTWCC,
  useTransportWideCC,
} from "werift";
import { createSocket } from "node:dgram";
import {
  CameraQueue,
  EncodedUnitReader,
  FrameSender,
  LossGuard,
  MissingPackets,
  publicDescription,
  SizeLadder,
  receiveCamera,
  resendWindow,
  RtpFrameAssembler,
  sendDisplay,
} from "../src/server/rtc";

const nal = (type: number, size: number) => {
  const bytes = Buffer.alloc(4 + size, 0x55);
  bytes.writeUInt32BE(1);
  bytes[4] = 0x60 | type;
  return bytes;
};
const keyFrame = Buffer.concat([nal(7, 12), nal(8, 6), nal(5, 4000)]);
const deltaFrame = nal(1, 2500);
const unit = (bytes: Buffer, key: boolean, pts: number) => {
  const packet = Buffer.alloc(13 + bytes.length);
  packet[0] = key ? 1 : 0;
  packet.writeBigInt64BE(BigInt(pts), 1);
  packet.writeInt32BE(bytes.length, 9);
  bytes.copy(packet, 13);
  return packet;
};

test("encoder socket data splits into access units across chunk boundaries", () => {
  const data = Buffer.concat([unit(keyFrame, true, 1000), unit(deltaFrame, false, 9000)]);
  const reader = new EncodedUnitReader();
  const units = [];
  for (let i = 0; i < data.length; i += 777)
    units.push(...reader.push(data.subarray(i, i + 777)));
  expect(units.map((item) => [item.key, Number(item.pts), item.bytes.length])).toEqual([
    [true, 1000, keyFrame.length],
    [false, 9000, deltaFrame.length],
  ]);
  expect(units[0]!.bytes.equals(keyFrame)).toBe(true);
  expect(() => reader.push(unit(Buffer.alloc(0), true, 0))).toThrow();
});

test("RTP frames survive reordering and sequence wrap, and resume at a key frame after loss", () => {
  const packetizer = new H264Packetizer({
    maxPayloadSize: 1150,
    inputFormat: "annexb",
    sequenceNumber: 65_533,
  });
  const first = packetizer.packetize(keyFrame, 1000);
  const second = packetizer.packetize(deltaFrame, 2000);
  const third = packetizer.packetize(deltaFrame, 3000);
  const fourth = packetizer.packetize(keyFrame, 4000);
  const assembler = new RtpFrameAssembler(100);
  const got: boolean[] = [];
  const push = (packets: typeof first, now: number) => {
    let lost = false;
    for (const packet of packets) {
      const result = assembler.push(packet, now);
      got.push(...result.frames.map((frame) => frame.key));
      lost ||= result.lost;
    }
    return lost;
  };
  push(first, 0);
  push([second[1]!, second[0]!, ...second.slice(2)], 10);
  expect(got).toEqual([true, false]);
  // One packet never arrives: wait first, then skip and ask for a key frame.
  expect(push(third.slice(1), 20)).toBe(false);
  expect(push(fourth, 200)).toBe(true);
  expect(got).toEqual([true, false, true]);
});

const settings = () => ({
  iceServers: [],
  codecs: {
    video: [useH264({ rtcpFeedback: [useNACK(), usePLI(), useTWCC()] })],
  },
  headerExtensions: { video: [useTransportWideCC()] },
});

test("display video reaches a WebRTC viewer and its requests reach the encoder", async () => {
  const commands: number[] = [];
  let push!: (bytes: Uint8Array) => void;
  let encoderClosed = false;
  let opened = 0;
  const viewer = new RTCPeerConnection(settings());
  const frames: boolean[] = [];
  const assembler = new RtpFrameAssembler();
  let done = Promise.withResolvers<void>();
  const keyRequested = Promise.withResolvers<void>();
  let ssrc = 0;
  viewer.onTrack.subscribe((track) => {
    track.onReceiveRtp.subscribe((packet) => {
      ssrc = packet.header.ssrc;
      frames.push(...assembler.push(packet).frames.map((frame) => frame.key));
      if (frames.length >= 5) done.resolve();
    });
  });
  viewer.addTransceiver("video", { direction: "recvonly" });
  await viewer.setLocalDescription(await viewer.createOffer());
  const session = await sendDisplay(viewer.localDescription!.sdp, async () => (opened++, {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        push = (bytes) => controller.enqueue(bytes);
        push(unit(keyFrame, true, 1_000));
        for (let i = 1; i < 6; i++) push(unit(deltaFrame, false, 1_000 + i * 16_000));
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write(packet) {
        commands.push(packet[0]!);
        if (packet[0] === 2) keyRequested.resolve();
      },
    }),
    close: async () => {
      encoderClosed = true;
    },
  }) as never);
  try {
    await viewer.setRemoteDescription(new RTCSessionDescription(session.answer, "answer"));
    expect(opened).toBe(0);
    session.setActive(true);
    await Promise.race([done.promise, Bun.sleep(6000)]);
    expect(frames.slice(0, 5)).toEqual([true, false, false, false, false]);
    await viewer.getTransceivers()[0]!.receiver.sendRtcpPLI(ssrc);
    await Promise.race([keyRequested.promise, Bun.sleep(3000)]);
    expect(commands).toContain(2);
    // Stopping releases the encoder but keeps the connection for the next motion.
    session.setActive(false);
    await Bun.sleep(50);
    expect(encoderClosed).toBe(true);
    done = Promise.withResolvers<void>();
    frames.length = 0;
    session.setActive(true);
    await Promise.race([done.promise, Bun.sleep(3000)]);
    expect(opened).toBe(2);
    expect(frames[0]).toBe(true);
  } finally {
    await viewer.close();
    session.close();
  }
  await session.closed;
  expect(encoderClosed).toBe(true);
}, 15_000);

test("a malformed WebRTC offer is rejected", async () => {
  await expect(
    receiveCamera("v=0\r\n", async () => ({ keyframe: false })),
  ).rejects.toThrow();
});

test("a late sender skips to a new key frame instead of adding delay", async () => {
  const sent: number[] = [];
  let keyRequests = 0;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sender = new FrameSender(
    (item) => [{ payload: item.bytes, header: { timestamp: Number(item.pts) } } as never],
    async (packet) => {
      sent.push(packet.header.timestamp);
      await blocked;
    },
    () => keyRequests++,
  );
  sender.bitrate = 1_000_000;
  const frame = (pts: number, key = false) => ({ key, pts: BigInt(pts), bytes: Buffer.alloc(60_000) });
  sender.start();
  sender.push(frame(0, true));
  for (let i = 1; i <= 6; i++) sender.push(frame(i));
  expect(keyRequests).toBeGreaterThan(0);
  sender.push(frame(7, true));
  release();
  await Bun.sleep(900);
  expect(sent).toEqual([0, 7]);
});

test("a sudden bandwidth drop limits the rate to what got through", () => {
  const guard = new LossGuard();
  // 10 Mbps sent, four of five packets lost.
  for (let i = 0; i < 400; i++) guard.send(1250, i);
  const lost = Array.from({ length: 400 }, (_, i) => i).filter((i) => i % 5);
  // Packets can simply be late: only a repeated report counts.
  expect(guard.report(lost, 8_000_000, 390)).toBe(false);
  expect(guard.report(lost, 8_000_000, 400)).toBe(true);
  const limit = guard.apply(8_000_000, 401);
  // About 1.6 Mbps got through, but one cut stops at a third of the old rate.
  expect(limit).toBeCloseTo(8_000_000 / 3);
  // Late reports about the same loss do not cut again.
  expect(guard.report(lost, 8_000_000, 500)).toBe(false);
  for (let now = 1500; now < 12_000; now += 100) guard.apply(8_000_000, now);
  expect(guard.apply(8_000_000, 12_000)).toBe(8_000_000);
});

test("ordinary packet loss does not limit the rate", () => {
  const guard = new LossGuard();
  for (let i = 0; i < 400; i++) guard.send(1250, i);
  const lost = Array.from({ length: 20 }, (_, i) => i * 20);
  expect(guard.report(lost, 8_000_000, 390)).toBe(false);
  expect(guard.report(lost, 8_000_000, 400)).toBe(false);
  expect(guard.apply(8_000_000, 401)).toBe(8_000_000);
});

test("loss while the picture needs little does not limit the rate", () => {
  const guard = new LossGuard();
  // 1 Mbps sent although 8 Mbps are allowed.
  for (let i = 0; i < 400; i += 10) guard.send(1250, i);
  const lost = Array.from({ length: 30 }, (_, i) => i);
  guard.report(lost, 8_000_000, 390);
  expect(guard.report(lost, 8_000_000, 400)).toBe(false);
  expect(guard.apply(8_000_000, 401)).toBe(8_000_000);
});

test("the picture shrinks at once on a slow link and grows back when it is stable", () => {
  const ladder = new SizeLadder();
  expect(ladder.update(1_500_000, 0)).toBe(true);
  expect(ladder.side).toBe(1280);
  expect(ladder.update(5_000_000, 100)).toBe(false);
  expect(ladder.update(1_000_000, 200)).toBe(false);
  expect(ladder.update(5_000_000, 300)).toBe(false);
  expect(ladder.update(5_000_000, 2400)).toBe(true);
  expect(ladder.side).toBe(1920);
});

test("packets that can no longer be resent lead to one key frame request", () => {
  const missing = new MissingPackets();
  expect(missing.report([7, 8], 0)).toBe(false);
  expect(missing.report([8], 100)).toBe(false);
  expect(missing.report([8], 300)).toBe(true);
  expect(missing.report([8], 350)).toBe(false);
  expect(missing.report([8], 1100)).toBe(true);
  // A distant viewer gets the resent packet only after a longer round trip.
  const distant = new MissingPackets(resendWindow(342));
  expect(distant.report([8], 0)).toBe(false);
  expect(distant.report([8], 500)).toBe(false);
  expect(distant.report([8], 600)).toBe(true);
});

test("the resend window follows the round trip within limits", () => {
  expect(resendWindow(undefined)).toBe(250);
  expect(resendWindow("900")).toBe(250);
  expect(resendWindow(5)).toBe(250);
  expect(resendWindow(342)).toBe(547);
  expect(resendWindow(60_000)).toBe(1000);
});

test("a key frame request raised while a webcam frame is on its way is kept", async () => {
  const written: boolean[] = [];
  let release!: (result: { keyframe: boolean }) => void;
  let asked = 0;
  const queue = new CameraQueue(
    (_bytes, key) => {
      written.push(key);
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    () => asked++,
    () => {},
  );
  const frame = (key: boolean) => ({ key, bytes: Buffer.alloc(1) });
  queue.push([frame(true)]);
  // The phone is slow: these overflow and are dropped.
  for (let i = 0; i < 16; i++) queue.push([frame(false)]);
  expect(asked).toBe(1);
  release({ keyframe: false });
  await Bun.sleep(0);
  queue.push([frame(false), frame(false)]);
  await Bun.sleep(0);
  expect(written).toEqual([true]);
  queue.push([frame(true), frame(false)]);
  await Bun.sleep(0);
  release({ keyframe: false });
  await Bun.sleep(0);
  expect(written).toEqual([true, true, false]);
});

test("peers that only reach each other by public address connect with a slow STUN server", async () => {
  const stun = createSocket("udp4");
  const replies = new Set<ReturnType<typeof setTimeout>>();
  stun.on("message", (request, from) => {
    // Binding success with the XOR-MAPPED-ADDRESS the request came from, half a second late.
    const reply = Buffer.alloc(32);
    reply.writeUInt16BE(0x0101, 0);
    reply.writeUInt16BE(12, 2);
    request.copy(reply, 4, 4, 20);
    reply.writeUInt16BE(0x0020, 20);
    reply.writeUInt16BE(8, 22);
    reply[25] = 1;
    reply.writeUInt16BE(from.port ^ 0x2112, 26);
    from.address.split(".").forEach((part, i) => {
      reply[28 + i] = Number(part) ^ request[4 + i]!;
    });
    replies.add(setTimeout(() => stun.send(reply, from.port, from.address), 500));
  });
  await new Promise<void>((resolve) => stun.bind(0, "0.0.0.0", resolve));
  const make = () =>
    new RTCPeerConnection({
      ...settings(),
      iceServers: [{ urls: `stun:127.0.0.1:${stun.address().port}` }],
      iceUseIpv6: false,
    });
  const [a, b] = [make(), make()];
  const publicOnly = (sdp?: string) => sdp!.replace(/a=candidate:.* typ host.*\r\n/g, "");
  try {
    a.addTransceiver("video", { direction: "recvonly" });
    await a.setLocalDescription(await a.createOffer());
    const offer = publicOnly(await publicDescription(a));
    expect(offer).toContain("typ srflx");
    await b.setRemoteDescription(new RTCSessionDescription(offer, "offer"));
    await b.setLocalDescription(await b.createAnswer());
    const reply = publicOnly(await publicDescription(b));
    expect(reply).toContain("typ srflx");
    await a.setRemoteDescription(new RTCSessionDescription(reply, "answer"));
    for (let i = 0; i < 100 && a.connectionState !== "connected"; i++) await Bun.sleep(50);
    expect(a.connectionState).toBe("connected");
  } finally {
    await Promise.all([a.close(), b.close()]);
    replies.forEach(clearTimeout);
    stun.close();
  }
}, 12_000);
