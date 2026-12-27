//! Voice playout for one remote peer: a jitter buffer in front of the Opus
//! decoder. It puts late packets back in order, hides lost ones and holds just
//! enough audio to ride out uneven arrival.
//!
//! The audio device pulls (`fill`) and the network pushes (`push`), so the
//! device clock sets the pace. How the delay adapts:
//!   - The next packet is not there yet and nothing newer is either: play
//!     concealment without skipping the packet. When it arrives, the buffer is
//!     that much deeper.
//!   - The next packet is missing but a newer one is there: it was lost. Rebuild
//!     it from the copy the next packet carries (Opus in-band FEC), else conceal.
//!   - The buffer never got shallow for a while: play two frames as one.

use std::collections::BTreeMap;

use bytes::Bytes;

/// Samples per 20 ms frame at 48 kHz mono, the frame size every client sends.
const FRAME: usize = 960;
const FRAME_MS: u64 = 20;
/// The longest Opus packet (120 ms).
const MAX_FRAME: usize = 5760;
/// Frames to hold before playing starts (or restarts after silence).
const MIN_TARGET: i64 = 2;
const MAX_TARGET: i64 = 10;
/// Frames of concealment before an empty buffer turns to silence. Opus fades
/// concealment out over about this long.
const MAX_STRETCH: u32 = 5;
/// Drop the oldest audio beyond this many frames (1 s).
const MAX_DEPTH: i64 = 50;
/// Frames over which the shallowest buffer depth is taken before shortening it.
const TRIM_WINDOW: u32 = 50;
/// Play this many frames normally between two shortened ones.
const TRIM_SPACING: u32 = 5;
/// A larger jump in sequence numbers is a new stream, not loss.
const MAX_JUMP: i64 = 500;

/// RMS above this is speech.
const VAD_THRESHOLD: f32 = 0.01;
/// Quiet frames before a peer counts as not speaking (300 ms).
const VAD_SILENCE_FRAMES: u32 = 15;

/// What playout did, in 20 ms frames.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayoutStats {
    /// Frames decoded from their own packet.
    pub decoded: u64,
    /// Lost frames rebuilt while the next packet was there to help.
    pub recovered: u64,
    /// Lost frames the decoder had to guess.
    pub concealed: u64,
    /// Guessed frames that bridged a late packet, adding delay instead of skipping it.
    pub stretched: u64,
    /// Silent frames after playing had started: audible holes.
    pub silent: u64,
    /// Frames merged into the next one to shorten the delay.
    pub trimmed: u64,
    /// Packets that arrived after their turn.
    pub late: u64,
    /// Audio waiting in the buffer now.
    pub depth_ms: u64,
}

pub struct VoicePlayout {
    decoder: opus::Decoder,
    /// Packets waiting for their turn, by extended sequence number.
    packets: BTreeMap<i64, Bytes>,
    /// The next frame to play and the newest one received.
    next: i64,
    highest: i64,
    has_stream: bool,
    /// Some audio was played since the stream started.
    started: bool,
    /// Filling up; silent until `target` frames are there.
    buffering: bool,
    waited: i64,
    target: i64,
    /// Concealment frames played while waiting for `next`.
    stretch: u32,
    min_depth: i64,
    window: u32,
    to_trim: i64,
    since_trim: u32,
    pcm: Vec<f32>,
    pcm_pos: usize,
    scratch: Vec<f32>,
    speaking: bool,
    quiet_frames: u32,
    speaking_change: Option<bool>,
    stats: PlayoutStats,
}

impl VoicePlayout {
    pub fn new() -> Result<Self, String> {
        Ok(VoicePlayout {
            decoder: opus::Decoder::new(48000, opus::Channels::Mono).map_err(|e| e.to_string())?,
            packets: BTreeMap::new(),
            next: 0,
            highest: 0,
            has_stream: false,
            started: false,
            buffering: true,
            waited: 0,
            target: MIN_TARGET,
            stretch: 0,
            min_depth: i64::MAX,
            window: 0,
            to_trim: 0,
            since_trim: 0,
            pcm: Vec::with_capacity(MAX_FRAME),
            pcm_pos: 0,
            scratch: Vec::with_capacity(MAX_FRAME),
            speaking: false,
            quiet_frames: 0,
            speaking_change: None,
            stats: PlayoutStats::default(),
        })
    }

    /// Add one received packet.
    pub fn push(&mut self, seq: u16, payload: Bytes) {
        if payload.is_empty() {
            return; // padding only
        }
        // Signed distance from the newest packet, so wraparound works.
        let ahead = seq.wrapping_sub(self.highest as u16) as i16 as i64;
        if !self.has_stream || ahead.abs() > MAX_JUMP {
            self.packets.clear();
            self.has_stream = true;
            self.start_buffering();
            self.next = seq as i64;
            self.highest = seq as i64;
            self.packets.insert(seq as i64, payload);
            return;
        }
        let seq = self.highest + ahead;
        if seq < self.next {
            if self.started {
                self.stats.late += 1;
                return;
            }
            self.next = seq; // the first packets arrived out of order
        }
        if seq == self.next && self.stretch > 0 {
            // It was late, not lost: start deeper after the next silence.
            self.target = (self.target + self.stretch as i64).min(MAX_TARGET);
        }
        self.highest = self.highest.max(seq);
        self.packets.insert(seq, payload);
        if self.depth() > MAX_DEPTH {
            self.next = self.highest + 1 - self.target;
            self.packets = self.packets.split_off(&self.next);
        }
    }

    /// Write the next `out.len()` samples (48 kHz mono).
    pub fn fill(&mut self, out: &mut [f32]) {
        let mut done = 0;
        while done < out.len() {
            if self.pcm_pos == self.pcm.len() {
                self.next_frame();
                self.pcm_pos = 0;
                self.update_speaking();
            }
            let n = (out.len() - done).min(self.pcm.len() - self.pcm_pos);
            out[done..done + n].copy_from_slice(&self.pcm[self.pcm_pos..self.pcm_pos + n]);
            done += n;
            self.pcm_pos += n;
        }
    }

    /// The new speaking state, once per change.
    pub fn take_speaking_change(&mut self) -> Option<bool> {
        self.speaking_change.take()
    }

    pub fn stats(&self) -> PlayoutStats {
        PlayoutStats { depth_ms: self.depth().max(0) as u64 * FRAME_MS, ..self.stats.clone() }
    }

    /// Frames from the next one to the newest, counting missing ones.
    fn depth(&self) -> i64 {
        if self.has_stream { self.highest + 1 - self.next } else { 0 }
    }

    fn start_buffering(&mut self) {
        self.buffering = true;
        self.waited = 0;
        self.stretch = 0;
        self.min_depth = i64::MAX;
        self.window = 0;
        self.to_trim = 0;
    }

    /// Put the next frame into `pcm`. Never leaves it empty.
    fn next_frame(&mut self) {
        if self.buffering {
            let depth = self.depth();
            // `waited` starts the last words of a short burst that never fills the target.
            if depth == 0 || (depth < self.target && self.waited < self.target) {
                if depth > 0 {
                    self.waited += 1;
                }
                self.silence();
                return;
            }
            self.buffering = false;
        }
        loop {
            if let Some(packet) = self.packets.remove(&self.next) {
                self.next += 1;
                self.stretch = 0;
                self.started = true;
                self.decode(&packet, false);
                self.stats.decoded += 1;
                self.trim();
                return;
            }
            if self.depth() > 0 {
                self.next += 1;
                if self.stretch > 0 {
                    // Concealment already covered this one.
                    self.stretch -= 1;
                    continue;
                }
                if let Some(following) = self.packets.get(&self.next).cloned() {
                    self.decode(&following, true);
                    self.stats.recovered += 1;
                } else {
                    self.decode(&[], false);
                    self.stats.concealed += 1;
                }
                return;
            }
            if self.stretch < MAX_STRETCH {
                self.stretch += 1;
                self.stats.stretched += 1;
                self.decode(&[], false);
            } else {
                self.start_buffering();
                self.silence();
            }
            return;
        }
    }

    fn silence(&mut self) {
        self.pcm.clear();
        self.pcm.resize(FRAME, 0.0);
        if self.started {
            self.stats.silent += 1;
        }
    }

    /// Decode into `pcm`. An empty packet asks for concealment; `fec` takes the
    /// previous frame from this packet (concealment if it carries none). Both
    /// produce exactly as many samples as the buffer holds.
    fn decode(&mut self, packet: &[u8], fec: bool) {
        self.pcm.resize(if packet.is_empty() || fec { FRAME } else { MAX_FRAME }, 0.0);
        match self.decoder.decode_float(packet, &mut self.pcm, fec) {
            Ok(n) if n > 0 => self.pcm.truncate(n),
            result => {
                if let Err(e) = result {
                    log::debug!("[media] opus decode error: {e}");
                }
                self.pcm.clear();
                self.pcm.resize(FRAME, 0.0);
            }
        }
    }

    /// Shorten the delay when the buffer stayed deeper than needed for a whole
    /// window: fade this frame into the next and play both in the time of one.
    fn trim(&mut self) {
        self.min_depth = self.min_depth.min(self.depth());
        self.window += 1;
        if self.window >= TRIM_WINDOW {
            // One frame left at the worst moment is margin; more is just delay.
            self.to_trim = (self.min_depth - 1).max(0);
            self.min_depth = i64::MAX;
            self.window = 0;
        }
        self.since_trim += 1;
        if self.to_trim == 0 || self.since_trim < TRIM_SPACING {
            return;
        }
        let Some(packet) = self.packets.remove(&self.next) else { return };
        self.next += 1;
        self.to_trim -= 1;
        self.since_trim = 0;
        // Depths seen before this no longer apply.
        self.min_depth = i64::MAX;
        self.window = 0;
        self.target = (self.target - 1).max(MIN_TARGET);
        self.stats.trimmed += 1;

        std::mem::swap(&mut self.pcm, &mut self.scratch);
        self.decode(&packet, false);
        if self.pcm.len() == self.scratch.len() {
            let len = self.pcm.len() as f32;
            for (i, (new, old)) in self.pcm.iter_mut().zip(&self.scratch).enumerate() {
                let t = i as f32 / len;
                *new = old * (1.0 - t) + *new * t;
            }
        }
    }

    fn update_speaking(&mut self) {
        let rms = (self.pcm.iter().map(|s| s * s).sum::<f32>() / self.pcm.len() as f32).sqrt();
        if rms > VAD_THRESHOLD {
            self.quiet_frames = 0;
            if !self.speaking {
                self.speaking = true;
                self.speaking_change = Some(true);
            }
        } else {
            self.quiet_frames += 1;
            if self.speaking && self.quiet_frames >= VAD_SILENCE_FRAMES {
                self.speaking = false;
                self.speaking_change = Some(false);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `n` frames of a 440 Hz tone, encoded the way the mic encoder does.
    fn tone(n: usize) -> Vec<Bytes> {
        let mut encoder = crate::media_manager::voice_encoder().unwrap();
        let mut buf = vec![0u8; 4000];
        (0..n)
            .map(|f| {
                let pcm: Vec<f32> = (f * FRAME..(f + 1) * FRAME)
                    .map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / 48000.0).sin() * 0.3)
                    .collect();
                let len = encoder.encode_float(&pcm, &mut buf).unwrap();
                Bytes::copy_from_slice(&buf[..len])
            })
            .collect()
    }

    fn rms(pcm: &[f32]) -> f32 {
        (pcm.iter().map(|s| s * s).sum::<f32>() / pcm.len() as f32).sqrt()
    }

    /// Play `slots` frames; `arrivals[i]` lists the packets that arrive before
    /// frame i. Returns the RMS of each frame.
    fn play(p: &mut VoicePlayout, base: u16, packets: &[Bytes], arrivals: &[Vec<usize>]) -> Vec<f32> {
        arrivals
            .iter()
            .map(|now| {
                for &i in now {
                    p.push(base.wrapping_add(i as u16), packets[i].clone());
                }
                let mut out = [0f32; FRAME];
                p.fill(&mut out);
                rms(&out)
            })
            .collect()
    }

    #[test]
    fn a_clean_stream_plays_every_packet_across_a_sequence_wrap() {
        let packets = tone(100);
        let mut p = VoicePlayout::new().unwrap();
        let arrivals: Vec<_> = (0..100).map(|i| vec![i]).collect();
        let levels = play(&mut p, 65500, &packets, &arrivals);
        let s = p.stats();
        assert_eq!((s.recovered, s.concealed, s.stretched, s.silent, s.trimmed, s.late), (0, 0, 0, 0, 0, 0), "{s:?}");
        assert!(s.decoded >= 98);
        assert!(levels[5..].iter().all(|l| *l > 0.15), "{levels:?}");
    }

    #[test]
    fn reordered_packets_are_played_in_order() {
        let packets = tone(60);
        let mut p = VoicePlayout::new().unwrap();
        // Every pair swapped: 1,0,3,2,…
        let arrivals: Vec<_> = (0..60).map(|i| vec![i ^ 1]).collect();
        play(&mut p, 0, &packets, &arrivals);
        let s = p.stats();
        assert_eq!((s.late, s.recovered, s.concealed, s.silent), (0, 0, 0, 0), "{s:?}");
    }

    /// Syllables: a buzz at voice pitch that swells and fades four times a second.
    /// (Opus treats a steady tone as noise and sends no recovery data for it.)
    fn speech(n: usize) -> Vec<Bytes> {
        let mut encoder = crate::media_manager::voice_encoder().unwrap();
        let mut buf = vec![0u8; 4000];
        (0..n)
            .map(|f| {
                let pcm: Vec<f32> = (f * FRAME..(f + 1) * FRAME)
                    .map(|i| {
                        let t = i as f32 / 48000.0 * std::f32::consts::TAU;
                        let buzz: f32 = (1..12).map(|h| (t * 140.0 * h as f32).sin() / h as f32).sum();
                        buzz * (0.6 - 0.4 * (t * 4.0).cos()) * 0.2
                    })
                    .collect();
                let len = encoder.encode_float(&pcm, &mut buf).unwrap();
                Bytes::copy_from_slice(&buf[..len])
            })
            .collect()
    }

    #[test]
    fn lost_packets_leave_no_hole() {
        let packets = speech(300);
        let all: Vec<_> = (0..300).map(|i| vec![i]).collect();
        let clean = play(&mut VoicePlayout::new().unwrap(), 0, &packets, &all);
        // One in ten lost.
        let some: Vec<_> = (0..300).map(|i| if i % 10 == 9 { vec![] } else { vec![i] }).collect();
        let mut p = VoicePlayout::new().unwrap();
        let levels = play(&mut p, 0, &packets, &some);
        let s = p.stats();
        assert_eq!((s.silent, s.late), (0, 0), "{s:?}");
        assert!(s.recovered >= 28, "{s:?}");
        // Loss can add a few frames of delay, so compare with the quietest nearby frame.
        let quietest = |i: usize| clean[i - 5..=i].iter().copied().fold(f32::MAX, f32::min);
        let dips = (10..300).filter(|&i| levels[i] < quietest(i) * 0.5).count();
        assert_eq!(dips, 0, "of 29 lost frames");
    }

    #[test]
    fn a_burst_of_loss_is_concealed() {
        let packets = speech(100);
        let mut p = VoicePlayout::new().unwrap();
        let arrivals: Vec<_> = (0..100).map(|i| if (50..53).contains(&i) { vec![] } else { vec![i] }).collect();
        let levels = play(&mut p, 0, &packets, &arrivals);
        assert_eq!(p.stats().silent, 0, "{:?}", p.stats());
        assert!(levels[5..].iter().all(|l| *l > 0.0), "{levels:?}");
    }

    #[test]
    fn in_band_fec_restores_a_lost_frame() {
        // A tone that starts in the lost frame: only the copy in the next packet
        // knows about it, concealment would continue the silence.
        let mut encoder = crate::media_manager::voice_encoder().unwrap();
        let mut buf = vec![0u8; 4000];
        let mut packets = Vec::new();
        for f in 0..40usize {
            let pcm: Vec<f32> = (f * FRAME..(f + 1) * FRAME)
                .map(|i| if f < 20 { 0.0 } else { (i as f32 * 300.0 * std::f32::consts::TAU / 48000.0).sin() * 0.4 })
                .collect();
            let len = encoder.encode_float(&pcm, &mut buf).unwrap();
            packets.push(Bytes::copy_from_slice(&buf[..len]));
        }
        let mut p = VoicePlayout::new().unwrap();
        let arrivals: Vec<_> = (0..40).map(|i| if i == 21 { vec![] } else { vec![i] }).collect();
        let levels = play(&mut p, 0, &packets, &arrivals);
        assert_eq!(p.stats().recovered, 1);
        assert!(levels[20..].iter().skip(4).all(|l| *l > 0.15), "{levels:?}");
    }

    #[test]
    fn late_packets_deepen_the_buffer_and_calm_shrinks_it() {
        let packets = tone(600);
        let mut p = VoicePlayout::new().unwrap();
        // Frames 50..53 all arrive with 53 (a 60 ms stall), then a steady stream.
        let arrivals: Vec<_> = (0..600)
            .map(|i| match i {
                50..=52 => vec![],
                53 => vec![50, 51, 52, 53],
                _ => vec![i],
            })
            .collect();
        play(&mut p, 0, &packets, &arrivals[..60]);
        let s = p.stats();
        assert_eq!((s.silent, s.late, s.concealed), (0, 0, 0), "{s:?}");
        assert!(s.stretched >= 1 && s.depth_ms > 20, "{s:?}");
        play(&mut p, 0, &packets, &arrivals[60..]);
        let s = p.stats();
        assert!(s.trimmed >= 1 && s.depth_ms <= 40, "{s:?}");
    }

    #[test]
    fn a_pause_goes_silent_and_playing_resumes() {
        let packets = tone(100);
        let mut p = VoicePlayout::new().unwrap();
        let mut arrivals: Vec<_> = (0..50).map(|i| vec![i]).collect();
        arrivals.extend(std::iter::repeat_n(vec![], 60)); // muted for 1.2 s
        arrivals.extend((50..100).map(|i| vec![i]));
        let levels = play(&mut p, 0, &packets, &arrivals);
        assert_eq!(levels[90], 0.0);
        assert!(levels[120..].iter().all(|l| *l > 0.15), "{levels:?}");
        assert_eq!(p.stats().late, 0);
    }

    #[test]
    fn speaking_changes_are_reported_once_and_end_with_a_mute() {
        let packets = tone(20);
        let mut p = VoicePlayout::new().unwrap();
        let mut changes = Vec::new();
        for i in 0..60usize {
            if let Some(packet) = packets.get(i) {
                p.push(i as u16, packet.clone());
            }
            p.fill(&mut [0f32; FRAME]);
            changes.extend(p.take_speaking_change());
        }
        assert_eq!(changes, [true, false]);
    }

    #[test]
    fn a_burst_is_capped_and_garbage_is_harmless() {
        let packets = tone(200);
        let mut p = VoicePlayout::new().unwrap();
        for (i, packet) in packets.iter().enumerate() {
            p.push(i as u16, packet.clone());
        }
        assert!(p.stats().depth_ms <= MAX_DEPTH as u64 * FRAME_MS);
        p.push(200, Bytes::new());
        p.push(200, Bytes::from_static(&[0xff; 7]));
        p.push(30000, Bytes::from_static(&[0x03]));
        for _ in 0..100 {
            // Device buffers are not frame-sized.
            p.fill(&mut [0f32; 441]);
        }
    }
}
