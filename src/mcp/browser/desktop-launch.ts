import { spawn } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

type DesktopBrowser = 'chrome' | 'firefox';

const desktopIds: Record<DesktopBrowser, string> = {
  chrome: 'google-chrome.desktop',
  firefox: 'firefox_firefox.desktop'
};

const starting = new Map<DesktopBrowser, Promise<void>>();

/** Chrome can rewrite all arguments into one string after restarting itself. */
export function isMainBrowserProcess(browser: DesktopBrowser, name: string, cmdline: string): boolean {
  if (browser === 'chrome' ? name !== 'chrome' : name !== 'firefox') return false;
  if (!cmdline || /(?:^|\s)(?:--type=\S*|-contentproc)(?:\s|$)/.test(cmdline)) return false;
  if (browser === 'chrome') return /^\/opt\/google\/chrome\/chrome(?:\s|$)/.test(cmdline);
  return /(?:^|\/)firefox(?:\s|$)/.test(cmdline);
}

/** Detect only a main browser process owned by this user, not helper processes. */
export async function desktopBrowserPid(browser: DesktopBrowser): Promise<number | undefined> {
  const uid = process.getuid?.();
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    const base = `/proc/${pid}`;
    try {
      const name = (await readFile(`${base}/comm`, 'utf8')).trim();
      if (browser === 'chrome' ? name !== 'chrome' : name !== 'firefox') continue;
      if (uid !== undefined && (await stat(base)).uid !== uid) continue;
      const cmdline = (await readFile(`${base}/cmdline`)).toString('utf8').replaceAll('\0', ' ').trim();
      if (isMainBrowserProcess(browser, name, cmdline)) return Number(pid);
    } catch { /* A process may exit while /proc is being inspected. */ }
  }
  return undefined;
}

export async function isDesktopBrowserRunning(browser: DesktopBrowser): Promise<boolean> {
  return (await desktopBrowserPid(browser)) !== undefined;
}

function desktopEnvironment(): NodeJS.ProcessEnv {
  // Browser processes must not inherit MCP OAuth/extension tokens or server secrets.
  const keys = [
    'HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'LANG', 'LC_ALL',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP',
    'XDG_SESSION_DESKTOP', 'DESKTOP_SESSION', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
    'XDG_CONFIG_DIRS', 'XDG_DATA_DIRS',
    'GDK_BACKEND', 'MOZ_ENABLE_WAYLAND'
  ];
  return Object.fromEntries(keys.filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]));
}

/** Open the user's existing desktop launcher only if the actual browser is absent. */
export async function ensureDesktopBrowserRunning(browser: DesktopBrowser): Promise<void> {
  if (await isDesktopBrowserRunning(browser)) return;
  const pending = starting.get(browser);
  if (pending) return pending;
  const job = (async () => {
    if (await isDesktopBrowserRunning(browser)) return;
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw new Error(`Cannot start ${browser}: the MCP service has no graphical desktop session`);
    }
    const child = spawn('gtk-launch', [desktopIds[browser]], {
      env: desktopEnvironment(), detached: true, stdio: 'ignore'
    });
    let failedExit: number | null = null;
    child.once('exit', code => { if (code !== 0) failedExit = code; });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await isDesktopBrowserRunning(browser)) return;
      if (failedExit !== null) throw new Error(`${desktopIds[browser]} launcher exited with status ${failedExit}`);
      await sleep(200);
    }
    throw new Error(`Cannot start ${browser} via ${desktopIds[browser]}; check the graphical desktop launcher`);
  })();
  starting.set(browser, job);
  try { await job; }
  finally { if (starting.get(browser) === job) starting.delete(browser); }
}
