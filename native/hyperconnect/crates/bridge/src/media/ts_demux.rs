//! Pure-Rust MPEG-TS demuxer for WFD screen streams.
//!
//! Extracts:
//! - H.264 Annex-B Access Units framed as `[0x01][u8 key][i64 pts_us BE][i32 len BE][bytes]`
//!   (the payload after the leading `0x01` matches WebADB `EncodedUnitReader` byte-for-byte).
//! - Raw AAC ADTS frames framed as `[0x02][bytes]`.

pub const MEDIA_KIND_VIDEO: u8 = 0x01;
pub const MEDIA_KIND_AUDIO: u8 = 0x02;

const TS_PACKET_SIZE: usize = 188;
const STREAM_TYPE_H264: u8 = 0x1B;
const STREAM_TYPE_AAC_ADTS: u8 = 0x0F;

#[derive(Default)]
struct PesBuffer {
    pts_us: i64,
    data: Vec<u8>,
    active: bool,
}

pub struct TsDemuxer {
    pmt_pid: Option<u16>,
    video_pid: Option<u16>,
    audio_pid: Option<u16>,
    video_pes: PesBuffer,
    audio_pes: PesBuffer,
}

impl Default for TsDemuxer {
    fn default() -> Self {
        Self {
            pmt_pid: None,
            video_pid: None,
            audio_pid: None,
            video_pes: PesBuffer::default(),
            audio_pes: PesBuffer::default(),
        }
    }
}

impl TsDemuxer {
    /// Feed a slice of one or more 188-byte MPEG-TS packets and collect emitted media frames.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        for pkt in bytes.chunks_exact(TS_PACKET_SIZE) {
            if pkt[0] != 0x47 {
                continue;
            }
            let pusi = (pkt[1] & 0x40) != 0;
            let pid = (((pkt[1] & 0x1F) as u16) << 8) | (pkt[2] as u16);
            let afc = (pkt[3] >> 4) & 0x03;
            if afc == 0 || afc == 2 {
                continue; // no payload
            }
            let mut offset = 4usize;
            if afc == 3 {
                let af_len = pkt[4] as usize;
                offset = 5 + af_len;
            }
            if offset >= TS_PACKET_SIZE {
                continue;
            }
            let payload = &pkt[offset..];

            if pid == 0 {
                if pusi {
                    self.parse_pat(payload);
                }
                continue;
            }
            if Some(pid) == self.pmt_pid {
                if pusi {
                    self.parse_pmt(payload);
                }
                continue;
            }
            if Some(pid) == self.video_pid {
                if pusi {
                    if let Some(frame) = Self::flush_video(&mut self.video_pes) {
                        out.push(frame);
                    }
                    Self::start_pes(&mut self.video_pes, payload);
                } else if self.video_pes.active {
                    self.video_pes.data.extend_from_slice(payload);
                }
                continue;
            }
            if Some(pid) == self.audio_pid {
                if pusi {
                    if let Some(frame) = Self::flush_audio(&mut self.audio_pes) {
                        out.push(frame);
                    }
                    Self::start_pes(&mut self.audio_pes, payload);
                } else if self.audio_pes.active {
                    self.audio_pes.data.extend_from_slice(payload);
                }
            }
        }
        out
    }

    fn parse_pat(&mut self, payload: &[u8]) {
        if payload.is_empty() {
            return;
        }
        let pointer = payload[0] as usize;
        let start = 1 + pointer;
        if start + 8 > payload.len() {
            return;
        }
        let sec = &payload[start..];
        if sec[0] != 0x00 {
            return;
        }
        let section_len = (((sec[1] & 0x0F) as usize) << 8) | (sec[2] as usize);
        let end = (3 + section_len).min(sec.len()).saturating_sub(4);
        let mut i = 8;
        while i + 4 <= end {
            let prog_num = u16::from_be_bytes([sec[i], sec[i + 1]]);
            let pid = (((sec[i + 2] & 0x1F) as u16) << 8) | (sec[i + 3] as u16);
            if prog_num != 0 {
                self.pmt_pid = Some(pid);
                break;
            }
            i += 4;
        }
    }

    fn parse_pmt(&mut self, payload: &[u8]) {
        if payload.is_empty() {
            return;
        }
        let pointer = payload[0] as usize;
        let start = 1 + pointer;
        if start + 12 > payload.len() {
            return;
        }
        let sec = &payload[start..];
        if sec[0] != 0x02 {
            return;
        }
        let section_len = (((sec[1] & 0x0F) as usize) << 8) | (sec[2] as usize);
        let prog_info_len = (((sec[10] & 0x0F) as usize) << 8) | (sec[11] as usize);
        let end = (3 + section_len).min(sec.len()).saturating_sub(4);
        let mut i = 12 + prog_info_len;
        while i + 5 <= end {
            let stream_type = sec[i];
            let es_pid = (((sec[i + 1] & 0x1F) as u16) << 8) | (sec[i + 2] as u16);
            let es_info_len = (((sec[i + 3] & 0x0F) as usize) << 8) | (sec[i + 4] as usize);
            match stream_type {
                STREAM_TYPE_H264 => self.video_pid = Some(es_pid),
                STREAM_TYPE_AAC_ADTS => self.audio_pid = Some(es_pid),
                _ => {}
            }
            i += 5 + es_info_len;
        }
    }

    fn start_pes(pes: &mut PesBuffer, payload: &[u8]) {
        pes.data.clear();
        pes.active = false;
        if payload.len() < 9 || payload[0] != 0x00 || payload[1] != 0x00 || payload[2] != 0x01 {
            return;
        }
        let flags = payload[7];
        let header_len = payload[8] as usize;
        let data_start = 9 + header_len;
        if data_start > payload.len() {
            return;
        }
        if (flags & 0x80) != 0 && header_len >= 5 && payload.len() >= 14 {
            let pts_90k = parse_pts(&payload[9..14]);
            pes.pts_us = (pts_90k * 1_000_000) / 90_000;
        }
        pes.data.extend_from_slice(&payload[data_start..]);
        pes.active = true;
    }

    fn flush_video(pes: &mut PesBuffer) -> Option<Vec<u8>> {
        if !pes.active || pes.data.is_empty() {
            return None;
        }
        let len = i32::try_from(pes.data.len()).ok()?;
        let key = is_h264_keyframe(&pes.data);
        let mut frame = Vec::with_capacity(1 + 13 + pes.data.len());
        frame.push(MEDIA_KIND_VIDEO);
        frame.push(if key { 1 } else { 0 });
        frame.extend_from_slice(&pes.pts_us.to_be_bytes());
        frame.extend_from_slice(&len.to_be_bytes());
        frame.extend_from_slice(&pes.data);
        pes.data.clear();
        pes.active = false;
        Some(frame)
    }

    fn flush_audio(pes: &mut PesBuffer) -> Option<Vec<u8>> {
        if !pes.active || pes.data.is_empty() {
            return None;
        }
        let mut frame = Vec::with_capacity(1 + pes.data.len());
        frame.push(MEDIA_KIND_AUDIO);
        frame.extend_from_slice(&pes.data);
        pes.data.clear();
        pes.active = false;
        Some(frame)
    }
}

fn parse_pts(b: &[u8]) -> i64 {
    let p0 = ((b[0] as i64 >> 1) & 0x07) << 30;
    let p1 = (b[1] as i64) << 22;
    let p2 = ((b[2] as i64 >> 1) & 0x7F) << 15;
    let p3 = (b[3] as i64) << 7;
    let p4 = (b[4] as i64 >> 1) & 0x7F;
    p0 | p1 | p2 | p3 | p4
}

fn is_h264_keyframe(data: &[u8]) -> bool {
    let mut i = 0;
    while i + 3 < data.len() {
        let code_len = if data[i] == 0 && data[i + 1] == 0 {
            if data[i + 2] == 1 {
                3
            } else if i + 4 < data.len() && data[i + 2] == 0 && data[i + 3] == 1 {
                4
            } else {
                0
            }
        } else {
            0
        };
        if code_len != 0 {
            if let Some(&nal) = data.get(i + code_len) {
                let nal_type = nal & 0x1F;
                if nal_type == 5 || nal_type == 7 {
                    return true;
                }
            }
            i += code_len + 1;
        } else {
            i += 1;
        }
    }
    false
}
