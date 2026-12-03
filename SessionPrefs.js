// SessionPrefs.js — the per-session behaviour all four traffic engines share.
//
// The dashboard has settings for how the browser behaves (JavaScript, images, cookies, ad blocking,
// mouse movement, timezone), how it scrolls (mode, distance, duration) and how it picks user agents /
// keywords. The engines each used to ignore most of these; this module is the one place that makes
// them real, so every engine honours them the same way.
//
// An engine calls, once per session:
//   newContext({ ..., ...contextOptions(config) })        → JavaScript on/off, timezone
//   await attach(context, page, config, log)               → images, ads, cookies, scroll + mouse settings
// and uses humanScroll() / maybeMouse() / pickUserAgent() / pickKeyword() where it used its own.
'use strict';

const optsByContext = new WeakMap();   // browser context -> the settings of that session

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randomBetween = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

// "Block ads" — ad networks only. Analytics (Google Analytics, Tag Manager, Plausible …) is deliberately NOT
// listed: the whole point of the traffic is that the site's analytics sees the visit.
const AD_HOSTS = [
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'adservice.google.com', '2mdn.net',
  'adnxs.com', 'adsrvr.org', 'advertising.com', 'amazon-adsystem.com', 'criteo.com', 'criteo.net',
  'moatads.com', 'openx.net', 'outbrain.com', 'popads.net', 'popcash.net', 'propellerads.com',
  'pubmatic.com', 'rubiconproject.com', 'taboola.com', 'adsterra.com', 'exoclick.com', 'mgid.com',
  'revcontent.com', 'smartadserver.com', 'yieldmo.com', 'adform.net', 'casalemedia.com', 'indexww.com', 'teads.tv',
];
function isAdUrl(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return AD_HOSTS.some((d) => h === d || h.endsWith('.' + d));
  } catch (_) { return false; }
}

function validTimezone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch (_) { return false; }
}

function scrollOptions(config) {
  const d = parseInt(config && config.scrollDistance, 10);
  const t = parseInt(config && config.scrollDuration, 10);
  const mode = ['natural', 'slow', 'medium', 'fast'].includes(config && config.scrollMode) ? config.scrollMode : 'natural';
  return { distance: d > 0 ? Math.min(d, 20000) : 800, duration: t > 0 ? Math.min(t, 120000) : 5000, mode };
}

// The session settings in one object. Anything missing means "behave as before this module existed".
function optionsFrom(config) {
  const b = (config && config.browserPrefs) || {};
  return {
    javascript: b.javascript !== false,
    loadImages: b.loadImages !== false,
    cookies: b.cookies !== false,
    blockAds: b.blockAds === true,
    simulateMouse: b.simulateMouse === true,
    timezone: validTimezone(b.timezone) ? b.timezone : '',
    scroll: scrollOptions(config),
  };
}

// Options for browser.newContext().
function contextOptions(config) {
  const o = optionsFrom(config);
  const out = {};
  if (!o.javascript) out.javaScriptEnabled = false;
  if (o.timezone) out.timezoneId = o.timezone;
  return out;
}

// Install the session's rules on the context and its first page. Call it AFTER any page.route() the engine
// installs itself (Playwright runs the most recently added route first).
async function attach(context, page, config, log) {
  const o = optionsFrom(config);
  optsByContext.set(context, o);
  const say = typeof log === 'function' ? log : () => {};

  const on = [];
  if (!o.javascript) on.push('JavaScript off');
  if (!o.loadImages) on.push('images off');
  if (o.blockAds) on.push('ads blocked');
  if (!o.cookies) on.push('cookies off');
  if (o.simulateMouse) on.push('mouse movement');
  if (o.timezone) on.push(`timezone ${o.timezone}`);
  if (on.length) say(`Browser settings: ${on.join(', ')}`);

  if (!o.loadImages || o.blockAds) {
    const handler = (route) => {
      const req = route.request();
      const drop = (!o.loadImages && req.resourceType() === 'image') || (o.blockAds && isAdUrl(req.url()));
      return (drop ? route.abort() : route.continue()).catch(() => {});
    };
    try { await context.route('**/*', handler); } catch (_) {}   // popups and new tabs
    try { await page.route('**/*', handler); } catch (_) {}      // this page (page routes run before context routes)
  }

  if (!o.cookies) {
    // JavaScript can no longer store cookies, and anything a response sets is dropped right after it arrives.
    try {
      await context.addInitScript(() => {
        try { Object.defineProperty(Document.prototype, 'cookie', { get() { return ''; }, set() {}, configurable: true }); } catch (_) {}
      });
    } catch (_) {}
    let pending = null;
    context.on('response', () => {
      if (pending) return;
      pending = setTimeout(() => { pending = null; context.clearCookies().catch(() => {}); }, 150);
    });
  }
}

// A few eased mouse moves across the page, like a person reading.
async function moveMouse(page) {
  try {
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const hops = randomBetween(3, 6);
    for (let i = 0; i < hops; i++) {
      await page.mouse.move(randomBetween(Math.round(vp.width * 0.1), Math.round(vp.width * 0.9)), randomBetween(Math.round(vp.height * 0.1), Math.round(vp.height * 0.9)), { steps: randomBetween(8, 20) });
      await sleep(randomBetween(80, 300));
    }
  } catch (_) { /* page closed or navigating: nothing to move */ }
}
async function maybeMouse(page) {
  const o = optsByContext.get(page.context());
  if (o && o.simulateMouse) await moveMouse(page);
}

// One scroll, honouring the dashboard's Scroll System settings:
//   distance — pixels per scroll;  duration — milliseconds per scroll;
//   mode     — natural: both vary around the settings, like a person;  slow / medium / fast: exact distance,
//              duration ×1.6 / ×1 / ×0.5.
async function humanScroll(page, direction, waitTimeMs) {
  const o = optsByContext.get(page.context()) || { scroll: scrollOptions({}), simulateMouse: false };
  const s = o.scroll;
  const natural = s.mode === 'natural';
  const distance = natural ? s.distance * (0.8 + Math.random() * 0.4) : s.distance;
  const duration = natural ? s.duration * (0.6 + Math.random() * 0.8) : s.duration * { slow: 1.6, medium: 1, fast: 0.5 }[s.mode];
  const mouse = o.simulateMouse ? moveMouse(page) : null;   // the mouse moves while the page scrolls

  await page.evaluate(({ dir, distance, duration }) => new Promise((resolve) => {
    const body = document.body, html = document.documentElement;
    const docH = Math.max(body.scrollHeight, body.offsetHeight, html.clientHeight, html.scrollHeight, html.offsetHeight);
    const startY = window.scrollY;
    const maxY = Math.max(0, docH - window.innerHeight);
    const targetY = dir === 'down' ? Math.min(startY + distance, maxY) : Math.max(0, startY - distance);
    if (Math.abs(targetY - startY) < 1) { resolve(); return; }       // nothing to scroll
    const ease = (t) => (t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t);
    const t0 = performance.now();
    const step = (now) => {
      const p = Math.min((now - t0) / duration, 1);
      window.scrollTo({ top: startY + (targetY - startY) * ease(p), behavior: 'auto' });
      if (p < 1) requestAnimationFrame(step); else resolve();
    };
    requestAnimationFrame(step);
  }), { dir: direction === 'down' ? 'down' : 'up', distance, duration });

  if (mouse) await mouse;
  await sleep(waitTimeMs || randomBetween(500, 2000));
}

// Small seeded generator, so "random" choices are stable within one campaign but differ between campaigns.
function rng(seed) {
  let a = (Math.floor(seed) >>> 0) || 1;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The user agent for a session. With a custom list and "auto rotate" on: sequential (in order) or random, and it
// changes only every `uaRotateEvery` sessions. Anything else falls back to what the engine did before.
function pickUserAgent(config, sessionNum, fallback) {
  const list = Array.isArray(config && config.userAgents) ? config.userAgents.filter((u) => typeof u === 'string' && u.trim()) : [];
  if (list.length && config.uaAutoRotate) {
    const every = Math.max(1, parseInt(config.uaRotateEvery, 10) || 1);
    const block = Math.floor((Math.max(1, sessionNum) - 1) / every);
    const idx = config.uaRotation === 'sequential' ? block % list.length : Math.floor(rng((config.uaSeed || 1) + block * 7919)() * list.length);
    return list[idx];
  }
  return typeof fallback === 'function' ? fallback() : fallback;
}

// The keyword for a session: sequential (in order, wrapping), shuffle (every keyword once per round, in a
// random order, then reshuffled) or random (any keyword each time — the old behaviour).
function pickKeyword(keywords, order, sessionNum, seed) {
  const list = Array.isArray(keywords) ? keywords : [];
  if (!list.length) return '';
  const n = Math.max(1, sessionNum) - 1;
  if (order === 'sequential') return list[n % list.length];
  if (order === 'shuffle') {
    const round = Math.floor(n / list.length);
    const idx = list.map((_, i) => i);
    const r = rng((seed || 1) + round * 104729);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    return list[idx[n % list.length]];
  }
  return list[Math.floor(Math.random() * list.length)];
}

module.exports = { contextOptions, attach, humanScroll, maybeMouse, pickUserAgent, pickKeyword, optionsFrom, scrollOptions, isAdUrl, validTimezone, AD_HOSTS };
