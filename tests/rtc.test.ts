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
import {
  EncodedUnitReader,
  FrameSender,
  receiveCamera,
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
  const viewer = new RTCPeerConnection(settings());
  const frames: boolean[] = [];
  const assembler = new RtpFrameAssembler();
  const done = Promise.withResolvers<void>();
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
  const session = await sendDisplay(viewer.localDescription!.sdp, async () => ({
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
    await Promise.race([done.promise, Bun.sleep(6000)]);
    expect(frames.slice(0, 5)).toEqual([true, false, false, false, false]);
    await viewer.getTransceivers()[0]!.receiver.sendRtcpPLI(ssrc);
    await Promise.race([keyRequested.promise, Bun.sleep(3000)]);
    expect(commands).toContain(2);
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
