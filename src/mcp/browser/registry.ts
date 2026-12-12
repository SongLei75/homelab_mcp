import type { BrowserDriver } from './client.js';
import { FirefoxDriver } from './firefox.js';
import { PlaywrightDriver } from './playwright.js';

/** Add or remove a browser here. The controller and public MCP tools stay unchanged. */
export function createBrowserDrivers(options: { playwright: boolean; firefox: boolean }): BrowserDriver[] {
  return [
    ...(options.playwright ? [
      new PlaywrightDriver('chrome'),
      new PlaywrightDriver('chromium'),
      new PlaywrightDriver('msedge')
    ] : []),
    ...(options.firefox ? [new FirefoxDriver()] : []),
    ...(options.playwright ? [new PlaywrightDriver('webkit')] : [])
  ];
}
