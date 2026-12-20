#!/usr/bin/env node
// VISHARE auto-edit (pilot): turns an event's guest videos into one vertical summary video.
// No npm dependencies: Node 20+ and ffmpeg/ffprobe on PATH.
//
//   Remote (GitHub Actions or any machine):
//     ADMIN_TOKEN=... node pipeline/autoedit.mjs --slug or-david
//   Local test (videos already downloaded, nothing uploaded):
//     node pipeline/autoedit.mjs --dir ./clips --music-dir ./שירים/חתונה --no-upload
//
// Steps: download clips -> probe -> score every quarter second (sharpness, shake, light)
// -> pick a music track (Envato cuts grouped by name, the cut closest to the target length)
// -> find the beat -> one shot per cut, cut on the beat, chronological -> 1080x1920
// (landscape gets a blurred fill, iPhone HDR is tone-mapped) -> VISHARE logo 1s..4s
// -> upload to R2 as an edit waiting for LOCO's approval, with the music used (for the license).

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOGO = path.join(HERE, "..", "assets", "vishare-logo.png");
const TITLE_PY = path.join(HERE, "title.py");
const CINE = () => opt.transitions === "cinematic";
const W = 1080, H = 1920, FPS = 30;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|3gp|mkv|avi)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|flac)$/i;

/* ---------- options ---------- */
const args = parseArgs(process.argv.slice(2));
const opt = {
  slug: args.slug || "",
  base: (args.url || process.env.VISHARE_URL || "https://vishare.co.il").replace(/\/+$/, ""),
  token: (process.env.ADMIN_TOKEN || "").trim(),
  dir: args.dir || "",                       // local clips instead of downloading
  musicDir: args["music-dir"] || "",         // local music: <mood>/<file> or files
  musicFile: args.music || "",               // one specific local track
  mood: args.mood || "",
  moment: args.moment || "סיכום האירוע",
  length: Number(args.length || 60),         // target seconds
  greetings: args.greetings !== "no",
  stabilize: !!args.stabilize,
  transitions: ["cinematic", "dynamic", "soft", "none"].includes(args.transitions) ? args.transitions : "cinematic",
  title: args.title && args.title !== true ? String(args.title) : "",   // override the opening title (default: couple names + date)
  preset: args.preset || "veryfast",
  seed: args.seed === true ? "" : String(args.seed || ""),
  skipMoments: listArg(args["skip-moments"]), // summary of what's left when some moments got their own video
  musicPath: args["music-path"] && args["music-path"] !== true ? args["music-path"] : "",   // exact library track (keeps the music of an earlier version)
  exclude: listArg(args.exclude),            // video ids to leave out
  endSound: listArg(args["end-sound"]),      // video ids to put at the end with their own sound (greetings always are)
  upload: !args["no-upload"],
  work: path.resolve(args.work || "work"),
};
// --auto: ask the site which events need an edit (uploads closed, or "new version" pressed) and edit each one
if (args.auto) {
  if (!opt.token) die("חסר ADMIN_TOKEN (משתנה סביבה)");
  const { events } = await api("GET", "/api/admin/autoedit/pending");
  if (!events.length) { log("אין אירועים שמחכים לעריכה"); process.exit(0); }
  let failed = 0;
  for (const e of events) {
    log(`--- ${e.slug} (${e.videos} סרטונים) ---`);
    // A "new version" request is one video; after the event the plan decides which videos to make
    const jobs = e.requestedAt ? [{ moment: e.moment || "סיכום האירוע", skip: e.skipMoments || [] }] : planVideos((await api("GET", `/api/admin/events/${e.slug}/videos`)).videos);
    for (const j of jobs) {
      log(`>>> ${j.moment}${j.why ? ` (${j.why})` : ""}`);
      const a = [fileURLToPath(import.meta.url), "--slug", e.slug, "--moment", j.moment, "--length", String(e.length || opt.length), "--seed", String(e.seed || ""),
        "--preset", opt.preset, "--work", path.join(opt.work, e.slug)];
      if (e.mood) a.push("--mood", e.mood);
      if (e.musicPath) a.push("--music-path", e.musicPath);
      if (e.exclude?.length) a.push("--exclude", e.exclude.join(","));
      if (e.endSound?.length) a.push("--end-sound", e.endSound.join(","));
      if (j.skip?.length) a.push("--skip-moments", j.skip.join(","));
      if (e.transitions) a.push("--transitions", e.transitions);
      const code = await new Promise((res) => spawn(process.execPath, a, { stdio: "inherit" }).on("close", res));
      if (code !== 0) { failed++; log(`${e.slug} / ${j.moment} נכשל`); }
    }
  }
  process.exit(failed ? 1 : 0);
}
const MOMENT_TAGS = ["צילומי חוץ", "חופה", "ריקודים", "סלואו"];
const MODE = opt.moment === "ברכות" ? "greetings" : MOMENT_TAGS.includes(opt.moment) ? "moment" : "summary";
if (!opt.slug && !opt.dir) die("צריך --slug <event> או --dir <folder>");
if (opt.slug && !opt.token) die("חסר ADMIN_TOKEN (משתנה סביבה)");
if (opt.dir) opt.upload = opt.upload && !!opt.slug && !!opt.token;

fs.mkdirSync(opt.work, { recursive: true });
const CLIPS = path.join(opt.work, "clips"), SEGS = path.join(opt.work, "segments"), MUS = path.join(opt.work, "music"), OUT = path.join(opt.work, "out");
for (const d of [CLIPS, SEGS, MUS, OUT]) fs.mkdirSync(d, { recursive: true });
for (const f of fs.readdirSync(SEGS)) fs.rmSync(path.join(SEGS, f));

/* ---------- 1. clips ---------- */
let event = { slug: opt.slug || path.basename(path.resolve(opt.dir)), eventType: args.type || "חתונה", coupleNames: "" };
let clips = [];
if (opt.dir) {
  clips = fs.readdirSync(opt.dir).filter((f) => VIDEO_EXT.test(f)).sort()
    .map((f, i) => ({ id: `local-${i}`, file: path.resolve(opt.dir, f), guest: "", kind: /greeting/i.test(f) ? "greeting" : "clip", createdAt: null }));
} else {
  log(`מוריד רשימת סרטונים: ${opt.slug}`);
  const data = await api("GET", `/api/admin/events/${opt.slug}/videos`);
  event = { ...event, ...data.event };
  clips = data.videos.map((v) => ({ id: v.id, url: v.url, file: path.join(CLIPS, v.fileName), guest: v.guest?.name || "", kind: v.kind, moment: v.moment || "", createdAt: v.createdAt, size: v.size }));
  await pool(clips, 4, async (c) => {
    if (fs.existsSync(c.file) && (!c.size || fs.statSync(c.file).size === c.size)) return;
    await download(c.url, c.file);
  });
}
if (!opt.greetings) clips = clips.filter((c) => c.kind !== "greeting");
// Which clips this video is made of
if (MODE === "moment") clips = clips.filter((c) => (c.moment === opt.moment && c.kind !== "greeting") || opt.endSound.includes(c.id));
else if (MODE === "greetings") clips = clips.filter((c) => c.kind === "greeting" || opt.endSound.includes(c.id));
else clips = clips.filter((c) => !opt.skipMoments.includes(c.moment) || opt.endSound.includes(c.id));
if (opt.exclude.length) { const n = clips.length; clips = clips.filter((c) => !opt.exclude.includes(c.id)); log(`הוצאו ${n - clips.length} סרטונים לפי בקשה`); }
if (!clips.length) die("אין סרטונים לאירוע");
log(`${clips.length} סרטונים. בודק איכות...`);

/* ---------- 2. probe + score ---------- */
await pool(clips, 2, async (c) => {
  try {
    Object.assign(c, await probe(c.file));
    c.samples = c.duration >= 1 ? await analyze(c.file) : [];
  } catch (e) { c.bad = String(e.message || e).slice(0, 200); }
});
clips = clips.filter((c) => !c.bad && c.duration >= 1.2 && c.samples.length);
if (!clips.length) die("אף סרטון לא נקרא כמו שצריך");
// Filming time: the phone's own timestamp when present, else the upload time
for (const c of clips) c.t = Date.parse(c.creation || c.createdAt || 0) || 0;
clips.sort((a, b) => a.t - b.t || a.file.localeCompare(b.file));
normalizeScores(clips);

// Clips with their own sound: in a greetings video, every greeting (one after the other, soft music underneath);
// in other videos only clips LOCO marked "end with sound" (greetings are left out of summaries and moment videos).
let ending = clips.filter((c) => c.hasAudio && (MODE === "greetings" || opt.endSound.includes(c.id)));
ending.sort((a, b) => MODE === "greetings" ? a.t - b.t : (opt.endSound.indexOf(a.id) - opt.endSound.indexOf(b.id)) || a.t - b.t);
for (const c of ending) c.speech = await speechWindow(c);
let endTotal = 0;
const endCap = MODE === "greetings" ? 900 : 45;
ending = ending.filter((c) => { if (endTotal + c.speech.len > endCap && endTotal > 0) return false; endTotal += c.speech.len; return true; });
const montage = MODE === "greetings" ? [] : clips.filter((c) => !ending.includes(c) && c.kind !== "greeting");
if (ending.length) log(`${ending.length} סרטונים עם סאונד (${endTotal.toFixed(1)} שניות)`);
if (MODE !== "greetings" && !montage.length) die("אין סרטונים למונטאז'");
if (MODE === "greetings" && !ending.length) die("אין ברכות עם סאונד");

/* ---------- 3. music ---------- */
if (MODE === "greetings") opt.length = Math.max(60, endTotal);   // the song runs under all the greetings
const track = await chooseMusic();
log(`מוזיקה: ${track.title} (${track.file}, ${track.duration.toFixed(1)}s)`);
const beats = MODE === "greetings" ? { period: 0.5, phase: 0 } : detectBeats(await decodeMono(track.local, 11025), 11025);
if (MODE !== "greetings") log(`קצב: ${(60 / beats.period).toFixed(0)} BPM`);

// Natural ending: when this cut is close to the target, the video is exactly the cut
let videoLen = opt.length, natural = false;
if (MODE === "greetings") videoLen = 0;
if (MODE !== "greetings" && Math.abs(track.duration - opt.length) <= opt.length * 0.3 && track.duration <= 95) { videoLen = track.duration; natural = true; }
if (MODE !== "greetings") videoLen = Math.min(videoLen, track.duration);

/* ---------- 4. plan the cuts ---------- */
const plan = montage.length ? planCuts(montage, beats, videoLen) : [];
log(`${plan.length} שוטים מתוך ${new Set(plan.map((p) => p.clip.id)).size} סרטונים, ${videoLen.toFixed(1)} שניות`);

/* ---------- 5. render ---------- */
const list = [];
// Transitions (CapCut style). The cut points stay on the beat: a transition starts at the cut,
// the outgoing shot runs a little longer underneath it. Hard cuts get a short zoom "punch" instead.
const shots = [...plan.map((p) => ({ ...p, end: false })), ...ending.map((c) => ({ clip: c, from: c.speech.from, frames: Math.round(c.speech.len * FPS), end: true }))];
const trans = shots.map((sh, k) => (k === 0 ? null : transitionFor(k, shots[k - 1], sh)));
for (let k = 0; k < trans.length; k++) if (trans[k] && !trans[k].type) { trans[k] = { hard: true, leak: trans[k].leak }; }
const isSoft = (t) => t && !t.hard;
const anyTrans = trans.some(isSoft) || trans.some(Boolean);
// frames the outgoing shot runs under the next one (a hard cut inside the xfade chain needs 2 frames to blend)
const tFrames = (t) => (isSoft(t) ? Math.round(t.d * FPS) + 1 : anyTrans ? 2 : 0);
// Black & white now and then (cinematic), never twice in a row, never the first shot
const bw = plan.map((_, i) => CINE() && i > 0 && hash(`${event.slug}|${opt.seed}|bw${i}`) % 7 === 0);
for (let i = 1; i < bw.length; i++) if (bw[i] && bw[i - 1]) bw[i] = false;
const segFiles = [];
for (let i = 0; i < plan.length; i++) {
  const s = plan[i], out = path.join(SEGS, `s${String(i).padStart(3, "0")}.mp4`);
  await renderSegment(s, out, { extra: tFrames(trans[i + 1]), punch: opt.transitions === "dynamic" && i > 0 && !trans[i], push: CINE(), bw: bw[i] });
  list.push(`file '${out.replace(/'/g, "'\\''")}'`); segFiles.push(out);
}
// Ending: each greeting as one shot, video + its own audio
const endAudio = [];
for (let i = 0; i < ending.length; i++) {
  const c = ending[i], frames = Math.round(c.speech.len * FPS), out = path.join(SEGS, `e${String(i).padStart(3, "0")}.mp4`);
  await renderSegment({ clip: c, from: c.speech.from, frames }, out, { extra: tFrames(trans[plan.length + i + 1]) });
  segFiles.push(out);
  list.push(`file '${out.replace(/'/g, "'\\''")}'`);
  const wav = path.join(SEGS, `e${i}.wav`);
  await run("ffmpeg", ["-y", "-v", "error", "-ss", c.speech.from.toFixed(3), "-t", (frames / FPS).toFixed(3), "-i", c.file, "-vn",
    "-af", `highpass=f=80,loudnorm=I=-16:TP=-2:LRA=9,aresample=48000,apad,atrim=0:${(frames / FPS).toFixed(4)}`, "-ac", "2", wav]);
  endAudio.push({ wav, sec: frames / FPS });
}
// All the spoken parts back to back, as one track
let endWav = null;
if (endAudio.length) {
  endWav = path.join(SEGS, "ending.wav");
  fs.writeFileSync(path.join(SEGS, "alist.txt"), endAudio.map((e) => `file '${e.wav.replace(/'/g, "'\\''")}'`).join("\n"));
  await run("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", path.join(SEGS, "alist.txt"), "-c", "copy", endWav]);
}
fs.writeFileSync(path.join(SEGS, "list.txt"), list.join("\n"));
const joined = path.join(opt.work, "joined.mp4");
if (!anyTrans) {
  await run("ffmpeg", ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", path.join(SEGS, "list.txt"), "-c", "copy", joined]);
} else {
  // One xfade chain; a hard cut is a 1-frame fade (keeps every shot in the same chain)
  let graph = "", prev = "[0:v]", t = 0;
  for (let k = 1; k < shots.length; k++) {
    t += shots[k - 1].frames / FPS;
    const tr = isSoft(trans[k]) ? trans[k] : { type: "fade", d: 1 / FPS };   // hard cut
    const outL = k === shots.length - 1 ? "[v]" : `[x${k}]`;
    graph += `${prev}[${k}:v]xfade=transition=${tr.type}:duration=${tr.d.toFixed(4)}:offset=${t.toFixed(4)}${outL};`;
    prev = outL;
  }
  if (shots.length === 1) graph = "[0:v]null[v];";
  await run("ffmpeg", ["-y", "-v", "error", ...segFiles.flatMap((f) => ["-i", f]), "-filter_complex", graph.slice(0, -1), "-map", "[v]",
    "-c:v", "libx264", "-preset", opt.preset, "-crf", "17", "-pix_fmt", "yuv420p", "-r", String(FPS), joined]);
}

const outName = `${event.slug}-${slugify(opt.moment)}.mp4`;
const final = path.join(OUT, outName);
const montageLen = plan.reduce((t, p) => t + p.frames, 0) / FPS;
const totalLen = montageLen + endAudio.reduce((t, e) => t + e.sec, 0);
const fadeOut = natural && !ending.length ? 0.6 : 1.8;
// Music: full under the montage; under the greetings it drops to 15% (half-second ramp) and fades out at the end
const low = MODE === "greetings" ? 0.82 : 0.85;   // greetings video: the song stays soft the whole time
const duck = ending.length ? `,volume='1-${low}*min(max((t-${(montageLen - 0.3).toFixed(3)})/0.5\\,0)\\,1)':eval=frame` : "";
let mix = `[1:a]atrim=0:${totalLen.toFixed(3)},asetpts=PTS-STARTPTS,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,afade=t=in:d=0.15${duck},afade=t=out:st=${(totalLen - fadeOut).toFixed(3)}:d=${fadeOut}[mus];`;
mix += endWav ? `[3:a]adelay=${Math.round(montageLen * 1000)}:all=1[g];[mus][g]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.95[a]` : `[mus]anull[a]`;
// Cinematic extras: light leaks at the chosen cuts, an opening title, fade in from black and out to black
const extraIn = [], vfx = [];
let vin = "[0:v]";
if (CINE()) {
  const cutT = []; let tt = 0;
  for (let k = 0; k < shots.length; k++) { cutT.push(tt); tt += shots[k].frames / FPS; }
  const leaks = trans.map((t, k) => (t && t.leak ? { t: cutT[k] + (isSoft(t) ? t.d / 2 : 0), kind: t.leak, h: hash(`${event.slug}|${opt.seed}|l${k}`) } : null)).filter(Boolean);
  if (leaks.length) {
    extraIn.push("-f", "lavfi", "-i", leakSource(leaks, totalLen));
    const li = 3 + (endWav ? 1 : 0) + (extraIn.filter((x) => x === "-i").length - 1);
    vfx.push(`${vin}format=gbrp[base];[${li}:v]scale=${W}:${H}:flags=bicubic,format=gbrp[lk];[base][lk]blend=all_mode=screen,format=yuv420p[vl]`);
    vin = "[vl]";
  }
  const titleText = opt.title || event.coupleNames || "";
  if (titleText) {
    const png = path.join(opt.work, "title.png");
    try {
      await run("python3", [TITLE_PY, png, titleText, opt.title ? "" : fmtDate(event.eventDate)]);
      extraIn.push("-loop", "1", "-t", "5", "-i", png);
      const ti = 3 + (endWav ? 1 : 0) + (extraIn.filter((x) => x === "-i").length - 1);
      vfx.push(`[${ti}:v]format=rgba,fade=t=in:st=0.9:d=0.7:alpha=1,fade=t=out:st=4.1:d=0.6:alpha=1[tt];${vin}[tt]overlay=0:0:eof_action=pass[vt]`);
      vin = "[vt]";
    } catch (e) { log(`בלי כותרת (${String(e.message).slice(0, 120)})`); }
  }
  vfx.push(`${vin}fade=t=in:st=0:d=0.6,fade=t=out:st=${(totalLen - 1).toFixed(3)}:d=1[vf]`);
  vin = "[vf]";
}
await run("ffmpeg", ["-y", "-v", "error",
  "-i", joined, "-stream_loop", "-1", "-i", track.local, "-loop", "1", "-t", "5", "-i", LOGO, ...(endWav ? ["-i", endWav] : []), ...extraIn,
  "-filter_complex",
  (vfx.length ? vfx.join(";") + ";" : "") +
  // Logo: VISHARE only, lower corner, fades in at 1s, stays ~3s, fades out. Not repeated at the end.
  `[2:v]scale=380:-1,format=rgba,fade=t=in:st=1:d=0.5:alpha=1,fade=t=out:st=4:d=0.5:alpha=1[lg];` +
  `${vin}[lg]overlay=x=64:y=H-h-300:eof_action=pass,format=yuv420p[v];` + mix,
  "-map", "[v]", "-map", "[a]", "-t", totalLen.toFixed(3),
  "-c:v", "libx264", "-preset", opt.preset, "-crf", "20", "-r", String(FPS), "-pix_fmt", "yuv420p",
  "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", final]);

const report = {
  event: event.slug, moment: opt.moment, durationSec: Number(totalLen.toFixed(2)),
  music: [{ track: track.title, file: track.file, cut: path.basename(track.file), bpm: Math.round(60 / beats.period) }],
  clips: [...plan.map((p) => ({ id: p.clip.id, guest: p.clip.guest, kind: p.clip.kind, file: path.basename(p.clip.file), from: Number(p.from.toFixed(2)), sec: Number((p.frames / FPS).toFixed(2)) })),
    ...ending.map((c) => ({ id: c.id, guest: c.guest, kind: c.kind, file: path.basename(c.file), from: Number(c.speech.from.toFixed(2)), sec: Number(c.speech.len.toFixed(2)), sound: true }))],
  options: { transitions: opt.transitions, title: opt.title, mode: MODE, skipMoments: opt.skipMoments, seed: opt.seed, musicPath: opt.dir ? "" : track.file, length: opt.length, mood: opt.mood, exclude: opt.exclude, endSound: opt.endSound },
};
fs.writeFileSync(path.join(OUT, outName.replace(/\.mp4$/, ".json")), JSON.stringify(report, null, 2));
log(`מוכן: ${final} (${(fs.statSync(final).size / 1e6).toFixed(1)}MB)`);

/* ---------- 6. upload for approval ---------- */
if (opt.upload) {
  const { id, uploadUrl } = await api("POST", `/api/admin/events/${event.slug}/edits`, { moment: opt.moment, music: report.music, clips: report.clips, durationSec: report.durationSec, options: report.options });
  const res = await fetch(uploadUrl, { method: "PUT", body: fs.readFileSync(final), headers: { "content-type": "video/mp4" } });
  if (!res.ok) die(`העלאה נכשלה: ${res.status} ${(await res.text()).slice(0, 300)}`);
  await api("POST", `/api/admin/edits/${id}/ready`);
  log(`הועלה לאישור בממשק הניהול (edit ${id})`);
}

/* =================== helpers =================== */

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) {
    if (!a[i].startsWith("--")) continue;
    const k = a[i].slice(2);
    if (a[i + 1] !== undefined && !a[i + 1].startsWith("--")) o[k] = a[++i]; else o[k] = true;
  }
  return o;
}
// After the event: which videos to make (LOCO's rule)
//  - a moment with 30+ clips gets its own reel; more than 10 greetings get a greetings video (their own sound, soft song)
//  - otherwise (e.g. 20-40 clips in all) one general video for the whole event, without greetings
//  - when some moments got reels, the rest (other moments + untagged) make a general video too, if there are 20+
function planVideos(vids) {
  const clipsOnly = vids.filter((v) => v.kind !== "greeting");
  const greetings = vids.length - clipsOnly.length;
  const by = {}; for (const v of clipsOnly) if (v.moment) by[v.moment] = (by[v.moment] || 0) + 1;
  const reels = ["צילומי חוץ", "חופה", "ריקודים", "סלואו"].filter((m) => (by[m] || 0) >= 30);
  const jobs = reels.map((m) => ({ moment: m, why: `${by[m]} סרטונים` }));
  if (greetings > 10) jobs.push({ moment: "ברכות", why: `${greetings} ברכות` });
  const rest = clipsOnly.filter((v) => !reels.includes(v.moment)).length;
  if (!reels.length) jobs.unshift({ moment: "סיכום האירוע", why: `${clipsOnly.length} סרטונים, סרטון כללי` });
  else if (rest >= 20) jobs.push({ moment: "סיכום האירוע", skip: reels, why: `${rest} סרטונים שלא נכנסו לרגעים` });
  return jobs;
}
function fmtDate(d) { const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}.${m[2]}.${m[1]}` : ""; }

// Light leaks drawn by ffmpeg at low resolution (they are soft anyway), screen-blended over the video.
// Each leak: a warm (orange) or white glow that sweeps across the frame for ~0.9s around a cut.
function leakSource(leaks, len) {
  const w = 180, h = 320, terms = { r: [], g: [], b: [] };
  for (const L of leaks) {
    // the glow enters from one side of the frame (like real film burn) and slides along that edge
    const d = 0.9, t0 = Math.max(0, L.t - 0.4), side = L.h % 2 ? "0.02" : "0.98", down = (L.h >> 3) % 2;
    const p = `((T-${t0.toFixed(3)})/${d})`;
    const env = `pow(sin(PI*${p}),2)`;
    const cy = down ? `(-0.1+0.9*${p})` : `(1.1-0.9*${p})`;
    const blob = `exp(-(pow((X/W-${side})/0.38,2)+pow((Y/H-${cy})/0.45,2)))`;
    const lum = `(${env}*(0.9*${blob}+0.16))`;
    const [cr, cg, cb] = L.kind === "white" ? [1, 0.97, 0.9] : [1, 0.58, 0.22];
    const wrap = (k) => `if(between(T,${t0.toFixed(3)},${(t0 + d).toFixed(3)}),${(255 * k).toFixed(0)}*${lum},0)`;
    terms.r.push(wrap(cr)); terms.g.push(wrap(cg)); terms.b.push(wrap(cb));
  }
  const ex = (a) => `min(255,${a.join("+")})`.replace(/,/g, "\\,");
  return `color=black:s=${w}x${h}:r=${FPS}:d=${len.toFixed(3)},format=gbrp,geq=r='${ex(terms.r)}':g='${ex(terms.g)}':b='${ex(terms.b)}',gblur=sigma=6`;
}

function listArg(v) { return v && v !== true ? String(v).split(",").map((x) => x.trim()).filter(Boolean) : []; }
function log(s) { console.log(`[autoedit] ${s}`); }
function die(s) { console.error(`[autoedit] שגיאה: ${s}`); process.exit(1); }
function slugify(s) { return String(s).trim().replace(/\s+/g, "-").replace(/[\\/:*?"<>|]/g, "") || "edit"; }

function run(cmd, a, { capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, a, { stdio: ["ignore", capture ? "pipe" : "ignore", "pipe"] });
    const out = []; let err = "";
    if (capture) p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    p.on("error", reject);
    p.on("close", (code) => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${cmd} ${code}: ${err.slice(-1500)}`)));
  });
}

async function api(method, p, body) {
  const res = await fetch(opt.base + p, {
    method, headers: { authorization: `Bearer ${opt.token}`, "content-type": "application/json", "user-agent": "vishare-autoedit/1" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await res.text();
  if (!res.ok) die(`${method} ${p}: ${res.status} ${t.slice(0, 300)}`);
  return JSON.parse(t);
}

async function download(url, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${res.status}`);
  const tmp = file + ".part";
  await fs.promises.writeFile(tmp, res.body);
  fs.renameSync(tmp, file);
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

async function probe(file) {
  const j = JSON.parse(await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file], { capture: true }));
  const v = j.streams.find((s) => s.codec_type === "video");
  const hasAudio = j.streams.some((s) => s.codec_type === "audio");
  if (!v) throw new Error("no video stream");
  let rot = Number(v.tags?.rotate || 0);
  for (const sd of v.side_data_list || []) if (sd.rotation !== undefined) rot = Number(sd.rotation);
  const sideways = Math.abs(rot) % 180 === 90;
  const w = sideways ? v.height : v.width, h = sideways ? v.width : v.height;
  const tags = { ...(j.format.tags || {}), ...(v.tags || {}) };
  return {
    duration: Number(j.format.duration || v.duration || 0),
    w, h, portrait: h >= w, hasAudio,
    hdr: ["arib-std-b67", "smpte2084"].includes(v.color_transfer),
    creation: tags["com.apple.quicktime.creationdate"] || tags.creation_time || null,
  };
}

// Every quarter second: blur (lower = sharper), scene change vs previous sample (shake / whip pans), brightness
async function analyze(file) {
  const meta = path.join(opt.work, `meta-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
  await run("ffmpeg", ["-v", "error", "-i", file, "-an", "-vf",
    `fps=4,scale=320:-2,signalstats,blurdetect=block_width=32:block_height=32,select='gte(scene\\,0)',metadata=mode=print:file=${meta.replace(/:/g, "\\:")}`,
    "-f", "null", "-"]);
  const rows = []; let cur = null;
  for (const line of fs.readFileSync(meta, "utf8").split("\n")) {
    const f = line.match(/pts_time:([\d.]+)/);
    if (f) { cur = { t: Number(f[1]) }; rows.push(cur); continue; }
    const kv = line.match(/^lavfi\.([\w.]+)=([-\d.]+)/);
    if (kv && cur) {
      if (kv[1] === "blur") cur.blur = Number(kv[2]);
      else if (kv[1] === "scene_score") cur.scene = Number(kv[2]);
      else if (kv[1] === "signalstats.YAVG") cur.y = Number(kv[2]);
    }
  }
  fs.rmSync(meta, { force: true });
  return rows.filter((r) => Number.isFinite(r.blur));
}

// One quality number per sample, comparable across clips: sharp, steady, not too dark
function normalizeScores(cs) {
  const all = cs.flatMap((c) => c.samples);
  const q = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor((s.length - 1) * p)] ?? 0; };
  const b50 = q(all.map((s) => s.blur), 0.5), bIqr = Math.max(0.5, q(all.map((s) => s.blur), 0.75) - q(all.map((s) => s.blur), 0.25));
  for (const c of cs) for (const s of c.samples) {
    const shake = Math.max(0, (s.scene ?? 0) - 0.06) * 12;              // big jumps between frames = shaky / whip pan
    const dark = Math.max(0, 45 - (s.y ?? 80)) / 20;                     // very dark dance floor shots
    s.q = -(s.blur - b50) / bIqr - shake - dark;
  }
}

// Best window of `len` seconds inside a clip, avoiding the first 0.5s (phone still settling) and the last 0.3s
function bestWindow(c, len, avoid = []) {
  const lo = Math.min(0.5, Math.max(0, c.duration - len) / 2), hi = c.duration - 0.3 - len;
  if (hi < lo) return c.duration >= len + 0.05 ? { from: Math.max(0, (c.duration - len) / 2), score: avg(c.samples.map((s) => s.q)) } : null;
  let best = null;
  for (let from = lo; from <= hi + 1e-6; from += 0.25) {
    if (avoid.some(([a, b]) => from < b && from + len > a)) continue;
    const ss = c.samples.filter((s) => s.t >= from && s.t <= from + len);
    if (!ss.length) continue;
    const score = avg(ss.map((s) => s.q)) - 0.15 * Math.abs((from + len / 2) / c.duration - 0.5); // slight pull to the middle
    if (!best || score > best.score) best = { from, score };
  }
  return best;
}
function avg(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }

// Cut points on the beat; one shot per clip, chronological; weakest clips dropped when there are too many
function planCuts(cs, bt, len) {
  // shot length: the time per clip, but never longer than most clips can give
  const durs = cs.map((c) => c.duration).sort((x, y) => x - y);
  const clipCap = Math.max(1.2, durs[Math.floor(durs.length / 2)] - 0.5);
  const minShot = opt.transitions === "cinematic" ? 2.1 : 1.6;           // cinematic: calmer, longer shots
  const target = Math.min(clipCap, Math.min(3.5, Math.max(minShot, len / cs.length)));
  let beatsPer = Math.max(2, Math.round(target / bt.period));
  if (beatsPer % 2 && beatsPer > 2) beatsPer -= 1;                       // even beats feel on the phrase
  const cuts = [0];
  for (let k = 0; ; k++) {
    const t = bt.phase + (k + 1) * beatsPer * bt.period;
    if (t >= len - 0.6) break;
    if (t > 0.5) cuts.push(t);
  }
  cuts.push(len);
  const frames = cuts.map((t) => Math.round(t * FPS));
  const slots = frames.slice(1).map((f, i) => f - frames[i]);

  // Rank clips by their best window at a typical slot length; keep the best ones, in time order
  const typical = Math.max(...slots) / FPS;
  let ranked = cs.map((c) => ({ c, w: bestWindow(c, typical) })).filter((x) => x.w);
  if (!ranked.length) die("הסרטונים קצרים מדי לעריכה");
  let chosen = [...ranked].sort((a, b) => b.w.score - a.w.score).slice(0, slots.length).map((x) => x.c);
  chosen.sort((a, b) => a.t - b.t || a.file.localeCompare(b.file));

  // Fewer clips than slots: long clips give a second, non-overlapping shot
  const shots = chosen.map((c) => ({ clip: c, avoid: [] }));
  let guard = 0;
  while (shots.length < slots.length && guard++ < 500) {
    const longest = [...shots].sort((a, b) => (b.clip.duration / count(b.clip)) - (a.clip.duration / count(a.clip)))[0];
    shots.splice(shots.indexOf(longest) + 1, 0, { clip: longest.clip, avoid: [] });
  }
  function count(c) { return shots.filter((s) => s.clip === c).length; }

  const used = new Map();
  return slots.map((n, i) => {
    const sh = shots[i % shots.length], sec = n / FPS;
    const taken = used.get(sh.clip) || [];
    const w = bestWindow(sh.clip, sec, taken) || bestWindow(sh.clip, sec) || { from: 0 };
    taken.push([w.from, w.from + sec]); used.set(sh.clip, taken);
    return { clip: sh.clip, from: w.from, frames: n };
  });
}

// Which transition goes into shot k. dynamic: on about every second cut, a varied CapCut-like mix
// (slides, white flash, zoom, circle, blur); soft: a gentle dissolve on every cut; none: hard cuts only.
// Into and between greetings: always a soft dissolve.
function transitionFor(k, prev, cur) {
  if (opt.transitions === "none") return null;
  if (cur.end) return { type: "dissolve", d: 0.4 };
  if (opt.transitions === "cinematic") {
    // like LOCO's CapCut reels: light leaks, white flash, soft dissolves, now and then a dip to black; the rest clean cuts
    const h = hash(`${event.slug}|${opt.seed}|c${k}`);
    if (k % 2 === 1) return h % 3 === 0 ? { type: null, leak: "warm" } : null;     // a clean cut, sometimes with a leak flash over it
    const r = h % 20;
    if (r < 9) return { type: "dissolve", d: 0.5, leak: h % 2 ? "warm" : "white" };
    if (r < 14) return { type: "fadewhite", d: 0.45, leak: "white" };
    if (r < 18) return { type: "dissolve", d: 0.45 };
    return { type: "fadeblack", d: 0.6 };
  }
  if (opt.transitions === "soft") return { type: "dissolve", d: 0.35 };
  const h = hash(`${event.slug}|${opt.seed}|${k}`);
  if (k % 2 === 1 && h % 5 !== 0) return null;                    // mostly hard cuts with a punch, transitions in between
  const kinds = [["smoothleft", 0.3], ["fadewhite", 0.36], ["zoomin", 0.3], ["smoothright", 0.3], ["circleopen", 0.4],
    ["hblur", 0.3], ["smoothup", 0.3], ["slideleft", 0.3]];
  const [type, d] = kinds[h % kinds.length];
  return { type, d };
}

async function renderSegment(s, out, { extra = 0, punch = false, push = false, bw = false } = {}) {
  const c = s.clip;
  const total = s.frames + extra;
  // Punch-in: starts 7% zoomed in and settles back in 0.35s (on the beat)
  let zoom = punch ? `,scale=w='${W}*(1+0.07*max(0\\,1-t/0.35))':h=-2:eval=frame,crop=${W}:${H}` : "";
  // Cinematic: a slow push-in through the whole shot (0 -> 5%)
  if (push) zoom = `,scale=w='${W}*(1.005+0.05*t/${(total / FPS).toFixed(3)})':h=-2:eval=frame,crop=${W}:${H}`;
  const pre = [];
  if (c.hdr) pre.push("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p");
  if (opt.stabilize) pre.push("deshake");
  pre.push(`fps=${FPS}`);
  // cinematic: warm, soft film look (lifted blacks, gentle highlights); some shots black & white
  const grade = bw ? "hue=s=0,eq=contrast=1.12:brightness=0.01,curves=all='0/0.05 0.5/0.5 1/0.96'"
    : CINE() ? "eq=contrast=1.03:saturation=1.02,colorbalance=rs=0.035:gs=0.01:bs=-0.04:rm=0.03:gm=0.005:bm=-0.035:rh=0.02:bh=-0.02,curves=all='0/0.045 0.5/0.52 1/0.965'"
    : "eq=contrast=1.04:saturation=1.08";
  const vf = c.portrait
    ? `[0:v]${pre.join(",")},scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,${grade}${zoom}[v]`
    : `[0:v]${pre.join(",")},split[a][b];` +
      `[a]scale=${W / 4}:${H / 4}:force_original_aspect_ratio=increase,crop=${W / 4}:${H / 4},boxblur=12:2,eq=brightness=-0.06:saturation=1.1,scale=${W}:${H}[bg];` +
      `[b]scale=${W}:-2,setsar=1[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,${grade}${zoom}[v]`;
  await run("ffmpeg", ["-y", "-v", "error", "-ss", s.from.toFixed(3), "-i", c.file, "-filter_complex", vf, "-map", "[v]",
    "-frames:v", String(total), "-an", "-c:v", "libx264", "-preset", opt.preset, "-crf", "17", "-pix_fmt", "yuv420p",
    "-r", String(FPS), "-video_track_timescale", "15360", out]);
  // A clip that ran out early: pad with its last frame so the beat grid stays exact
  const got = Number((await run("ffprobe", ["-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", out], { capture: true })).toString().trim());
  if (got < total) {
    const tmp = out.replace(/\.mp4$/, "-pad.mp4");
    await run("ffmpeg", ["-y", "-v", "error", "-i", out, "-vf", `tpad=stop_mode=clone:stop=${total - got}`, "-frames:v", String(total),
      "-c:v", "libx264", "-preset", opt.preset, "-crf", "17", "-pix_fmt", "yuv420p", "-r", String(FPS), "-video_track_timescale", "15360", tmp]);
    fs.renameSync(tmp, out);
  }
}

// Where the talking is: skip silence at the start and the end (phone being raised / lowered), max 25s
async function speechWindow(c) {
  let txt = "";
  await new Promise((res) => {
    const p = spawn("ffmpeg", ["-hide_banner", "-i", c.file, "-vn", "-af", "silencedetect=n=-35dB:d=0.5", "-f", "null", "-"], { stdio: ["ignore", "ignore", "pipe"] });
    p.stderr.on("data", (d) => (txt += d)); p.on("close", res); p.on("error", res);
  });
  const starts = [...txt.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...txt.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  let from = 0.15, to = c.duration - 0.1;
  if (starts.length && starts[0] < 0.2 && ends.length) from = Math.max(0.15, ends[0] - 0.25);
  const lastStart = starts[starts.length - 1];
  if (starts.length > ends.length || (lastStart !== undefined && !ends.some((e) => e > lastStart)) ) { if (lastStart > from + 1) to = Math.min(to, lastStart + 0.4); }
  if (to - from < 1.5) { from = 0.15; to = c.duration - 0.1; }
  return { from, len: Math.max(1, Math.min(25, to - from)) };
}

/* ---------- music ---------- */

// Envato downloads come as several cuts of one track (full, 60s, 30s, loop...): group them by name
function trackStem(file) {
  const base = path.basename(file).replace(AUDIO_EXT, "").toLowerCase();
  const words = base.replace(/[_\-().\[\],]+/g, " ").split(/\s+/).filter(Boolean)
    .filter((w) => !/^(full|main|version|ver|v\d+|edit|cut|short|long|loop\d*|loops|sec|secs|seconds|s|\d+s|\d+sec|\d+|mix|instrumental|underscore|stinger|sting|ending|intro|outro|alt|alternative|no|vocals?|drums?|preview|track|bpm|\d+bpm)$/.test(w));
  return words.join(" ") || base;
}
function isLoop(file) { return /loop/i.test(path.basename(file)); }

async function chooseMusic() {
  let files = []; // { path: "<type>/<mood>/<file>", url?, local? }
  if (opt.musicFile) files = [{ path: path.basename(opt.musicFile), local: path.resolve(opt.musicFile) }];
  else if (opt.musicDir) {
    const root = path.resolve(opt.musicDir);
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : AUDIO_EXT.test(e.name) ? [path.join(d, e.name)] : []);
    files = walk(root).map((f) => ({ path: path.relative(root, f).split(path.sep).join("/"), local: f }));
  } else {
    files = (await api("GET", "/api/admin/music?urls=1")).tracks;
  }
  if (!files.length) die("אין שירים בספריית המוזיקה");
  if (opt.musicPath) {
    const f = files.find((x) => x.path === opt.musicPath);
    if (f) {
      if (!f.local) { f.local = path.join(MUS, f.path.replace(/[\\/]/g, "__")); if (!fs.existsSync(f.local)) await download(f.url, f.local); }
      const d = Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f.local], { capture: true })).toString().trim());
      return { file: f.path, local: f.local, duration: d, title: path.basename(f.path).replace(AUDIO_EXT, "") };
    }
    log(`השיר ${opt.musicPath} לא נמצא, בוחר אחר`);
  }

  // Event type, then mood (summary defaults to מרגשים)
  const typeOf = (p) => p.split("/").length >= 3 ? p.split("/")[0] : "";
  const moodOf = (p) => { const s = p.split("/"); return s.length >= 2 ? s[s.length - 2] : ""; };
  let pool = files;
  if (!opt.musicDir && !opt.musicFile) {
    const byType = files.filter((f) => typeOf(f.path) === event.eventType);
    pool = byType.length ? byType : files.filter((f) => typeOf(f.path) === "חתונה");
    if (!pool.length) pool = files;
  }
  const wantMood = opt.mood || (opt.moment.includes("ריקוד") ? "ריקודים" : opt.moment.includes("סלואו") ? "סלואו" : opt.moment.includes("ברכ") ? "ברכות" : "מרגשים");
  const byMood = pool.filter((f) => moodOf(f.path) === wantMood);
  if (byMood.length) pool = byMood; else if (opt.mood) log(`אין תיקייה "${opt.mood}", בוחר מכל השירים`);

  const groups = new Map();
  for (const f of pool) { const k = trackStem(f.path); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(f); }
  const keys = [...groups.keys()].sort();
  const pick = keys[hash(`${event.slug}|${opt.moment}|${opt.seed}`) % keys.length];
  const cuts = groups.get(pick);

  for (const c of cuts) {
    if (!c.local) { c.local = path.join(MUS, c.path.replace(/[\\/]/g, "__")); if (!fs.existsSync(c.local)) await download(c.url, c.local); }
    c.duration = Number((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", c.local], { capture: true })).toString().trim());
  }
  const usable = cuts.filter((c) => !isLoop(c.path) && c.duration >= 15);
  const cand = usable.length ? usable : cuts;
  // The cut closest to the target length (a bit longer is better than shorter)
  cand.sort((a, b) => cost(a.duration) - cost(b.duration));
  function cost(d) { return d >= opt.length ? (d - opt.length) : (opt.length - d) * 2.5; }
  const best = cand[0];
  const longest = path.basename(cuts.sort((a, b) => b.duration - a.duration)[0].path).replace(AUDIO_EXT, "");
  const title = longest.replace(/[\s_\-(]*\b(full|main|\d+\s?(s|sec|secs|seconds)|loop\s?\d*|short|long)\b[)]*/gi, "").trim() || longest;
  return { file: best.path, local: best.local, duration: best.duration, title };
}
function hash(s) { let h = 2166136261; for (const ch of s) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }

async function decodeMono(file, rate) {
  const buf = await run("ffmpeg", ["-v", "error", "-i", file, "-ac", "1", "-ar", String(rate), "-f", "f32le", "-"], { capture: true });
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
}

// Tempo + beat phase from an onset envelope (energy rises of the high-passed signal) by autocorrelation
function detectBeats(x, rate) {
  const hop = 256, fr = rate / hop, n = Math.floor(x.length / hop);
  const env = new Float32Array(n);
  let prev = 0, prevE = 0;
  for (let i = 0; i < n; i++) {
    let e = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) { const d = x[j] - prev; prev = x[j]; e += d * d; }
    e = Math.log1p(e * 100);
    env[i] = Math.max(0, e - prevE); prevE = e;
  }
  // remove slow trend
  const sm = new Float32Array(n); const win = Math.round(fr);
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += env[i]; if (i >= win) acc -= env[i - win]; sm[i] = Math.max(0, env[i] - acc / Math.min(i + 1, win)); }
  const lagMin = Math.round(fr * 60 / 180), lagMax = Math.round(fr * 60 / 60);
  let bestLag = Math.round(fr * 0.5), bestV = -1;
  for (let lag = lagMin; lag <= lagMax; lag++) {
    let v = 0;
    for (let i = lag; i < n; i++) v += sm[i] * sm[i - lag];
    v /= (n - lag);
    const bpm = 60 * fr / lag;
    v *= Math.exp(-0.5 * Math.pow(Math.log2(bpm / 115) / 0.9, 2));     // gentle preference for 80-150 BPM
    if (v > bestV) { bestV = v; bestLag = lag; }
  }
  // Refine to a fractional period with a comb over the whole track (an integer lag drifts ~1s a minute)
  let bestP = bestLag, bestPh = 0, bestS = -1;
  for (let P = bestLag - 1.5; P <= bestLag + 1.5; P += 0.01) {
    for (let ph = 0; ph < P; ph++) {
      let s = 0; for (let t = ph; t < n - 1; t += P) { const i = Math.floor(t), f = t - i; s += sm[i] * (1 - f) + sm[i + 1] * f; }
      s /= Math.floor((n - ph) / P) || 1;
      if (s > bestS) { bestS = s; bestP = P; bestPh = ph; }
    }
  }
  return { period: bestP / fr, phase: bestPh / fr };
}
