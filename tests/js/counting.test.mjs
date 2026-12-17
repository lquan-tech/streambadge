import test from "node:test";
import assert from "node:assert/strict";
import {
  BADGE_POLL_MS, CHECKPOINT_SEC, DEFAULT_BREAK_MINUTES, DEFAULT_CAP_HOURS, DEFAULT_CAP_SEC, HOUR,
  MIN_RUN_SEC, VIEWER_GRACE_MS, badgeSeen, budgetSec, capBreakUntil, commitLive, countedTick,
  normalizeLedger, onBreak, reconcileBadge, recover, releaseHold, roundCounted, startBreak, viewerGrace,
} from "../../Streamer/counting.js";

const base = { live: true, ending: false, mediaReady: true, gatewayReady: true, viewers: 2, sciOk: true,
  requireSciAck: true, capSec: 36000, countedSec: 100 };

test("defaults match the 10 hour / 60 minute / 3 second rhythm", () => {
  assert.equal(DEFAULT_CAP_HOURS, 10);
  assert.equal(DEFAULT_CAP_SEC, 36000);
  assert.equal(DEFAULT_BREAK_MINUTES, 60);
  assert.equal(VIEWER_GRACE_MS, 3000);
  assert.equal(BADGE_POLL_MS, 3600000);
  assert.equal(CHECKPOINT_SEC, 20);
  assert.equal(MIN_RUN_SEC, 120);
  assert.equal(HOUR, 3600);
});

test("countedTick only counts while live, healthy, acknowledged and watched", () => {
  assert.deepEqual(countedTick({ ...base, live: false }), { action: "idle" });
  assert.deepEqual(countedTick({ ...base, ending: true }), { action: "idle" });
  assert.deepEqual(countedTick({ ...base, mediaReady: false }), { action: "idle" });
  assert.deepEqual(countedTick({ ...base, gatewayReady: false }), { action: "idle" });
  assert.deepEqual(countedTick({ ...base, viewers: 0 }), { action: "zero" });
  assert.deepEqual(countedTick({ ...base, sciOk: false }), { action: "wait" });
  assert.deepEqual(countedTick({ ...base, sciOk: false, requireSciAck: false }), { action: "count", countedSec: 101 });
  assert.deepEqual(countedTick(base), { action: "count", countedSec: 101 });
  assert.deepEqual(countedTick({ ...base, countedSec: 35999 }), { action: "cap", countedSec: 36000 });
  assert.deepEqual(countedTick({ ...base, capSec: 0, countedSec: 35999 }), { action: "count", countedSec: 36000 });
});

test("cap break helpers", () => {
  const now = 1_000_000;
  assert.equal(capBreakUntil(now, 60), now + 60 * 60000);
  assert.equal(capBreakUntil(now, 0), now);
  assert.equal(onBreak(now + 1, now), true);
  assert.equal(onBreak(now, now), false);
  assert.equal(onBreak(0, now), false);
});

test("viewerGrace waits 3 seconds after a viewer appears and resets when empty", () => {
  assert.deepEqual(viewerGrace(0, 0, 5000), { since: 0, ready: false });
  assert.deepEqual(viewerGrace(0, 1, 5000), { since: 5000, ready: false });
  assert.deepEqual(viewerGrace(5000, 1, 7999), { since: 5000, ready: false });
  assert.deepEqual(viewerGrace(5000, 1, 8000), { since: 5000, ready: true });
  assert.deepEqual(viewerGrace(5000, 0, 9000), { since: 0, ready: false });
});

test("normalizeLedger repairs missing or invalid fields", () => {
  const ledger = normalizeLedger({ countedSec: -4, inflightSec: "9", carrySec: 30, lastBadge: "12", sawFrac: 1 });
  assert.equal(ledger.countedSec, 0);
  assert.equal(ledger.inflightSec, 0);
  assert.equal(ledger.carrySec, 30);
  assert.equal(ledger.breakUntil, 0);
  assert.equal(ledger.inflightAt, 0);
  assert.equal(ledger.lastBadge, null);
  assert.equal(ledger.sawFrac, true);
  assert.equal(normalizeLedger({ lastBadge: 12.5 }).lastBadge, 12.5);
});

test("commitLive spends carrySec first and clears inflight", () => {
  const ledger = { countedSec: 100, carrySec: 30, inflightSec: 50, inflightAt: 123 };
  assert.equal(commitLive(ledger, 50), 120);
  assert.equal(ledger.countedSec, 120);
  assert.equal(ledger.carrySec, 0);
  assert.equal(ledger.inflightSec, 0);
  assert.equal(ledger.inflightAt, 0);
  assert.equal(commitLive(ledger, 0), 120);
  const partial = { countedSec: 100, carrySec: 80, inflightSec: 5 };
  assert.equal(commitLive(partial, 20), 100);
  assert.equal(partial.carrySec, 60);
  assert.equal(partial.countedSec, 100);
});

test("budgetSec and roundCounted account for stored and carried seconds", () => {
  const ledger = { countedSec: 3600, carrySec: 1200 };
  assert.equal(budgetSec(ledger), 32400);
  assert.equal(budgetSec(ledger, 7200), 3600);
  assert.equal(roundCounted(ledger, 100), 2500);
  assert.equal(roundCounted({ countedSec: 0, carrySec: 500 }, 100), 0);
});

test("badgeSeen tracks changes and fractional readings", () => {
  const ledger = { lastBadge: null, sawFrac: false };
  assert.equal(badgeSeen(ledger, 12), false);
  assert.equal(ledger.lastBadge, 12);
  assert.equal(ledger.sawFrac, false);
  assert.equal(badgeSeen(ledger, 12), false);
  assert.equal(badgeSeen(ledger, 12.5), true);
  assert.equal(ledger.lastBadge, 12.5);
  assert.equal(ledger.sawFrac, true);
  assert.equal(badgeSeen(ledger, NaN), false);
  assert.equal(ledger.lastBadge, 12.5);
});

test("reconcileBadge removes credited hours and carries the excess into the running cycle", () => {
  const ledger = { countedSec: 7200, inflightSec: 0, carrySec: 0, sawFrac: false };
  assert.deepEqual(reconcileBadge(ledger, 10, 11), { rise: 3600, before: 7200, after: 3600, carry: 0 });
  assert.equal(ledger.countedSec, 3600);

  const short = { countedSec: 1800, inflightSec: 1000, carrySec: 0, sawFrac: true };
  assert.deepEqual(reconcileBadge(short, 5, 6), { rise: 3600, before: 1800, after: 0, carry: 1000 });
  assert.equal(short.countedSec, 0);
  assert.equal(short.carrySec, 1000);

  const capped = { countedSec: 100, inflightSec: 500, carrySec: 200, sawFrac: true };
  const result = reconcileBadge(capped, 1, 2);
  assert.equal(result.after, 0);
  assert.equal(result.carry, 500);
  assert.equal(capped.carrySec, 500);

  const sawFracDrop = { countedSec: 2400, inflightSec: 0, carrySec: 0, sawFrac: true };
  assert.equal(reconcileBadge(sawFracDrop, 4, 4.5).after, 600);
  assert.equal(reconcileBadge(sawFracDrop, 4.5, 5).after, 0);

  const wholeHourFloor = { countedSec: 3000, inflightSec: 0, carrySec: 0, sawFrac: false };
  assert.equal(reconcileBadge(wholeHourFloor, 1, 1.5).after, 0);
});

test("reconcileBadge ignores drops, non-finite readings and empty ledgers", () => {
  const ledger = { countedSec: 7200, inflightSec: 0, carrySec: 0 };
  assert.equal(reconcileBadge(ledger, 10, 10), null);
  assert.equal(reconcileBadge(ledger, 10, 9.5), null);
  assert.equal(reconcileBadge(ledger, null, 11), null);
  assert.equal(reconcileBadge(ledger, 10, NaN), null);
  assert.equal(ledger.countedSec, 7200);
  assert.equal(reconcileBadge({ countedSec: 0, inflightSec: 0 }, 10, 11), null);
});

test("startBreak zeroes the round and sets the break countdown", () => {
  const ledger = { countedSec: 36000, inflightSec: 20, inflightAt: 99, carrySec: 5 };
  assert.equal(startBreak(ledger, 5000, 60), 5000 + 60 * 60000);
  assert.equal(ledger.countedSec, 0);
  assert.equal(ledger.inflightSec, 0);
  assert.equal(ledger.inflightAt, 0);
  assert.equal(ledger.carrySec, 0);
  assert.equal(ledger.breakUntil, 5000 + 60 * 60000);
});

test("releaseHold clears the round and break", () => {
  const ledger = { countedSec: 10, inflightSec: 2, inflightAt: 3, carrySec: 4, breakUntil: 5 };
  releaseHold(ledger);
  assert.deepEqual(ledger, { countedSec: 0, inflightSec: 0, inflightAt: 0, carrySec: 0, breakUntil: 0 });
});

test("recover credits an uncommitted checkpoint and drops the carry offset", () => {
  const ledger = { countedSec: 1000, inflightSec: 50, carrySec: 200, inflightAt: 5, breakUntil: 99 };
  assert.equal(recover(ledger), 50);
  assert.equal(ledger.countedSec, 850);
  assert.equal(ledger.inflightSec, 0);
  assert.equal(ledger.carrySec, 0);
  assert.equal(ledger.inflightAt, 0);
  assert.equal(ledger.breakUntil, 99);
  const clean = { countedSec: 10, inflightSec: 0, carrySec: 0 };
  assert.equal(recover(clean), 0);
  assert.equal(clean.countedSec, 10);
});
