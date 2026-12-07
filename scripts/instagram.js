#!/usr/bin/env node
"use strict";

// Publishes new Buckfast stories on Instagram as Reels, and as Stories.
//
// The visual is drawn by story-render.js inside the real site (index.html run
// in headless Chromium), so the headline, source, date and category are
// exactly what visitors see. Each frame is encoded to MP4 with ffmpeg, then
// sent to the Instagram Graph API with a resumable upload (no public URL needed).
//
// Modes (IG_MODE):
//   auto     publish stories that appeared since the last run (default)
//   dry-run  render the latest eligible story and check the token, publish nothing
//   latest   publish the latest eligible story that was never posted
//   story    publish the Story that failed for the latest Reel
//
// `--check-token` only checks that the token works and does not expire within
// 10 days (instagram-token workflow, every morning).
//
// State lives in data/instagram-state.json: every story already seen is
// recorded, so the backlog is never posted and nothing is posted twice.

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { findPlace, placeTags } = require("./places.js");

const ROOT = path.join(__dirname, "..");
const STATE_PATH = path.join(ROOT, "data", "instagram-state.json");
const MUSIC_DIR = path.join(ROOT, "music");
const OUT_DIR = path.join(ROOT, "social-out");

const GRAPH = `https://graph.facebook.com/${process.env.IG_GRAPH_VERSION || "v27.0"}`;
const IG_USER_ID = process.env.IG_USER_ID || "17841475935625616";
const TOKEN = process.env.IG_ACCESS_TOKEN || "";
const MODE = process.env.IG_MODE || "auto";
const MAX_PER_RUN = Number(process.env.IG_MAX_PER_RUN || 1);
const MAX_PER_DAY = Number(process.env.IG_MAX_PER_DAY || 3);
const MAX_AGE_HOURS = Number(process.env.IG_MAX_AGE_HOURS || 72);
// Each Reel gets a random track from music/ (never the same twice in a row).
// Short jingles start when the site address appears; longer tracks play from
// the start and fade out at the end of the video.
// Alternatively, music from Instagram's own catalogue (licensed for third-party use):
// either one fixed track (IG_AUDIO_ID) or a search keyword (IG_MUSIC_QUERY)
// whose top results are used in rotation.
const AUDIO_ID = process.env.IG_AUDIO_ID || "";
const MUSIC_QUERY = process.env.IG_MUSIC_QUERY || "";
// Every Reel is also published as a Story unless IG_STORIES is "false".
const STORIES = process.env.IG_STORIES !== "false";

const FPS = 30;
const DURATION = 8; // seconds, see BFStory.motionTimes
const COVER_AT = 5.8; // seconds: everything is revealed

const BASE_TAGS = ["buckfast", "buckfasttonicwine", "buckie"];

// ---------------------------------------------------------------- state

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return { initialized: null, seen: [], posts: [] };
  }
}

function saveState(state) {
  state.seen = [...new Set(state.seen)].slice(-2000);
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

// Google Alerts wraps article links in a redirect; the real URL is the key.
function storyKey(link) {
  try {
    const url = new URL(link);
    if (/(^|\.)google\.[a-z.]+$/.test(url.hostname) && url.searchParams.get("url")) {
      return url.searchParams.get("url").split("#")[0];
    }
    return url.href.split("#")[0];
  } catch {
    return String(link || "");
  }
}

function archiveKeys() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "archive.json"), "utf8")).map(item => storyKey(item.link));
  } catch {
    return [];
  }
}

// Number of archive stories never seen by the automation (cheap: no browser).
function pendingCount() {
  const state = loadState();
  if (!state.initialized) return 1;
  const seen = new Set(state.seen);
  return archiveKeys().filter(key => key && !seen.has(key)).length;
}

// ---------------------------------------------------------------- selection

function isEligible(story) {
  const headline = String(story.headline || "").trim();
  if (story.sourcePriority === 0) return false; // Reddit, Facebook, X, Instagram
  if (headline.length < 25 || headline.length > 170) return false;
  if (/(\.\.\.|…)/.test(headline)) return false; // truncated by the feed
  if (/(^|\.)(?:podcasts\.apple\.com|open\.spotify\.com|podbean\.com|youtube\.com|tiktok\.com)\b/i.test(String(story.key || story.link || ""))) return false;
  if (/\bpage \d+\b/i.test(headline) || /https?:\/\//i.test(headline)) return false;
  if (/\b(?:weather|forecast|hourly|postcode|hotels?|things to do|directions)\b/i.test(headline)) return false; // the village, not the drink
  return true;
}

// The same court case often comes back from another paper or a few days
// later (charged, then jailed). Never post it twice: compare the
// meaningful words with everything posted in the last 60 days.
const STOP = new Set("with after before from over into that this their about have been were they them while when where which buckfast bottle bottles tonic wine court told says said news".split(" "));
function topicWords(text) {
  return new Set(String(text || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(w => w.length > 3 && !STOP.has(w)));
}
function sameStory(a, b) {
  const left = topicWords(a), right = topicWords(b);
  if (!left.size || !right.size) return false;
  const shared = [...left].filter(w => right.has(w)).length;
  return shared >= 2 && shared / Math.min(left.size, right.size) >= 0.6;
}
function alreadyCovered(story, posts, now = Date.now()) {
  return posts.some(post => now - new Date(post.at).getTime() < 60 * 24 * 3600e3 && sameStory(post.headline, story.headline));
}

function isRecent(story, now = Date.now()) {
  const time = new Date(story.pubDate).getTime();
  return Number.isFinite(time) && now - time <= MAX_AGE_HOURS * 3600e3;
}

// What the automatic mode publishes in this run. Eligible recent stories
// beyond the hourly or daily limit stay pending and go out on the next runs.
// Only stories that will never be posted (too old, not eligible, hidden by
// the site) are marked as seen; queued ones are marked once published, so a
// failed upload is retried too.
function planAutoRun(stories, state, archive = [], now = Date.now()) {
  const seen = new Set(state.seen);
  const posted = new Set(state.posts.map(post => post.key));
  const fresh = stories.filter(story => !seen.has(story.key));
  const candidates = [];
  for (const story of fresh) {
    if (!isEligible(story) || !isRecent(story, now) || posted.has(story.key)) continue;
    if (alreadyCovered(story, state.posts, now)) continue;
    if (candidates.some(other => sameStory(other.headline, story.headline))) continue;
    candidates.push(story);
  }
  const postedToday = state.posts.filter(post => now - new Date(post.at).getTime() < 24 * 3600e3).length;
  const room = Math.max(0, Math.min(MAX_PER_RUN, MAX_PER_DAY - postedToday));
  const queue = candidates.slice(0, room);
  const pending = new Set(candidates.map(story => story.key));
  const skipped = [...fresh.map(story => story.key), ...archive].filter(key => key && !pending.has(key));
  return { fresh, queue, waiting: candidates.length - queue.length, skipped, postedToday };
}

// The town of the story goes in the caption as a keyword line and as
// hashtags, so local people find the stories from their area.
function caption(story) {
  const clean = value => String(value || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  const place = findPlace(clean(story.headline), clean(story.description));
  const where = place ? [place.name, place.region].filter(Boolean).join(", ") : "";
  const tags = [...BASE_TAGS, ...placeTags(place)].map(tag => `#${tag}`).join(" ");
  return [
    clean(story.headline),
    "",
    where ? `📍 ${where}` : "",
    story.source ? `Source: ${clean(story.source)}` : "",
    "Every Buckfast story, collected daily → buckfastandfurious.com (link in bio)",
    "",
    tags
  ].filter((line, i, all) => line !== "" || (i > 0 && all[i - 1] !== "")).join("\n");
}

// ---------------------------------------------------------------- site & rendering

function serveSite() {
  const types = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json",
    ".css": "text/css", ".otf": "font/otf", ".png": "image/png", ".webp": "image/webp"
  };
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const file = path.normalize(path.join(ROOT, pathname === "/" ? "index.html" : pathname));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function openSite() {
  const { chromium } = require("playwright");
  const server = await serveSite();
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  const page = await browser.newPage();
  await page.addInitScript(() => { try { localStorage.setItem("buckfast_lang", "en"); } catch {} });
  await page.goto(`http://127.0.0.1:${server.address().port}/index.html`, { waitUntil: "load" });
  await page.waitForFunction(() => typeof allEntries !== "undefined" && allEntries.length > 0, null, { timeout: 60000 });
  if (!(await page.evaluate(() => typeof window.BFStory === "object"))) {
    await page.addScriptTag({ path: path.join(ROOT, "story-render.js") });
  }
  return { server, browser, page };
}

function listStories(page) {
  return page.evaluate(() => allEntries.map(entry => {
    const parts = getStoryParts(entry);
    return {
      link: entry.link,
      pubDate: entry.pubDate,
      headline: parts.headline,
      description: cleanText(entry.description || ""),
      source: parts.source,
      date: formatStoryDate(entry.pubDate),
      category: UI.en.categories[entry.category] || "",
      sourcePriority: sourcePriority(entry)
    };
  }));
}

function run(cmd, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [input ? "pipe" : "ignore", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}`))));
    if (input) input(child.stdin);
  });
}

function probeDuration(file) {
  return new Promise(resolve => {
    const child = spawn("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.on("close", () => resolve(Number(out.trim()) || 0));
    child.on("error", () => resolve(0));
  });
}

function pickTrack(previous) {
  if (!fs.existsSync(MUSIC_DIR)) return null;
  const tracks = fs.readdirSync(MUSIC_DIR).filter(name => /\.(mp3|m4a|wav|aac)$/i.test(name)).sort();
  if (!tracks.length) return null;
  const choices = tracks.length > 1 ? tracks.filter(name => name !== previous) : tracks;
  return choices[Math.floor(Math.random() * choices.length)];
}

async function audioInput(track, footerAt) {
  if (!track) return { args: ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"], filter: "[1:a]anull[a]" };
  const file = path.join(MUSIC_DIR, track);
  const length = await probeDuration(file);
  const fadeAt = DURATION - 0.6;
  // Short jingle: lands on the reveal of the site address (or as late as it still fits).
  const start = length && length < 5 ? Math.max(0, Math.min(footerAt, DURATION - length - 0.1)) : 0;
  const delay = Math.round(start * 1000);
  return {
    args: ["-i", file],
    filter: `[1:a]aresample=48000,aformat=channel_layouts=stereo,loudnorm=I=-14:TP=-1.5:LRA=11,adelay=${delay}|${delay},apad,atrim=0:${DURATION},afade=t=out:st=${fadeAt}:d=0.6[a]`
  };
}

async function renderReel(page, story, basename, track, theme) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const video = path.join(OUT_DIR, `${basename}.mp4`);
  const cover = path.join(OUT_DIR, `${basename}.jpg`);

  const footerAt = await page.evaluate(async data => {
    window.__reelCanvas = document.createElement("canvas");
    window.__reelLayout = await BFStory.renderStill(window.__reelCanvas, data, "reel", "");
    // Moment the footer label starts to appear.
    return BFStory.motionTimes(window.__reelLayout).footer;
  }, { headline: story.headline, source: story.source, date: story.date, category: story.category, lang: "en", theme });

  const frame = time => page.evaluate(t => {
    const canvas = window.__reelCanvas;
    BFStory.drawMotion(canvas.getContext("2d"), window.__reelLayout, t);
    return canvas.toDataURL("image/png").split(",")[1];
  }, time);

  const frames = [];
  for (let i = 0; i < FPS * DURATION; i += 1) frames.push(Buffer.from(await frame(i / FPS), "base64"));
  fs.writeFileSync(cover.replace(/\.jpg$/, ".png"), Buffer.from(await frame(COVER_AT), "base64"));

  const audio = await audioInput(track, footerAt);
  await run("ffmpeg", [
    "-v", "error", "-y",
    "-f", "image2pipe", "-framerate", String(FPS), "-i", "-",
    ...audio.args,
    "-filter_complex", audio.filter, "-map", "0:v", "-map", "[a]",
    "-t", String(DURATION), "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", video
  ], stdin => { for (const buffer of frames) stdin.write(buffer); stdin.end(); });
  await run("ffmpeg", ["-v", "error", "-y", "-i", cover.replace(/\.jpg$/, ".png"), "-q:v", "2", cover]);
  fs.rmSync(cover.replace(/\.jpg$/, ".png"));

  // Grid cover: a still designed for the profile grid (see drawGridCover).
  const gridCover = path.join(OUT_DIR, `${basename}-grid.jpg`);
  const clean = value => String(value || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  const place = findPlace(clean(story.headline), clean(story.description));
  const png = await page.evaluate(data => {
    const canvas = document.createElement("canvas");
    canvas.width = 1080; canvas.height = 1920;
    BFStory.drawGridCover(canvas.getContext("2d"), data);
    return canvas.toDataURL("image/png").split(",")[1];
  }, { headline: story.headline, source: story.source, kicker: place ? place.name : story.category, category: story.category, theme });
  fs.writeFileSync(gridCover.replace(/\.jpg$/, ".png"), Buffer.from(png, "base64"));
  await run("ffmpeg", ["-v", "error", "-y", "-i", gridCover.replace(/\.jpg$/, ".png"), "-q:v", "2", gridCover]);
  fs.rmSync(gridCover.replace(/\.jpg$/, ".png"));
  return { video, cover, gridCover };
}

// ---------------------------------------------------------------- Instagram Graph API

async function graph(method, endpoint, params = {}) {
  const url = new URL(`${GRAPH}${endpoint}`);
  const body = new URLSearchParams({ ...params, access_token: TOKEN });
  const response = method === "GET"
    ? await fetch(`${url}?${body}`)
    : await fetch(url, { method, body });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || json.error) {
    const error = json.error || {};
    throw new Error(`Graph API ${method} ${endpoint}: ${error.message || response.status} (code ${error.code || "?"}, subcode ${error.error_subcode || "?"})`);
  }
  return json;
}

// ---------------------------------------------------------------- token health

const TOKEN_WARNING_DAYS = Number(process.env.IG_TOKEN_WARNING_DAYS || 10);

// Turns the debug_token answer into a verdict. A token expires through
// expires_at, or through data_access_expires_at (90 days without a login
// for user tokens); 0 means never.
function describeToken(info, now = Date.now()) {
  if (!info) return { ok: true, message: "The Instagram token works (its expiry date could not be read)." };
  if (info.is_valid === false) return { ok: false, message: "The Instagram token is no longer valid." };
  const limits = [info.expires_at, info.data_access_expires_at].filter(t => Number(t) > 0).map(t => Number(t) * 1000);
  if (!limits.length) return { ok: true, message: `The Instagram token (${info.type || "unknown type"}) never expires.` };
  const end = Math.min(...limits);
  const days = Math.floor((end - now) / 86400e3);
  const date = new Date(end).toISOString().slice(0, 10);
  if (days < TOKEN_WARNING_DAYS) {
    return { ok: false, days, message: `The Instagram token (${info.type || "unknown type"}) expires on ${date}, in ${Math.max(days, 0)} day(s): generate a new one and update the IG_ACCESS_TOKEN secret.` };
  }
  return { ok: true, days, message: `The Instagram token (${info.type || "unknown type"}) is valid until ${date} (${days} days left).` };
}

async function checkToken() {
  if (!TOKEN) return { ok: false, message: "No Instagram token configured (IG_ACCESS_TOKEN secret)." };
  try {
    await graph("GET", `/${IG_USER_ID}`, { fields: "username" });
  } catch (error) {
    return { ok: false, message: `The Instagram token no longer works: ${error.message}` };
  }
  const info = await graph("GET", "/debug_token", { input_token: TOKEN }).then(json => json.data).catch(() => null);
  return describeToken(info);
}

async function checkAccount() {
  const account = await graph("GET", `/${IG_USER_ID}`, { fields: "username" });
  let quota = null;
  try {
    quota = (await graph("GET", `/${IG_USER_ID}/content_publishing_limit`, { fields: "quota_usage,config" })).data?.[0] || null;
  } catch (error) {
    console.warn(`Could not read the publishing limit: ${error.message}`);
  }
  console.log(`Instagram account: @${account.username}${quota ? ` — ${quota.quota_usage}/${quota.config?.quota_total} posts in the last 24 h` : ""}`);
  return account;
}

async function searchMusic(query) {
  const result = await graph("GET", "/ig_audio", { audio_type: "music", user_id: IG_USER_ID, search_query: query });
  return (result.data || result.audio || []).map(track => ({
    id: String(track.audio_id || track.id || ""),
    title: track.title || "",
    artist: track.display_artist || track.artist || "",
    duration: track.duration_in_ms || null
  })).filter(track => track.id);
}

async function pickMusic(rotation) {
  if (AUDIO_ID) return { id: AUDIO_ID, title: "", artist: "" };
  if (!MUSIC_QUERY) return null;
  try {
    const tracks = (await searchMusic(MUSIC_QUERY)).slice(0, 5);
    return tracks.length ? tracks[rotation % tracks.length] : null;
  } catch (error) {
    console.warn(`Music search failed, the Reel goes out without music: ${error.message}`);
    return null;
  }
}

// Instagram needs the cover at a public address: it is committed to the
// repository's "covers" branch and read from raw.githubusercontent.com.
// Without a GitHub token (local runs) the cover is a frame of the video.
async function hostCover(file) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo || !file || !fs.existsSync(file)) return null;
  const api = `https://api.github.com/repos/${repo}`;
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" };
  const branch = "covers";
  const exists = await fetch(`${api}/git/ref/heads/${branch}`, { headers });
  if (exists.status === 404) {
    const main = await (await fetch(`${api}/git/ref/heads/main`, { headers })).json();
    await fetch(`${api}/git/refs`, { method: "POST", headers, body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: main.object.sha }) });
  }
  const name = `covers/${path.basename(file)}`;
  const res = await fetch(`${api}/contents/${name}`, {
    method: "PUT", headers,
    body: JSON.stringify({ message: `Cover ${path.basename(file)}`, branch, content: fs.readFileSync(file).toString("base64") })
  });
  if (!res.ok) throw new Error(`cover upload ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const { commit } = await res.json();
  return `https://raw.githubusercontent.com/${repo}/${commit.sha}/${name}`;
}

async function createReelContainer(story, music, coverUrl) {
  const params = {
    media_type: "REELS",
    upload_type: "resumable",
    caption: caption(story),
    share_to_feed: "true",
    ...(coverUrl ? { cover_url: coverUrl } : { thumb_offset: String(COVER_AT * 1000) })
  };
  if (music) {
    try {
      return await graph("POST", `/${IG_USER_ID}/media`, {
        ...params,
        audio_configuration: JSON.stringify({ audio_id: music.id, audio_volume: 100, video_volume: 1 })
      });
    } catch (error) {
      console.warn(`Instagram refused the music, publishing without it: ${error.message}`);
    }
  }
  return graph("POST", `/${IG_USER_ID}/media`, params);
}

async function uploadVideo(container, video) {
  const uploadUrl = container.uri || `https://rupload.facebook.com/ig-api-upload/${GRAPH.split("/").pop()}/${container.id}`;
  const file = fs.readFileSync(video);
  const upload = await fetch(uploadUrl, {
    method: "POST",
    headers: { Authorization: `OAuth ${TOKEN}`, offset: "0", file_size: String(file.length) },
    body: file
  });
  if (!upload.ok) throw new Error(`Video upload failed: ${upload.status} ${await upload.text()}`);
}

async function waitForContainer(id) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const { status_code: status, status: detail } = await graph("GET", `/${id}`, { fields: "status_code,status" });
    if (status === "FINISHED") return;
    if (status === "ERROR" || status === "EXPIRED") throw new Error(`Instagram could not process the video: ${detail || status}`);
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error("Instagram is still processing the video after 5 minutes");
}

async function publishReel(story, video, music, gridCover) {
  let coverUrl = null;
  try {
    coverUrl = await hostCover(gridCover);
    if (coverUrl) console.log(`Cover: ${coverUrl}`);
  } catch (error) {
    console.warn(`Grid cover not hosted, using a video frame: ${error.message}`);
  }
  const container = await createReelContainer(story, music, coverUrl);
  await uploadVideo(container, video);
  await waitForContainer(container.id);
  const media = await graph("POST", `/${IG_USER_ID}/media_publish`, { creation_id: container.id });
  const { permalink } = await graph("GET", `/${media.id}`, { fields: "permalink" }).catch(() => ({}));
  return { id: media.id, permalink: permalink || null };
}

// The same video also goes out as a Story, uploaded directly like the Reel.
// (Pointing Instagram at the Reel's own CDN address fails with error 2207076.)
async function publishStory(video) {
  const container = await graph("POST", `/${IG_USER_ID}/media`, { media_type: "STORIES", upload_type: "resumable" });
  await uploadVideo(container, video);
  await waitForContainer(container.id);
  const media = await graph("POST", `/${IG_USER_ID}/media_publish`, { creation_id: container.id });
  return media.id;
}

async function nextTheme(state) {
  const opposite = theme => (theme === "black" ? "orange" : "black");
  if (TOKEN && MODE !== "dry-run") {
    try {
      const { data = [] } = await graph("GET", `/${IG_USER_ID}/media`, { fields: "id", limit: "25" });
      for (const { id } of data) {
        const post = state.posts.find(p => p.media_id === id);
        if (post && post.theme) return opposite(post.theme);
      }
    } catch (error) {
      console.warn(`Could not read the profile, alternating from the last post: ${error.message}`);
    }
  }
  const last = state.posts[state.posts.length - 1];
  return last && last.theme ? opposite(last.theme) : "orange";
}

// ---------------------------------------------------------------- main

function slug(value) {
  return String(value).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
}

async function main() {
  if (!TOKEN && MODE !== "dry-run") {
    console.log("IG_ACCESS_TOKEN is not set: nothing to do.");
    return;
  }

  const state = loadState();
  const { server, browser, page } = await openSite();
  try {
    const stories = (await listStories(page)).map(story => ({ ...story, key: storyKey(story.link) }));
    const posted = new Set(state.posts.map(post => post.key));

    if (!state.initialized && MODE === "auto") {
      state.initialized = new Date().toISOString();
      state.seen = stories.map(story => story.key);
      saveState(state);
      console.log(`First run: ${stories.length} existing stories marked as seen, nothing posted.`);
      return;
    }

    // A manual publication also sets the baseline for automatic mode: every
    // story already on the site counts as seen.
    if (!state.initialized && MODE === "latest") {
      state.initialized = new Date().toISOString();
      state.seen = stories.map(story => story.key);
    }

    if (MODE === "story") {
      const post = state.posts[state.posts.length - 1];
      const story = post && !post.story_id && stories.find(s => s.key === post.key);
      if (!story) { console.log("No missing Story to publish."); return; }
      if (TOKEN) await checkAccount();
      const basename = `${new Date(story.pubDate).toISOString().slice(0, 10)}-${slug(story.headline)}-story`;
      const media = await renderReel(page, story, basename, post.music && fs.existsSync(path.join(MUSIC_DIR, post.music)) ? post.music : null, post.theme || "orange");
      post.story_id = await publishStory(media.video);
      delete post.story_error;
      saveState(state);
      console.log(`Published the Story for ${post.permalink}: ${post.story_id}`);
      return;
    }

    let queue;
    if (MODE === "auto") {
      const plan = planAutoRun(stories, state, archiveKeys());
      queue = plan.queue;
      state.seen.push(...plan.skipped);
      saveState(state);
      console.log(`${plan.fresh.length} new story(ies), ${queue.length} to publish, ${plan.waiting} waiting for the next runs (${plan.postedToday} posted in the last 24 h).`);
    } else {
      // IG_MATCH (manual runs): publish the story whose headline contains
      // this text instead of the latest one.
      const match = String(process.env.IG_MATCH || "").trim().toLowerCase();
      queue = stories
        .filter(story => !match || story.headline.toLowerCase().includes(match))
        .filter(story => isEligible(story) && !posted.has(story.key))
        .slice(0, 1);
      if (match && !queue.length) console.log(`No unpublished story matches “${match}”.`);
    }

    if (TOKEN) await checkAccount();
    if (TOKEN && MODE === "dry-run" && MUSIC_QUERY) {
      const tracks = await searchMusic(MUSIC_QUERY).catch(error => { console.warn(error.message); return []; });
      console.log(`Music for “${MUSIC_QUERY}”:\n${tracks.slice(0, 15).map((t, i) => `  ${i + 1}. ${t.title} — ${t.artist} (id ${t.id})`).join("\n") || "  nothing found"}`);
    }

    for (const story of queue) {
      const basename = `${new Date(story.pubDate).toISOString().slice(0, 10)}-${slug(story.headline)}`;
      const track = pickTrack(state.lastTrack);
      // Colours alternate from one post to the next: the opposite of the
      // newest Reel still on the profile (posts deleted by hand don't count).
      const theme = await nextTheme(state);
      const media = await renderReel(page, story, basename, track, theme);
      console.log(`Rendered ${path.relative(ROOT, media.video)} — “${story.headline}”${track ? ` — music: ${track}` : ""}`);
      if (MODE === "dry-run") {
        console.log(`Caption:\n${caption(story)}`);
        continue;
      }
      const music = track ? null : await pickMusic(state.posts.length);
      if (music) console.log(`Music: ${music.title || music.id}${music.artist ? ` — ${music.artist}` : ""}`);
      const result = await publishReel(story, media.video, music, media.gridCover);
      const post = { key: story.key, headline: story.headline, media_id: result.id, permalink: result.permalink, music: track || (music ? music.id : null), theme, at: new Date().toISOString() };
      state.posts.push(post);
      if (track) state.lastTrack = track;
      if (!state.seen.includes(story.key)) state.seen.push(story.key);
      saveState(state);
      console.log(`Published on Instagram: ${result.permalink || result.id}`);

      if (STORIES) {
        try {
          post.story_id = await publishStory(media.video);
          delete post.story_error;
          console.log(`Published as a Story too: ${post.story_id}`);
        } catch (error) {
          post.story_error = error.message;
          console.error(`The Story could not be published: ${error.message}`);
          process.exitCode = 1;
        }
        saveState(state);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
}

if (require.main === module && process.argv.includes("--pending")) {
  console.log(pendingCount());
} else if (require.main === module && process.argv.includes("--check-token")) {
  // Exit code 1 when the token is dead or about to expire (daily health check).
  checkToken().then(status => {
    console.log(status.message);
    if (!status.ok) process.exitCode = 1;
  });
} else if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  sameStory, alreadyCovered, renderReel, openSite, serveSite, caption, describeToken, isEligible, planAutoRun, storyKey };
