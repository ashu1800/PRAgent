//! Bounded latest-frame cache and sampling state for one captured window.
//!
//! The capture worker stores fitted raw BGRA frames here. Only the newest
//! frame is kept (bounded count and total bytes) and each accepted frame gets
//! a capture-time sequence number before any encoding. JPEG encoding happens
//! only when `publish` is called, never directly from a WGC frame. This
//! module has no network or upload path: `uploaded` stays zero and is never
//! fabricated from local publishes.
//!
//! Continuous scheduling (10–15 fps cap, static backoff) is shared by the
//! settings-bound single-window sampler and the standard one-shot path; both
//! use the same cache, sequence and publish. Pause/resume controls remain
//! test-only.

use std::time::{Duration, Instant};

use super::{Bgra, FrameInfo, PixelTiles, PublishedFrame, FIRST_FRAME_WAIT, FRAME_QUIET_WAIT};

/// Active sampling cap: one attempt per 80 ms (~12.5 fps), inside the
/// 10–15 fps trial bound. This is local capture cadence, not a video rate.
pub(super) const ACTIVE_INTERVAL: Duration = Duration::from_millis(80);
/// Static content backs off up to this interval; a changed frame returns to
/// `ACTIVE_INTERVAL` immediately.
pub(super) const IDLE_MAX_INTERVAL: Duration = Duration::from_millis(640);
/// Raw BGRA budget for the cache. Fitted frames have a 1920 px long edge
/// (at most 1920×1920×4 ≈ 14.1 MiB), so this leaves headroom while bounding
/// the cache even if a caller hands in a larger frame.
const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;
const CACHE_BUDGET_ERROR: &str = "capture: frame exceeds the local frame cache budget";

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct SampleStats {
    pub(super) sampled: u64,
    pub(super) encoded: u64,
    /// 本模块只返回本地帧，没有网络或上传路径；该计数恒为 0。
    pub(super) uploaded: u64,
}

struct CachedFrame {
    info: FrameInfo,
    image: Bgra,
}

struct FrameCache {
    latest: Option<CachedFrame>,
}

impl FrameCache {
    fn new() -> FrameCache {
        FrameCache { latest: None }
    }

    fn latest(&self) -> Option<&CachedFrame> {
        self.latest.as_ref()
    }

    fn latest_mut(&mut self) -> Option<&mut CachedFrame> {
        self.latest.as_mut()
    }

    fn replace(&mut self, frame: CachedFrame) {
        self.latest = Some(frame);
    }

    fn take_latest(&mut self) -> Option<Bgra> {
        self.latest.take().map(|frame| frame.image)
    }

    #[cfg(test)]
    fn clear(&mut self) {
        self.latest = None;
    }
}

/// Continuous-sampling schedule. All time is passed in for deterministic tests.
struct Schedule {
    interval: Duration,
    next_at: Instant,
    #[cfg(test)]
    last_poll_at: Option<Instant>,
    probe_since: Instant,
    paused: bool,
}

impl Schedule {
    fn new(now: Instant) -> Schedule {
        Schedule {
            interval: ACTIVE_INTERVAL,
            next_at: now,
            #[cfg(test)]
            last_poll_at: None,
            probe_since: now,
            paused: false,
        }
    }

    fn after_frame(&mut self, now: Instant, same_content: bool) {
        self.interval = if same_content {
            (self.interval * 2).min(IDLE_MAX_INTERVAL)
        } else {
            ACTIVE_INTERVAL
        };
        #[cfg(test)]
        {
            self.last_poll_at = Some(now);
        }
        self.next_at = now + self.interval;
    }

    fn after_quiet(&mut self, now: Instant, has_frame: bool) {
        self.interval = if has_frame {
            (self.interval * 2).min(IDLE_MAX_INTERVAL)
        } else {
            ACTIVE_INTERVAL
        };
        #[cfg(test)]
        {
            self.last_poll_at = Some(now);
        }
        self.next_at = now + self.interval;
    }

    #[cfg(test)]
    fn pause(&mut self, now: Instant) {
        self.paused = true;
        self.interval = ACTIVE_INTERVAL;
        self.probe_since = now;
    }

    #[cfg(test)]
    fn resume(&mut self, now: Instant) {
        self.paused = false;
        self.interval = ACTIVE_INTERVAL;
        self.probe_since = now;
        self.next_at = match self.last_poll_at {
            Some(last) => now.max(last + ACTIVE_INTERVAL),
            None => now,
        };
    }

    fn is_due(&self, now: Instant) -> bool {
        !self.paused && now >= self.next_at
    }

    fn wait(&self, now: Instant) -> Duration {
        self.next_at.saturating_duration_since(now)
    }

    fn first_frame_timed_out(&self, now: Instant, has_frame: bool) -> bool {
        !has_frame && now.saturating_duration_since(self.probe_since) >= FIRST_FRAME_WAIT
    }
}

/// Latest-frame cache and sampling state owned by the capture worker.
pub(super) struct Sampling {
    cache: FrameCache,
    next_seq: u64,
    #[cfg(test)]
    sampled: u64,
    #[cfg(test)]
    encoded: u64,
    schedule: Schedule,
}

impl Sampling {
    /// 单次抓图与连续采样共用缓存；连续调度由按设置绑定的采样会话驱动。
    pub(super) fn new() -> Sampling {
        Sampling {
            cache: FrameCache::new(),
            next_seq: 1,
            #[cfg(test)]
            sampled: 0,
            #[cfg(test)]
            encoded: 0,
            schedule: Schedule::new(Instant::now()),
        }
    }

    pub(super) fn new_sampling(now: Instant) -> Sampling {
        let mut sampling = Sampling::new();
        sampling.schedule = Schedule::new(now);
        sampling
    }

    /// Accept one raw frame read from WGC. The sequence number is assigned at
    /// sample time, before any later encoding. Identical pixels still get a
    /// newer sequence and capture time, but reuse the cached allocation.
    /// `changed` is a content clue, not proof that the app is ready.
    pub(super) fn on_frame(&mut self, image: Bgra, now: Instant) -> Result<FrameInfo, String> {
        self.on_sample(image, now, now)
    }

    /// 合成器时间判定帧是否晚于输入，实际轮询时间控制采样频率。
    pub(super) fn on_sample(
        &mut self,
        image: Bgra,
        captured_at: Instant,
        now: Instant,
    ) -> Result<FrameInfo, String> {
        if image.data.len() > MAX_CACHE_BYTES {
            return Err(CACHE_BUDGET_ERROR.into());
        }
        let same = self
            .cache
            .latest()
            .is_some_and(|previous| previous.image.same_pixels(&image));
        let seq = self.next_seq;
        if same {
            let latest = self
                .cache
                .latest_mut()
                .expect("sameness implies a cached frame");
            let width = latest.info.width;
            let height = latest.info.height;
            latest.info = FrameInfo {
                seq,
                captured_at,
                width,
                height,
                changed: false,
                settled: true,
            };
        } else {
            let info = FrameInfo {
                seq,
                captured_at,
                width: image.width,
                height: image.height,
                changed: true,
                settled: false,
            };
            self.cache.replace(CachedFrame { info, image });
        }
        self.next_seq = seq.saturating_add(1);
        #[cfg(test)]
        {
            self.sampled = self.sampled.saturating_add(1);
        }
        self.schedule.after_frame(now, same);
        Ok(self.frame_info(now).expect("a frame was cached above"))
    }

    /// Hand the cached raw frame back as the next capture's baseline so a
    /// static window can be read again without rebuilding WGC. The caller
    /// stores the next sampled frame through `on_frame` before publishing.
    pub(super) fn take_latest_image(&mut self) -> Option<Bgra> {
        self.cache.take_latest()
    }

    /// Encode the newest raw frame only when a publisher asks for it. With
    /// `after_seq = Some(seq)` no newer frame means no encode and `Ok(None)`.
    pub(super) fn publish(
        &mut self,
        after_seq: Option<u64>,
        now: Instant,
        encode: impl FnOnce(&Bgra) -> Result<Vec<u8>, String>,
    ) -> Result<Option<PublishedFrame>, String> {
        let Some(frame) = self.cache.latest() else {
            return Ok(None);
        };
        if after_seq.is_some_and(|seq| frame.info.seq <= seq) {
            return Ok(None);
        }
        let info = self.frame_info(now).expect("cached frame has metadata");
        let tiles = PixelTiles::new(&frame.image);
        let jpeg = encode(&frame.image)?;
        #[cfg(test)]
        {
            self.encoded = self.encoded.saturating_add(1);
        }
        Ok(Some(PublishedFrame {
            frame: info,
            jpeg,
            tiles,
        }))
    }

    #[cfg(test)]
    pub(super) fn is_paused(&self) -> bool {
        self.schedule.paused
    }

    /// 规划器在等动作后的画面：缩短静止退避，不突破本地采样频率上限。
    pub(super) fn after_input(&mut self, now: Instant) {
        self.schedule.interval = ACTIVE_INTERVAL;
        self.schedule.next_at = self.schedule.next_at.min(now + ACTIVE_INTERVAL);
    }

    pub(super) fn is_due(&self, now: Instant) -> bool {
        self.schedule.is_due(now)
    }

    pub(super) fn wait(&self, now: Instant) -> Duration {
        self.schedule.wait(now)
    }

    pub(super) fn first_frame_timed_out(&self, now: Instant) -> bool {
        self.schedule
            .first_frame_timed_out(now, self.cache.latest().is_some())
    }

    pub(super) fn latest(&self, now: Instant) -> Option<FrameInfo> {
        self.frame_info(now)
    }

    /// No WGC frame was available for this tick. The cached frame is kept as
    /// the stable clue and the sampling interval backs off.
    pub(super) fn on_quiet(&mut self, now: Instant) {
        let has_frame = self.cache.latest().is_some();
        self.schedule.after_quiet(now, has_frame);
    }

    /// Stop sampling and release cached pixels. Sequence and counters are
    /// kept so a resumed session still distinguishes after-action frames.
    #[cfg(test)]
    pub(super) fn pause(&mut self, now: Instant) {
        self.cache.clear();
        self.schedule.pause(now);
    }

    #[cfg(test)]
    pub(super) fn resume(&mut self, now: Instant) {
        self.schedule.resume(now);
    }

    #[cfg(test)]
    pub(super) fn stats(&self) -> SampleStats {
        SampleStats {
            sampled: self.sampled,
            encoded: self.encoded,
            uploaded: 0,
        }
    }

    fn frame_info(&self, now: Instant) -> Option<FrameInfo> {
        self.cache.latest().map(|frame| {
            let mut info = frame.info;
            if info.changed
                && !info.settled
                && now.saturating_duration_since(info.captured_at) >= FRAME_QUIET_WAIT
            {
                info.settled = true;
            }
            info
        })
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::time::Duration;

    use super::super::{FIRST_FRAME_WAIT, FRAME_QUIET_WAIT};
    use super::*;

    #[test]
    fn input_wakes_idle_sampler_without_relabeling_a_queued_frame() {
        let base = Instant::now();
        let mut sampler = Sampling::new_sampling(base);
        let input = base + ACTIVE_INTERVAL;
        let dequeue = input + ACTIVE_INTERVAL;
        sampler.on_sample(frame(2, 2, 1), base, dequeue).unwrap();
        sampler.on_quiet(dequeue + ACTIVE_INTERVAL);
        let now = dequeue + ACTIVE_INTERVAL;
        assert!(sampler.wait(now) > ACTIVE_INTERVAL);
        sampler.after_input(now);
        assert_eq!(sampler.wait(now), ACTIVE_INTERVAL);
        assert!(sampler.latest(now).unwrap().captured_at < input);
    }

    fn frame(width: u32, height: u32, value: u8) -> Bgra {
        Bgra {
            width,
            height,
            data: vec![value; width as usize * height as usize * 4],
        }
    }

    #[test]
    fn active_interval_stays_within_ten_to_fifteen_fps() {
        let fps = Duration::from_secs(1).as_millis() / ACTIVE_INTERVAL.as_millis();
        assert!(
            (10..=15).contains(&fps),
            "active sampling must stay within 10-15 fps, got {fps}"
        );
        assert!(IDLE_MAX_INTERVAL >= ACTIVE_INTERVAL);
    }

    #[test]
    fn sampling_keeps_latest_frame_sequence_and_separate_counters() {
        let base = Instant::now();
        let mut sampling = Sampling::new_sampling(base);
        assert!(sampling.is_due(base));

        let first = sampling
            .on_frame(frame(2, 2, 1), base)
            .expect("first frame");
        assert_eq!(first.seq, 1);
        assert!(first.changed);
        assert!(!first.settled);
        assert_eq!(
            sampling.stats(),
            SampleStats {
                sampled: 1,
                encoded: 0,
                uploaded: 0
            }
        );

        let second_at = base + ACTIVE_INTERVAL;
        let second = sampling
            .on_frame(frame(2, 2, 2), second_at)
            .expect("second frame");
        assert_eq!(second.seq, 2);
        assert!(second.changed);
        assert_eq!((second.width, second.height), (2, 2));
        assert_eq!(sampling.cache.latest().unwrap().image.data.len(), 2 * 2 * 4);
        assert_eq!(sampling.cache.latest().unwrap().image.px(0, 0)[0], 2);
        assert!(
            !sampling
                .latest(second_at + Duration::from_millis(10))
                .unwrap()
                .settled
        );
        assert!(
            sampling
                .latest(second_at + FRAME_QUIET_WAIT)
                .unwrap()
                .settled
        );

        let encoded_value = Cell::new(0u8);
        let published = sampling
            .publish(
                None,
                second_at + FRAME_QUIET_WAIT + ACTIVE_INTERVAL,
                |image| {
                    encoded_value.set(image.px(0, 0)[0]);
                    Ok(vec![0xff, 0xd8, 1])
                },
            )
            .expect("publish succeeds")
            .expect("a cached frame is published");
        assert_eq!(published.frame.seq, 2);
        assert!(published.frame.settled);
        assert_eq!(
            encoded_value.get(),
            2,
            "publish encodes the latest cached frame"
        );
        assert_eq!(published.jpeg, vec![0xff, 0xd8, 1]);
        assert_eq!(
            sampling.stats(),
            SampleStats {
                sampled: 2,
                encoded: 1,
                uploaded: 0
            }
        );

        let skipped = sampling
            .publish(Some(2), second_at + Duration::from_secs(1), |_| {
                panic!("must not encode when no newer frame is cached")
            })
            .expect("no-newer publish succeeds");
        assert!(skipped.is_none());
        assert_eq!(sampling.stats().encoded, 1);

        let newer = sampling
            .publish(Some(1), second_at + Duration::from_secs(1), |_| {
                Ok(vec![0xff, 0xd8, 2])
            })
            .expect("newer publish succeeds")
            .expect("seq 2 is newer than seq 1");
        assert_eq!(newer.frame.seq, 2);
        assert_eq!(sampling.stats().encoded, 2);
        assert_eq!(sampling.stats().uploaded, 0);
    }

    #[test]
    fn sampling_backs_off_when_static_and_resumes_active_rate_on_change() {
        let base = Instant::now();
        let mut sampling = Sampling::new_sampling(base);
        assert!(sampling.on_frame(frame(2, 2, 7), base).unwrap().changed);
        assert_eq!(sampling.wait(base), ACTIVE_INTERVAL);

        let mut now = base + ACTIVE_INTERVAL;
        sampling.on_quiet(now);
        assert_eq!(sampling.wait(now), Duration::from_millis(160));
        now += Duration::from_millis(160);
        sampling.on_quiet(now);
        assert_eq!(sampling.wait(now), Duration::from_millis(320));
        now += Duration::from_millis(320);
        sampling.on_quiet(now);
        assert_eq!(sampling.wait(now), Duration::from_millis(640));
        now += Duration::from_millis(640);
        sampling.on_quiet(now);
        assert_eq!(sampling.wait(now), IDLE_MAX_INTERVAL);
        assert!(sampling.wait(now) >= ACTIVE_INTERVAL);
        assert_eq!(sampling.stats().sampled, 1, "quiet polls are not samples");

        now += IDLE_MAX_INTERVAL;
        let same = sampling.on_frame(frame(2, 2, 7), now).unwrap();
        assert_eq!(same.seq, 2);
        assert!(!same.changed);
        assert!(same.settled);
        assert_eq!(sampling.wait(now), IDLE_MAX_INTERVAL);
        assert_eq!(sampling.stats().sampled, 2);

        now += IDLE_MAX_INTERVAL;
        let changed = sampling.on_frame(frame(2, 2, 8), now).unwrap();
        assert_eq!(changed.seq, 3);
        assert!(changed.changed);
        assert!(!changed.settled);
        assert_eq!(sampling.wait(now), ACTIVE_INTERVAL);
        assert!(!sampling.is_due(now));
        assert!(sampling.is_due(now + ACTIVE_INTERVAL));
        assert_eq!(
            sampling.stats(),
            SampleStats {
                sampled: 3,
                encoded: 0,
                uploaded: 0
            }
        );
    }

    #[test]
    fn sampling_cache_is_bounded_by_count_and_bytes() {
        let base = Instant::now();
        let mut sampling = Sampling::new_sampling(base);
        let oversized = Bgra {
            width: 2048,
            height: 2049,
            data: vec![0u8; 2048 * 2049 * 4],
        };
        assert!(oversized.data.len() > MAX_CACHE_BYTES);
        let refused = sampling
            .on_frame(oversized, base)
            .expect_err("oversized frame must be refused");
        assert!(refused.contains("cache budget"));
        assert!(sampling.latest(base).is_none());
        assert!(sampling.cache.latest().is_none());
        assert_eq!(sampling.stats(), SampleStats::default());
        assert_eq!(sampling.next_seq, 1);

        for value in 0..12u8 {
            let info = sampling
                .on_frame(
                    frame(4, 4, value),
                    base + ACTIVE_INTERVAL * (u32::from(value) + 1),
                )
                .expect("bounded frame");
            assert_eq!(info.seq, u64::from(value) + 1);
            let cached = sampling.cache.latest().expect("latest frame is cached");
            assert!(cached.image.data.len() <= MAX_CACHE_BYTES);
            assert_eq!(cached.image.data.len(), 4 * 4 * 4);
            assert_eq!(cached.image.px(0, 0)[0], value);
        }

        let stable_at = base + Duration::from_secs(5);
        let same = sampling.on_frame(frame(4, 4, 11), stable_at).unwrap();
        assert_eq!(same.seq, 13);
        assert!(!same.changed);
        assert!(same.settled);
        let cached = sampling.cache.latest().expect("same frame reused");
        assert_eq!(cached.image.data.len(), 4 * 4 * 4);
        assert_eq!(cached.info.captured_at, stable_at);

        let taken = sampling.take_latest_image().expect("cached baseline");
        assert_eq!(taken.px(0, 0)[0], 11);
        assert!(sampling.cache.latest().is_none());
        let next = sampling
            .on_frame(frame(4, 4, 12), stable_at + ACTIVE_INTERVAL)
            .unwrap();
        assert_eq!(next.seq, 14);
        assert!(next.changed);
        assert_eq!(sampling.cache.latest().unwrap().image.data.len(), 4 * 4 * 4);
    }

    #[test]
    fn sampling_pause_resume_and_first_frame_deadline() {
        let base = Instant::now();
        let mut sampling = Sampling::new_sampling(base);
        assert!(!sampling.first_frame_timed_out(base + FIRST_FRAME_WAIT - Duration::from_millis(1)));
        assert!(sampling.first_frame_timed_out(base + FIRST_FRAME_WAIT));

        sampling.on_frame(frame(2, 2, 1), base).unwrap();
        assert!(!sampling.first_frame_timed_out(base + Duration::from_secs(10)));
        let polled = base + ACTIVE_INTERVAL;
        sampling.on_frame(frame(2, 2, 2), polled).unwrap();
        assert_eq!(sampling.stats().sampled, 2);

        sampling.pause(polled);
        assert!(sampling.is_paused());
        assert!(sampling.latest(polled).is_none());
        assert!(!sampling.is_due(polled + Duration::from_secs(1)));
        assert_eq!(
            sampling.stats(),
            SampleStats {
                sampled: 2,
                encoded: 0,
                uploaded: 0
            }
        );

        let resume_at = polled + Duration::from_millis(40);
        sampling.resume(resume_at);
        assert!(!sampling.is_paused());
        assert_eq!(
            sampling.wait(resume_at),
            ACTIVE_INTERVAL - Duration::from_millis(40),
            "resume must respect the active sampling cap"
        );
        let after = resume_at + ACTIVE_INTERVAL;
        let resumed = sampling.on_frame(frame(2, 2, 1), after).unwrap();
        assert_eq!(resumed.seq, 3, "sequence continues across pause/resume");
        assert!(
            resumed.changed,
            "first frame after resume is a fresh baseline"
        );

        sampling.pause(after);
        let late = after + Duration::from_secs(2);
        sampling.resume(late);
        assert_eq!(sampling.wait(late), Duration::ZERO);
        assert!(sampling.is_due(late));
        sampling.on_quiet(late);
        assert!(!sampling.first_frame_timed_out(late + FIRST_FRAME_WAIT - Duration::from_millis(1)));
        assert!(sampling.first_frame_timed_out(late + FIRST_FRAME_WAIT));
    }
}
