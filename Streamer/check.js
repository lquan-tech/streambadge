// Exercise the native libraries and actual encoder without logging in to Discord.
import { once } from "node:events";
import { Client } from "@lng2004/discord.js-selfbot-v13";
import { Streamer, demux } from "@dank074/discord-video-stream";
import { backgroundFrames, desktop, lite, startFeed } from "./media.js";

const profile = process.argv[4] === "--lite" ? lite : desktop;
const dual = process.argv[5] === "--dual";
if (profile === lite && !process.argv[2]) backgroundFrames();
console.log("Streamer: đã nạp thư viện, đang chờ khung hình FFmpeg…");
const sources = [];
const timeout = setTimeout(() => {
  console.error("FFmpeg: không nhận được khung hình sau 60 giây.");
  for (const { feed } of sources) feed.kill("SIGKILL");
  process.exit(1);
}, 60000);
try {
  for (let i = 0; i < (dual ? 2 : 1); i++) {
    const client = new Client();
    new Streamer(client);
    const feed = startFeed(process.argv[2], process.argv[3] === "1", profile);
    feed.stderr.pipe(process.stderr);
    sources.push({ client, feed });
  }
  await Promise.all(sources.map(async ({ feed }, i) => {
    const { video, audio } = await demux(feed.stdout, { format: "nut" });
    await once(video.stream, "data");
    if (video.width !== profile.width || video.height !== profile.height) {
      throw new Error("Sai độ phân giải video.");
    }
    const name = dual ? `Streamer ${i + 1}` : "Streamer";
    console.log(`${name}: ${video.width}x${video.height}, ${profile.fps} fps, ${audio ? "Opus" : "video only"}`);
  }));
} finally {
  clearTimeout(timeout);
  for (const { client, feed } of sources) {
    feed.kill("SIGKILL");
    client.destroy();
  }
}
// Linux native media bindings may keep their event loop alive after the probe.
process.exit(0);
