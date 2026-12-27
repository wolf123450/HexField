//! Reassembly of one incoming H.264 stream: RTP packets go in as they arrive,
//! whole frames come out in order.
//!
//! webrtc-rs asks the sender again for missing packets (NACK), so a gap is held
//! open for a moment. If it does not fill in time, frames are dropped up to the
//! next keyframe, because later ones refer to the lost picture and would decode
//! to garbage, and `wants_keyframe` tells the caller to request one.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use bytes::Bytes;
use rtp::codecs::h264::{H264Packet, NALU_TYPE_BITMASK, SPS_NALU_TYPE, STAPA_HEADER_SIZE, STAPA_NALU_LENGTH_SIZE, STAPA_NALU_TYPE};
use rtp::packetizer::Depacketizer;

/// How long to wait for a missing packet. NACKs go out every 100 ms, so this
/// covers one retransmission at 400 ms round trip, and a second try below that.
const MAX_WAIT: Duration = Duration::from_millis(600);
/// Ask again for a keyframe after this long without one.
const KEYFRAME_RETRY: Duration = Duration::from_secs(1);
/// Packets to hold behind a gap (about 7 s at 6 Mbit/s).
const MAX_PACKETS: usize = 4096;
/// Largest frame to assemble. A peer that never ends a frame must not fill memory.
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
/// A larger jump in sequence numbers is a new stream, not loss.
const MAX_JUMP: i64 = 8192;

/// How the stream arrived.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoReceiveStats {
    /// Whole frames handed to the decoder.
    pub frames: u64,
    /// Packets that filled a gap: retransmitted, or reordered by the network.
    pub filled: u64,
    /// Packets given up on.
    pub lost: u64,
    pub keyframe_requests: u64,
}

struct Packet {
    payload: Bytes,
    /// Last packet of a frame.
    marker: bool,
    arrival: Instant,
}

#[derive(Default)]
pub struct VideoReceiver {
    /// Packets waiting for their turn, by extended sequence number.
    packets: BTreeMap<i64, Packet>,
    next: i64,
    highest: i64,
    has_stream: bool,
    depacketizer: H264Packet,
    /// The frame being assembled (Annex B).
    frame: Vec<u8>,
    /// Decoding can continue: nothing was lost since the last keyframe.
    synced: bool,
    last_request: Option<Instant>,
    stats: VideoReceiveStats,
}

impl VideoReceiver {
    pub fn push(&mut self, seq: u16, marker: bool, payload: Bytes, arrival: Instant) {
        // Signed distance from the newest packet, so wraparound works.
        let ahead = seq.wrapping_sub(self.highest as u16) as i16 as i64;
        let seq = if !self.has_stream || ahead.abs() > MAX_JUMP {
            self.has_stream = true;
            self.packets.clear();
            self.lose_sync();
            self.next = seq as i64;
            self.highest = seq as i64;
            seq as i64
        } else {
            self.highest + ahead
        };
        if seq < self.next {
            return; // given up on, or a duplicate
        }
        if seq < self.highest {
            self.stats.filled += 1;
        }
        self.highest = self.highest.max(seq);
        self.packets.insert(seq, Packet { payload, marker, arrival });
    }

    /// The next whole frame in decoding order, if there is one. Call it until it
    /// returns `None` after each `push` and at `deadline`.
    pub fn pop(&mut self, now: Instant) -> Option<Vec<u8>> {
        loop {
            while let Some(packet) = self.packets.remove(&self.next) {
                self.next += 1;
                if let Some(frame) = self.accept(packet) {
                    self.stats.frames += 1;
                    return Some(frame);
                }
            }
            // Empty, or a gap before the first waiting packet.
            let (&first, waiting) = self.packets.first_key_value()?;
            if now < waiting.arrival + MAX_WAIT && self.packets.len() < MAX_PACKETS {
                return None;
            }
            self.stats.lost += (first - self.next) as u64;
            self.next = first;
            self.lose_sync();
        }
    }

    /// When `pop` gives up on the gap it is waiting at.
    pub fn deadline(&self) -> Option<Instant> {
        self.packets.first_key_value().map(|(_, p)| p.arrival + MAX_WAIT)
    }

    /// The decoder rejected a frame: start over at the next keyframe.
    pub fn decode_failed(&mut self) {
        self.lose_sync();
    }

    /// True when the sender should be asked for a keyframe now.
    pub fn wants_keyframe(&mut self, now: Instant) -> bool {
        if self.synced || !self.has_stream || self.last_request.is_some_and(|t| now < t + KEYFRAME_RETRY) {
            return false;
        }
        self.last_request = Some(now);
        self.stats.keyframe_requests += 1;
        true
    }

    pub fn stats(&self) -> &VideoReceiveStats {
        &self.stats
    }

    fn lose_sync(&mut self) {
        self.synced = false;
        self.frame.clear();
        self.depacketizer = H264Packet::default();
    }

    /// Add the packet that is next in order; returns the frame it completes.
    fn accept(&mut self, packet: Packet) -> Option<Vec<u8>> {
        if packet.payload.is_empty() {
            return None; // padding only
        }
        if !self.synced {
            if !starts_keyframe(&packet.payload) {
                return None;
            }
            self.synced = true;
        }
        match self.depacketizer.depacketize(&packet.payload) {
            Ok(nal) => self.frame.extend_from_slice(&nal), // empty inside a fragmented unit
            Err(e) => {
                log::debug!("[webrtc] H.264 depacketize error: {e}");
                self.lose_sync();
                return None;
            }
        }
        if self.frame.len() > MAX_FRAME_BYTES {
            log::warn!("[webrtc] H.264 frame over {MAX_FRAME_BYTES} bytes, dropped");
            self.lose_sync();
            return None;
        }
        (packet.marker && !self.frame.is_empty()).then(|| std::mem::take(&mut self.frame))
    }
}

/// True for the packet a keyframe begins with: the encoder puts the sequence
/// parameters (SPS) before each one, on their own or in an aggregate (STAP-A).
fn starts_keyframe(payload: &[u8]) -> bool {
    let nal_type = |i: usize| payload.get(i).map(|b| b & NALU_TYPE_BITMASK);
    match nal_type(0) {
        Some(SPS_NALU_TYPE) => true,
        Some(STAPA_NALU_TYPE) => nal_type(STAPA_HEADER_SIZE + STAPA_NALU_LENGTH_SIZE) == Some(SPS_NALU_TYPE),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openh264::formats::YUVSource;
    use rtp::codecs::h264::H264Payloader;
    use rtp::packetizer::Payloader;

    const W: usize = 320;
    const H: usize = 240;

    /// An encoded test stream as (marker, payload) packets, one list per frame.
    fn stream(frames: usize, keyframes: &[usize]) -> Vec<Vec<(bool, Bytes)>> {
        let config = openh264::encoder::EncoderConfig::new().bitrate(openh264::encoder::BitRate::from_bps(2_000_000));
        let mut encoder =
            openh264::encoder::Encoder::with_api_config(openh264::OpenH264API::from_source(), config).unwrap();
        let mut payloader = H264Payloader::default();
        (0..frames)
            .map(|f| {
                if keyframes.contains(&f) {
                    encoder.force_intra_frame();
                }
                let y: Vec<u8> = (0..W * H).map(|i| ((i % W) * 3 + (i / W) * 5 + f * 7) as u8 ^ (i * i % 61) as u8).collect();
                let c = vec![128u8; W * H / 4];
                let yuv = openh264::formats::YUVSlices::new((&y, &c, &c), (W, H), (W, W / 2, W / 2));
                let data = Bytes::from(encoder.encode(&yuv).unwrap().to_vec());
                let parts = payloader.payload(1188, &data).unwrap();
                let last = parts.len() - 1;
                parts.into_iter().enumerate().map(|(i, p)| (i == last, p)).collect()
            })
            .collect()
    }

    fn numbered(frames: &[Vec<(bool, Bytes)>], base: u16) -> Vec<(u16, bool, Bytes)> {
        frames.iter().flatten().enumerate().map(|(i, (m, p))| (base.wrapping_add(i as u16), *m, p.clone())).collect()
    }

    fn drain(r: &mut VideoReceiver, now: Instant) -> Vec<Vec<u8>> {
        std::iter::from_fn(|| r.pop(now)).collect()
    }

    /// Every frame must decode to a picture, without errors.
    fn assert_decodes(frames: &[Vec<u8>]) {
        let mut decoder = openh264::decoder::Decoder::new().unwrap();
        for (i, f) in frames.iter().enumerate() {
            let picture = decoder.decode(f).unwrap_or_else(|e| panic!("frame {i}: {e}"));
            assert_eq!(picture.unwrap_or_else(|| panic!("frame {i}: no picture")).dimensions(), (W, H));
        }
    }

    #[test]
    fn a_clean_stream_gives_every_frame_across_a_sequence_wrap() {
        let mut r = VideoReceiver::default();
        let now = Instant::now();
        let mut out = Vec::new();
        for (seq, marker, payload) in numbered(&stream(10, &[]), 65530) {
            r.push(seq, marker, payload, now);
            out.extend(drain(&mut r, now));
        }
        assert_eq!(out.len(), 10);
        assert_decodes(&out);
        assert!(!r.wants_keyframe(now));
        assert_eq!(*r.stats(), VideoReceiveStats { frames: 10, ..Default::default() });
    }

    #[test]
    fn a_retransmitted_packet_is_put_back_in_place() {
        let mut r = VideoReceiver::default();
        let t0 = Instant::now();
        let mut packets = numbered(&stream(6, &[]), 100);
        let missing = packets.remove(packets.len() / 2);
        for (seq, marker, payload) in packets {
            r.push(seq, marker, payload, t0);
        }
        let mut out = drain(&mut r, t0);
        assert!(out.len() < 6);
        let later = t0 + Duration::from_millis(350);
        r.push(missing.0, missing.1, missing.2, later);
        out.extend(drain(&mut r, later));
        assert_eq!(out.len(), 6);
        assert_decodes(&out);
        assert_eq!((r.stats().filled, r.stats().lost), (1, 0));
        assert!(!r.wants_keyframe(later));
    }

    #[test]
    fn an_unfilled_gap_skips_to_the_next_keyframe() {
        let mut r = VideoReceiver::default();
        let t0 = Instant::now();
        let frames = stream(9, &[6]);
        let first_of_frame_3: usize = frames[..3].iter().map(Vec::len).sum();
        let mut out = Vec::new();
        for (i, (seq, marker, payload)) in numbered(&frames, 0).into_iter().enumerate() {
            if i != first_of_frame_3 {
                r.push(seq, marker, payload, t0);
                out.extend(drain(&mut r, t0));
            }
        }
        assert_eq!(out.len(), 3);
        assert_eq!(r.deadline(), Some(t0 + MAX_WAIT));
        out.extend(drain(&mut r, t0 + MAX_WAIT));
        assert_eq!(out.len(), 6, "frames 0-2 and 6-8");
        assert_decodes(&out);
        assert_eq!(r.stats().lost, 1);
        assert!(!r.wants_keyframe(t0 + MAX_WAIT), "the keyframe already came");
    }

    #[test]
    fn a_keyframe_is_requested_until_one_arrives() {
        let mut r = VideoReceiver::default();
        let t0 = Instant::now();
        assert!(!r.wants_keyframe(t0), "nothing to ask before the stream starts");
        let frames = stream(4, &[3]);
        let packets = numbered(&frames, 0);
        let skip = frames[0].len();
        let keyframe_at = skip + frames[1].len() + frames[2].len();
        // Joined after the first keyframe.
        for (seq, marker, payload) in &packets[skip..keyframe_at] {
            r.push(*seq, *marker, payload.clone(), t0);
        }
        assert!(drain(&mut r, t0).is_empty());
        assert!(r.wants_keyframe(t0));
        assert!(!r.wants_keyframe(t0 + Duration::from_millis(500)));
        assert!(r.wants_keyframe(t0 + KEYFRAME_RETRY));
        for (seq, marker, payload) in &packets[keyframe_at..] {
            r.push(*seq, *marker, payload.clone(), t0);
        }
        let out = drain(&mut r, t0);
        assert_eq!(out.len(), 1);
        assert_decodes(&out);
        assert!(!r.wants_keyframe(t0 + KEYFRAME_RETRY * 3));
    }

    #[test]
    fn a_decode_failure_asks_for_a_keyframe() {
        let mut r = VideoReceiver::default();
        let now = Instant::now();
        for (seq, marker, payload) in numbered(&stream(1, &[]), 0) {
            r.push(seq, marker, payload, now);
        }
        assert_eq!(drain(&mut r, now).len(), 1);
        r.decode_failed();
        assert!(r.wants_keyframe(now));
    }

    #[test]
    fn garbage_and_floods_are_bounded() {
        let mut r = VideoReceiver::default();
        let now = Instant::now();
        for payload in [&[][..], &[0x78], &[0x78, 0, 200, 0x67], &[0x7c], &[0xff, 1, 2, 3]] {
            r.push(0, true, Bytes::copy_from_slice(payload), now);
            assert!(r.pop(now).is_none());
            r = VideoReceiver::default();
        }
        // A gap at 1 that never fills, then more than the buffer holds.
        for seq in (0..=MAX_PACKETS as u16 + 10).filter(|s| *s != 1) {
            r.push(seq, false, Bytes::from_static(&[0x41, 1, 2]), now);
            assert!(r.pop(now).is_none());
        }
        assert!(r.packets.len() < MAX_PACKETS);
        assert_eq!(r.stats().lost, 1);
    }
}
