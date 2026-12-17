import test from "node:test";
import assert from "node:assert/strict";
import { desktopSession, legacySession } from "../../Streamer/sessions.js";

const tick = () => new Promise(resolve => setImmediate(resolve));

// Fake runner: broadcast() returns { stop, done } and tests settle `done`
// explicitly. Each runner records its options.
function fakeBroadcast() {
  const calls = [];
  const broadcast = options => {
    let resolve;
    const done = new Promise(r => { resolve = r; });
    let stopped = false;
    const runner = {
      options, done,
      stop: async () => { stopped = true; await Promise.resolve(); },
      get stopped() { return stopped; },
      finish(result = {}) { resolve(result); return tick().then(tick); },
    };
    calls.push(runner);
    return runner;
  };
  return { broadcast, calls };
}

test("legacySession keeps the VPS protocol for one account", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const emitted = [];
  const exits = [];
  const options = {
    token: "one", guild: "1", channel: "2", file: "/video.mp4", audio: false, minutes: "0", lite: true,
  };
  const session = legacySession(options, {
    broadcast,
    emit: (message, event, extra) => emitted.push([message, event, extra]),
    exit: code => exits.push(code),
  });
  assert.equal(calls.length, 1);
  const primary = calls[0];
  assert.equal(primary.options.token, "one");
  assert.equal(primary.options.number, 1);
  assert.equal(primary.options.lite, true);
  assert.equal(primary.options.secondToken, undefined);
  assert.equal(primary.options.enhanced, undefined);
  assert.equal(typeof primary.options.group.advance, "function");
  // Primary events go straight to emit.
  primary.options.report("hello", "log");
  assert.deepEqual(emitted.at(-1), ["hello", "log", undefined]);
  // No second account exists, so advance is a no-op.
  primary.options.group.advance(1);
  assert.equal(calls.length, 1);
  assert.equal(typeof session.stop, "function");
  await primary.finish({ error: undefined });
  assert.deepEqual(exits, [0]);
  assert.equal(calls.length, 1);
});

test("legacySession launches the second account with VPS events and stops it with the primary", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const emitted = [];
  const exits = [];
  const options = { token: "one", secondToken: "two", guild: "1", channel: "2", file: "", audio: false, minutes: "0", lite: true };
  const session = legacySession(options, {
    broadcast,
    emit: (message, event, extra) => emitted.push([message, event, extra]),
    exit: code => exits.push(code),
  });
  const primary = calls[0];
  assert.equal(primary.options.token, "one");
  assert.equal(primary.options.number, 1);
  primary.options.group.advance(1);
  // Advancing twice must not launch the second account again.
  primary.options.group.advance(1);
  assert.equal(calls.length, 2);
  const second = calls[1];
  assert.equal(second.options.token, "two");
  assert.equal(second.options.number, 2);
  assert.equal(second.options.lite, true);
  assert.equal(second.options.enhanced, undefined);
  assert.notEqual(second.options.report, primary.options.report);
  // Secondary report maps to the deployed VPS protocol.
  second.options.report("Đã đăng nhập", "account", { user: "u2" });
  assert.deepEqual(emitted.at(-1), ["[Streamer 2] Đã đăng nhập", "second_account", { user: "u2" }]);
  second.options.report("Đã dừng.");
  assert.deepEqual(emitted.at(-1), ["[Streamer 2] Đã dừng.", "log", {}]);
  second.options.report("", "viewer_list", { number: 2, viewers: ["v"] });
  assert.deepEqual(emitted.at(-1), ["", "viewer_list", { number: 2, viewers: ["v"] }]);
  // The secondary ends on its own; the primary stays alive.
  await second.finish({ error: undefined });
  assert.deepEqual(exits, []);
  // Hitting the cap is a desktop-only path; a normal secondary stop does nothing.
  await primary.finish({ error: new Error("boom") });
  assert.equal(second.stopped, true);
  assert.deepEqual(exits, [1]);
  assert.equal(typeof session.stop, "function");
});

test("legacySession stop forwards to the primary", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const exits = [];
  const session = legacySession({ token: "one", guild: "1", channel: "2" }, {
    broadcast, emit: () => {}, exit: code => exits.push(code),
  });
  await session.stop();
  assert.equal(calls[0].stopped, true);
  assert.deepEqual(exits, []);
  await calls[0].finish({ error: undefined });
  assert.deepEqual(exits, [0]);
});

test("desktopSession launches enhanced accounts with the 10h/60m round", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const emitted = [];
  const exits = [];
  const session = desktopSession({
    tokens: ["one", "two"], guild: "1", channel: "2", file: "", audio: false, minutes: 0,
    profile: "badge", lite: true, reportViewers: true, capMinutes: 600, breakMinutes: 60,
  }, {
    broadcast,
    emit: (message, event, extra) => emitted.push([message, event, extra]),
    exit: code => exits.push(code),
    wait: async () => {},
  });
  assert.equal(calls.length, 1);
  const primary = calls[0];
  assert.equal(primary.options.token, "one");
  assert.equal(primary.options.number, 1);
  assert.equal(primary.options.enhanced, true);
  assert.equal(primary.options.capSec, 36000);
  assert.equal(primary.options.breakMinutes, 60);
  assert.equal(primary.options.requireSciAck, true);
  assert.equal(primary.options.profile, "badge");
  assert.equal(primary.options.lite, true);
  assert.equal(primary.options.reportViewers, true);
  assert.equal(primary.options.tokens, undefined);
  // Report wrapper tags every event with the 1-based account number.
  primary.options.report("xin chào", "log", { ok: true });
  assert.deepEqual(emitted.at(-1), ["xin chào", "log", { number: 1, ok: true }]);
  // Primary live advances to account 2 once.
  primary.options.group.advance(1);
  primary.options.group.advance(1);
  assert.equal(calls.length, 2);
  const second = calls[1];
  assert.equal(second.options.token, "two");
  assert.equal(second.options.number, 2);
  assert.equal(second.options.enhanced, true);
  second.options.report("sự kiện", "counted", { seconds: 5 });
  assert.deepEqual(emitted.at(-1), ["sự kiện", "counted", { number: 2, seconds: 5 }]);
  // Stopping the session stops both workers and exits cleanly.
  session.stop();
  await tick();
  assert.equal(primary.stopped, true);
  assert.equal(second.stopped, true);
  assert.deepEqual(exits, [0]);
  // Late completions after finish are ignored.
  await primary.finish({ error: new Error("late") });
  assert.deepEqual(exits, [0]);
});

test("desktopSession waits out the cap break and relaunches the same account", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const exits = [];
  let clock = 1_000_000;
  const waits = [];
  const session = desktopSession({ tokens: ["one"], capMinutes: 600, breakMinutes: 60 }, {
    broadcast, emit: () => {}, exit: code => exits.push(code),
    now: () => clock,
    wait: async ms => { waits.push(ms); clock += ms; },
  });
  const first = calls[0];
  const resumeAt = clock + 60 * 60000;
  await first.finish({ reason: "cap", breakUntil: resumeAt });
  assert.equal(waits.length, 3600);
  assert.ok(waits.every(ms => ms === 1000));
  assert.equal(clock, resumeAt);
  assert.equal(calls.length, 2);
  const second = calls[1];
  assert.equal(second.options.token, "one");
  assert.equal(second.options.number, 1);
  assert.equal(second.options.enhanced, true);
  assert.equal(second.options.capSec, 36000);
  assert.deepEqual(exits, []);
  // Next round proceeds normally.
  session.stop();
  await tick();
  assert.equal(second.stopped, true);
  assert.deepEqual(exits, [0]);
});

test("desktopSession stopping during a cap break exits without relaunching", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const exits = [];
  let clock = 5_000;
  let session;
  let waits = 0;
  session = desktopSession({ tokens: ["one"] }, {
    broadcast, emit: () => {}, exit: code => exits.push(code),
    now: () => clock,
    wait: async ms => {
      waits++;
      session.stop();
      clock += ms;
    },
  });
  await calls[0].finish({ reason: "cap", breakUntil: clock + 60 * 60000 });
  await tick();
  assert.equal(waits, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(exits, [0]);
});

test("desktopSession primary stop ends the session, primary error exits 1", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const exits = [];
  const session = desktopSession({ tokens: ["one", "two"] }, {
    broadcast, emit: () => {}, exit: code => exits.push(code), wait: async () => {},
  });
  calls[0].options.group.advance(1);
  const second = calls[1];
  await calls[0].finish({ reason: "stopped", error: undefined });
  await tick();
  assert.equal(second.stopped, true);
  assert.deepEqual(exits, [0]);
  assert.equal(typeof session.stop, "function");

  const failed = fakeBroadcast();
  const errorExits = [];
  desktopSession({ tokens: ["one"] }, {
    broadcast: failed.broadcast, emit: () => {}, exit: code => errorExits.push(code), wait: async () => {},
  });
  await failed.calls[0].finish({ reason: "error", error: new Error("no login") });
  assert.deepEqual(errorExits, [1]);
});

test("desktopSession secondary error hands off to the next unstarted account", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const exits = [];
  desktopSession({ tokens: ["one", "two", "three", "four"] }, {
    broadcast, emit: () => {}, exit: code => exits.push(code), wait: async () => {},
  });
  const primary = calls[0];
  primary.options.group.advance(1);
  assert.equal(calls.length, 2);
  const second = calls[1];
  // Second fails before going live: account 3 is launched next.
  await second.finish({ reason: "error", error: new Error("bad token") });
  assert.equal(calls.length, 3);
  const third = calls[2];
  assert.equal(third.options.token, "three");
  assert.equal(third.options.number, 3);
  // Third goes live and advances to account 4.
  third.options.group.advance(3);
  assert.equal(calls.length, 4);
  const fourth = calls[3];
  assert.equal(fourth.options.token, "four");
  assert.equal(fourth.options.number, 4);
  // Fourth fails: no more unstarted accounts, primary keeps running.
  await fourth.finish({ reason: "error", error: new Error("bad token") });
  assert.equal(calls.length, 4);
  assert.deepEqual(exits, []);
  // Account 3 stops normally: still no extra launches.
  await third.finish({ reason: "stopped" });
  assert.equal(calls.length, 4);
  assert.deepEqual(exits, []);
});

test("desktopSession secondary cap break is independent of the primary", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const exits = [];
  let clock = 10_000;
  desktopSession({ tokens: ["one", "two", "three"] }, {
    broadcast, emit: () => {}, exit: code => exits.push(code),
    now: () => clock, wait: async ms => { clock += ms; },
  });
  const primary = calls[0];
  primary.options.group.advance(1);
  const second = calls[1];
  second.options.group.advance(2);
  const third = calls[2];
  // The second account hits its cap while the primary and third are running.
  await second.finish({ reason: "cap", breakUntil: clock + 60 * 60000 });
  assert.equal(calls.length, 4);
  const secondAgain = calls[3];
  assert.equal(secondAgain.options.token, "two");
  assert.equal(secondAgain.options.number, 2);
  assert.equal(primary.stopped, false);
  assert.equal(third.stopped, false);
  assert.deepEqual(exits, []);
});

test("desktopSession needs a token array", async () => {
  const { broadcast, calls } = fakeBroadcast();
  const exits = [];
  desktopSession({ tokens: null }, { broadcast, emit: () => {}, exit: code => exits.push(code) });
  await tick();
  assert.deepEqual(exits, [1]);
  const empty = [];
  desktopSession({ tokens: [] }, { broadcast, emit: () => {}, exit: code => empty.push(code) });
  await tick();
  assert.deepEqual(empty, [1]);
  assert.equal(calls.length, 0);
});
