import { expect, test } from "bun:test";
import {
  H264Packetizer,
  RTCPeerConnection,
  RTCSessionDescription,
  RtpHeader,
  RtpPacket,
  useH264,
  useNACK,
  usePLI,
  useTWCC,
  useTransportWideCC,
} from "werift";
import { createSocket } from "node:dgram";
import { FlexfecEncoder } from "../server/flexfec";
import {
  ArrivalSpread,
  CameraPacer,
  CameraQueue,
  EncodedUnitReader,
  FrameSender,
  LossGuard,
  MissingPackets,
  PlaybackBuffer,
  publicDescription,
  SizeLadder,
  receiveCamera,
  resendWindow,
  RtpFrameAssembler,
  sendDisplay,
} from "../server/rtc";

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

test("a packet that comes after it was given up makes later losses wait longer", () => {
  const packetizer = new H264Packetizer({ maxPayloadSize: 1150, inputFormat: "annexb" });
  const [first, second, third, fourth, fifth] = [keyFrame, deltaFrame, keyFrame, deltaFrame, deltaFrame]
    .map((bytes, i) => packetizer.packetize(bytes, (i + 1) * 1000));
  const assembler = new RtpFrameAssembler(100);
  const push = (packets: typeof first, now: number) => {
    const results = packets!.map((packet) => assembler.push(packet, now));
    return {
      frames: results.flatMap(({ frames }) => frames).length,
      lost: results.some(({ lost }) => lost),
    };
  };
  push(first, 0);
  push(second!.slice(1), 10);
  expect(push(third, 120)).toEqual({ frames: 1, lost: true });
  // The missing packet needed 150 ms, so the next one gets that time.
  push(second!.slice(0, 1), 160);
  push(fourth!.slice(1), 200);
  expect(push(fifth, 340)).toEqual({ frames: 0, lost: false });
  expect(push(fourth!.slice(0, 1), 350)).toEqual({ frames: 2, lost: false });
});

test("only an unsteady network makes the browser hold frames back, and not for good", () => {
  const steady = new PlaybackBuffer();
  steady.roundTrip = 60;
  steady.uneven(2, 0);
  steady.missing([1, 1, 2], 100);
  expect(steady.delay).toBe(0);
  expect([...steady.extension]).toEqual([0, 0, 0]);

  // Long enough to send a packet again.
  steady.missing([3], 200);
  expect(steady.delay).toBe(90);
  expect([...steady.extension]).toEqual([0, 0x90, 50]);
  steady.uneven(2, 7000);
  expect(steady.delay).toBe(90);
  for (let now = 8300; now < 16_000; now += 100) steady.uneven(2, now);
  expect(steady.delay).toBe(0);

  const uneven = new PlaybackBuffer();
  uneven.uneven(21, 0);
  expect(uneven.delay).toBe(40);
  uneven.uneven(500, 100);
  expect(uneven.delay).toBe(120);
});

test("repair data brings back any single lost packet of a frame", () => {
  const encoder = new FlexfecEncoder(77, 39, new Set([4]));
  for (const count of [1, 5, 20, 60, 96]) {
    const sent = Array.from({ length: count }, (_, i) => {
      const header = new RtpHeader({
        version: 2, payloadType: 98, sequenceNumber: (65_530 + i) & 0xffff, timestamp: 1234,
        ssrc: 5, marker: i === count - 1, extension: true,
        extensions: [
          { id: 4, payload: Buffer.from([i, 1]) },
          { id: 5, payload: Buffer.from([0, 0x90, 50]) },
        ],
      });
      return { header, payload: Buffer.alloc(100 + ((i * 37) % 900), i + 1) };
    });
    const repairs = sent.flatMap(({ header, payload }) => encoder.add(header, payload));
    expect(repairs).toHaveLength(Math.ceil(count / 8));
    // What the browser compares: the packet with the changing extension cleared.
    const seen = sent.map(({ header, payload }) => {
      const copy = new RtpHeader(header);
      copy.extensions = [{ id: 4, payload: Buffer.alloc(2) }, header.extensions[1]!];
      return new RtpPacket(copy, payload).serialize();
    });
    for (const { header, payload } of repairs) {
      expect([header.ssrc, header.payloadType, payload[8], payload.readUInt32BE(12)]).toEqual([77, 39, 1, 5]);
      const base = payload.readUInt16BE(16);
      const covered: number[] = [];
      let at = 18;
      let first = 0;
      for (const size of [2, 4, 8]) {
        const bits = [...payload.subarray(at, at + size)].map((byte) => byte.toString(2).padStart(8, "0")).join("");
        for (let i = 1; i < bits.length; i++)
          if (bits[i] === "1") covered.push((base + first + i - 1 - 65_530) & 0xffff);
        first += bits.length - 1;
        at += size;
        if (bits[0] === "1") break;
      }
      expect(covered.length).toBeGreaterThan(0);
      expect(covered.length).toBeLessThanOrEqual(8);
      const lost = covered[covered.length >> 1]!;
      const others = covered.filter((i) => i !== lost).map((i) => seen[i]!);
      const size = others.reduce((all, bytes) => all ^ (bytes.length - 12), payload.readUInt16BE(2));
      const back = Buffer.alloc(12 + size);
      for (const i of [0, 1]) back[i] = others.reduce((all, bytes) => all ^ bytes[i]!, payload[i]!);
      back[0] = (back[0]! & 0x3f) | 0x80;
      back.writeUInt16BE((65_530 + lost) & 0xffff, 2);
      for (let i = 4; i < 8; i++) back[i] = others.reduce((all, bytes) => all ^ bytes[i]!, payload[i]!);
      back.writeUInt32BE(5, 8);
      for (let i = 0; i < size; i++)
        back[12 + i] = others.reduce((all, bytes) => all ^ (bytes[12 + i] ?? 0), payload[at + i]!);
      expect(back.equals(seen[lost]!)).toBe(true);
    }
  }
  const probe = new RtpHeader({ sequenceNumber: 1, ssrc: 5, marker: true, padding: true });
  expect(encoder.add(probe, Buffer.alloc(0))).toEqual([]);
  const normal = new RtpHeader({ sequenceNumber: 2, ssrc: 5, marker: true });
  expect(encoder.add(normal, Buffer.alloc(9), false)).toEqual([]);
});

test("repair data is only used after a loss on a long round trip", () => {
  const network = new PlaybackBuffer();
  network.roundTrip = 300;
  expect(network.repairs(0)).toBe(false);
  network.loss(100);
  expect(network.repairs(200)).toBe(true);
  // The picture then needs no round trip to recover.
  network.missing([1, 2, 3], 200);
  expect(network.delay).toBe(40);
  expect(network.repairs(20_200)).toBe(false);
  network.loss(21_000);
  // Losses on a full link: more data would only make them worse.
  network.bitrate = 600_000;
  expect(network.repairs(21_000)).toBe(false);
  network.bitrate = 4_000_000;
  expect(network.repairs(21_000)).toBe(true);
  network.roundTrip = 10;
  expect(network.repairs(21_000)).toBe(false);
});

test("the spread of travel times ignores when packets were sent", () => {
  const measure = (late: (i: number) => number) => {
    const arrivals = new ArrivalSpread();
    let sent = 0;
    const packets = Array.from({ length: 100 }, (_, i) => {
      sent += i % 10 ? 1 : 40;
      arrivals.sent(65_500 + i, sent);
      return {
        sequenceNumber: (65_500 + i) & 0xffff,
        received: i % 7 > 0,
        receivedAtMs: i % 7 ? 9_000_000 + sent + late(i) : 0,
      };
    });
    return arrivals.arrived(packets, 0);
  };
  expect(measure(() => 30)).toBe(0);
  expect(measure((i) => (i % 5) * 10)).toBe(40);
});

test("webcam frames that arrive in bunches go out evenly, and steady ones at once", async () => {
  const run = async (hold: number) => {
    const start = performance.now();
    const out: number[] = [];
    const pacer = new CameraPacer((frames) => {
      for (const _ of frames) out.push(performance.now() - start);
    });
    let bunch: { key: boolean; bytes: Buffer; timestamp: number }[] = [];
    for (let i = 0; i < 60; i++) {
      await Bun.sleep(Math.max(0, i * 20 - (performance.now() - start)));
      // The RTP clock wraps in the middle.
      bunch.push({ key: false, bytes: deltaFrame, timestamp: (4_294_967_296 - 54_000 + i * 1800) >>> 0 });
      if (i % 5 < hold) continue;
      pacer.push(bunch);
      bunch = [];
    }
    await Bun.sleep(150);
    pacer.stop();
    const later = out.slice(-30);
    const gaps = later.slice(1).map((time, i) => time - later[i]!);
    return { count: out.length, longest: Math.max(...gaps), delay: later[0]! - 600 };
  };
  const [bunched, steady] = await Promise.all([run(4), run(0)]);
  expect(bunched.count).toBe(60);
  expect(bunched.longest).toBeLessThan(60);
  expect(steady.count).toBe(60);
  expect(steady.delay).toBeLessThan(20);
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
