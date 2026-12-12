import { describe, expect, it } from 'vitest';
import { isMainBrowserProcess } from '../src/mcp/browser/desktop-launch.js';

describe('Desktop browser main process detection', () => {
  it('recognizes Chrome even when it rewrites /proc cmdline on restart', () => {
    expect(isMainBrowserProcess('chrome', 'chrome', '/opt/google/chrome/chrome --ozone-platform=wayland --restart')).toBe(true);
    expect(isMainBrowserProcess('chrome', 'chrome', '/opt/google/chrome/chrome --type=renderer')).toBe(false);
    expect(isMainBrowserProcess('chrome', 'chrome_crashpad', '/opt/google/chrome/chrome_crashpad_handler')).toBe(false);
    expect(isMainBrowserProcess('chrome', 'firefox', '/snap/firefox/9322/usr/lib/firefox/firefox')).toBe(false);
  });
  it('recognizes the ordinary Snap Firefox but not its child processes', () => {
    expect(isMainBrowserProcess('firefox', 'firefox', '/snap/firefox/9322/usr/lib/firefox/firefox')).toBe(true);
    expect(isMainBrowserProcess('firefox', 'firefox', '/snap/firefox/9322/usr/lib/firefox/firefox -contentproc -ipcHandle 0')).toBe(false);
    expect(isMainBrowserProcess('firefox', 'forkserver', '/snap/firefox/9322/usr/lib/firefox/firefox -contentproc')).toBe(false);
  });
});
