// Desktop parity with BadgeMaxxer's Discord client telemetry, consent check
// and Streaming badge reader. Ported from
// https://github.com/ItzMeShadow999/BadgeMaxxer/tree/40cfef33c6497da3998618e6f39c4bdfb1d91b1e
// (MIT). The VPS never enables this module.
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9253 Chrome/148.0.7778.280 Electron/42.7.1 Safari/537.36";
export const PROPERTIES_URL = "https://cordapi.dolfi.es/api/v2/properties/windows";
export const CONSENT_KEYS = ["personalization", "usage_statistics"];
const RTC_WORKER = "1.7.10";
const VOICE_BACKEND = "0.22.4";
export const STREAM_BACKEND = "0.22.4+shauno.link.protocol.awareness-e5c426be5";
const backendFor = host => (String(host || "").startsWith("c-") ? STREAM_BACKEND : VOICE_BACKEND);

const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const uuid = () => randomUUID();
const regionOf = host => {
  const h = String(host || "").split(".")[0];
  const m = h.match(/^((?:c-)?[a-z]+)\d/);
  return m ? m[1] : (h.replace(/\d+$/, "").replace(/-+$/, "") || null);
};

export const localProps = () => ({
  os: "Windows", browser: "Discord Client", release_channel: "stable", client_version: "1.0.9253",
  os_version: "10.0.26200", os_arch: "x64", app_arch: "x64", system_locale: "en-US", has_client_mods: false,
  browser_user_agent: UA, browser_version: "42.7.1", os_sdk_version: "26200",
  client_build_number: 594031, native_build_number: 88414, client_event_source: null, client_app_state: "focused",
});

// Upstream first asks cordapi for current Discord client properties and falls
// back to the bundled snapshot when that service is unreachable.
export function identityFrom(remote) {
  const props = remote && typeof remote === "object" && !Array.isArray(remote) ? remote : localProps();
  const ids = { launchId: uuid(), launchSignature: uuid(), heartbeatSession: uuid() };
  props.client_launch_id = ids.launchId;
  props.launch_signature = ids.launchSignature;
  props.client_heartbeat_session_id = ids.heartbeatSession;
  return { ...ids, launchTs: Date.now(), props, superProps: Buffer.from(JSON.stringify(props)).toString("base64") };
}

export async function identity(fetchImpl = fetch) {
  let props = null;
  try {
    const r = await fetchImpl(PROPERTIES_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UA },
      body: "{}",
      signal: AbortSignal.timeout(10000),
    });
    if (r.ok) props = (await r.json()).properties;
  } catch {}
  return identityFrom(props);
}

const headers = (token, ident, json = false) => ({
  authorization: token, "user-agent": UA, "x-super-properties": ident.superProps,
  ...(json ? { "content-type": "application/json", origin: "https://discord.com", referer: "https://discord.com/channels/@me" } : {}),
});

// Reads only: the app never changes Discord privacy settings on the user's
// behalf (upstream grantConsent defaults to false).
export async function consent(token, ident, fetchImpl = fetch) {
  const r = await fetchImpl("https://discord.com/api/v9/users/@me/consent", {
    headers: headers(token, ident, true), signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  return CONSENT_KEYS.filter(k => !(j[k] && j[k].consented));
}

export async function premiumTier(token, ident, fetchImpl = fetch) {
  try {
    const r = await fetchImpl("https://discord.com/api/v9/users/@me", {
      headers: headers(token, ident), signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return 0;
    return Number((await r.json()).premium_type) || 0;
  } catch {
    return 0;
  }
}

export async function readBadge(token, ident, fetchImpl = fetch) {
  const r = await fetchImpl("https://discord.com/api/v9/users/@me/badges", {
    headers: headers(token, ident), signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const data = await r.json();
  for (const b of (data && data.badges) || []) {
    if (b && (b.badge_id === 19 || b.name === "Streaming")) {
      const raw = b.progress && b.progress[0] && b.progress[0].current;
      const cur = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
      if (!Number.isFinite(cur)) throw new Error("Streaming badge has no numeric progress");
      return cur;
    }
  }
  throw new Error("no Streaming badge in the response");
}

export function makeScience(token, ident, { fetchImpl = fetch, retryDelayMs = 4000 } = {}) {
  let analytics = null;
  let seq = rnd(15, 34);
  // Upstream builds a 24-byte client_uuid: 16 random bytes, 2 random bytes,
  // 2 zero bytes, then the event sequence number as a little-endian uint32.
  const uuidBase = Buffer.concat([randomBytes(16), randomBytes(2), Buffer.from([0, 0])]);
  const clientUuid = n => {
    const b = Buffer.alloc(24);
    uuidBase.copy(b);
    b.writeUInt32LE(Math.max(n, 0) >>> 0, 20);
    return b.toString("base64");
  };
  const getAnalytics = async () => {
    if (analytics) return analytics;
    try {
      const r = await fetchImpl("https://discord.com/api/v9/users/@me?with_analytics_token=true", {
        headers: headers(token, ident), signal: AbortSignal.timeout(10000),
      });
      if (r.ok) analytics = (await r.json()).analytics_token || null;
    } catch {}
    return analytics;
  };
  const post = async events => {
    let tok = await getAnalytics();
    // Upstream retries the analytics token twice, 4 seconds apart.
    for (let i = 0; !tok && i < 2; i++) {
      await sleep(retryDelayMs);
      tok = await getAnalytics();
    }
    if (!tok) return [false, "no analytics token"];
    const now = Date.now();
    const body = {
      token: tok,
      events: events.map(([type, props, ago = 0]) => {
        const n = ++seq;
        const track = now - ago;
        return {
          type,
          properties: {
            client_track_timestamp: track,
            client_heartbeat_session_id: ident.heartbeatSession,
            event_sequence_number: n,
            ...props,
            client_performance_memory: 0,
            accessibility_features: 524544,
            rendered_locale: "en-US",
            uptime_app: Math.max(0, Math.floor((track - ident.launchTs) / 1000)),
            launch_signature: ident.launchSignature,
            client_rtc_state: "RTC_CONNECTED",
            client_app_state: "focused",
            client_viewport_width: 1100,
            client_viewport_height: 720,
            ...props,
            client_uuid: clientUuid(n - 3),
            client_send_timestamp: now,
          },
        };
      }),
    };
    try {
      const r = await fetchImpl("https://discord.com/api/v9/science", {
        method: "POST", headers: headers(token, ident, true), body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      return [r.status === 204, String(r.status)];
    } catch (e) {
      return [false, String((e && e.cause && e.cause.code) || (e && e.message) || e)];
    }
  };
  return { post };
}

function connEvents(c, o) {
  const part = o.ctx === "stream" ? { participant_type: "streamer" } : {};
  const aw = rnd(100, 400), au = rnd(60, 250), cn = rnd(500, 900), ice = rnd(80, 300), rc = rnd(100, 320);
  const total = aw + au + cn + ice + rc + rnd(0, 12);
  return [
    ["voice_connection_connecting", {
      input_device: "Default", input_device_count: 1, output_device: "Default", output_device_count: 1,
      camera_device: "Default", camera_device_count: 1, guild_id: c.guildId, channel_id: c.channelId,
      rtc_connection_id: o.rtc, hostname: o.host || null, connect_count: 1, context: o.ctx, channel_type: 2,
      ...part, is_muted: true, join_voice_id: o.joinId, connection_serial: o.serial, client_rtc_state: o.state,
    }, o.ago[0]],
    ["voice_connection_success", {
      guild_id: c.guildId, channel_id: c.channelId, channel_type: 2, rtc_connection_id: o.rtc, context: o.ctx,
      voice_backend_version: o.backend, rtc_worker_backend_version: RTC_WORKER, hostname: o.host || null,
      port: 19302, protocol: "webrtc", cloudflare_best_region: null, connect_time: total, connect_count: 1,
      audio_subsystem: "standard", audio_layer: "", automatic_audio_subsystem: true, media_session_id: o.msid,
      ...part, join_voice_id: o.joinId, is_camera_enabled: false, video_supported: true,
      state_awaiting_endpoint_ms: aw, state_authenticating_ms: au, state_connecting_ms: cn, state_disconnected_ms: 0,
      state_ice_checking_ms: ice, state_no_route_ms: 0, state_rtc_connecting_ms: rc, state_rtc_disconnected_ms: 0,
    }, o.ago[1]],
    ["voice_connection_ttc_collected", {
      rtc_connection_id: o.rtc, hostname: o.host || null, time_1_creation_to_connect: aw, time_2_media_engine_connect: rnd(5, 20),
      time_5_scheduling_connected_callback: null, time_6_state_connected_to_end_measure: null, connect_count: 1,
      rtc_connecting_native_connect: null, rtc_connecting_native_codecs: null, rtc_connecting_native_crypto_modes: null,
      select_protocol_duration_ms: rnd(70, 180),
    }, o.ago[2]],
  ];
}

export function startedEvents(c) {
  const base = { guild_id: c.guildId, channel_id: c.channelId, channel_type: 2 };
  const vrtc = uuid();
  const joinId = uuid();
  c.srtc = uuid();
  const vback = backendFor(c.voiceHost), sback = backendFor(c.streamHost);
  const vsc = c.voiceStates || 1;
  const extra = c.extraEvents !== false;
  const ut = Number.isFinite(c.userPremiumTier) ? c.userPremiumTier : 0;
  const vconn = extra ? connEvents(c, { rtc: vrtc, ctx: "default", host: c.voiceHost, msid: c.voiceMsid, joinId, serial: 0, backend: vback, state: "AWAITING_ENDPOINT", ago: [8818, 7304, 7304] }) : [];
  const sconn = extra ? connEvents(c, { rtc: c.srtc, ctx: "stream", host: c.streamHost, msid: c.streamMsid, joinId: null, serial: 1, backend: sback, state: "RTC_CONNECTED", ago: [1055, 0, 0] }) : [];
  const settings = ago => ["stream_settings_update", {
    user_premium_tier: ut, guild_premium_tier: c.guildTier || 0, stream_quality_user_premium_tier: ut ? 1 : 0,
    stream_quality_guild_premium_tier: 2, stream_quality_preset: 3, stream_quality_resolution: c.height,
    stream_quality_frame_rate: c.fps, soundshare_enabled: !!c.withAudio, stream_drawing_enabled: true,
  }, ago];
  return [
    ["join_voice_channel", {
      location: null, channel_id: c.channelId, channel_type: 2, channel_bitrate: c.bitrate || 64000,
      guild_id: c.guildId, game_name: "", game_platform: null, was_moved: false,
      join_voice_id: joinId, custom_status_count: 0, voice_state_count: vsc, video_stream_count: 0, video_enabled: false,
      client_rtc_state: "DISCONNECTED",
    }, 9264],
    ...vconn.slice(0, 1),
    ["media_session_joined", {
      ...base, rtc_connection_id: vrtc, context: "default", voice_backend_version: vback,
      rtc_worker_backend_version: RTC_WORKER, media_session_id: c.voiceMsid, client_rtc_state: "RTC_CONNECTING",
    }, 7594],
    ...vconn.slice(1),
    ...(extra ? [settings(4528), settings(1732)] : []),
    ["video_input_toggled", {
      video_input_type: "screen", video_toggle_source: "app", enabled_inputs: ["screen"], preview_enabled: true,
      video_input_resolution: c.height, video_input_frame_rate: c.fps,
      soundshare_session: null, share_game_name: null, share_game_id: null, quality_preset: 3,
      game_platform: null, game_name: null, game_exe_name: null, game_id: null,
      channel_id: c.channelId, channel_type: 2, guild_id: c.guildId,
      media_session_id: c.voiceMsid, voice_state_count: vsc, video_stream_count: 0, video_enabled: false,
    }, 1689],
    ...(extra ? [["video_layout_toggled", {
      video_layout: "pip", channel_id: c.channelId, channel_type: 2, guild_id: c.guildId,
      media_session_id: c.voiceMsid, voice_state_count: vsc, video_stream_count: 0, video_enabled: false,
      game_name: null, game_id: null,
    }, 1689]] : []),
    ...sconn.slice(0, 1),
    ["media_session_joined", {
      ...base, rtc_connection_id: c.srtc, context: "stream", voice_backend_version: sback,
      rtc_worker_backend_version: RTC_WORKER, media_session_id: c.streamMsid, parent_media_session_id: c.voiceMsid,
    }, 117],
    ["video_stream_started", {
      channel_id: c.channelId, rtc_connection_id: c.srtc,
      media_session_id: c.streamMsid, parent_media_session_id: c.voiceMsid, sender_user_id: c.userId,
      context: "stream", guild_id: c.guildId, stream_region: c.streamRegion || regionOf(c.streamHost) || regionOf(c.voiceHost),
      stream_source_type: "window", guild_region: regionOf(c.voiceHost),
      participant_type: "streamer", video_layout: "theatre", client_event_source: "APP",
      voice_backend_version: sback, rtc_worker_backend_version: RTC_WORKER,
      video_input_resolution: c.height, video_input_frame_rate: c.fps,
      soundshare_session: null, share_game_name: null, share_game_id: null, quality_preset: 3,
      connection_type: "unknown", effective_connection_speed: "unknown", source_location_stack: ["rtc panel"],
    }, 106],
    ...sconn.slice(1),
  ];
}

export function daveEvent(c, roster, sinceMs) {
  return ["secure_frames_transition", {
    guild_id: c.guildId, channel_id: c.channelId, channel_type: 2, rtc_connection_id: c.srtc, context: "stream",
    voice_backend_version: backendFor(c.streamHost), rtc_worker_backend_version: RTC_WORKER,
    media_session_id: c.streamMsid, parent_media_session_id: c.voiceMsid, sender_user_id: c.userId,
    transition_id: 0, protocol_version: 1, start_to_init_duration: rnd(600, 1200), init_duration: rnd(8, 25),
    last_proposals_duration: rnd(15, 45), total_proposals_size: 250 * roster, total_commit_welcome_size: 580 * roster,
    commit_wait_duration: rnd(25, 70), commit_duration: rnd(2, 8), commit_size: 100 * roster + 3, commit_error: false,
    active_transition_count: 1, time_since_creation: sinceMs, users_added_count: roster, users_removed_count: 0,
    roster_size_after: roster, alone_wait_duration: 0, time_to_dave_group_excluding_wait: sinceMs + rnd(800, 1300),
    client_app_state: "unfocused",
  }];
}

const zeros = names => Object.fromEntries(names.map(n => [n, 0]));
const nulls = names => Object.fromEntries(names.map(n => [n, null]));
const withPct = (pre, ps) => ps.map(p => pre + p);

export function endedEvent(c, seconds) {
  const dur = Math.max(1, Math.round(seconds));
  const enc = Math.max(dur - 1, 0);
  const slow = Math.max(dur - 5, 0);
  const f = c.fps;
  const jit = (x, lo, hi) => +(x * (lo + Math.random() * (hi - lo))).toFixed(3);
  const underF = n => (n > f ? slow : n === f ? Math.round(slow * 0.8) : 0);
  const major = c.width, minor = c.height;
  const tgt = c.bitrateTarget, tmax = c.bitrateMax;
  const frames = Math.max(0, Math.round(f * enc * 0.998));
  return ["video_stream_ended", {
    codec_asymmetric_session: false,
    codec_h264_encode_duration_sec: enc,
    ...zeros(["codec_h265_encode_duration_sec", "codec_vp8_encode_duration_sec", "codec_vp9_encode_duration_sec", "codec_av1_encode_duration_sec", "codec_unknown_encode_duration_sec",
      "duration_connection_type_wifi", "duration_connection_type_cellular", "duration_connection_type_ethernet", "duration_connection_type_bluetooth", "duration_connection_type_other"]),
    duration_connection_type_unknown: enc,
    duration_connection_type_none: 0,
    ...zeros(["duration_effective_connection_speed_2g", "duration_effective_connection_speed_3g", "duration_effective_connection_speed_4g", "duration_effective_connection_speed_5g"]),
    duration_effective_connection_speed_unknown: enc,
    num_layout_changes: 0, duration_layout_fullscreen: 0, duration_layout_theatre: dur + 2,
    ...zeros(["duration_layout_pip", "duration_layout_popout", "duration_layout_portrait", "duration_layout_landscape", "duration_layout_minimized"]),
    target_fps: f, target_resolution_height: c.height, stream_settings_changed: false, num_auto_quality_changes: 0,
    duration: dur, duration_aggregation: enc, duration_stopped_receiving: 0,
    duration_stream_under_8mbps: slow, duration_stream_under_7mbps: slow, duration_stream_under_6mbps: slow, duration_stream_under_5mbps: slow,
    duration_stream_under_4mbps: slow, duration_stream_under_3mbps: slow, duration_stream_under_2mbps: slow, duration_stream_under_1_5mbps: slow,
    duration_stream_under_1mbps: slow, duration_stream_under_0_5mbps: slow, duration_stream_at_0mbps: slow,
    duration_fps_under_60: underF(60), duration_fps_under_55: underF(55), duration_fps_under_50: underF(50), duration_fps_under_45: underF(45),
    duration_fps_under_40: underF(40), duration_fps_under_35: underF(35), duration_fps_under_30: underF(30), duration_fps_under_25: underF(25),
    duration_fps_under_20: underF(20), duration_fps_under_15: underF(15), duration_fps_under_10: underF(10), duration_fps_under_5: underF(5), duration_fps_at_0: 0,
    avg_resolution: minor, avg_minor_resolution: minor, avg_major_resolution: major, min_resolution_width: null, min_resolution_height: null,
    duration_resolution_under_720: minor < 720 ? slow : 0, duration_resolution_under_480: minor < 480 ? slow : 0, duration_resolution_under_360: minor < 360 ? slow : 0,
    num_pauses: 0, duration_paused: 0, duration_zero_receivers: c.zeroRecvSec || 0, duration_video_stopped: 0,
    ...zeros(["duration_hq_simulcast_stream_watched", "duration_lq_simulcast_stream_watched", "duration_hq_simulcast_stream_eligible", "duration_lq_simulcast_stream_eligible",
      "num_quality_changes", "duration_window_occluded", "duration_incoming_video_stopped_for_occlusion", "num_window_occlusion_changes"]),
    fps_percentile1: jit(f, 0.97, 0.985), fps_percentile5: jit(f, 0.978, 0.99), fps_percentile10: jit(f, 0.98, 0.992),
    fps_percentile25: jit(f, 0.99, 0.996), fps_percentile50: jit(f, 0.996, 0.999), fps_percentile75: jit(f, 0.997, 1),
    ...zeros(withPct("bitrate_percentile", [1, 5, 10, 25, 50, 75, 99])),
    ...Object.fromEntries(withPct("resolution_percentile", [1, 5, 10, 25, 50, 75]).map(k => [k, minor])),
    ...zeros(withPct("inbound_bitrate_estimate_percentile", [1, 5, 10, 25, 50, 75, 99])),
    ...zeros(withPct("local_want_percentile", [1, 5, 10, 25, 50, 75, 90, 95])),
    average_local_want: 0, duration_video_effect: 0, cryptor_max_attempts: 0,
    ...zeros(["ffmpeg", "dav1d", "vp8_libvpx", "electron", "videotoolbox", "uncategorized", "unknown", "exynos", "webrtc", "qualcomm", "mediatek", "d3d11videodecoder", "android"].map(n => "duration_decoder_" + n)),
    ...zeros(withPct("client_performance_cpu_percentile", [25, 50, 75, 90, 95]).concat(["client_performance_cpu_mean"])),
    ...zeros(withPct("client_performance_memory_percentile", [25, 50, 75, 90, 95]).concat(["client_performance_memory_min", "client_performance_memory_max", "client_performance_memory_mean"])),
    ...zeros(["sender_freeze_count", "sender_total_freezes_duration", "sender_total_frames_duration", "consecutive_static_color_frames_max"]),
    avg_bitrate: 0, avg_fps: f, num_bytes: 0, num_packets_lost: 0, num_packets: 0, num_frames: frames,
    ...zeros(["", "_no_output", "_timeout", "_generic", "_fallback", "_parameter", "_other"].map(n => "num_frames_codec_error" + n)),
    time_to_first_frame_ms: rnd(900, 1400), num_frames_dropped: 0, num_nacks: 0, num_plis: 0, qp_sum: null, num_keyframes: 1,
    cryptor_passthrough_count: 0, cryptor_success_count: 0, cryptor_failure_count: 0, cryptor_duration: 0, cryptor_attempts: 0,
    cryptor_missing_key_count: 0, cryptor_invalid_nonce_count: 0, cryptor_failure_after_success_count: 0,
    ...zeros(["decode_errors", "decoder_reboots", "score_errors", "frame_drops", "size_mismatches"].map(n => "encoder_quality_" + n)),
    unique_captured_fps: jit(f, 0.99, 0.999),
    target_bitrate_network: tgt, ...Object.fromEntries(withPct("target_bitrate_network_percentile", [1, 5, 10, 25, 50, 75, 99]).map(k => [k, tgt])),
    target_bitrate_max: tmax, outbound_bandwidth_estimate: 0,
    ...Object.fromEntries(withPct("outbound_bandwidth_surplus_percentile", [1, 5, 10, 25, 50, 75, 99]).map(k => [k, -tgt])),
    ...zeros(["nvidia_cuda", "nvidia_direct3d", "nvidia_vulkan", "openh264", "videotoolbox", "amd_direct3d", "amd_vaapi", "intel", "intel_direct3d", "intel_vaapi", "vp8_libvpx", "uncategorized"].map(n => "duration_encoder_" + n)),
    ...zeros(["wmf_chrome", "exynos", "qualcomm", "mediatek", "wmf_sw", "wmf_hw", "wmf_direct3d"].map(n => "duration_encoder_" + n)),
    duration_encoder_unknown: enc,
    average_encode_time_ms: (rnd(20, 70) / 10).toFixed(1),
    ...nulls(["average_encoder_vmaf_score", ...withPct("encoder_vmaf_score_percentile", [1, 5, 10, 25, 50, 75]), "average_encoder_psnr_db", ...withPct("encoder_psnr_db_percentile", [1, 5, 10, 25, 50, 75])]),
    average_outbound_want: 100,
    ...nulls(["frames_dropped_rate_limiter", "frames_dropped_encoder_queue", "frames_dropped_congestion_window", "frames_dropped_encoder"]),
    ...zeros(["duration_hq_simulcast_stream_encoded", "duration_lq_simulcast_stream_encoded", "duration_both_simulcast_streams_encoded", "duration_fps_bandwidth_limited", "duration_resolution_bandwidth_limited"]),
    ...nulls(withPct("video_entropy_percentile", [1, 5, 10, 25, 50, 75, 99])),
    ...zeros(["attach_requested_count", "capturing_count", "capture_stopped_count", "hooked_count", "recv_connect_count", "recv_disconnect_count", "recv_started_count", "recv_stopped_count",
      "recv_failed_count", "recv_format_count", "send_announce_count", "send_start_count", "send_stop_count", "malformed_trace_count", "audio_detected_count",
      "state_transition_detached_count", "state_transition_waiting_count", "state_transition_attached_count", "state_transition_started_count", "state_transition_playing_count",
      "state_transition_silence_count", "unknown_event_count", "first_pid", "last_pid", "unique_pids"].map(n => "soundshare_" + n)),
    soundshare_first_session: null, soundshare_last_session: null,
    channel_id: c.channelId, rtc_connection_id: c.srtc || null, media_session_id: c.streamMsid, parent_media_session_id: c.voiceMsid,
    sender_user_id: c.userId, context: "stream", guild_id: c.guildId,
    stream_region: c.streamRegion || regionOf(c.streamHost) || regionOf(c.voiceHost), stream_source_type: "window", guild_region: "",
    participant_type: "streamer", video_layout: "theatre", client_event_source: "APP",
    voice_backend_version: backendFor(c.streamHost), rtc_worker_backend_version: RTC_WORKER,
    clips_enabled: false, clips_buffer_length: 30000, bandwidth_estimation_experiment: null, app_hardware_acceleration_enabled: true,
    channel_type: 2, max_viewers: c.maxViewers || 0, hostname: c.streamHost || null, hardware_enabled: true, device_performance_class: null,
    soundshare_experimental: false, quality_preset: 3, discord_is_elevated: null, reason: "stream-end",
    sfu_migration: false, sfu_gap_ms: 0, num_sfu_migrations: 0, sfu_address: c.sfuAddress || null,
    client_rtc_state: "DISCONNECTED",
  }];
}
