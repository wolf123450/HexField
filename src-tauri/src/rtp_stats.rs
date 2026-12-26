//! Receive-side statistics for one RTP stream: loss and interarrival jitter as
//! RFC 3550 defines them (sections 6.4.1 and A.8), plus the longest silence.

use std::time::Instant;

/// Loss and jitter of one incoming RTP stream. Feed it every packet in arrival order.
#[derive(Debug, Clone)]
pub struct RtpReceiveStats {
    clock_rate: f64,
    received: u64,
    first_seq: i64,
    highest_seq: i64,
    /// Arrival time and RTP timestamp of the previous packet.
    last: Option<(Instant, u32)>,
    /// Smoothed jitter, in RTP clock units.
    jitter: f64,
    max_gap_ms: f64,
}

impl RtpReceiveStats {
    pub fn new(clock_rate: u32) -> Self {
        RtpReceiveStats {
            clock_rate: clock_rate as f64,
            received: 0,
            first_seq: 0,
            highest_seq: 0,
            last: None,
            jitter: 0.0,
            max_gap_ms: 0.0,
        }
    }

    pub fn record(&mut self, seq: u16, timestamp: u32, arrival: Instant) {
        self.received += 1;
        let Some((last_arrival, last_timestamp)) = self.last.replace((arrival, timestamp)) else {
            self.first_seq = seq as i64;
            self.highest_seq = seq as i64;
            return;
        };
        // Signed distance from the highest sequence number, so wraparound and
        // reordering both extend it correctly.
        let ahead = seq.wrapping_sub(self.highest_seq as u16) as i16 as i64;
        let extended = self.highest_seq + ahead;
        self.highest_seq = self.highest_seq.max(extended);
        self.first_seq = self.first_seq.min(extended);

        let elapsed = arrival.saturating_duration_since(last_arrival).as_secs_f64();
        let sent_apart = timestamp.wrapping_sub(last_timestamp) as i32 as f64;
        let deviation = (elapsed * self.clock_rate - sent_apart).abs();
        self.jitter += (deviation - self.jitter) / 16.0;
        self.max_gap_ms = self.max_gap_ms.max(elapsed * 1000.0);
    }

    pub fn received(&self) -> u64 {
        self.received
    }

    /// Packets the sender numbered between the first and the highest one seen.
    pub fn expected(&self) -> u64 {
        if self.received == 0 { 0 } else { (self.highest_seq - self.first_seq + 1) as u64 }
    }

    pub fn lost(&self) -> u64 {
        self.expected().saturating_sub(self.received)
    }

    pub fn loss_pct(&self) -> f64 {
        if self.received == 0 { 0.0 } else { self.lost() as f64 * 100.0 / self.expected() as f64 }
    }

    pub fn jitter_ms(&self) -> f64 {
        self.jitter * 1000.0 / self.clock_rate
    }

    /// Longest time between two consecutive arrivals.
    pub fn max_gap_ms(&self) -> f64 {
        self.max_gap_ms
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// Feed `(sequence number, frame index, arrival in ms)`; frames are 20 ms at 48 kHz.
    fn stats(packets: &[(u16, u32, u64)]) -> RtpReceiveStats {
        let t0 = Instant::now();
        let mut s = RtpReceiveStats::new(48000);
        for &(seq, frame, ms) in packets {
            s.record(seq, frame.wrapping_mul(960), t0 + Duration::from_millis(ms));
        }
        s
    }

    #[test]
    fn no_packets_means_no_loss() {
        let s = stats(&[]);
        assert_eq!((s.expected(), s.lost(), s.loss_pct()), (0, 0, 0.0));
    }

    #[test]
    fn a_steady_stream_has_no_loss_and_no_jitter() {
        let s = stats(&[(10, 0, 0), (11, 1, 20), (12, 2, 40)]);
        assert_eq!((s.expected(), s.lost()), (3, 0));
        assert!(s.jitter_ms() < 0.001, "{}", s.jitter_ms());
        assert_eq!(s.max_gap_ms(), 20.0);
    }

    #[test]
    fn gaps_count_as_loss_but_not_as_jitter() {
        let s = stats(&[(1, 0, 0), (2, 1, 20), (4, 3, 60), (5, 4, 80)]);
        assert_eq!((s.expected(), s.lost()), (5, 1));
        assert_eq!(s.loss_pct(), 20.0);
        assert!(s.jitter_ms() < 0.001);
    }

    #[test]
    fn sequence_wraparound_is_not_loss() {
        let s = stats(&[(65534, 0, 0), (65535, 1, 20), (0, 2, 40), (1, 3, 60)]);
        assert_eq!((s.expected(), s.lost()), (4, 0));
    }

    #[test]
    fn reordered_packets_are_not_loss() {
        let s = stats(&[(2, 1, 0), (1, 0, 5), (4, 3, 40), (3, 2, 45)]);
        assert_eq!((s.expected(), s.lost()), (4, 0));
    }

    #[test]
    fn jitter_follows_rfc3550_smoothing() {
        // One packet 16 ms late: |D| = 16 ms, so J = 16/16 = 1 ms.
        let s = stats(&[(1, 0, 0), (2, 1, 36)]);
        assert!((s.jitter_ms() - 1.0).abs() < 0.001, "{}", s.jitter_ms());
    }
}
