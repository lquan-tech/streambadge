// Session orchestration shared by the VPS protocol and the desktop app. No
// Discord imports live here, so offline tests can inject fake runners.
import { setTimeout as delay } from "node:timers/promises";

// The VPS launcher's original protocol: one primary and, optionally, one
// second account that starts after the primary is live. Events stay exactly
// as the deployed VPS expects: second_account + [Streamer 2] log lines and
// unprefixed viewer_list with number 1 or 2.
export function legacySession(options, { broadcast, emit, exit = code => process.exit(code) }) {
  const { token, secondToken } = options;
  const accounts = secondToken ? [token, secondToken] : [token];
  const extras = [];
  let closing = false;
  const group = {
    users: new Map(),
    advance(number) {
      if (closing || number >= accounts.length || extras[number - 1]) return;
      extras[number - 1] = broadcast({
        ...options, token: accounts[number], number: number + 1, group,
        report: (message, event = "log", extra = {}) => {
          if (event === "viewer_list") return emit("", event, extra);
          if (event === "account") return emit(`[Streamer 2] ${message}`, "second_account", extra);
          return emit(`[Streamer 2] ${message}`, "log", extra);
        },
      });
    },
    close() {
      closing = true;
      return Promise.allSettled(extras.filter(Boolean).map(runner => runner.stop()));
    },
  };
  const primary = broadcast({ ...options, token: accounts[0], number: 1, group, report: emit });
  primary.done.then(async ({ error }) => {
    await group.close();
    exit(error ? 1 : 0);
  });
  return { stop: error => primary.stop(error), done: primary.done };
}

// Desktop: every account runs independently with its own badge ledger and
// 10-hour / 60-minute rhythm; a secondary account starts once the previous
// one is live; the Watcher only follows Streamer 1 (Rust never adds more
// targets). When an account reaches the cap it leaves, waits out its break
// and starts the next round from zero while the other accounts carry on.
export function desktopSession(options, { broadcast, emit, exit = code => process.exit(code), wait = delay, now = Date.now }) {
  const { tokens, capMinutes = 600, breakMinutes = 60, ...shared } = options;
  const accounts = Array.isArray(tokens) ? tokens : [];
  let closing = false, finished = false;
  const runners = new Array(accounts.length).fill(null);
  const launched = new Array(accounts.length).fill(false);

  function finish(code) {
    if (finished) return;
    finished = true;
    closing = true;
    const active = runners.filter(Boolean);
    Promise.allSettled(active.map(runner => runner.stop())).then(() => exit(code));
  }

  const group = {
    users: new Map(),
    advance(number) {
      // Account `number` (1-based) just went live; bring up the next row once.
      if (closing || number >= accounts.length) return;
      const next = number;
      if (launched[next] || runners[next]) return;
      launch(next);
    },
  };

  function launch(index) {
    if (closing || runners[index]) return;
    launched[index] = true;
    const runner = broadcast({
      ...shared, token: accounts[index], number: index + 1, group,
      report: (message, event = "log", extra = {}) => emit(message, event, { number: index + 1, ...extra }),
      enhanced: true, capSec: capMinutes * 60, breakMinutes, requireSciAck: true,
    });
    runners[index] = runner;
    runner.done.then(async result => {
      if (runners[index] === runner) runners[index] = null;
      if (closing) return;
      if (result.reason === "cap") {
        while (!closing && result.breakUntil > now()) {
          await wait(Math.min(1000, Math.max(1, result.breakUntil - now())));
        }
        if (closing) return;
        launch(index);
        return;
      }
      if (index === 0) {
        finish(result.error ? 1 : 0);
        return;
      }
      // A secondary account that failed hands its row to the next account
      // that never started.
      if (result.reason === "error") {
        const next = launched.findIndex((started, i) => i > index && !started);
        if (next > index) launch(next);
      }
    });
  }

  const stop = () => finish(0);
  if (accounts.length) launch(0);
  else finish(1);
  return { stop };
}
