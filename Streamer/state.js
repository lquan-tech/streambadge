// Local per-account ledger for the desktop 10-hour round and its 60-minute
// break. Only Discord user ids and counters are stored here — never tokens.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalizeLedger } from "./counting.js";

const dir = process.platform === "win32"
  ? join(process.env.LOCALAPPDATA || tmpdir(), "StreamBadge")
  : join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "streambadge");
// Overridable only for offline tests.
const file = process.env.STREAMBADGE_STATE || join(dir, "state.json");

const load = () => {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" && data.accounts && typeof data.accounts === "object"
      ? data : { accounts: {} };
  } catch {
    return { accounts: {} };
  }
};

const state = load();
if (!state.accounts || typeof state.accounts !== "object") state.accounts = {};

export function stateFile() {
  return file;
}

export function account(user) {
  const item = normalizeLedger(state.accounts[user]);
  state.accounts[user] = item;
  return item;
}

export function save() {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, file);
  } catch {}
}
