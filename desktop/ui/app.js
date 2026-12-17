"use strict";

const $ = id => document.getElementById(id);
const all = selector => document.querySelectorAll(selector);
const send = (action, data = {}) => window.ipc.postMessage(JSON.stringify({ action, ...data }));
const icon = (button, name) => button.querySelector("use").setAttribute("href", `#i-${name}`);
const streamId = number => `streamer-${number}`;
const streamInputs = () => Array.from(all("#streamers input"));
const roleName = role => role === "watcher" ? "Watcher" : role === "system" ? "Hệ thống" : role.replace("streamer-", "Streamer ");
const roleColor = role => role === "watcher" ? "purple" : role === "system" ? "" : role === streamId(1) ? "mint" : "blue";
const wallpaper = $("preview").src;
const value = id => $(id).value.trim();
const watching = new Set();
const confirmed = new Set();
const rounds = new Map();
const consentNotes = new Map();
let mode = "pair", active = false, loading = false, selected = false;
let clockStart = 0, lastMinutes = "0", toastTimeout;

const pad = n => String(n).padStart(2, "0");
const blankRound = () => ({
  badge: null, seconds: 0, capSec: 36000, viewers: 0, science: "", resumeAt: 0, counted: false,
});
const fmtElapsed = seconds => {
  const t = Math.max(0, Math.floor(seconds));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};
const fmtCountdown = ms => {
  const t = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
};
const fmtBadge = hours => Number.isInteger(hours)
  ? String(hours)
  : String(Math.round(hours * 100) / 100).replace(".", ",");
const capHours = capSec => {
  const hours = (capSec || 36000) / 3600;
  return Number.isInteger(hours) ? String(hours) : hours.toFixed(1).replace(".", ",");
};

function log(role, message, error = false) {
  const lines = $("lines");
  const row = document.createElement("div");
  row.className = error ? "log-row error" : "log-row";
  const time = document.createElement("time");
  time.textContent = new Date().toLocaleTimeString("vi-VN", { hour12: false });
  const source = document.createElement("span");
  source.className = roleColor(role);
  source.textContent = roleName(role);
  const text = document.createElement("span");
  text.textContent = message;
  row.append(time, source, text);
  const follow = lines.scrollHeight - lines.scrollTop - lines.clientHeight < 30;
  lines.append(row);
  if (lines.childElementCount > 400) lines.firstChild.remove();
  if (follow) lines.scrollTop = lines.scrollHeight;
  if (error && $("logs").hidden) $("logsTab").classList.add("unread");
}

function screen(logs) {
  $("logs").hidden = !logs;
  $("studio").hidden = logs;
  $("logsTab").ariaPressed = String(logs);
  $("studioTab").ariaPressed = String(!logs);
  $("toast").hidden = true;
  if (logs) {
    $("logsTab").classList.remove("unread");
    $("lines").scrollTop = $("lines").scrollHeight;
  }
}

function warn(message, field) {
  if (field && $(field)) {
    screen(false);
    $(field).closest(".field")?.classList.add("invalid");
    $(field).focus();
  }
  clearTimeout(toastTimeout);
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimeout = setTimeout(() => { $("toast").hidden = true; }, 5500);
}

function setStatus(text, kind = "") {
  $("status").textContent = text;
  $("status").dataset.kind = kind;
}

function state(role, text, kind = "busy") {
  const badge = $(role)?.closest(".account")?.querySelector(".state");
  if (badge) {
    badge.textContent = text;
    badge.dataset.kind = kind;
  }
  updateRound(role);
}

function makeRound(role) {
  const card = document.createElement("div");
  card.className = "round";
  card.id = `round-${role}`;
  const head = document.createElement("div");
  head.className = "round-head";
  const name = document.createElement("span");
  name.className = "round-name";
  name.textContent = roleName(role);
  const chip = document.createElement("span");
  chip.className = "round-state";
  chip.textContent = "Chưa chạy";
  head.append(name, chip);
  const numbers = document.createElement("div");
  numbers.className = "round-numbers";
  const time = document.createElement("strong");
  time.className = "round-time";
  const value = document.createElement("span");
  value.className = "round-value";
  const cap = document.createElement("small");
  cap.className = "round-cap";
  time.append(value, cap);
  const badge = document.createElement("span");
  badge.className = "round-badge";
  numbers.append(time, badge);
  const bar = document.createElement("div");
  bar.className = "bar";
  bar.append(document.createElement("i"));
  const meta = document.createElement("div");
  meta.className = "round-meta";
  const science = document.createElement("span");
  science.className = "round-science";
  const viewers = document.createElement("span");
  viewers.className = "round-viewers";
  meta.append(science, viewers);
  card.append(head, numbers, bar, meta);
  return card;
}

function nearBottom() {
  const main = document.querySelector("main");
  return active && !$("studio").hidden && main.scrollHeight - main.scrollTop - main.clientHeight < 48;
}

function keepBottom(follow) {
  if (!follow) return;
  const main = document.querySelector("main");
  main.scrollTop = main.scrollHeight;
}

function updateRound(role, now = Date.now()) {
  const r = rounds.get(role);
  const card = $(`round-${role}`);
  if (!r || !card) return;
  const follow = nearBottom();
  const pill = $(role)?.closest(".account")?.querySelector(".state");
  const chip = card.querySelector(".round-state");
  chip.textContent = pill?.textContent || "Chưa chạy";
  chip.dataset.kind = pill?.dataset.kind || "";
  const capSec = r.capSec || 36000;
  const breaking = r.resumeAt > now;
  card.classList.toggle("full", breaking || (r.counted && r.seconds >= capSec));
  card.querySelector(".round-value").textContent = breaking ? "Nghỉ" : fmtElapsed(r.seconds);
  card.querySelector(".round-cap").textContent = breaking
    ? `· vào lại sau ${fmtCountdown(r.resumeAt - now)}`
    : ` / ${capHours(capSec)} giờ`;
  const badge = card.querySelector(".round-badge");
  const strong = document.createElement("b");
  strong.textContent = r.badge === null ? "chưa đọc" : `${fmtBadge(r.badge)} giờ`;
  badge.replaceChildren("Huy hiệu: ", strong);
  const pct = breaking ? 100 : Math.min(100, Math.max(0, (r.seconds / capSec) * 100));
  card.querySelector(".bar i").style.width = `${pct}%`;
  const science = card.querySelector(".round-science");
  science.textContent = r.science === "ok" ? "Science: Discord đã xác nhận"
    : r.science === "retry" ? "Science: chưa xác nhận · sẽ thử lại"
    : r.science === "waiting" ? "Science: chờ người xem"
    : "Science: chưa gửi";
  science.className = `round-science ${r.science === "ok" ? "ok" : r.science ? "wait" : ""}`;
  card.querySelector(".round-viewers").textContent = r.counted ? `${r.viewers} người xem` : "Chưa có dữ liệu";
  keepBottom(follow);
}

function syncRounds() {
  const host = $("progressRows");
  const roles = streamInputs().map(input => input.id).filter(Boolean);
  for (const role of [...rounds.keys()]) {
    if (roles.includes(role)) continue;
    rounds.delete(role);
    consentNotes.delete(role);
    $(`round-${role}`)?.remove();
  }
  for (const role of roles) {
    if (!rounds.has(role)) rounds.set(role, blankRound());
    if (!$(`round-${role}`)) host.append(makeRound(role));
    updateRound(role);
  }
  renderConsent();
}

function renderConsent() {
  const note = $("consentNote");
  const follow = nearBottom();
  const entries = [...consentNotes.entries()];
  note.replaceChildren();
  note.hidden = !entries.length;
  note.classList.toggle("error", entries.length > 0 && entries.every(([, item]) => item.error));
  for (const [role, item] of entries) {
    const line = document.createElement("div");
    line.textContent = `${roleName(role)}: ${item.text}`;
    note.append(line);
  }
  keepBottom(follow);
}

function count() {
  $("streamCount").textContent = `${$("streamers").childElementCount} Streamer`;
  $("clearTokens").hidden = active || ![...streamInputs(), $("watcher")].some(input => input.value);
}

function numberRows() {
  const rows = $("streamers").children;
  Array.from(rows).forEach((row, index) => {
    const id = streamId(index + 1);
    const name = roleName(id);
    const input = row.querySelector("input");
    row.dataset.role = input.id = row.querySelector("label").htmlFor = id;
    input.placeholder = `Token ${name}`;
    row.querySelector(".name").textContent = name;
    row.querySelector(".badge").className = `badge ${roleColor(id)}`;
    const remove = row.querySelector(".remove");
    remove.hidden = active || rows.length === 1;
    remove.id = `remove-${index + 1}`;
    remove.title = `Xóa ${name}`;
  });
  $("toast").hidden = true;
  count();
  syncRounds();
}

function addStreamer(focus = true) {
  if (active) return;
  const row = $("streamerRow").content.firstElementChild.cloneNode(true);
  const input = row.querySelector("input");
  const reveal = row.querySelector(".reveal");
  reveal.onclick = () => mask(reveal, input.type === "password");
  row.querySelector(".remove").onclick = () => {
    if (active || $("streamers").childElementCount === 1) return;
    const next = row.nextElementSibling || row.previousElementSibling;
    mask(reveal);
    input.value = "";
    row.remove();
    numberRows();
    next.querySelector("input").focus();
  };
  $("streamers").append(row);
  numberRows();
  if (focus) input.focus();
}

function mask(button, show = false) {
  const field = button.previousElementSibling;
  field.type = show ? "text" : "password";
  button.title = show ? "Ẩn token" : "Hiện token";
  icon(button, show ? "hide" : "eye");
  clearTimeout(button.autoHide);
  if (show) button.autoHide = setTimeout(() => mask(button), 8000);
}

function hideTokens() {
  all(".reveal").forEach(button => mask(button));
}

function buttonState(stopping = false) {
  $("run").disabled = loading || stopping;
  $("run").classList.toggle("stop", active);
  icon($("run"), active ? "stop" : "play");
  $("run").querySelector("span").textContent =
    loading ? "Đang đọc video…" : stopping ? "Đang dừng…" : active ? "Dừng phiên" : "Bắt đầu phiên";
  ["reset", "pick", "audio"].forEach(id => { $(id).disabled = loading || active; });
}

function lock(running) {
  active = running;
  hideTokens();
  all("#studio input, #studio select, #modes button").forEach(el => { el.disabled = running; });
  $("paste").hidden = running;
  $("pick").hidden = running;
  $("addStreamer").hidden = running;
  $("reset").hidden = running || !selected;
  $("progressPanel").hidden = !running;
  all("[data-role]").forEach(row => {
    row.querySelector(".field").hidden = running;
    row.querySelector(".state").hidden = !running;
  });
  numberRows();
  buttonState();
}

function tick() {
  if (clockStart) {
    const seconds = Math.max(0, Math.floor((Date.now() - clockStart) / 1000));
    $("clock").textContent = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map(pad).join(":");
  }
  const now = Date.now();
  for (const [role, r] of rounds) {
    if (!r.resumeAt) continue;
    if (r.resumeAt > now) {
      state(role, `Nghỉ · còn ${fmtCountdown(r.resumeAt - now)}`, "break");
    } else {
      r.resumeAt = 0;
      r.seconds = 0;
      r.counted = false;
      r.science = "";
      state(role, "Chuẩn bị vào lại", "busy");
      if (role === streamId(1)) setStatus("Chuẩn bị vào lại", "busy");
    }
  }
}
setInterval(tick, 1000);

function start() {
  screen(false);
  hideTokens();
  const config = {
    mode, link: value("link"),
    streamers: mode === "watch" ? [] : streamInputs().map(input => input.value.trim()),
    watcher: mode === "stream" ? "" : value("watcher"),
    target: mode === "watch" ? value("target") : "",
    minutes: Number(lastMinutes), audio: selected && $("audio").ariaPressed === "true",
    profile: value("quality"),
  };
  $("run").disabled = true;
  send("start", { config });
}

function started() {
  watching.clear();
  confirmed.clear();
  consentNotes.clear();
  renderConsent();
  for (const [role, r] of rounds) Object.assign(r, blankRound());
  lock(true);
  $("clock").textContent = "00:00:00";
  setStatus("Đang kết nối", "busy");
  $("streamers").scrollTop = 0;
  for (const input of streamInputs()) {
    state(input.id, input.id === streamId(1) ? "Đang kết nối" : "Chờ đến lượt");
  }
  state("watcher", mode === "watch" ? "Đang kết nối" : "Chờ luồng chính");
  keepBottom(true);
  log("system", `Bắt đầu phiên · ${document.querySelector("#modes [aria-pressed=true]").textContent}`);
}

function watchStatus() {
  if (watching.size) {
    state("watcher", mode === "watch" ? "Đang xem Go Live" : "Đang xem Streamer 1", "live");
  } else {
    state("watcher", "Đang chờ Go Live");
  }
  if (mode === "watch") {
    if (watching.size) {
      setStatus("Đang xem", "live");
      clockStart ||= Date.now();
    } else {
      setStatus("Đang chờ", "busy");
    }
  }
}

function worker({ role, message, event, streamState, number, detail = {} }) {
  if (role === "streamer") role = streamId(number);
  if (message) log(role, message, event === "error");
  if (role === "watcher") {
    if (event === "watcher_account") state(role, "Đã đăng nhập");
    const status = streamState || event;
    if (status === "live") watching.add(number || 1);
    else if (status === "waiting" && number) watching.delete(number);
    else if (status === "waiting") watching.clear();
    else return;
    watchStatus();
    return;
  }
  const round = rounds.get(role);
  if (event === "connecting") {
    if (round) Object.assign(round, blankRound());
    state(role, "Đang kết nối");
    if (role === streamId(1)) setStatus("Đang kết nối", "busy");
  }
  if (event === "account") state(role, "Đang mở Go Live");
  if (event === "live") {
    if (round) {
      round.resumeAt = 0;
      if (!round.science) round.science = "waiting";
    }
    state(role, confirmed.has(role) ? "Đang phát · Đã có Watcher" : "Đang phát", "live");
    if (number === 1) {
      setStatus("Đang phát", "live");
      clockStart ||= Date.now();
      if (mode === "pair") state("watcher", "Đang kết nối");
    }
  }
  if (event === "badge" && round && typeof detail.hours === "number" && Number.isFinite(detail.hours)) {
    round.badge = detail.hours;
    updateRound(role);
  }
  if (event === "counted" && round) {
    round.seconds = Math.max(0, Number(detail.seconds) || 0);
    round.capSec = Number(detail.capSec) > 0 ? Number(detail.capSec) : round.capSec;
    round.viewers = Math.max(0, Number(detail.viewers) || 0);
    round.counted = true;
    round.resumeAt = 0;
    updateRound(role);
  }
  if (event === "science" && round) {
    round.science = detail.ok ? "ok" : "retry";
    updateRound(role);
  }
  if (event === "cap" && round) {
    round.seconds = round.capSec || 36000;
    round.resumeAt = Number(detail.resumeAt) || 0;
    round.counted = true;
    state(role, "Đang nghỉ", "break");
    if (role === streamId(1)) setStatus("Đang nghỉ", "break");
  }
  if (event === "break" && round) {
    const resumeAt = Number(detail.resumeAt) || 0;
    if (resumeAt > Date.now()) {
      round.resumeAt = resumeAt;
      state(role, "Đang nghỉ", "break");
      if (role === streamId(1)) setStatus("Đang nghỉ", "break");
    } else {
      round.resumeAt = 0;
      round.seconds = 0;
      round.counted = false;
      round.science = "";
      state(role, "Bắt đầu vòng mới", "busy");
      if (role === streamId(1)) setStatus("Đang kết nối", "busy");
    }
  }
  if (event === "consent") {
    const off = Array.isArray(detail.off) ? detail.off : [];
    if (off.length) consentNotes.set(role, { text: message, error: false });
    else if (detail.error) consentNotes.set(role, { text: message, error: true });
    else consentNotes.delete(role);
    renderConsent();
  }
  if (event === "error" || event === "stopped") {
    const pill = $(role)?.closest(".account")?.querySelector(".state");
    if (event === "error") state(role, "Đã dừng", "error");
    else if (pill?.dataset.kind !== "error") state(role, "Đã dừng", "");
    confirmed.delete(role);
    if (round) {
      round.resumeAt = 0;
      round.science = "";
      updateRound(role);
    }
    if (watching.delete(number)) watchStatus();
    if (event === "error" && number > 1) warn(`${roleName(role)}: ${message}`);
  }
}

function setAudio(on) {
  $("audio").ariaPressed = String(on);
  $("audio").title = on ? "Tắt âm thanh" : "Bật âm thanh";
  icon($("audio"), on ? "sound" : "muted");
}

function source({ error, name, image }) {
  loading = false;
  buttonState();
  if (error) return warn(error);
  selected = !!image;
  $("preview").src = image || wallpaper;
  $("preview").alt = name || "Nền cực quang bên hồ";
  $("filename").textContent = name || "Nền mặc định";
  $("filename").title = name || "";
  $("sourceIcon").setAttribute("href", selected ? "#i-monitor" : "#i-image");
  $("audio").hidden = $("reset").hidden = !selected;
  $("pick").lastChild.textContent = selected ? "Đổi video" : "Chọn video";
  setAudio(false);
}

window.receive = data => {
  switch (data.type) {
    case "invalid":
      buttonState();
      warn(data.message, data.field);
      break;
    case "started": started(); break;
    case "worker": worker(data); break;
    case "viewer": {
      const role = streamId(data.number);
      if (data.present) confirmed.add(role);
      else confirmed.delete(role);
      const badge = $(role)?.closest(".account")?.querySelector(".state");
      if (badge?.dataset.kind === "live") state(role, data.present ? "Đang phát · Đã có Watcher" : "Đang phát", "live");
      log("watcher", `${data.present ? "Discord xác nhận Watcher đang xem" : "Watcher đã rời luồng"} ${roleName(role)}.`);
      break;
    }
    case "stopping":
      setStatus("Đang dừng", "busy");
      buttonState(true);
      tick();
      clockStart = 0;
      break;
    case "end":
      lock(false);
      setStatus(data.error ? "Lỗi kết nối" : "Đã dừng", data.error ? "error" : "");
      log("system", data.error || "Đã dừng phiên.", !!data.error);
      if (data.error) warn(data.error);
      break;
    case "loading": loading = true; buttonState(); break;
    case "video": source(data); break;
    case "paste":
      if (!data.link) return warn("Hãy sao chép liên kết kênh thoại trên Discord trước.", "link");
      $("link").value = data.link.trim();
      $("link").dispatchEvent(new Event("input", { bubbles: true }));
      break;
    case "check":
      $("check").disabled = false;
      $("result").textContent = [["streamer", "Node.js / Streamer"], ["watcher", "Python / Watcher"], ["ffmpeg", "FFmpeg"]]
        .map(([key, title]) => `${title}: ${data[key] ? "OK" : "cần kiểm tra"}`).join(" · ");
      break;
  }
};

$("run").onclick = () => {
  if (!active) return start();
  buttonState(true);
  send("stop");
};
$("logsTab").onclick = () => screen(true);
$("studioTab").onclick = () => screen(false);
$("clearLogs").onclick = () => $("lines").replaceChildren();
$("help").onclick = () => $("guide").showModal();
$("check").onclick = () => {
  $("check").disabled = true;
  $("result").textContent = "Đang kiểm tra…";
  send("check");
};
$("clearTokens").onclick = () => {
  for (const input of [...streamInputs(), $("watcher")]) input.value = "";
  hideTokens();
  count();
};
$("toast").onclick = () => { $("toast").hidden = true; };
$("audio").onclick = () => setAudio($("audio").ariaPressed !== "true");
$("expand").onclick = () => {
  $("picture").querySelector("img").src = $("preview").src;
  $("picture").showModal();
};
$("picture").onclick = () => $("picture").close();
$("minutes").onchange = () => {
  if (value("minutes") !== "custom") {
    lastMinutes = value("minutes");
    return;
  }
  $("duration").showModal();
  $("custom").select();
};
$("duration").querySelector("form").onsubmit = event => {
  event.preventDefault();
  lastMinutes = String(Number(value("custom")));
  const select = $("minutes");
  if (!Array.from(select.options).some(o => o.value === lastMinutes)) {
    select.querySelector(".custom")?.remove();
    const option = new Option(`${lastMinutes} phút`, lastMinutes);
    option.className = "custom";
    select.add(option, select.options.length - 1);
  }
  $("duration").close();
};
$("duration").onclose = () => { $("minutes").value = lastMinutes; };
all(".dismiss").forEach(b => { b.onclick = () => b.closest("dialog").close(); });
$("addStreamer").onclick = () => addStreamer();
const watcherReveal = $("watcher").nextElementSibling;
watcherReveal.onclick = () => mask(watcherReveal, $("watcher").type === "password");
addStreamer(false);
all("[data-command]").forEach(b => { b.onclick = () => send(b.dataset.command); });
all("#modes button").forEach(b => {
  b.onclick = () => {
    hideTokens();
    mode = document.body.dataset.mode = b.dataset.mode;
    all("#modes button").forEach(el => { el.ariaPressed = String(el === b); });
    all(".invalid").forEach(el => el.classList.remove("invalid"));
    $("toast").hidden = true;
  };
});
document.addEventListener("input", e => {
  e.target.closest(".field")?.classList.remove("invalid");
  $("toast").hidden = true;
  count();
});
window.addEventListener("blur", hideTokens);
// WebView2 handles title-bar dragging. Delegate resize gestures to the native window.
for (const side of ["n", "s", "w", "e", "nw", "ne", "sw", "se"]) {
  const grip = document.createElement("div");
  grip.className = "edge";
  grip.style.cursor = `${side}-resize`;
  const size = side.length === 2 ? "8px" : "4px";
  grip.style.width = /[ew]/.test(side) ? size : "100%";
  grip.style.height = /[ns]/.test(side) ? size : "100%";
  grip.style[side.includes("s") ? "bottom" : "top"] = "0";
  grip.style[side.includes("e") ? "right" : "left"] = "0";
  grip.onmousedown = e => { if (!e.button) send("resize", { edge: side }); };
  document.body.append(grip);
}
