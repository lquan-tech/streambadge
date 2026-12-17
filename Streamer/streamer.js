import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { lookup } from "node:dns/promises";
import { Client, Options } from "@lng2004/discord.js-selfbot-v13";
import { badge, backgroundFrames, desktop, lite, playBackground, startFeed } from "./media.js";
import { consent, daveEvent, endedEvent, identity, makeScience, premiumTier, readBadge, startedEvents } from "./science.js";
import { account as ledgerFor, save as saveLedger } from "./state.js";
import {
  BADGE_POLL_MS, CHECKPOINT_SEC, DEFAULT_BREAK_MINUTES, MIN_RUN_SEC, VIEWER_GRACE_MS,
  badgeSeen, budgetSec, commitLive, countedTick, onBreak, reconcileBadge, recover, roundCounted,
  startBreak, viewerGrace,
} from "./counting.js";
import { desktopSession, legacySession } from "./sessions.js";

const emit = (message, event = "log", extra = {}) =>
  process.stdout.write(JSON.stringify({ event, message, ...extra }) + "\n");

const profiles = { badge, lite, desktop };
const GUILD_TIER = { NONE: 0, TIER_1: 1, TIER_2: 2, TIER_3: 3 };
const CONSENT_NAMES = {
  personalization: "Sử dụng dữ liệu để cá nhân hóa trải nghiệm Discord",
  usage_statistics: "Sử dụng dữ liệu để cải thiện Discord",
};
const hostOf = endpoint => String(endpoint || "").replace(/^[a-z]+:\/\//, "").replace(/\/.*$/, "").replace(/:\d+$/, "");

// Science events need the media_session_id from the voice and stream sockets.
// The library does not expose it, so (desktop only) wrap the global WebSocket
// and read op 4 frames on discord.media sockets, like BadgeMaxxer does.
// Several desktop accounts share one Node process, so each socket is tagged
// with the BaseMediaConnection that created it (botId + voice/stream kind)
// instead of letting every account's hook see every other account's socket.
const mediaHooks = new Set();
let websocketHook = null;
let startingConnection = null;
function hookMediaSockets() {
  if (websocketHook) return websocketHook;
  websocketHook = (async () => {
    const Native = globalThis.WebSocket;
    if (typeof Native !== "function") return;
    const library = "@dank074/discord-video-stream";
    const { BaseMediaConnection } = await import(new URL("client/voice/BaseMediaConnection.js", import.meta.resolve(library)));
    if (typeof BaseMediaConnection?.prototype?.start !== "function") return;
    const start = BaseMediaConnection.prototype.start;
    class MediaSocket extends Native {
      constructor(...args) {
        super(...args);
        const owner = startingConnection;
        try {
          const url = String(args[0] || "");
          if (!owner || !/discord\.media/.test(url)) return;
          this.addEventListener("message", event => {
            if (typeof event.data !== "string") return;
            let msg;
            try { msg = JSON.parse(event.data); } catch { return; }
            if (!msg || msg.op !== 4 || msg.d?.media_session_id == null) return;
            const kind = "streamKey" in owner ? "stream" : "voice";
            const botId = String(owner.botId || "");
            for (const hook of mediaHooks) hook(botId, kind, String(msg.d.media_session_id));
          });
        } catch {}
      }
    }
    BaseMediaConnection.prototype.start = function (...args) {
      const previous = startingConnection;
      startingConnection = this;
      try {
        // The WebSocket is constructed synchronously inside start().
        return start.apply(this, args);
      } finally {
        startingConnection = previous;
      }
    };
    globalThis.WebSocket = MediaSocket;
  })().catch(error => {
    websocketHook = null;
    throw error;
  });
  return websocketHook;
}

const formatHours = sec => (sec / 3600).toFixed(1);
const capLabel = sec => {
  const hours = sec / 3600;
  return Number.isInteger(hours) ? String(hours) : hours.toFixed(1);
};

// One Discord client and one Go Live connection. The desktop adds the same
// telemetry, consent check, badge read and 10-hour round as BadgeMaxxer; the
// VPS keeps the original behaviour without any of it.
function broadcast({ token, number, report, group, guild, channel, file, audio, minutes,
  profile: profileName, lite: useLite, wallpaper, reportViewers, enhanced,
  capSec = 0, breakMinutes = DEFAULT_BREAK_MINUTES, requireSciAck = true, viewerGraceMs = VIEWER_GRACE_MS }) {
  const profile = profiles[profileName] || (useLite ? lite : desktop);
  const controller = new AbortController();
  const { signal } = controller;
  let client, streamer, feed, timer, monitor, countTimer, sciTimer, badgeTimer;
  let ident = null, science = null;
  let room, user = "", key = "", ledger = null;
  let live = false, liveAt = 0, ending = false, sciActive = false, sciOk = false, sciNext = 0, premium = 0;
  let scienceCtx = null, sciStartedAt = 0, lastViewerIds = new Set(), presentSince = 0, maxViewers = 0, zeroRecvSec = 0;
  let voiceHost = "", streamHost = "", streamRegion = "", lastBadge = null;
  let pending = 0, lastCheckpoint = 0;
  const msid = { voice: "", stream: "" };
  let finish;
  const done = new Promise(resolve => { finish = resolve; });

  const mediaHook = (botId, kind, id) => {
    if (botId && user && botId === user) msid[kind] = id;
  };

  // Upstream counts channel members as viewers in addition to the stream's
  // viewer_ids. Treating voice presence as a viewer for other streamers is
  // upstream behaviour, not something Discord documents.
  function viewers() {
    const ids = new Set(lastViewerIds);
    try { for (const member of room?.members?.values() || []) ids.add(member.id); } catch {}
    try {
      const states = room?.guild?.voiceStates?.cache;
      if (states) for (const state of states.values()) if (state.channelId === channel) ids.add(state.id);
    } catch {}
    if (user) ids.delete(user);
    return ids.size;
  }

  function gatewayReady() {
    try {
      const shard = client?.ws?.shards?.first?.();
      return shard ? shard.status === 0 : client?.ws?.status === 0;
    } catch {
      return false;
    }
  }

  function mediaReady() {
    const media = streamer?.voiceConnection?.streamConnection;
    return !!media && !media._closed && !!media.webRtcConn?.ready;
  }

  async function stop(error, reason = error ? "error" : "stopped") {
    if (ending) return;
    ending = true;
    if (error) report(error, "error");
    clearTimeout(timer);
    clearInterval(monitor);
    clearInterval(countTimer);
    clearInterval(sciTimer);
    clearInterval(badgeTimer);
    controller.abort();
    mediaHooks.delete(mediaHook);
    const wasLive = live;
    live = false;
    // Persist the round before any network wait so the ledger and the 10-hour
    // cap survive even if Discord is slow or the process is stopped.
    if (enhanced && ledger) {
      const secs = pending;
      pending = 0;
      commitLive(ledger, secs);
      if (reason === "cap") {
        startBreak(ledger, Date.now(), breakMinutes);
        saveLedger();
        report(`Đã đủ ${capLabel(capSec)} giờ tính. Nghỉ ${breakMinutes} phút rồi tự chạy lại vòng mới từ 0.`,
          "cap", { minutes: breakMinutes, resumeAt: ledger.breakUntil });
      } else {
        saveLedger();
      }
    }
    if (enhanced && science && scienceCtx && wasLive) {
      scienceCtx.maxViewers = maxViewers;
      scienceCtx.zeroRecvSec = zeroRecvSec;
      try {
        // Keep shutdown inside the desktop's stop deadline even on a slow link.
        await Promise.race([
          science.post([endedEvent(scienceCtx, (Date.now() - sciStartedAt) / 1000)]),
          delay(5000, undefined, { ref: false }),
        ]);
      } catch {}
    }
    feed?.kill("SIGKILL");
    try { streamer?.stopStream(); } catch {}
    try { if (streamer?.voiceConnection) streamer.leaveVoice(); } catch {}
    if (number !== 1 && reason !== "cap") report("Đã dừng.", "stopped");
    await delay(300);
    try { client?.destroy(); } catch {}
    if (group?.users.get(user) === number) group.users.delete(user);
    finish({ reason, error, breakUntil: ledger?.breakUntil || 0 });
  }

  function timeout(message, seconds = 45) {
    clearTimeout(timer);
    timer = setTimeout(() => stop(message), seconds * 1000);
  }

  async function pollBadge(force = false) {
    if (!enhanced || !ledger) return [false, null];
    try {
      const cur = await readBadge(token, ident);
      const prev = ledger.lastBadge;
      const changed = badgeSeen(ledger, cur);
      const rise = changed ? reconcileBadge(ledger, prev, cur) : null;
      if (force || cur !== lastBadge) {
        lastBadge = cur;
        report(`Huy hiệu Streaming: ${cur} giờ.`, "badge", { hours: cur });
      }
      if (rise) {
        report(`Huy hiệu tăng ${prev} → ${cur} giờ (+${formatHours(rise.rise)} giờ): đã đối chiếu sổ vòng, còn ${formatHours(ledger.countedSec)} giờ.`,
          "badge", { hours: cur });
      }
      saveLedger();
      return [true, null];
    } catch (error) {
      return [false, error];
    }
  }

  async function baselineBadge() {
    let ok = false, failure = null;
    for (let attempt = 1; attempt <= 6 && !ok && !signal.aborted; attempt++) {
      [ok, failure] = await pollBadge(true);
      if (!ok && attempt < 6) await delay(5000, undefined, { signal }).catch(() => {});
    }
    if (signal.aborted) return false;
    if (!ok && ledger.lastBadge === null) {
      await stop(`Không đọc được tiến độ huy hiệu Streaming nên chưa có mốc ban đầu (${failure?.message || "lỗi mạng"}). Kiểm tra token và mạng.`);
      return false;
    }
    if (!ok) {
      report(`Không đọc được tiến độ huy hiệu mới (${failure?.message || "lỗi mạng"}), tiếp tục với mốc đã lưu ${ledger.lastBadge} giờ.`,
        "badge", { hours: ledger.lastBadge });
    }
    return true;
  }

  async function startScience() {
    if (!science || sciActive || ending) return;
    sciActive = true;
    sciStartedAt = Date.now();
    const ctx = scienceCtx = {
      guildId: guild, channelId: channel, userId: user,
      voiceMsid: msid.voice, streamMsid: msid.stream,
      voiceHost, streamHost, streamRegion,
      fps: profile.fps, height: profile.height, width: profile.width,
      bitrate: room?.bitrate || 64000,
      bitrateTarget: profile.bitrate * 1000, bitrateMax: profile.maxrate * 1000,
      voiceStates: room?.members?.size || viewers() + 1,
      withAudio: audio,
      guildTier: GUILD_TIER[String(room?.guild?.premiumTier)] || 0,
      userPremiumTier: premium,
      extraEvents: true,
    };
    maxViewers = 0;
    zeroRecvSec = 0;
    try { if (streamHost) ctx.sfuAddress = (await lookup(streamHost)).address; } catch {}
    if (signal.aborted || scienceCtx !== ctx) return;
    let ok = false, info = "";
    try {
      [ok, info] = await science.post(startedEvents(ctx));
    } catch (error) {
      info = error.message;
    }
    if (signal.aborted || scienceCtx !== ctx) return;
    sciOk = ok;
    report(ok
      ? "Discord đã nhận tín hiệu Go Live; giờ sẽ được tính khi có người xem."
      : `Discord chưa xác nhận tín hiệu Go Live (${info}). Sẽ thử lại.`, "science", { ok });
    if (ok) {
      const since = Date.now();
      setTimeout(() => {
        if (!signal.aborted && sciActive && scienceCtx === ctx) {
          science.post([daveEvent(ctx, Math.max(2, viewers() + 1), Date.now() - since)]).catch(() => {});
        }
      }, 8500 + Math.floor(Math.random() * 2000)).unref?.();
    } else {
      sciActive = false;
      sciNext = Date.now() + 30000;
      presentSince = 0;
    }
  }

  async function run() {
    const staticVideo = (useLite || wallpaper) && !file;
    if (staticVideo && wallpaper) {
      try { backgroundFrames(profile, true); }
      catch { return stop("Không tạo được nền. Kiểm tra FFmpeg và tệp aurora.png."); }
    }
    // The pinned v7 entry point eagerly loads libav and sharp. The static
    // screen only needs the Discord/WebRTC client, especially on 512 MiB.
    const library = "@dank074/discord-video-stream";
    const { Streamer, playStream } = await import(staticVideo
      ? new URL("client/Streamer.js", import.meta.resolve(library)) : library);
    if (signal.aborted) return;
    client = new Client(useLite || enhanced ? {
      makeCache: Options.cacheWithLimits({
        ...Options.defaultMakeCacheSettings,
        MessageManager: 0,
        PresenceManager: 0,
        GuildMemberManager: { maxSize: 64, keepOverLimit: member => member.id === client?.user?.id },
        UserManager: { maxSize: 512, keepOverLimit: user => user.id === client?.user?.id },
      }),
    } : {});
    streamer = new Streamer(client);
    client.on("error", () => stop("Lỗi kết nối Discord."));
    report("Đang đăng nhập Discord…", "connecting");
    timeout("Hết thời gian chờ đăng nhập.");
    try {
      await client.login(token);
      if (!client.isReady()) await once(client, "ready", { signal });
    } catch {
      return stop("Không đăng nhập được. Kiểm tra token Streamer và mạng.");
    }
    if (signal.aborted) return;
    clearTimeout(timer);
    room = client.channels.cache.get(channel);
    if (room?.guildId !== guild || room.type !== "GUILD_VOICE") {
      return stop("Không tìm thấy kênh thoại thường. Kiểm tra liên kết và quyền truy cập.");
    }
    user = client.user.id;
    const existing = group?.users.get(user);
    if (existing && existing !== number) return stop(`Trùng tài khoản với Streamer ${existing}.`);
    group?.users.set(user, number);
    key = `guild:${guild}:${channel}:${user}`;

    if (enhanced) {
      ident = await identity();
      if (signal.aborted) return;
      science = makeScience(token, ident);
      premium = await premiumTier(token, ident);
      if (signal.aborted) return;
      ledger = ledgerFor(user);
      const recovered = recover(ledger);
      if (recovered > 0) report(`Đã khôi phục ${formatHours(recovered)} giờ tính từ lần chạy trước.`, "ledger");
      // A break that already elapsed while this row was waiting to relaunch
      // is stale; clear it before checking the remaining budget.
      if (ledger.breakUntil && !onBreak(ledger.breakUntil, Date.now())) {
        ledger.breakUntil = 0;
        saveLedger();
      }
      if (capSec > 0 && !onBreak(ledger.breakUntil, Date.now()) && capSec > MIN_RUN_SEC
          && budgetSec(ledger, capSec) < MIN_RUN_SEC) {
        startBreak(ledger, Date.now(), breakMinutes);
        report(`Vòng trước còn dưới ${Math.round(MIN_RUN_SEC / 60)} phút. Bắt đầu nghỉ ${breakMinutes} phút.`,
          "break", { resumeAt: ledger.breakUntil });
      }
      if (onBreak(ledger.breakUntil, Date.now())) {
        saveLedger();
        report(`Đang trong giờ nghỉ. Còn ${Math.ceil((ledger.breakUntil - Date.now()) / 60000)} phút.`,
          "break", { resumeAt: ledger.breakUntil });
        while (!signal.aborted && Date.now() < ledger.breakUntil) {
          await delay(Math.min(1000, Math.max(1, ledger.breakUntil - Date.now())));
        }
        if (signal.aborted) return;
        ledger.breakUntil = 0;
        ledger.countedSec = 0;
        ledger.carrySec = 0;
        ledger.inflightSec = 0;
        saveLedger();
        report("Hết giờ nghỉ, bắt đầu vòng mới từ 0.", "break", { resumeAt: 0 });
      }
      try {
        const off = await consent(token, ident);
        if (off.length) {
          report(`Quyền riêng tư đang tắt: ${off.map(k => CONSENT_NAMES[k] || k).join(" và ")}. `
            + "Bật trong Cài đặt người dùng > Dữ liệu & bảo mật để Discord tính giờ.", "consent", { off });
        } else {
          report("Quyền riêng tư đã bật cho việc tính giờ.", "consent", { off: [] });
        }
      } catch {
        report("Không kiểm tra được quyền riêng tư. Kiểm tra mạng và thử lại.", "consent", { off: [], error: true });
      }
      if (signal.aborted) return;
      if (!(await baselineBadge())) return;
      if (signal.aborted) return;
      badgeTimer = setInterval(() => {
        pollBadge(false).then(([ok, failure]) => {
          if (!ok && failure) {
            report(`Chưa đọc được tiến độ huy hiệu (${failure.message}).`, "badge", { hours: null });
          }
        });
      }, BADGE_POLL_MS);
    }

    report(`Đã đăng nhập Streamer (${user}). Đang vào kênh thoại…`, "account", { user });
    client.on("raw", ({ t, d }) => {
      if (t === "VOICE_SERVER_UPDATE") voiceHost = hostOf(d.endpoint);
      if (t === "STREAM_SERVER_UPDATE" && d.stream_key === key) streamHost = hostOf(d.endpoint);
      if ((useLite || reportViewers) && (t === "STREAM_UPDATE" || t === "STREAM_CREATE") &&
          d.stream_key === key && Array.isArray(d.viewer_ids)) {
        lastViewerIds = new Set(d.viewer_ids.map(String));
        report("", "viewer_list", { number, viewers: d.viewer_ids });
      }
      if ((t === "STREAM_CREATE" || t === "STREAM_UPDATE") && d.stream_key === key && d.region) {
        streamRegion = String(d.region);
      }
      if (t === "STREAM_DELETE" && d.stream_key === key) stop("Discord đã đóng luồng phát.");
      if (t === "VOICE_STATE_UPDATE" && d.user_id === user && d.guild_id === guild &&
          d.channel_id !== channel) stop("Tài khoản đã rời kênh thoại đã chọn.");
    });
    if (enhanced) {
      try { await hookMediaSockets(); } catch {}
      mediaHooks.add(mediaHook);
    }
    timeout("Không vào được kênh. Kiểm tra quyền Connect và Stream.", 60);
    await streamer.joinVoice(guild, channel);
    if (signal.aborted) return;
    report("Đã vào kênh. Đang mở Go Live…");
    // On the small VPS, loading FFmpeg and the native media libraries from
    // cold storage can take over a minute before WebRTC is ready.
    timeout("Go Live chưa kết nối được. Kiểm tra quyền phát và nguồn video.", useLite ? 150 : 60);
    let started = 0, disconnected = 0;
    monitor = setInterval(() => {
      const media = streamer.voiceConnection?.streamConnection;
      if (media?.webRtcConn.ready) {
        disconnected = 0;
        if (!started) {
          started = Date.now();
          live = true;
          liveAt = Date.now();
          presentSince = 0;
          clearTimeout(timer);
          report(`Go Live đã kết nối • ${profile.height}p / ${profile.fps} fps`, "live");
          group?.advance(number);
        }
      } else if (started && ++disconnected >= 15) {
        return stop("Mất kết nối Go Live.");
      }
      if (started && minutes && Date.now() - started >= minutes * 60000) {
        report("Đã hết thời lượng phát.");
        stop();
      }
    }, 1000);

    if (enhanced) {
      countTimer = setInterval(() => {
        if (!ledger || !live || ending) return;
        const now = Date.now();
        const count = viewers();
        if (sciActive) {
          const w = lastViewerIds.size;
          if (w > maxViewers) maxViewers = w;
          if (w === 0) zeroRecvSec++;
        }
        const effective = roundCounted(ledger, pending);
        const tick = countedTick({
          live, ending, mediaReady: mediaReady(), gatewayReady: gatewayReady(),
          viewers: count, sciOk, requireSciAck, capSec, countedSec: effective,
        });
        if (tick.action !== "count" && tick.action !== "cap") return;
        pending += 1;
        if (pending - lastCheckpoint >= CHECKPOINT_SEC) {
          lastCheckpoint = pending;
          ledger.inflightSec = pending;
          ledger.inflightAt = now;
          saveLedger();
        }
        const total = tick.countedSec;
        if (total % 5 === 0 || tick.action === "cap") {
          report("", "counted", { seconds: total, capSec: capSec || 0, viewers: count });
        }
        if (tick.action === "cap") {
          report(`Vòng đã tính đủ ${capLabel(capSec)} giờ.`, "log");
          stop(null, "cap");
        }
      }, 1000);
      sciTimer = setInterval(() => {
        if (!science || sciActive || ending || !live || !gatewayReady()) return;
        const now = Date.now();
        if (now < sciNext) return;
        if (viewers() < 1) {
          presentSince = 0;
          return;
        }
        const grace = viewerGrace(presentSince, 1, now, viewerGraceMs);
        presentSince = grace.since;
        if (grace.ready) startScience();
      }, 1000);
    }

    if (staticVideo) {
      await playBackground(streamer, signal, profile, wallpaper);
    } else {
      feed = startFeed(file, audio, profile);
      feed.on("error", () => stop("Không khởi động được FFmpeg."));
      feed.stderr.on("data", chunk => report(`FFmpeg: ${String(chunk).trim().slice(0, 240)}`));
      feed.on("close", () => stop("FFmpeg đã dừng. Kiểm tra video và bộ mã hóa."));
      await playStream(feed.stdout, streamer, { type: "go-live", frameRate: profile.fps }, signal);
    }
    await stop();
  }

  run().catch(() => stop("Lỗi khi mở kênh thoại hoặc xử lý video."));
  return { stop: error => stop(error), done };
}

function startSession(input) {
  const deps = { broadcast, emit, exit: code => process.exit(code) };
  return input.tokens ? desktopSession(input, deps) : legacySession(input, deps);
}

// Read the session from the launcher's pipe, never from command line arguments.
const input = createInterface({ input: process.stdin, terminal: false });
let stop = error => process.exit(error ? 1 : 0);
input.once("line", line => {
  try {
    stop = startSession(JSON.parse(line)).stop;
  } catch {
    process.exit(1);
  }
});
input.on("close", () => stop());
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
process.on("uncaughtException", () => stop("Lỗi thư viện phát. Kiểm tra phiên bản Node.js và FFmpeg."));
process.on("unhandledRejection", () => stop("Kết nối hoặc mã hóa video gặp lỗi."));
