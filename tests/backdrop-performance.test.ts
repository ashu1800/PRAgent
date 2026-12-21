import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  BACKDROP_QUALITY_LEVELS,
  createBackdropAdaptation,
  type BackdropAdaptation,
} from "../src/lib/backdrop/adaptation.ts";
import { createPlayer, type BackdropState } from "../src/lib/backdrop/playback.ts";

interface Transition {
  at: number;
  from: number;
  to: number;
}

function advance(
  adaptation: BackdropAdaptation,
  clock: { now: number },
  frameMs: number | ((adaptation: BackdropAdaptation) => number),
  durationMs: number,
  transitions?: Transition[],
) {
  const end = clock.now + durationMs;
  for (;;) {
    const step = typeof frameMs === "function" ? frameMs(adaptation) : frameMs;
    if (clock.now + step > end + 1e-6) break;
    clock.now += step;
    const from = adaptation.level;
    const changed = adaptation.sample(clock.now);
    assert.equal(changed, adaptation.level !== from);
    if (changed) transitions?.push({ at: clock.now, from, to: adaptation.level });
  }
}

function createHarness(adaptive: boolean) {
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCancel = globalThis.cancelAnimationFrame;
  let pending: FrameRequestCallback | undefined;
  globalThis.requestAnimationFrame = (callback) => {
    pending = callback;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {
    pending = undefined;
  };
  const events: string[] = [];
  const configs: BackdropState[] = [];
  const draws: number[] = [];
  const player = createPlayer({
    configure(state) {
      events.push("configure");
      configs.push({ ...state });
    },
    draw(seconds) {
      events.push("draw");
      draws.push(seconds);
    },
  }, 60, adaptive ? { adaptive: true } : undefined);
  return {
    configs,
    events,
    draws,
    update(partial?: Partial<BackdropState>) {
      player.update({ width: 1200, height: 800, dpr: 1.5, dark: true, running: true, ...partial });
    },
    tick(now: number) {
      pending?.(now);
    },
    close() {
      player.dispose();
      globalThis.requestAnimationFrame = savedRaf;
      globalThis.cancelAnimationFrame = savedCancel;
    },
  };
}

describe("adaptive backdrop quality", () => {
  it("keeps full quality through normal frames and isolated hitches", () => {
    const adaptation = createBackdropAdaptation();
    const clock = { now: 0 };
    assert.equal(adaptation.level, 0);
    assert.equal(adaptation.scale, 1);
    assert.equal(adaptation.fps, 60);

    advance(adaptation, clock, 1000 / 60, 3000);
    advance(adaptation, clock, 80, 1200);
    assert.equal(adaptation.level, 0);

    advance(adaptation, clock, 1000 / 60, 3000);
    advance(adaptation, clock, 80, 1200);
    // 长暂停、休眠或调试停顿不能被累计成持续慢帧。
    clock.now += 5000;
    advance(adaptation, clock, 80, 700);
    advance(adaptation, clock, 1000 / 60, 3000);
    assert.equal(adaptation.level, 0);
    assert.equal(adaptation.scale, 1);
    assert.equal(adaptation.fps, 60);
  });

  it("steps down only after sustained slow frames and recovers one level at a time", () => {
    const adaptation = createBackdropAdaptation();
    const clock = { now: 0 };
    const down: Transition[] = [];
    advance(adaptation, clock, 80, 8000, down);
    assert.deepEqual(down.map((transition) => transition.to), [1, 2, 3]);
    assert.ok(down[0].at >= 1500);
    assert.equal(adaptation.level, 3);
    assert.equal(adaptation.scale, 0.5);
    assert.equal(adaptation.fps, 30);

    // 最低档持续慢帧也不会越界。
    advance(adaptation, clock, 80, 3000);
    assert.equal(adaptation.level, 3);

    const up: Transition[] = [];
    for (const expected of [2, 1, 0]) {
      advance(adaptation, clock, (current) => 1000 / current.fps, 3000, up);
      assert.equal(adaptation.level, expected);
    }
    assert.deepEqual(up.map((transition) => transition.to), [2, 1, 0]);
    assert.equal(adaptation.scale, 1);
    assert.equal(adaptation.fps, 60);
    assert.deepEqual(BACKDROP_QUALITY_LEVELS.map((tier) => tier.scale), [1, 0.75, 0.75, 0.5]);
  });

  it("backs off repeated upgrade probes under marginal load and recovers once load clears", () => {
    const adaptation = createBackdropAdaptation();
    const clock = { now: 0 };
    const transitions: Transition[] = [];
    // 30 ms 一帧：60 FPS 档撑不住，但降到 30 FPS 档后正好够用，模拟临界负载。
    advance(adaptation, clock, 30, 26_000, transitions);

    const probes = transitions.filter((transition) => transition.from === 2 && transition.to === 1);
    const drops = transitions.filter((transition) => transition.from === 1 && transition.to === 2);
    assert.ok(probes.length >= 4, `probes: ${JSON.stringify(probes)}`);
    const delays = probes.map((probe) => {
      const failed = [...drops].reverse().find((drop) => drop.at < probe.at);
      return failed ? probe.at - failed.at : Infinity;
    });
    assert.ok(delays.every((delay) => delay >= 1900), `retry delays: ${delays}`);
    assert.ok(delays[2] > delays[1] * 1.5, `retry delays should back off: ${delays}`);
    assert.ok(delays[3] > delays[2] * 1.5, `retry delays should keep backing off: ${delays}`);

    // 负载真正消退后，即使处于最长退避也应升回满档。
    advance(adaptation, clock, (current) => 1000 / current.fps, 15_000, transitions);
    assert.equal(adaptation.level, 0);
    assert.equal(adaptation.scale, 1);
    assert.equal(adaptation.fps, 60);
  });
});

describe("adaptive backdrop playback", () => {
  it("keeps full quality and 60 FPS cadence on high-refresh displays", (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    for (const hz of [60, 75, 90, 120, 144, 165, 180, 240]) {
      now = 0;
      const harness = createHarness(true);
      try {
        harness.update();
        for (let i = 1; i <= hz * 4; i += 1) {
          now = (i * 1000) / hz;
          harness.tick(now);
        }
        assert.equal(harness.configs.length, 1, `${hz} Hz should stay at full resolution`);
        assert.equal(harness.configs[0].dpr, 1.5);
        assert.ok(Math.abs(harness.draws.length - 241) <= 2, `${hz} Hz drew ${harness.draws.length} frames in 4 s`);
      } finally {
        harness.close();
      }
    }
  });

  it("lowers pixel ratio and draw rate under sustained slow frames and restores them in place", (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const harness = createHarness(true);
    try {
      harness.update();
      assert.equal(harness.configs.length, 1);
      assert.equal(harness.configs[0].dpr, 1.5);
      // 80 ms 的合成帧间隔低于 60 FPS 与 30 FPS 两档目标，逐档降到最低。
      for (let i = 1; i <= 100; i += 1) {
        now = i * 80;
        harness.tick(now);
      }
      assert.deepEqual(harness.configs.map((state) => state.dpr), [1.5, 1.125, 0.75]);
      for (let i = 0; i < harness.events.length; i += 1) {
        if (harness.events[i] === "configure") assert.equal(harness.events[i + 1], "draw");
      }
      assert.equal(harness.events.at(-1), "draw");
      assert.ok(harness.draws.at(-1)! > harness.draws[0]);

      // 外部状态变化沿用当前降档分辨率，不需要重建播放器或闪回全分辨率。
      harness.update({ width: 800, height: 600 });
      assert.equal(harness.configs.at(-1)!.width, 800);
      assert.equal(harness.configs.at(-1)!.dpr, 0.75);
      assert.equal(harness.events.at(-1), "draw");

      // 恢复 60 Hz 帧间隔后逐档升回，最后重新达到 60 FPS。
      const recoveryFrames = Math.round(7 * 60);
      for (let i = 1; i <= recoveryFrames; i += 1) {
        now = 8000 + (i * 1000) / 60;
        harness.tick(now);
      }
      assert.deepEqual(harness.configs.map((state) => state.dpr), [1.5, 1.125, 0.75, 0.75, 1.125, 1.5]);
      const beforeCadence = harness.draws.length;
      for (let i = 1; i <= 60; i += 1) {
        now = 15000 + (i * 1000) / 60;
        harness.tick(now);
      }
      assert.ok(harness.draws.length - beforeCadence >= 55, `recovered cadence drew ${harness.draws.length - beforeCadence} frames in 1 s`);
    } finally {
      harness.close();
    }
  });

  it("leaves non-adaptive players at full resolution under the same slow frames", (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const harness = createHarness(false);
    try {
      harness.update();
      for (let i = 1; i <= 100; i += 1) {
        now = i * 80;
        harness.tick(now);
      }
      assert.equal(harness.configs.length, 1);
      assert.equal(harness.configs[0].dpr, 1.5);
      assert.equal(harness.draws.length, 101);
    } finally {
      harness.close();
    }
  });
});
