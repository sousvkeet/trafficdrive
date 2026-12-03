// desktop-integration.js — the parts of the Settings page that only a desktop app can do:
//   Auto-start on system boot      → the operating system's "open at login" entry
//   Minimize to tray on close      → closing the window hides it; the app keeps running from a tray icon
//   Desktop notifications          → native notifications about campaigns (the server decides which ones)
//
// The Electron pieces are passed in, so the logic can be tested without a desktop (see the tests).
'use strict';

function createDesktopIntegration({ app, Tray, Menu, nativeImage, Notification, iconPath, getWindow, log }) {
  const say = typeof log === 'function' ? log : () => {};
  let prefs = { autoStart: false, minimizeToTray: false };
  let tray = null;
  let quitting = false;

  // About to quit for real (menu, tray, OS shutdown): from here on closing the window must not be intercepted.
  app.on('before-quit', () => { quitting = true; });

  function showWindow() {
    const w = getWindow();
    if (!w) return;
    try { if (w.isMinimized && w.isMinimized()) w.restore(); w.show(); w.focus(); } catch (_) {}
  }

  function ensureTray() {
    if (tray) return tray;
    try {
      let image = nativeImage.createFromPath(iconPath);
      if (image && image.resize && !(image.isEmpty && image.isEmpty())) image = image.resize({ width: 16, height: 16 });
      tray = new Tray(image);
      tray.setToolTip('TrafficDrive');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Open TrafficDrive', click: showWindow },
        { type: 'separator' },
        { label: 'Quit', click: () => { quitting = true; app.quit(); } },
      ]));
      tray.on('click', showWindow);
    } catch (e) {
      say(`[Desktop] Could not create the tray icon: ${e.message}`);
      tray = null;
    }
    return tray;
  }

  // Called at startup ({ startup: true }) and whenever the Settings page saves — for ANY setting, so the OS entry is
  // only touched when auto-start itself changes: never deleted at startup, and never by an unrelated save. (It may be
  // an entry the user added themselves; only switching the setting off in Settings removes it.)
  let lastAutoStart = null;
  function applyPrefs(p, opts) {
    const next = !!(p && p.autoStart);
    const changed = next !== lastAutoStart;                       // true on the very first call
    const touchLogin = next ? (changed || !!(opts && opts.startup)) : (changed && lastAutoStart !== null);
    lastAutoStart = next;
    prefs = { ...prefs, autoStart: next, minimizeToTray: !!(p && p.minimizeToTray) };
    // Only an installed app registers itself: a development run would register the Electron binary instead.
    if (app.isPackaged !== false && touchLogin) {
      try { app.setLoginItemSettings({ openAtLogin: next }); }
      catch (e) { say(`[Desktop] Could not change start-with-computer: ${e.message}`); }
    }
    if (prefs.minimizeToTray) ensureTray();
    else if (tray) { try { tray.destroy(); } catch (_) {} tray = null; }
  }

  // The window's 'close' event. Returns true when the close was turned into "hide to tray".
  function onWindowClose(event) {
    if (quitting || !prefs.minimizeToTray) return false;
    if (!ensureTray()) return false;     // no tray available on this system: close normally, never hide with no way back
    event.preventDefault();
    const w = getWindow();
    try { w.hide(); } catch (_) {}
    return true;
  }

  function notify(title, body) {
    try {
      if (!Notification || (Notification.isSupported && !Notification.isSupported())) return;
      const n = new Notification({ title, body, icon: iconPath });
      if (n.on) n.on('click', showWindow);
      n.show();
    } catch (e) {
      say(`[Desktop] Could not show a notification: ${e.message}`);
    }
  }

  return { applyPrefs, onWindowClose, notify, showWindow, isQuitting: () => quitting, state: () => ({ prefs: { ...prefs }, hasTray: !!tray }) };
}

module.exports = { createDesktopIntegration };
