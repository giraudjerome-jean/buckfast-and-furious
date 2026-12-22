const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

test("renders the published archive before refreshing external feeds", () => {
  assert.match(html, /fetch\("archive\.json"\)/);

  const loadStart = html.indexOf("async function load()");
  const initialRender = html.indexOf("render(allEntries);", loadStart);
  const feedRefresh = html.indexOf("refreshFromFeeds(archive);", initialRender);

  assert.notEqual(initialRender, -1);
  assert.notEqual(feedRefresh, -1);
  assert.ok(initialRender < feedRefresh);
});

test("refreshes all feeds concurrently", () => {
  assert.match(html, /Promise\.allSettled\(\s*FEED_URLS\.map/);
});

test("renders before starting optional French translations", () => {
  const initialRender = html.indexOf("render(allEntries);", html.indexOf("async function load()"));
  const backgroundTranslations = html.indexOf("ensureTranslationsForVisible().then", initialRender);

  assert.notEqual(initialRender, -1);
  assert.notEqual(backgroundTranslations, -1);
  assert.ok(initialRender < backgroundTranslations);
});

test("does not block parsing on the Story renderer", () => {
  assert.match(html, /<script defer src="\/story-render\.js"><\/script>/);
  assert.doesNotMatch(html, /html2canvas/);
});

test("mirrors the contextual Buckfast Abbey filter in the front end", () => {
  const filterStart = html.indexOf("function shouldHideEntry(entry)");
  const filterEnd = html.indexOf("function applyStaticLanguage()", filterStart);
  const filterSource = html.slice(filterStart, filterEnd);

  assert.match(filterSource, /titleMentionsBuckfastAbbey/);
  assert.match(filterSource, /titleLooksLikeRoutineAbbeyNews/);
  assert.match(filterSource, /titleAbbeyKeepContext/);
});

test("a hidden copy of a story never removes the visible one", () => {
  const { JSDOM } = require("jsdom");
  const { window } = new JSDOM(html, {
    runScripts: "dangerously", url: "https://buckfastandfurious.com/",
    beforeParse(w) { w.fetch = () => new Promise(() => {}); }
  });
  const alert = url => `https://www.google.com/url?rct=j&sa=t&url=${url}&ct=ga`;
  window.testEntries = [
    { title: "Firebomber tried to burn down pub with Buckfast bottle", pubDate: "2026-12-19 05:30:18",
      link: alert("https://buckfastandfurious.com/incidents/x/"), description: "" },
    { title: "Firebomber tried to burn down pub with Buckfast bottle - Dunfermline Press", pubDate: "2026-12-18 17:06:27",
      link: alert("https://www.dunfermlinepress.com/news/1/"), description: "" }
  ];
  const links = window.eval("prepareEntries(testEntries); allEntries.map(e => e.link).join()");
  assert.match(links, /dunfermlinepress/);
  assert.doesNotMatch(links, /buckfastandfurious/);
  window.close();
});
