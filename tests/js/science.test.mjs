import test from "node:test";
import assert from "node:assert/strict";
import {
  CONSENT_KEYS, PROPERTIES_URL, STREAM_BACKEND, UA, consent, daveEvent, endedEvent, identity,
  identityFrom, localProps, makeScience, premiumTier, readBadge, startedEvents,
} from "../../Streamer/science.js";

const reply = (body, status = 200) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
});
const ident = from => identityFrom(from);

test("science constants match BadgeMaxxer", () => {
  assert.equal(STREAM_BACKEND, "0.22.4+shauno.link.protocol.awareness-e5c426be5");
  assert.equal(PROPERTIES_URL, "https://cordapi.dolfi.es/api/v2/properties/windows");
  assert.match(UA, /discord\/1\.0\.9253/);
  assert.equal(STREAM_BACKEND.endsWith("e5c426be5"), true);
});

test("localProps has the Discord desktop snapshot and identityFrom adds fresh ids", () => {
  const props = localProps();
  assert.equal(props.os, "Windows");
  assert.equal(props.browser, "Discord Client");
  assert.equal(props.client_build_number, 594031);
  assert.equal(props.browser_user_agent, UA);
  const a = identityFrom(null);
  const b = identityFrom(null);
  assert.notEqual(a.launchId, b.launchId);
  assert.notEqual(a.launchSignature, b.launchSignature);
  assert.notEqual(a.heartbeatSession, b.heartbeatSession);
  assert.equal(a.props.client_launch_id, a.launchId);
  assert.equal(a.props.launch_signature, a.launchSignature);
  assert.equal(a.props.client_heartbeat_session_id, a.heartbeatSession);
  const decoded = JSON.parse(Buffer.from(a.superProps, "base64").toString("utf8"));
  assert.deepEqual(decoded, a.props);
});

test("identity prefers cordapi properties and falls back to local props", async () => {
  const calls = [];
  const remote = await identity(async (url, options) => {
    calls.push([url, options]);
    return reply({ properties: { ...localProps(), client_version: "1.0.9999" } });
  });
  assert.equal(calls[0][0], PROPERTIES_URL);
  assert.equal(calls[0][1].method, "POST");
  assert.equal(calls[0][1].body, "{}");
  assert.equal(remote.props.client_version, "1.0.9999");
  assert.equal(remote.props.client_launch_id, remote.launchId);

  const down = await identity(async () => { throw new Error("offline"); });
  assert.equal(down.props.client_build_number, localProps().client_build_number);
  const bad = await identity(async () => reply({}, 503));
  assert.equal(bad.props.os, "Windows");
});

test("consent reads only and reports disabled flags", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push([url, options]);
    return reply({ personalization: { consented: false }, usage_statistics: { consented: true } });
  };
  assert.deepEqual(await consent("secret", ident(), fetchImpl), ["personalization"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "https://discord.com/api/v9/users/@me/consent");
  assert.equal(calls[0][1].method, undefined);
  assert.equal(calls[0][1].headers.authorization, "secret");
  assert.equal(calls[0][1].headers.origin, "https://discord.com");
  assert.equal(calls[0][1].headers.referer, "https://discord.com/channels/@me");
  assert.equal(calls[0][1].headers["user-agent"], UA);
  assert.deepEqual(CONSENT_KEYS, ["personalization", "usage_statistics"]);

  const both = await consent("secret", ident(), async () => reply({
    personalization: { consented: true }, usage_statistics: { consented: true },
  }));
  assert.deepEqual(both, []);
  const none = await consent("secret", ident(), async () => reply({}));
  assert.deepEqual(none, CONSENT_KEYS);
  await assert.rejects(consent("secret", ident(), async () => reply({}, 401)), /HTTP 401/);
});

test("premiumTier resolves premium_type like BadgeMaxxer's auto mode", async () => {
  assert.equal(await premiumTier("secret", ident(), async url => {
    assert.equal(url, "https://discord.com/api/v9/users/@me");
    return reply({ premium_type: 2 });
  }), 2);
  assert.equal(await premiumTier("secret", ident(), async () => reply({ premium_type: "1" })), 1);
  assert.equal(await premiumTier("secret", ident(), async () => reply({})), 0);
  assert.equal(await premiumTier("secret", ident(), async () => reply({}, 500)), 0);
  assert.equal(await premiumTier("secret", ident(), async () => { throw new Error("offline"); }), 0);
});

test("readBadge returns Streaming badge progress by id or name", async () => {
  const fetchImpl = body => async (url, options) => {
    assert.equal(url, "https://discord.com/api/v9/users/@me/badges");
    assert.equal(options.headers.authorization, "secret");
    return reply(body);
  };
  assert.equal(await readBadge("secret", ident(), fetchImpl({
    badges: [{ badge_id: 1, name: "Other", progress: [{ current: 99 }] },
      { badge_id: 19, name: "Streaming", progress: [{ current: "12.5" }] }],
  })), 12.5);
  assert.equal(await readBadge("secret", ident(), fetchImpl({
    badges: [{ name: "Streaming", progress: [{ current: 3 }] }],
  })), 3);
  await assert.rejects(readBadge("secret", ident(), fetchImpl({ badges: [] })), /no Streaming badge/);
  await assert.rejects(readBadge("secret", ident(), fetchImpl({
    badges: [{ badge_id: 19, progress: [{ current: null }] }],
  })), /no numeric progress/);
  await assert.rejects(readBadge("secret", ident(), async () => reply({}, 401)), /HTTP 401/);
});

test("makeScience posts telemetry with a 24 byte client_uuid and cached analytics token", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push([url, options]);
    if (url === "https://discord.com/api/v9/users/@me?with_analytics_token=true") {
      return reply({ analytics_token: "ana-token" });
    }
    if (url === "https://discord.com/api/v9/science") return reply(null, 204);
    return reply({}, 404);
  };
  const who = ident();
  const science = makeScience("secret", who, { fetchImpl, retryDelayMs: 1 });
  const [ok, info] = await science.post([
    ["join_voice_channel", { channel_id: "222" }, 100],
    ["video_stream_started", { channel_id: "222" }, 0],
  ]);
  assert.equal(ok, true);
  assert.equal(info, "204");
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], "https://discord.com/api/v9/users/@me?with_analytics_token=true");
  assert.equal(calls[1][0], "https://discord.com/api/v9/science");
  const headers = calls[1][1].headers;
  assert.equal(headers.authorization, "secret");
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers.origin, "https://discord.com");
  assert.equal(headers.referer, "https://discord.com/channels/@me");
  assert.equal(headers["x-super-properties"], who.superProps);
  const body = JSON.parse(calls[1][1].body);
  assert.equal(body.token, "ana-token");
  assert.equal(body.events.length, 2);
  assert.deepEqual(body.events.map(e => e.type), ["join_voice_channel", "video_stream_started"]);
  const [first, second] = body.events.map(e => e.properties);
  assert.equal(first.client_heartbeat_session_id, who.heartbeatSession);
  assert.equal(first.launch_signature, who.launchSignature);
  assert.equal(first.channel_id, "222");
  assert.equal(first.accessibility_features, 524544);
  assert.ok(Math.abs(first.client_track_timestamp - (Date.now() - 100)) < 5000);
  assert.ok(second.event_sequence_number > first.event_sequence_number);
  for (const props of [first, second]) {
    const uuid = Buffer.from(props.client_uuid, "base64");
    assert.equal(uuid.length, 24);
    assert.equal(uuid.readUInt32LE(20), props.event_sequence_number - 3);
    assert.equal(uuid[20], (props.event_sequence_number - 3) & 0xff);
  }
  const firstBytes = Buffer.from(first.client_uuid, "base64");
  const secondBytes = Buffer.from(second.client_uuid, "base64");
  assert.deepEqual(firstBytes.subarray(0, 20), secondBytes.subarray(0, 20));
  assert.equal(secondBytes.readUInt32LE(20), firstBytes.readUInt32LE(20) + 1);
  assert.equal(firstBytes[18], 0);
  assert.equal(firstBytes[19], 0);

  // The analytics token is cached; later posts only hit /science.
  const [again, againInfo] = await science.post([["video_stream_ended", { duration: 5 }]]);
  assert.equal(again, true);
  assert.equal(againInfo, "204");
  assert.equal(calls.length, 3);
  assert.equal(calls[2][0], "https://discord.com/api/v9/science");
  const third = JSON.parse(calls[2][1].body).events[0].properties;
  assert.equal(third.event_sequence_number, second.event_sequence_number + 1);
});

test("makeScience retries the analytics token twice and reports failures", async () => {
  let tokenCalls = 0;
  const science = makeScience("secret", ident(), {
    retryDelayMs: 1,
    fetchImpl: async url => {
      if (url.includes("with_analytics_token")) {
        tokenCalls++;
        return tokenCalls < 3 ? reply({}, 500) : reply({ analytics_token: "late-token" });
      }
      return reply(null, 204);
    },
  });
  assert.deepEqual(await science.post([["video_stream_started", {}]]), [true, "204"]);
  assert.equal(tokenCalls, 3);

  let misses = 0;
  const noToken = makeScience("secret", ident(), {
    retryDelayMs: 1,
    fetchImpl: async () => { misses++; return reply({}, 404); },
  });
  assert.deepEqual(await noToken.post([["video_stream_started", {}]]), [false, "no analytics token"]);
  assert.equal(misses, 3);

  const broken = makeScience("secret", ident(), {
    retryDelayMs: 1,
    fetchImpl: async url => {
      if (url.includes("with_analytics_token")) return reply({ analytics_token: "t" });
      throw Object.assign(new Error("boom"), { cause: { code: "ENETUNREACH" } });
    },
  });
  assert.deepEqual(await broken.post([["video_stream_started", {}]]), [false, "ENETUNREACH"]);
  const plain = makeScience("secret", ident(), {
    retryDelayMs: 1,
    fetchImpl: async url => {
      if (url.includes("with_analytics_token")) return reply({ analytics_token: "t" });
      throw new Error("down");
    },
  });
  assert.deepEqual(await plain.post([["video_stream_started", {}]]), [false, "down"]);
  const rejected = makeScience("secret", ident(), {
    retryDelayMs: 1,
    fetchImpl: async url => url.includes("with_analytics_token") ? reply({ analytics_token: "t" }) : reply({}, 400),
  });
  assert.deepEqual(await rejected.post([["video_stream_started", {}]]), [false, "400"]);
});

test("startedEvents builds the voice and stream telemetry sequence", () => {
  const ctx = {
    guildId: "1", channelId: "2", userId: "3", voiceMsid: "111", streamMsid: "222",
    voiceHost: "rotterdam123.discord.media", streamHost: "c-frankfurt456.discord.media",
    streamRegion: "frankfurt", fps: 10, height: 180, width: 320, bitrate: 64000,
    bitrateTarget: 120000, bitrateMax: 160000, voiceStates: 2, withAudio: false,
    guildTier: 2, userPremiumTier: 1, extraEvents: true,
  };
  const events = startedEvents(ctx);
  const types = events.map(e => e[0]);
  assert.equal(types[0], "join_voice_channel");
  assert.ok(types.includes("voice_connection_connecting"));
  assert.ok(types.includes("voice_connection_success"));
  assert.ok(types.includes("voice_connection_ttc_collected"));
  assert.equal(types.filter(t => t === "stream_settings_update").length, 2);
  assert.ok(types.includes("video_input_toggled"));
  assert.ok(types.includes("video_layout_toggled"));
  assert.ok(types.includes("video_stream_started"));
  assert.equal(types.filter(t => t === "media_session_joined").length, 2);

  const byType = type => events.filter(e => e[0] === type).map(e => e[1]);
  const [join] = byType("join_voice_channel");
  assert.equal(join.channel_id, "2");
  assert.equal(join.guild_id, "1");
  assert.equal(join.voice_state_count, 2);
  assert.equal(join.channel_bitrate, 64000);

  const [voiceConnecting] = byType("voice_connection_connecting");
  assert.equal(voiceConnecting.context, "default");
  assert.equal(voiceConnecting.join_voice_id, join.join_voice_id);
  assert.equal(voiceConnecting.hostname, "rotterdam123.discord.media");
  const [voiceJoined, streamJoined] = byType("media_session_joined");
  assert.equal(voiceJoined.context, "default");
  assert.equal(voiceJoined.media_session_id, "111");
  assert.equal(voiceJoined.voice_backend_version, "0.22.4");
  assert.equal(voiceJoined.rtc_connection_id, voiceConnecting.rtc_connection_id);
  assert.equal(streamJoined.context, "stream");
  assert.equal(streamJoined.media_session_id, "222");
  assert.equal(streamJoined.parent_media_session_id, "111");
  assert.equal(streamJoined.voice_backend_version, STREAM_BACKEND);
  assert.equal(streamJoined.rtc_connection_id, ctx.srtc);
  assert.ok(ctx.srtc);

  const connections = byType("voice_connection_success");
  assert.equal(connections.length, 2);
  assert.equal(connections[0].context, "default");
  assert.equal(connections[0].voice_backend_version, "0.22.4");
  assert.equal(connections[0].media_session_id, "111");
  assert.equal(connections[1].context, "stream");
  assert.equal(connections[1].participant_type, "streamer");
  assert.equal(connections[1].voice_backend_version, STREAM_BACKEND);
  assert.equal(connections[1].media_session_id, "222");

  const [settings] = byType("stream_settings_update");
  assert.equal(settings.user_premium_tier, 1);
  assert.equal(settings.stream_quality_user_premium_tier, 1);
  assert.equal(settings.stream_quality_guild_premium_tier, 2);
  assert.equal(settings.stream_quality_resolution, 180);
  assert.equal(settings.stream_quality_frame_rate, 10);
  assert.equal(settings.soundshare_enabled, false);
  assert.equal(settings.guild_premium_tier, 2);

  const [video] = byType("video_input_toggled");
  assert.equal(video.video_input_resolution, 180);
  assert.equal(video.video_input_frame_rate, 10);
  assert.equal(video.media_session_id, "111");

  const [stream] = byType("video_stream_started");
  assert.equal(stream.rtc_connection_id, ctx.srtc);
  assert.equal(stream.media_session_id, "222");
  assert.equal(stream.parent_media_session_id, "111");
  assert.equal(stream.sender_user_id, "3");
  assert.equal(stream.stream_region, "frankfurt");
  assert.equal(stream.guild_region, "rotterdam");
  assert.equal(stream.participant_type, "streamer");
  assert.equal(stream.video_input_resolution, 180);
  assert.equal(stream.video_input_frame_rate, 10);

  const minimal = startedEvents({ ...ctx, withAudio: true, extraEvents: false });
  const minimalTypes = minimal.map(e => e[0]);
  assert.equal(minimalTypes.includes("voice_connection_connecting"), false);
  assert.equal(minimalTypes.includes("stream_settings_update"), false);
  assert.equal(minimalTypes.includes("video_layout_toggled"), false);
  assert.equal(minimalTypes.includes("join_voice_channel"), true);
  assert.equal(minimalTypes.includes("video_stream_started"), true);
  assert.equal(startedEvents({ ...ctx, extraEvents: true, withAudio: true })
    .find(e => e[0] === "stream_settings_update")[1].soundshare_enabled, true);
});

test("daveEvent and endedEvent carry stream metrics and backend version", () => {
  const ctx = {
    guildId: "1", channelId: "2", userId: "3", voiceMsid: "111", streamMsid: "222",
    voiceHost: "rotterdam123.discord.media", streamHost: "c-frankfurt456.discord.media",
    streamRegion: "frankfurt", fps: 10, height: 180, width: 320,
    bitrateTarget: 120000, bitrateMax: 160000, zeroRecvSec: 7, maxViewers: 4, sfuAddress: "1.2.3.4",
  };
  startedEvents(ctx);
  const [daveType, dave] = daveEvent(ctx, 3, 9500);
  assert.equal(daveType, "secure_frames_transition");
  assert.equal(dave.rtc_connection_id, ctx.srtc);
  assert.equal(dave.media_session_id, "222");
  assert.equal(dave.parent_media_session_id, "111");
  assert.equal(dave.voice_backend_version, STREAM_BACKEND);
  assert.equal(dave.users_added_count, 3);
  assert.equal(dave.roster_size_after, 3);
  assert.equal(dave.total_proposals_size, 750);
  assert.equal(dave.total_commit_welcome_size, 1740);
  assert.equal(dave.commit_size, 303);
  assert.equal(dave.time_since_creation, 9500);

  const [endedType, ended] = endedEvent(ctx, 125.4);
  assert.equal(endedType, "video_stream_ended");
  assert.equal(ended.duration, 125);
  assert.equal(ended.duration_aggregation, 124);
  assert.equal(ended.codec_h264_encode_duration_sec, 124);
  assert.equal(ended.codec_h265_encode_duration_sec, 0);
  assert.equal(ended.target_fps, 10);
  assert.equal(ended.target_resolution_height, 180);
  assert.equal(ended.avg_fps, 10);
  assert.equal(ended.avg_resolution, 180);
  assert.equal(ended.avg_minor_resolution, 180);
  assert.equal(ended.avg_major_resolution, 320);
  assert.equal(ended.num_frames, Math.round(10 * 124 * 0.998));
  assert.equal(ended.duration_zero_receivers, 7);
  assert.equal(ended.max_viewers, 4);
  assert.equal(ended.sfu_address, "1.2.3.4");
  assert.equal(ended.duration_layout_theatre, 127);
  assert.equal(ended.duration_resolution_under_720, 120);
  assert.equal(ended.duration_resolution_under_480, 120);
  assert.equal(ended.duration_resolution_under_360, 120);
  assert.equal(ended.duration_fps_under_60, 120);
  assert.equal(ended.duration_fps_under_10, 96);
  assert.equal(ended.duration_stream_under_1mbps, 120);
  assert.equal(ended.voice_backend_version, STREAM_BACKEND);
  assert.equal(ended.rtc_connection_id, ctx.srtc);
  assert.equal(ended.media_session_id, "222");
  assert.equal(ended.sender_user_id, "3");
  assert.equal(ended.stream_region, "frankfurt");
  assert.equal(ended.target_bitrate_network, 120000);
  assert.equal(ended.target_bitrate_max, 160000);
  assert.equal(ended.reason, "stream-end");

  const [, tiny] = endedEvent(ctx, 0.2);
  assert.equal(tiny.duration, 1);
  assert.equal(tiny.duration_aggregation, 0);
  assert.equal(tiny.num_frames, 0);
  assert.equal(tiny.duration_stream_under_1mbps, 0);
  assert.equal(tiny.duration_fps_under_60, 0);
});
