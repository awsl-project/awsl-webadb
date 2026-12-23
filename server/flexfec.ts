import { RtpHeader, RtpPacket } from "werift";

const FLEXFEC_FMTP = "repair-window=10000000";
/** Large frames are split: a repair packet reaches 109 sequence numbers, including probes. */
const MAX_FRAME = 96;

/**
 * Repair data for one frame in the FlexFEC-03 format, which browsers can read: the exclusive or
 * of several packets brings back any single one of them, without waiting a round trip.
 */
export function flexfecPayload(ssrc: number, packets: { sequence: number; bytes: Buffer }[]) {
  const base = packets[0]!.sequence;
  const offsets = packets.map(({ sequence }) => (sequence - base) & 0xffff);
  const last = offsets.at(-1)!;
  const headerSize = last < 15 ? 20 : last < 46 ? 24 : 32;
  const length = Math.max(...packets.map(({ bytes }) => bytes.length)) - 12;
  const out = Buffer.alloc(headerSize + length);
  let size = 0;
  for (const { bytes } of packets) {
    out[0]! ^= bytes[0]!;
    out[1]! ^= bytes[1]!;
    size ^= bytes.length - 12;
    for (let i = 4; i < 8; i++) out[i]! ^= bytes[i]!;
    for (let i = 12; i < bytes.length; i++) out[headerSize + i - 12]! ^= bytes[i]!;
  }
  out[0]! &= 0x3f;
  out.writeUInt16BE(size, 2);
  out[8] = 1;
  out.writeUInt32BE(ssrc, 12);
  out.writeUInt16BE(base, 16);
  // Mask bits follow a flag that marks the last part: 15, 31 and 63 bits.
  const bit = (index: number) => {
    out[18 + (index >> 3)]! |= 0x80 >> (index & 7);
  };
  for (const offset of offsets)
    bit(offset < 15 ? 1 + offset : offset < 46 ? 17 + offset - 15 : 49 + offset - 46);
  bit(headerSize === 20 ? 0 : headerSize === 24 ? 16 : 48);
  return out;
}

/** Collects the packets of a frame as the browser sees them and makes its repair packets. */
export class FlexfecEncoder {
  private frame: { sequence: number; bytes: Buffer }[] = [];
  private sequence = Math.floor(Math.random() * 0x8000);

  constructor(
    readonly ssrc: number,
    readonly payloadType: number,
    /** Extensions the browser clears before it repairs, since they differ for every packet. */
    private readonly mutable: Set<number>,
    /** Media packets for each repair packet. */
    private readonly share = 8,
  ) {}

  /** Returns the repair packets to send after this one; none unless they are wanted. */
  add(header: RtpHeader, payload: Buffer, wanted = true) {
    // Bandwidth probes are padding and carry no picture.
    if (header.padding || !payload.length) return [];
    if (!wanted) {
      this.frame = [];
      return [];
    }
    const copy = new RtpHeader(header);
    copy.extensions = header.extensions.map(({ id, payload: value }) => ({
      id,
      payload: this.mutable.has(id) ? Buffer.alloc(value.length) : value,
    }));
    this.frame.push({
      sequence: header.sequenceNumber,
      bytes: new RtpPacket(copy, payload).serialize(),
    });
    if (!header.marker && this.frame.length < MAX_FRAME) return [];
    const packets = this.frame;
    this.frame = [];
    const count = Math.ceil(packets.length / this.share);
    // Neighbours go to different groups, because losses often come in short runs.
    return Array.from({ length: count }, (_, group) => {
      this.sequence = (this.sequence + 1) & 0xffff;
      return {
        header: new RtpHeader({
          version: 2,
          payloadType: this.payloadType,
          sequenceNumber: this.sequence,
          timestamp: header.timestamp,
          ssrc: this.ssrc,
        }),
        payload: flexfecPayload(header.ssrc, packets.filter((_, i) => i % count === group)),
      };
    });
  }
}

/** The format number the browser offered, or undefined when it cannot repair. */
export function flexfecType(offer: string) {
  const match = offer.match(/^a=rtpmap:(\d+) flexfec-03\/90000/im);
  return match ? Number(match[1]) : undefined;
}

/** Announces the repair stream next to the video in an answer. */
export function addFlexfec(sdp: string, media: number, ssrc: number, type: number) {
  const cname = sdp.match(new RegExp(`^a=ssrc:${media} cname:(.*)$`, "m"))?.[1]?.trim() ?? "video";
  return (
    sdp
      .replace(/^(m=video .*?)\s*$/m, `$1 ${type}`)
      .replace(/^(a=rtpmap:.*)$/m, `a=rtpmap:${type} flexfec-03/90000\r\na=fmtp:${type} ${FLEXFEC_FMTP}\r\n$1`)
      .replace(/\s*$/, "\r\n") +
    `a=ssrc-group:FEC-FR ${media} ${ssrc}\r\na=ssrc:${ssrc} cname:${cname}\r\n`
  );
}
