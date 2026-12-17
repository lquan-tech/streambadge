import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const desktop = { width: 1280, height: 720, fps: 24, bitrate: 2000, maxrate: 2500 };
export const lite = { width: 640, height: 360, fps: 10, bitrate: 400, maxrate: 550, low: true };
// BadgeMaxxer's default: 320x180 at 10 fps, 120 kbps.
export const badge = { width: 320, height: 180, fps: 10, bitrate: 120, maxrate: 160, low: true };
let hasDrawtext;

// One closed H.264 GOP, encoded with x264 aud=1:repeat-headers=1, no B frames.
// The two connections can share these immutable bytes and pace them separately.
const clips = new Map();
export function backgroundFrames(profile = lite, wallpaper = false) {
  const cacheKey = wallpaper ? profile.height : "vps";
  if (clips.has(cacheKey)) return clips.get(cacheKey);
  let data;
  if (wallpaper) {
    // Encode just one second of the desktop preview, once for all accounts.
    const { width, height, fps } = profile;
    const encoded = spawnSync("ffmpeg", [
      "-nostdin", "-loglevel", "error", "-loop", "1", "-framerate", String(fps),
      "-i", fileURLToPath(new URL("./aurora.png", import.meta.url)),
      "-vf", `scale=${width}:${height}:flags=lanczos`, "-frames:v", String(fps),
      "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17",
      "-g", String(fps), "-bf", "0", "-x264-params", "aud=1:repeat-headers=1",
      "-f", "h264", "pipe:1",
    ], { windowsHide: true, timeout: 15000 });
    if (encoded.status !== 0) throw new Error("Không tạo được nền. Kiểm tra FFmpeg.");
    data = encoded.stdout;
  } else {
    data = readFileSync(new URL("./background.h264", import.meta.url));
  }
  const aud = Buffer.from([0, 0, 0, 1, 9]);
  const result = [];
  let offset = data.indexOf(aud);
  while (offset >= 0) {
    const next = data.indexOf(aud, offset + aud.length);
    // Strip the AUD, just like the demuxer's H.264 bitstream filter.
    result.push(data.subarray(offset + aud.length + 1, next < 0 ? data.length : next));
    offset = next;
  }
  const expectedFps = wallpaper ? profile.fps : lite.fps;
  if (result.length !== expectedFps || result.some(frame => !frame.length)) {
    throw new Error("Nền H.264 không hợp lệ.");
  }
  clips.set(cacheKey, result);
  return result;
}

export async function playBackground(streamer, signal, profile = lite, wallpaper = false) {
  const clip = backgroundFrames(profile, wallpaper);
  const connection = await streamer.createStream();
  signal.throwIfAborted();
  connection.setPacketizer("H264");
  connection.mediaConnection.setSpeaking(true);
  const { width, height, fps } = profile;
  connection.mediaConnection.setVideoAttributes(true, { width, height, fps });
  const duration = 1000 / fps;
  let index = 0;
  while (!signal.aborted) {
    if (connection.ready) {
      connection.sendVideoFrame(clip[index], duration);
      index = (index + 1) % clip.length;
    } else {
      index = 0;
    }
    await delay(duration, undefined, { signal });
  }
}

// Feed the Go Live demuxer directly: just one H.264 encode for each frame.
export function startFeed(file, audio, profile = desktop) {
  const { width, height, fps, bitrate, maxrate } = profile;
  const args = ["-nostdin", "-hide_banner", "-loglevel", "error", "-re"];
  if (profile.low) args.push("-filter_threads", "1", "-threads:v", "1");
  if (file) {
    args.push("-stream_loop", "-1", "-protocol_whitelist", "file", "-i", file,
      "-vf", `fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`);
  } else {
    const font = process.platform === "win32"
      ? join(process.env.WINDIR || "C:\\Windows", "Fonts", "segoeuib.ttf")
      : "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
    const size = `s=${width}x${height}:r=${fps}`;
    let scene = profile.low ? `color=c=0x172e47:${size}`
      : `gradients=${size}:c0=0x10172c:c1=0x2b5075:c2=0x177c76:n=3:speed=0.015`;
    // Avoid blocking the running stream on another synchronous FFmpeg probe.
    hasDrawtext ??= spawnSync("ffmpeg", ["-hide_banner", "-filters"], {
      encoding: "utf8", timeout: 5000, windowsHide: true,
    }).stdout?.includes(" drawtext ") ?? false;
    if (existsSync(font) && hasDrawtext) {
      const path = font.replaceAll("\\", "/").replace(":", "\\:");
      scene += `,drawtext=fontfile='${path}':text=StreamBadge:fontsize=${height / 9}:fontcolor=white:x=(w-tw)/2:y=(h-th)/2`;
    }
    args.push("-f", "lavfi", "-i", scene);
  }
  args.push("-map", "0:v:0", "-r", String(fps), "-pix_fmt", "yuv420p",
    "-c:v", "libx264", "-preset", profile.low ? "ultrafast" : "veryfast", "-tune", "zerolatency",
    "-b:v", `${bitrate}k`, "-maxrate", `${maxrate}k`, "-bufsize", `${bitrate}k`, "-g", String(fps), "-bf", "0");
  if (profile.low) args.push("-threads:v", "1");
  if (file && audio) {
    args.push("-map", "0:a:0?", "-c:a", "libopus", "-tag:a", "Opus", "-ac", "2", "-ar", "48000");
  } else {
    args.push("-an");
  }
  args.push("-f", "nut", "pipe:1");
  return spawn("ffmpeg", args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
}
