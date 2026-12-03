const { launchBrowser: _launchBrowser } = require('./browser-launcher.js');
const PopupHandler = require('./PopupHandler.js');
const EventEmitter = require('events');
const stopManager = require('./StopManager.js');
const { installCaptchaGuard } = require('./CaptchaGuard.js');
const { installPrivacyGuard } = require('./PrivacyGuard.js');
const SessionPrefs = require('./SessionPrefs.js');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

const MOBILE_USER_AGENTS = [
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 13; SM-A546B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
];

const TABLET_USER_AGENTS = [
  'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 13; SM-X816B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; SM-T870) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
];

function getUserAgent(userAgents, autoRotate, device) {
  if (userAgents && userAgents.length > 0) {
    return autoRotate ? pickRandom(userAgents) : userAgents[0];
  }
  if (device === 'mobile') return pickRandom(MOBILE_USER_AGENTS);
  if (device === 'tablet') return pickRandom(TABLET_USER_AGENTS);
  return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
}

function getViewport(device, autoRotateResolutions, vpWidth, vpHeight) {
  if (device === 'mobile') {
    // Standardized mobile resolution: 390x844
    return { width: 390, height: 844, isMobile: true, hasTouch: true };
  }
  if (device === 'tablet') {
    return { width: 768, height: 1024, isMobile: true, hasTouch: true };
  }
  if (autoRotateResolutions) {
    const res = [
      [1280, 800], [1366, 768], [1440, 900], [1536, 864], [1920, 1080],
    ];
    const pick = pickRandom(res);
    return { width: pick[0], height: pick[1], isMobile: false, hasTouch: false };
  }
  return { width: vpWidth, height: vpHeight, isMobile: false, hasTouch: false };
}

async function humanScroll(page, scrollDirection, waitTimeMs) {
  // One implementation for every engine: honours the Scroll System page (distance, duration, mode)
  // and the mouse-movement setting. See SessionPrefs.js.
  return SessionPrefs.humanScroll(page, scrollDirection, waitTimeMs);
}

async function smoothNaturalScroll(page, scrollDirectionConfig, scrollDownWaitMs, scrollUpWaitMs) {
  const direction = scrollDirectionConfig || 'random';

  if (direction === 'down-only') {
    await humanScroll(page, 'down', scrollDownWaitMs);
  } else if (direction === 'up-down') {
    await humanScroll(page, 'down', scrollDownWaitMs);
    await sleep(randomBetween(800, 2000));
    await humanScroll(page, 'up', scrollUpWaitMs);
  } else {
    const scrollPattern = Math.random();
    if (scrollPattern < 0.7) {
      await humanScroll(page, 'down', scrollDownWaitMs);
      if (Math.random() < 0.4) {
        await sleep(randomBetween(800, 2000));
        await humanScroll(page, 'up', scrollUpWaitMs);
      }
    } else if (scrollPattern < 0.9) {
      await humanScroll(page, 'down', scrollDownWaitMs);
      await sleep(randomBetween(1000, 2500));
      await humanScroll(page, 'up', scrollUpWaitMs);
      await sleep(randomBetween(1000, 2000));
      await humanScroll(page, 'down', scrollDownWaitMs);
    } else {
      await humanScroll(page, 'down', scrollDownWaitMs);
    }
  }
}

function normalizeUrl(href) {
  try {
    const u = new URL(href);
    u.hash = '';
    let path = u.pathname.replace(/\/+$/, '');
    if (path === '') path = '/';
    return `${u.origin}${path}${u.search}`;
  } catch {
    return href;
  }
}

async function collectInternalLinks(page, origin) {
  return page.evaluate((o) => {
    const skip = /\.(pdf|zip|rar|7z|jpe?g|png|gif|svg|webp|mp4|mp3|avi|dmg|exe|apk|css|js)(\?|$)/i;
    const seen = new Set();
    const out = [];
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      const href = a.href;
      if (!href) continue;
      let u;
      try { u = new URL(href); } catch { continue; }
      if (u.origin !== o) continue;
      if (!/^https?:$/.test(u.protocol)) continue;
      if (skip.test(u.pathname)) continue;
      if (u.pathname === location.pathname && u.search === location.search) continue;
      if (seen.has(href)) continue;
      seen.add(href);
      out.push(href);
    }
    return out;
  }, origin).catch(() => []);
}

async function clickInternalLink(page, href, timeoutMs = 30000) {
  const marked = await page.evaluate((target) => {
    const anchors = Array.from(document.querySelectorAll('a[href]'));
    const anchor = anchors.find(a => a.href === target);
    if (!anchor) return false;
    document.querySelectorAll('[data-tp-social-nav]').forEach(el => el.removeAttribute('data-tp-social-nav'));
    anchor.setAttribute('data-tp-social-nav', '1');
    anchor.removeAttribute('target');
    anchor.scrollIntoView({ block: 'center', behavior: 'instant' });
    return true;
  }, href).catch(() => false);
  if (!marked) return false;

  const locator = page.locator('a[data-tp-social-nav="1"]').first();
  await sleep(randomBetween(300, 900));

  try {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: timeoutMs }),
      locator.click({ timeout: 10000 }),
    ]);
  } catch (_) {
    try {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: timeoutMs }),
        locator.click({ timeout: 8000, force: true }),
      ]);
    } catch (__) {
      return false;
    }
  }
  return normalizeUrl(page.url()) === normalizeUrl(href);
}

async function visitInternalPages(page, config, emitter, sessionNum, isStopped, captchaGuard) {
  const { internalPagesCount, internalScrollMode, internalPageWaitMs, scrollDownWaitMs, scrollUpWaitMs, targetUrl } = config;
  const popupOpts = { label: `[Session ${sessionNum}]`, log: emitter };
  const log = (msg) => emitter.emit('log', `[Session ${sessionNum}] ${msg}`);

  const wanted = parseInt(internalPagesCount, 10);
  if (!wanted || wanted <= 0) return;

  let origin;
  try {
    origin = new URL(page.url() || targetUrl).origin;
  } catch {
    log('Cannot resolve site origin — skipping internal pages');
    return;
  }

  const visited = new Set([normalizeUrl(page.url())]);
  const failed = new Set();
  let processed = 0;
  const maxAttempts = wanted * 5 + 5;

  log(`Internal pages: opening ${wanted} page(s) as configured`);

  const initialPool = (await collectInternalLinks(page, origin))
    .filter(href => !visited.has(normalizeUrl(href)));
  const queue = initialPool.sort(() => 0.5 - Math.random());

  for (let attempt = 0; attempt < maxAttempts && processed < wanted; attempt++) {
    if (isStopped && isStopped()) return;

    if (queue.length === 0) {
      const refill = (await collectInternalLinks(page, origin))
        .filter(href => !visited.has(normalizeUrl(href)) && !failed.has(normalizeUrl(href)));
      if (refill.length === 0) {
        log(`No further internal links available — processed ${processed}/${wanted}`);
        return;
      }
      refill.sort(() => 0.5 - Math.random()).forEach(href => queue.push(href));
    }

    const link = queue.shift();
    const key = normalizeUrl(link);

    let navigated = await clickInternalLink(page, link);
    if (!navigated) {
      try {
        // Like a real click, arrive from the page we were on (not as a referer-less load).
        const from = page.url();
        await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000, ...(/^https?:/i.test(from) ? { referer: from } : {}) });
        if (captchaGuard) await captchaGuard.waitForCaptchaResolution();
        navigated = normalizeUrl(page.url()) === key;
      } catch (err) {
        log(`Failed to open internal page ${link}: ${err.message}`);
      }
    }
    if (!navigated) {
      failed.add(key);
      continue;
    }

    if (isStopped && isStopped()) return;
    try { await page.waitForLoadState('domcontentloaded', { timeout: 15000 }); } catch (_) {}
    try { await page.waitForLoadState('networkidle', { timeout: 12000 }); } catch (_) {}

    visited.add(key);
    visited.add(normalizeUrl(page.url()));
    await sleep(1500);
    await PopupHandler.dismissAll(page, popupOpts);
    if (isStopped && isStopped()) return;

    await smoothNaturalScroll(page, internalScrollMode, scrollDownWaitMs, scrollUpWaitMs);
    if (isStopped && isStopped()) return;

    await sleep(internalPageWaitMs || 5000);
    processed++;
    log(`Internal page ${processed}/${wanted} processed: ${page.url()}`);
  }

  if (processed < wanted) {
    log(`Internal pages finished: processed ${processed}/${wanted} (site did not expose enough links)`);
  } else {
    log(`Internal pages finished: processed ${processed}/${wanted}`);
  }
}

// Identity of a site for "did we end up somewhere else?" checks: the host without a leading "www."
// (so example.com and www.example.com are the same site), plus a non-default port (so
// localhost:3000 and localhost:8080 are not).
function siteHost(u) {
  try {
    const p = new URL(u);
    return p.hostname.toLowerCase().replace(/^www\./, '') + (p.port ? ':' + p.port : '');
  } catch (_) { return ''; }
}

// Read document.referrer on the page we just reached — exactly what analytics scripts (GA4,
// Plausible, …) read — and say so in the log. An empty referrer means the visit will be
// counted as direct, which is the one thing this mode exists to avoid, so it is a warning.
async function reportReferrer(page, emitter, sessionNum) {
  try {
    const seen = await page.evaluate(() => document.referrer || '');
    if (seen) {
      emitter.emit('log', `[Session ${sessionNum}] Referrer seen by the target: ${seen}`);
      return true;
    }
    emitter.emit('log', `[Session ${sessionNum}] No referrer reached the target — this visit will be counted as direct`, 'WARN');
    return false;
  } catch (_) {
    return false;   // page closed or navigating: nothing to report
  }
}

/**
 * Navigate to targetUrl in a way that preserves the social platform page as
 * the HTTP Referer, so analytics tools (GA4, Plausible, etc.) record the
 * visit as social referral traffic rather than direct.
 *
 * Strategy: inject a hidden <a> element into the current page (which is still
 * on the social platform domain) and programmatically click it. The browser
 * then sends the social platform URL as the Referer header on the request to
 * targetUrl, and document.referrer on the target page will reflect it too.
 *
 * Returns true on success, false if we should fall back to page.goto().
 */
async function navigateWithReferrer(page, targetUrl, platformUrl, emitter, sessionNum, usingProxy = false) {
  try {
    const navTimeout = usingProxy ? 120000 : 60000;
    // Inject an invisible anchor and click it. Using rel="noreferrer" would
    // strip the referer, so we deliberately omit it. We also set the referrer
    // policy on the element to "unsafe-url" to maximise referer preservation
    // across same-site / cross-site boundaries.
    //
    // The click and the wait for its navigation are started TOGETHER. Started one after
    // the other, a fast target could commit before the wait was attached; the click would
    // then look like a failure and trigger a second, referer-less visit.
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: navTimeout }),
      page.evaluate((url) => {
        const a = document.createElement('a');
        a.href = url;
        a.style.position = 'fixed';
        a.style.opacity = '0';
        a.style.pointerEvents = 'none';
        a.referrerPolicy = 'unsafe-url';   // send full URL as Referer
        document.body.appendChild(a);
        a.click();
      }, targetUrl).catch((err) => {
        // A click that navigates can tear down the page's script context under evaluate();
        // that is the navigation we are waiting for, not a failure.
        if (!/context was destroyed|navigation/i.test(String((err && err.message) || ''))) throw err;
      }),
    ]);

    // We must NOT gate on 'networkidle': many real targets keep persistent connections
    // open (WebSockets, analytics long-polls, chat) and never settle to idle, so a
    // networkidle wait would time out, we would fall back to a referer-less page.goto,
    // and the visit would land as "direct" instead of referral — defeating the whole
    // point. 'domcontentloaded' (above) is the point at which the click's document has
    // committed, and that document's request is the one carrying the platform URL as
    // Referer. Proxies get a longer wait.
    // Best-effort full settle for pages that do reach idle; busy pages just skip past it.
    try { await page.waitForLoadState('networkidle', { timeout: usingProxy ? 15000 : 6000 }); } catch (_) {}

    // Did the click really take us to the site? Judge by where we are NOT, rather than by an
    // exact origin match: a target that redirects (example.com -> www.example.com, http ->
    // https, a short link -> its destination) has still been reached, with the referrer, by
    // this click. Calling that a failure made the caller load the page a second time with no
    // referrer — a double visit, the second one counted as direct.
    const landed = page.url();
    if (!landed || landed === 'about:blank' || landed.startsWith('chrome-error://')) {
      emitter.emit('log', `[Session ${sessionNum}] Referral click did not reach the site (landed on ${landed || 'nothing'})`);
      return false;
    }
    if (siteHost(landed) === siteHost(platformUrl) && siteHost(landed) !== siteHost(targetUrl)) {
      emitter.emit('log', `[Session ${sessionNum}] Referral click stayed on the platform: ${landed}`);
      return false;
    }
    if (siteHost(landed) !== siteHost(targetUrl)) {
      emitter.emit('log', `[Session ${sessionNum}] The target redirected to ${landed}`);
    }

    emitter.emit('log', `[Session ${sessionNum}] Referral navigation succeeded (referrer: ${platformUrl})`);
    return true;
  } catch (err) {
    emitter.emit('log', `[Session ${sessionNum}] Referral click navigation error: ${err.message}`);
    return false;
  }
}

async function waitForPageToSettle(page) {
  try { await page.waitForLoadState('domcontentloaded', { timeout: 20000 }); } catch (_) {}
  try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch (_) {}
}

/**
 * Patient page.goto wrapper — when a proxy is active, the target site can
 * take much longer to load due to proxy latency / tunnel priming. This
 * helper retries the navigation with progressively longer timeouts and, as a
 * last resort, waits up to 3 minutes for the page to land on a real URL
 * before giving up. Without a proxy it behaves like a normal page.goto with
 * a single retry.
 */
async function patientGoto(page, url, opts = {}) {
  // `referer`: the page this visit must appear to come from. It is sent as the Referer header on
  // EVERY attempt, so even a fallback navigation is still counted as coming from the platform.
  const { timeout = 60000, waitUntil = 'domcontentloaded', usingProxy = false, label = '', emitter = null, sessionNum = 0, isStopped = null, referer = null } = opts;
  const maxAttempts = usingProxy ? 6 : 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isStopped && isStopped()) throw new Error('__STOPPED__');
    const navTimeout = usingProxy
      ? (attempt <= 2 ? 90000 : (attempt <= 4 ? 120000 : 150000))
      : timeout;
    try {
      if (emitter && usingProxy) {
        emitter.emit('log', `[Session ${sessionNum}] Loading ${label} (attempt ${attempt}/${maxAttempts})...`);
      }
      await page.goto(url, { waitUntil, timeout: navTimeout, ...(referer ? { referer } : {}) });
      return true;
    } catch (err) {
      if (isStopped && isStopped()) throw new Error('__STOPPED__');
      const errMsg = (err.message || '');
      if (/timeout|timed out/i.test(errMsg) && attempt < maxAttempts) {
        if (emitter) emitter.emit('log', `[Session ${sessionNum}] ${label} slow, retrying...`, 'WARN');
        // Try force-navigate via window.location. Not when a referer must be kept: that
        // navigation would send the current page's own (policy-trimmed) referrer instead,
        // so the next attempt — page.goto with the referer — does the retrying.
        if (!referer) {
          try { await page.evaluate((u) => { window.location.href = u; }, url); } catch (_) {}
          try { await page.waitForNavigation({ waitUntil: 'commit', timeout: usingProxy ? 30000 : 15000 }).catch(() => {}); } catch (_) {}
        }
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      // Last attempt failed — check if page actually landed despite the timeout
      const landed = page.url();
      if (landed && landed !== 'about:blank' && !landed.startsWith('chrome-error://')) {
        if (emitter) emitter.emit('log', `[Session ${sessionNum}] ${label} loaded despite timeout: ${landed.substring(0, 70)}`);
        return true;
      }
      if (!usingProxy) throw err;
    }
  }

  // Final patient wait — up to 3 minutes for slow proxy
  if (usingProxy) {
    if (emitter) emitter.emit('log', `[Session ${sessionNum}] Proxy slow — waiting up to 3 minutes for ${label}...`, 'WARN');
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      if (isStopped && isStopped()) throw new Error('__STOPPED__');
      await new Promise((r) => setTimeout(r, 5000));
      const patientUrl = page.url();
      if (patientUrl && patientUrl !== 'about:blank' && !patientUrl.startsWith('chrome-error://')) {
        if (emitter) emitter.emit('log', `[Session ${sessionNum}] ${label} finally loaded: ${patientUrl.substring(0, 70)}`);
        try { await page.waitForLoadState('domcontentloaded', { timeout: 30000 }); } catch (_) {}
        return true;
      }
    }
  }
  throw new Error(`${label || 'Page'} failed to load after ${maxAttempts} attempts`);
}

async function runSocialSession(config, emitter, sessionNum, browserTracker, isStoppedRef, campaignId) {
  const {
    targetUrl, sessions, threads, headless, socialPlatforms,
    socialStayTime, socialRedirectDelay, socialLaunchBehavior,
    userAgents, uaAutoRotate, device, customBrowserPath, browserEngine,
    viewportWidth, viewportHeight, autoRotateResolutions,
    scrollingInternalPagesEnabled, scrollDirection, scrollDownWaitMs,
    scrollUpWaitMs, internalPagesCount, internalScrollMode, internalPageWaitMs, proxies: proxiesData,
    visitTimeMs
  } = config;

  // Dwell time on the TARGET site: the dashboard's "Visit Time" setting (ms),
  // like Direct/Organic. socialStayTime (seconds) is the dwell on the social
  // platform page itself.
  const targetDwellMs = visitTimeMs > 0 ? visitTimeMs : (socialStayTime || 20) * 1000;

  // Debug logging
  console.log('═══════════════════════════════════════════════════════════');
  console.log(`[Social Traffic] Session ${sessionNum} Config:`);
  console.log('Headless:', headless, '(type:', typeof headless, ')');
  console.log('Target URL:', targetUrl);
  console.log('Threads:', threads);
  console.log('Social Platforms:', socialPlatforms ? socialPlatforms.length : 0);
  console.log('═══════════════════════════════════════════════════════════');

  // Unified stop check: StopManager (primary) or legacy isStoppedRef fallback
  const isStopped = () => stopManager.isStopped(campaignId) || (isStoppedRef && isStoppedRef());

  // Cancellable + pause-aware waits for this session (shadows the module-level
  // sleep): Stop wakes them instantly, Pause holds them until Resume.
  const sleep = (ms) => stopManager.sleep(campaignId, ms);

  // Check stop immediately
  if (isStopped()) {
    return false;
  }

  const launchArgs = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--disable-infobars',
    `--window-size=${viewportWidth},${viewportHeight}`,
  ];

  const vp = getViewport(device, autoRotateResolutions, viewportWidth, viewportHeight);
  const ua = SessionPrefs.pickUserAgent(config, sessionNum, () => getUserAgent(userAgents, uaAutoRotate, device));
  // Settings → "Rotate traffic sources": take the platforms in turn (an even spread) instead of at random.
  const platform = config.rotateSources ? socialPlatforms[(sessionNum - 1) % socialPlatforms.length] : pickRandom(socialPlatforms);
  const launchBehavior = socialLaunchBehavior || 'platform_then_target';

  // Build context-level proxy options (NOT passed to chromium.launch).
  // Passing proxy at launch level can cause Playwright to open a proxy-auth
  // dialog that immediately closes the browser window.  Attaching the proxy
  // to newContext() instead is the stable, recommended approach.
  let contextProxyOpts = null;
  let assignedProxy = null;
  if (proxiesData && proxiesData.useProxies) {
    // Use working proxies if available, else all proxies
    const proxyPool = proxiesData.workingProxies.length > 0 
      ? proxiesData.workingProxies 
      : proxiesData.proxies;
    
    if (proxyPool.length > 0) {
      // Assign a proxy per session (round-robin through pool)
      assignedProxy = proxyPool[(sessionNum - 1) % proxyPool.length]; // sessionNum is 1-based

      const ProxyHandler = require('./Proxyhandler.js');
      const ph = new ProxyHandler();

      // Inject a unique -session-<id> into the username for ProxyOmega / residential
      // proxies so each thread gets its own rotating IP. Plain IP proxies are unaffected.
      const sessionProxy = ph.buildSessionProxy(assignedProxy, `t${sessionNum}`);
      const opts = ph.buildPlaywrightProxyOpts(sessionProxy);
      // opts = { proxy: { server, [username], [password] } }
      contextProxyOpts = opts.proxy || null;

      const proxyLabel = sessionProxy.username
        ? `${sessionProxy.host}:${sessionProxy.port} (user: ${sessionProxy.username})`
        : `${sessionProxy.host}:${sessionProxy.port}`;
      emitter.emit('log', `[Session ${sessionNum}] Using proxy: ${proxyLabel}`);
    }
  }

  // Check stop before launching browser
  if (isStopped()) {
    return false;
  }

  // Debug: Log before launch
  console.log('═══════════════════════════════════════════════════════════');
  console.log(`[Social Traffic] Session ${sessionNum} - About to launch browser`);
  console.log('Launch Args:', launchArgs);
  console.log('Headless value being passed:', headless, '(expected: false)');
  console.log('Viewport:', vp);
  console.log('User Agent: ' + (ua ? ua.substring(0, 50) + '...' : 'undefined'));
  console.log('═══════════════════════════════════════════════════════════');

  // Launch Playwright's Chromium browser
  // Do NOT pass proxy here — launch-level proxy causes Playwright to open
  // an auth dialog that makes the browser blink and close immediately.
  let browser;
  try {
    browser = await _launchBrowser({
      headless: headless,
      customBrowserPath: customBrowserPath || undefined,
      args: launchArgs,
      // proxy intentionally omitted — attached at newContext() level below
      onLog: (msg) => emitter.emit('log', msg),
      sessionId: `Session ${sessionNum}`,
    });
    emitter.emit('log', `[Session ${sessionNum}] Browser launched successfully`);
  } catch (launchErr) {
    emitter.emit('log', `[Session ${sessionNum}] Failed to launch browser: ${launchErr.message}`);
    console.error('[Social Traffic] Browser launch error:', launchErr);
    return false;
  }

  // Register with StopManager so Stop can force-close it immediately
  if (campaignId) stopManager.registerBrowser(campaignId, browser);
  if (browserTracker) {
    browserTracker(browser);
  }

  let success = false;
  try {
    // Check stop after browser launch
    if (isStopped()) {
      return false;
    }

    // Build newContext options — proxy is attached here (NOT at launch level).
    // This avoids the "browser blinks and closes" issue caused by Playwright's
    // proxy-auth dialog appearing before any page loads.
    // No extra headers here. "Referrer-Policy" is a RESPONSE header: sending it on requests
    // does nothing, and no real browser does — it only marks the traffic as automated. What
    // the target sees as Referer is decided by the anchor's referrerPolicy
    // (navigateWithReferrer) or by page.goto's `referer` option (the fallbacks).
    const contextOptions = {
      viewport: { width: vp.width, height: vp.height },
      userAgent: ua,
      ...SessionPrefs.contextOptions(config),   // JavaScript on/off, timezone (Settings)
    };
    if (contextProxyOpts) {
      contextOptions.proxy = contextProxyOpts;
    }

    const context = await browser.newContext(contextOptions);
    
    const page = await context.newPage();

    // CAPTCHA guard — social platforms occasionally surface reCAPTCHA
    // challenges during login/search flows. The guard pauses this session
    // until the bundled extension (or the user) resolves them.
    const captchaGuard = installCaptchaGuard(page, {
      sessionId: `Session ${sessionNum}`,
      onLog: (msg, type) => emitter.emit('log', msg, type),
    });

    // Workaround for Playwright Chromium proxy-auth redirect hang.
    if (contextProxyOpts && contextProxyOpts.server) {
      try { await page.route('**/*', route => route.continue()); } catch (_) {}
    }
    
    // Apply privacy/anti-detection features (from the Privacy page toggles).
    const privacyFeatures = config.privacyFeatures || [];
    const privacyLevel = config.privacyLevel || 'standard';
    await installPrivacyGuard(page, {
      privacyFeatures,
      privacyLevel,
      onLog: (msg) => emitter.emit('log', msg),
    });

    // Settings page: images, ads, cookies, scroll and mouse behaviour for this session.
    await SessionPrefs.attach(context, page, config, (m) => emitter.emit('log', `[Session ${sessionNum}] ${m}`));

    if (isStopped()) {
      return false;
    }

    // Prime the proxy tunnel with a lightweight warm-up request before the
    // real navigation. Authenticated proxies stall Chromium's FIRST navigation
    // on about:blank (the proxy-auth handshake blocks the very first request),
    // so we warm up with /favicon.ico which is tiny and fast.
    if (contextProxyOpts && contextProxyOpts.server) {
      emitter.emit('log', `[Session ${sessionNum}] Priming proxy tunnel with warm-up request...`);
      try {
        const warmupUrl = /https?:\/\//i.test(platform.url)
          ? (new URL(platform.url).origin + '/favicon.ico')
          : 'https://www.google.com/favicon.ico';
        await Promise.race([
          new Promise((_, rej) => setTimeout(() => rej(new Error('warmup-timeout')), 25000)),
          page.goto(warmupUrl, { waitUntil: 'commit', timeout: 20000 }).catch(() => {}),
        ]);
      } catch (_) {}
    }

    emitter.emit('log', `[Session ${sessionNum}] Launch behavior: ${launchBehavior}`);
    emitter.emit('log', `[Session ${sessionNum}] Navigating to social platform: ${platform.name} (${platform.url})`);
    // 'domcontentloaded', not 'networkidle': social platforms stream and poll forever and never
    // go idle, so waiting for idle burned the full timeout (twice, or six times with a proxy)
    // before every session could continue. waitForPageToSettle below gives the page a
    // best-effort moment to quiet down without making the session hostage to it.
    await patientGoto(page, platform.url, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
      usingProxy: !!(contextProxyOpts && contextProxyOpts.server),
      label: platform.name,
      emitter,
      sessionNum,
      isStopped,
    });
    if (isStopped()) return false;
    // Pause if the social platform presented a CAPTCHA on landing
    if (captchaGuard) await captchaGuard.waitForCaptchaResolution();
    if (isStopped()) return false;
    // Dismiss cookie/consent popups on the social platform before interacting
    await PopupHandler.dismissAll(page, { label: `[Session ${sessionNum}]`, log: emitter });
    await waitForPageToSettle(page);
    await stopManager.sleep(campaignId, 1500);
    if (isStopped()) return false;

    const doPlatformInteraction = launchBehavior !== 'link_then_target';
    if (doPlatformInteraction) {
      emitter.emit('log', `[Session ${sessionNum}] Performing social behavior on ${platform.name}...`);
      if (scrollingInternalPagesEnabled) {
        await smoothNaturalScroll(page, scrollDirection, scrollDownWaitMs, scrollUpWaitMs);
        if (isStopped()) return false;
      }
      await stopManager.sleep(campaignId, socialStayTime * 1000);
      if (isStopped()) return false;
    } else {
      emitter.emit('log', `[Session ${sessionNum}] Launch behavior is link-first, skipping platform dwell step`);
    }

    const destinationLink = (platform.destinationUrl || '').trim();
    const shouldOpenDestination = (
      launchBehavior === 'platform_then_link_then_target' ||
      launchBehavior === 'link_then_target'
    );

    if (shouldOpenDestination && destinationLink) {
      const currentSocialUrl = page.url();
      emitter.emit('log', `[Session ${sessionNum}] Opening custom social link: ${destinationLink}`);
      const destinationNavigated = await navigateWithReferrer(page, destinationLink, currentSocialUrl, emitter, sessionNum, !!(contextProxyOpts && contextProxyOpts.server));
      if (!destinationNavigated) {
        emitter.emit('log', `[Session ${sessionNum}] Custom link click failed, using direct navigation fallback...`);
        await patientGoto(page, destinationLink, {
          waitUntil: 'domcontentloaded',
          referer: currentSocialUrl,
          timeout: 60000,
          usingProxy: !!(contextProxyOpts && contextProxyOpts.server),
          label: 'custom link',
          emitter,
          sessionNum,
          isStopped,
        });
        if (captchaGuard) await captchaGuard.waitForCaptchaResolution();
      }
      if (isStopped()) return false;
      await waitForPageToSettle(page);
      await PopupHandler.dismissAll(page, { label: `[Session ${sessionNum}]`, log: emitter });
      if (isStopped()) return false;
      if (scrollingInternalPagesEnabled) {
        await smoothNaturalScroll(page, scrollDirection, scrollDownWaitMs, scrollUpWaitMs);
      }
      if (isStopped()) return false;
      await stopManager.sleep(campaignId, Math.max(1000, socialRedirectDelay * 1000));
      if (isStopped()) return false;
    } else if (shouldOpenDestination) {
      emitter.emit('log', `[Session ${sessionNum}] Launch behavior requests custom link, but none is configured for ${platform.name}`);
    }

    emitter.emit('log', `[Session ${sessionNum}] Waiting ${socialRedirectDelay}s before redirecting to target...`);
    await stopManager.sleep(campaignId, socialRedirectDelay * 1000);
    if (isStopped()) return false;

    // Navigate via a real anchor click so the browser sends the social platform
    // URL as the HTTP Referer header. page.goto() bypasses referer entirely
    // (it behaves like typing in the address bar), which is why analytics
    // records these visits as "direct" instead of social referral traffic.
    const referralSource = page.url();
    emitter.emit('log', `[Session ${sessionNum}] Navigating to target via referral click from ${referralSource}...`);
    const navigated = await navigateWithReferrer(page, targetUrl, referralSource, emitter, sessionNum, !!(contextProxyOpts && contextProxyOpts.server));
    if (isStopped()) return false;

    if (!navigated) {
      // Fallback: Playwright's referer option sets the HTTP Referer request header directly,
      // which analytics (GA4, Plausible, server logs) read — so the visit is STILL counted as
      // coming from the platform. (This used to be a plain goto with no referer, so any
      // visit that needed the fallback landed as "direct".) patientGoto retries on its own.
      emitter.emit('log', `[Session ${sessionNum}] Click navigation failed, falling back to the referer header...`);
      const usingProxy = !!(contextProxyOpts && contextProxyOpts.server);
      try {
        await patientGoto(page, targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 60000,
          usingProxy,
          label: 'target website',
          emitter,
          sessionNum,
          isStopped,
          referer: referralSource,
        });
      } catch (gotoErr) {
        if (isStopped()) return false;   // patientGoto throws __STOPPED__ on Stop
        throw gotoErr;
      }
      if (captchaGuard) await captchaGuard.waitForCaptchaResolution();
    }

    if (isStopped()) return false;
    // Evidence: what the target page itself sees as its referrer (what analytics scripts read).
    const referrerSeen = await reportReferrer(page, emitter, sessionNum);
    if (config.referrerStats) config.referrerStats[referrerSeen ? 'confirmed' : 'missing']++;
    await SessionPrefs.maybeMouse(page);
    await stopManager.sleep(campaignId, 2000);
    if (isStopped()) return false;
    // Dismiss cookie/consent popups on the target site
    await PopupHandler.dismissAll(page, { label: `[Session ${sessionNum}]`, log: emitter });
    await sleep(500);
    if (isStopped()) return false;

    if (scrollingInternalPagesEnabled) {
      await smoothNaturalScroll(page, scrollDirection, scrollDownWaitMs, scrollUpWaitMs);
      if (isStopped()) return false;
      // Wait on the target page for the configured visit time (NOT
      // internalPageWaitMs, which is only for individual internal pages).
      await stopManager.sleep(campaignId, targetDwellMs + randomBetween(0, 5000));
      if (isStopped()) return false;
      await visitInternalPages(page, config, emitter, sessionNum, isStopped, captchaGuard);
      if (isStopped()) return false;
    } else {
      await stopManager.sleep(campaignId, targetDwellMs + randomBetween(0, 5000));
      if (isStopped()) return false;
    }

    emitter.emit('log', `[Session ${sessionNum}] Social traffic visit completed`);
    success = true;

    if (isStopped()) return false;
    await stopManager.sleep(campaignId, randomBetween(2000, 5000));
  } catch (err) {
    emitter.emit('log', `[Session ${sessionNum}] Failed: ${err.message}`);
    console.error(err);
    success = false;
  } finally {
    if (campaignId) stopManager.unregisterBrowser(campaignId, browser);
    try { await browser.close(); } catch (_) {}
    emitter.emit('log', `[Session ${sessionNum}] Closed browser`);
  }
  return success;
}

async function main(config, emitter = new EventEmitter()) {

  const { sessions, threads } = config;

  // Register campaign with StopManager — this id flows to every session/browser
  const campaignId = stopManager.startCampaign();

  let isStopped = false;
  let isPaused = false;
  let nextSessionIndex = 0;
  const referrerStats = { confirmed: 0, missing: 0 };
  let activeBrowsers = 0;
  let openBrowsers = [];

  const tasks = [];
  for (let i = 0; i < sessions; i++) {
    tasks.push({
      id: i + 1,
      status: 'pending'
    });
  }

  function emitStatsUpdate() {
    const total = tasks.length;
    const completed = tasks.filter(t => t.status === 'completed').length;
    // Enforce formula: Pending = Target - Completed
    const pending = total - completed;
    const stats = {
      total: total,
      completed: completed,
      running: tasks.filter(t => t.status === 'running').length,
      pending: pending,
      failed: tasks.filter(t => t.status === 'failed').length,
      stopped: tasks.filter(t => t.status === 'stopped').length,
      activeBrowsers: activeBrowsers,
      remaining: tasks.filter(t => t.status === 'pending' || t.status === 'running').length,
      progress: Math.round((completed / total) * 100)
    };
    emitter.emit('stats', stats);
  }

  const trackedRunSocialSession = async (config, emitter, sessionNum, isStoppedRef) => {
    let browser = null;
    try {
      const result = await runSocialSession(config, emitter, sessionNum, (b) => {
        browser = b;
        openBrowsers.push(b);
      }, isStoppedRef, campaignId);
      return result;
    } finally {
      if (browser) {
        const index = openBrowsers.indexOf(browser);
        if (index > -1) {
          openBrowsers.splice(index, 1);
        }
      }
    }
  };


  // Dashboard "Delay Time": random wait between sessions on each thread.
  // Cancellable by Stop, held by Pause.
  const waitBetweenSessions = async () => {
    const min = Math.max(0, config.sessionDelayMinMs || 0);
    const max = Math.max(min, config.sessionDelayMaxMs || 0);
    if (max <= 0 || isStopped || nextSessionIndex >= sessions) return;
    await stopManager.sleep(campaignId, randomBetween(min, max));
  };

  const processSession = async () => {
    while (nextSessionIndex < sessions && !isStopped) {
      while (isPaused && !isStopped) {
        await sleep(100);
      }
      if (isStopped) break;

      const sessionIndex = nextSessionIndex++;
      const sessionConfig = { ...config, referrerStats };   // shared counter: how many visits arrived with a referrer

      tasks[sessionIndex].status = 'running';
      activeBrowsers++;
      emitStatsUpdate();

      try {
        emitter.emit('log', `[Session ${sessionIndex + 1}] Starting...`);
        const result = await trackedRunSocialSession(sessionConfig, emitter, sessionIndex + 1, () => isStopped);
        if (isStopped) {
          // Don't overwrite the 'stopped' status the Stop handler set.
          tasks[sessionIndex].status = 'stopped';
        } else if (result) {
          tasks[sessionIndex].status = 'completed';
          emitter.emit('log', `[Session ${sessionIndex + 1}] Completed successfully`);
        } else {
          tasks[sessionIndex].status = 'failed';
          emitter.emit('log', `[Session ${sessionIndex + 1}] Failed to complete`);
        }
      } catch (err) {
        tasks[sessionIndex].status = isStopped ? 'stopped' : 'failed';
        if (!isStopped) emitter.emit('log', `[Session ${sessionIndex + 1}] Error: ${err.message}`);
      } finally {
        activeBrowsers--;
        emitStatsUpdate();
      }
      await waitBetweenSessions();
    }
  };

  const maintainActiveBrowsers = async () => {
    const workers = [];
    for (let i = 0; i < threads; i++) {
      workers.push(processSession());
    }
    await Promise.all(workers);
  };

  emitter.on('stop', async () => {
    isStopped = true;
    // Mark all non-completed tasks as stopped immediately
    tasks.forEach(task => {
      if (task.status === 'pending' || task.status === 'running') {
        task.status = 'stopped';
      }
    });
    emitter.emit('status', 'stopped');
    emitter.emit('log', 'Stop signal received. Force closing all browsers...');

    // StopManager: wake all cancellable sleeps + force-close registered
    // browsers. (Previously never called, so Stop didn't cancel any waits.)
    await stopManager.stopCampaign(campaignId);

    // Force close all browsers immediately
    const closePromises = openBrowsers.map(async (browser) => {
      try {
        await browser.close();
        emitter.emit('log', 'Browser force-closed.');
      } catch (err) {
        emitter.emit('log', `Error closing browser: ${err.message}`);
      }
    });
    await Promise.all(closePromises);
    openBrowsers = [];
    activeBrowsers = 0;
    emitStatsUpdate();
  });

  emitter.on('pause', () => {
    isPaused = true;
    stopManager.pauseCampaign(campaignId); // in-flight sessions hold at their next wait
    emitter.emit('status', 'paused');
    emitter.emit('log', 'Campaign paused.');
    emitStatsUpdate();
  });

  emitter.on('resume', () => {
    isPaused = false;
    stopManager.resumeCampaign(campaignId);
    emitter.emit('status', 'running');
    emitter.emit('log', 'Campaign resumed.');
    emitStatsUpdate();
  });

  emitter.emit('status', 'running');
  emitter.emit('log', `Starting social traffic with ${threads} active browsers...`);
  emitStatsUpdate();

  await maintainActiveBrowsers();

  emitter.emit('status', isStopped ? 'stopped' : 'completed');
  emitter.emit('log', isStopped ? 'Campaign stopped.' : 'All sessions complete!');

  // The answer to "did it work?": how many visits actually arrived with a social referrer.
  const reached = referrerStats.confirmed + referrerStats.missing;
  if (reached > 0) {
    emitter.emit('log',
      `Referrer check: ${referrerStats.confirmed} of ${reached} visit(s) reached the target with a social referrer` +
      (referrerStats.missing ? ` — ${referrerStats.missing} arrived without one and will be counted as direct` : ''),
      referrerStats.missing ? 'WARN' : undefined);
  }

  const finalStats = {
    completed: tasks.filter(t => t.status === 'completed').length,
    pending: tasks.filter(t => t.status === 'pending').length,
    failed: tasks.filter(t => t.status === 'failed').length,
    stopped: tasks.filter(t => t.status === 'stopped').length,
    totalProcessed: tasks.filter(t => t.status === 'completed' || t.status === 'failed').length,
    remaining: tasks.filter(t => t.status === 'pending' || t.status === 'running').length
  };
  emitter.emit('summary', finalStats);
  emitStatsUpdate();

  stopManager.endCampaign(campaignId);

  return emitter;
}

module.exports = {
  startSocialTraffic: (config) => {
    const emitter = new EventEmitter();
    setImmediate(() => {
      main(config, emitter).catch((err) => {
        try {
          emitter.emit('log', `Fatal error: ${err.message}`);
          emitter.emit('status', 'failed');
        } catch (_) {}
      });
    });
    return emitter;
  },
  sleep,
  randomBetween,
  pickRandom
};