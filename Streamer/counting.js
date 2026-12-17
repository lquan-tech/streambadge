// Pure rules for counted streaming time, badge reconciliation, the 10-hour
// cap and viewer grace. Ported from BadgeMaxxer (MIT) and kept separate from
// Discord connections so everything can be tested offline.
export const HOUR = 3600;
export const DEFAULT_CAP_HOURS = 10;
export const DEFAULT_CAP_SEC = DEFAULT_CAP_HOURS * HOUR;
export const DEFAULT_BREAK_MINUTES = 60;
export const VIEWER_GRACE_MS = 3000;
export const BADGE_POLL_MS = 3600000;
export const CHECKPOINT_SEC = 20;
export const MIN_RUN_SEC = 120;

// Returns what one 1-second tick should do. Time only counts while the
// stream is live, media and gateway are healthy, Science was accepted when
// required, and at least one viewer is present.
export function countedTick(state) {
  const { live, ending, mediaReady, gatewayReady, viewers, sciOk, requireSciAck, capSec, countedSec } = state;
  if (!live || ending || !mediaReady || !gatewayReady) return { action: "idle" };
  if (viewers < 1) return { action: "zero" };
  if (requireSciAck && !sciOk) return { action: "wait" };
  const next = countedSec + 1;
  if (capSec > 0 && next >= capSec) return { action: "cap", countedSec: next };
  return { action: "count", countedSec: next };
}

export function capBreakUntil(now, breakMinutes) {
  return now + Math.max(0, breakMinutes) * 60000;
}

export function onBreak(breakUntil, now) {
  return Number(breakUntil) > now;
}

// Upstream starts Science after a 3 second grace period once a viewer
// appears, and resets the timer whenever the channel becomes empty again.
export function viewerGrace(currentSince, viewers, now, graceMs = VIEWER_GRACE_MS) {
  if (viewers < 1) return { since: 0, ready: false };
  const since = currentSince || now;
  return { since, ready: now - since >= graceMs };
}

export function normalizeLedger(input) {
  const ledger = { ...(input && typeof input === "object" ? input : {}) };
  const count = value => (Number.isFinite(value) && value > 0 ? value : 0);
  ledger.countedSec = count(ledger.countedSec);
  ledger.inflightSec = count(ledger.inflightSec);
  ledger.carrySec = count(ledger.carrySec);
  ledger.breakUntil = count(ledger.breakUntil);
  ledger.inflightAt = count(ledger.inflightAt);
  ledger.lastBadge = typeof ledger.lastBadge === "number" && Number.isFinite(ledger.lastBadge) ? ledger.lastBadge : null;
  ledger.sawFrac = !!ledger.sawFrac;
  return ledger;
}

// Move the seconds counted by the running cycle into the round ledger.
// Seconds already reflected in the badge (carrySec) are deducted first.
export function commitLive(ledger, sec) {
  if (sec > 0) {
    const carried = Math.min(sec, ledger.carrySec || 0);
    ledger.carrySec = (ledger.carrySec || 0) - carried;
    ledger.countedSec = (ledger.countedSec || 0) + (sec - carried);
  }
  ledger.inflightSec = 0;
  ledger.inflightAt = 0;
  return ledger.countedSec;
}

export function budgetSec(ledger, capSec = DEFAULT_CAP_SEC) {
  return capSec - (ledger.countedSec || 0);
}

// Round counter including the running cycle and excluding what the badge
// already shows (same formula as BadgeMaxxer's status line).
export function roundCounted(ledger, pending = 0) {
  return Math.max(0, (ledger.countedSec || 0) + pending - (ledger.carrySec || 0));
}

// Records a new badge reading. Returns true when the badge number changed.
export function badgeSeen(ledger, cur) {
  if (!Number.isFinite(cur)) return false;
  const changed = ledger.lastBadge !== null && cur !== ledger.lastBadge;
  ledger.lastBadge = cur;
  if (!Number.isInteger(cur)) ledger.sawFrac = true;
  return changed;
}

// Discord syncs badge progress in batches. A rise means some of the hours
// already stored (or still in flight) have been credited, so remove them
// from the round counter and mark up to inflightSec as carrySec.
export function reconcileBadge(ledger, prev, cur) {
  if (!Number.isFinite(prev) || !Number.isFinite(cur) || cur <= prev) return null;
  if (!(ledger.countedSec > 0 || ledger.inflightSec > 0)) return null;
  const rise = (cur - prev) * HOUR;
  const before = ledger.countedSec || 0;
  const take = Math.min(before, rise);
  ledger.countedSec = before - take;
  const room = Math.max(0, (ledger.inflightSec || 0) - (ledger.carrySec || 0));
  ledger.carrySec = (ledger.carrySec || 0) + Math.min(rise - take, room);
  if (ledger.countedSec < (ledger.sawFrac ? 300 : 3600)) ledger.countedSec = 0;
  return { rise, before, after: ledger.countedSec, carry: ledger.carrySec };
}

// Reaching the cap zeroes the round and starts the break countdown.
export function startBreak(ledger, now, breakMinutes = DEFAULT_BREAK_MINUTES) {
  ledger.countedSec = 0;
  ledger.inflightSec = 0;
  ledger.inflightAt = 0;
  ledger.carrySec = 0;
  ledger.breakUntil = capBreakUntil(now, breakMinutes);
  return ledger.breakUntil;
}

export function releaseHold(ledger) {
  ledger.countedSec = 0;
  ledger.inflightSec = 0;
  ledger.inflightAt = 0;
  ledger.carrySec = 0;
  ledger.breakUntil = 0;
  return ledger;
}

// Recover a ledger saved by a run that exited without committing.
export function recover(ledger) {
  let recovered = 0;
  if (ledger.inflightSec > 0) {
    recovered = ledger.inflightSec;
    ledger.countedSec = (ledger.countedSec || 0) + recovered;
    ledger.inflightSec = 0;
  }
  ledger.inflightAt = 0;
  if (ledger.carrySec > 0) {
    ledger.countedSec = Math.max(0, (ledger.countedSec || 0) - ledger.carrySec);
    ledger.carrySec = 0;
  }
  return recovered;
}
