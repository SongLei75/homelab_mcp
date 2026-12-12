import { describe, expect, it, vi } from 'vitest';
import type { BrowserConnection } from '../src/mcp/browser/client.js';
import { BrowserController } from '../src/mcp/browser/controller.js';
import { createBrowserDrivers } from '../src/mcp/browser/registry.js';
import { FirefoxDriver } from '../src/mcp/browser/firefox.js';
import { FirefoxExtensionTransport } from '../src/mcp/browser/firefox-transport.js';
import { WebSocket } from 'ws';

describe('Browser control surface', () => {
  it('preserves Chrome tools and reuses independent Chromium state without depending on Firefox', async () => {
    const controller = new BrowserController(createBrowserDrivers({ playwright: true, firefox: true }));
    const originalToken = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
    try {
      expect(controller.tools.length).toBe(25);
      expect(controller.tools.some(tool => tool.name === 'browser_navigate')).toBe(true);
      expect(controller.tools.filter(tool => tool.name.startsWith('firefox_')).length).toBe(0);
      const noFirefox = new BrowserController(createBrowserDrivers({ playwright: true, firefox: false }));
      expect(noFirefox.tools.length).toBe(controller.tools.length);
      expect(noFirefox.tools).toHaveLength(25);
      await noFirefox.close();

      delete process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
      const missingToken = await controller.callTool('browser_tabs', { action: 'list' }, 'chrome');
      expect(missingToken.isError).toBe(true);
      expect(JSON.stringify(missingToken.content)).toContain('PLAYWRIGHT_MCP_EXTENSION_TOKEN');

      const first = await controller.callTool('browser_navigate', {
        url: 'data:text/html,<title>browser-test</title><h1>persistent-page</h1>'
      }, 'chromium');
      expect(first.isError).not.toBe(true);
      const second = await controller.callTool('browser_snapshot', {}, 'chromium');
      expect(JSON.stringify(second.content)).toContain('persistent-page');
    } finally {
      if (originalToken === undefined) delete process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
      else process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = originalToken;
      await controller.close();
    }
  }, 20_000);

  it('translates Firefox actions into WebExtension commands, keeping browser_* public', async () => {
    const send = vi.fn(async (name: string) => name === 'list_tabs'
      ? { tabs: [{ id: 42, index: 0, windowId: 1, title: 'Example', url: 'https://example.com', active: true }] }
      : name === 'snapshot' ? { snapshot: '# Example\n- button "Go" [ref=e17]' } : { ok: true });
    const mock = { send, close: async () => {} } as unknown as BrowserConnection;
    const driver = new FirefoxDriver();
    const listed = await driver.call(mock, 'browser_tabs', { action: 'list' });
    expect(JSON.stringify(listed.content)).toContain('Example');
    expect(send).toHaveBeenLastCalledWith('list_tabs', {});

    await driver.call(mock, 'browser_navigate', { url: 'https://example.com' });
    expect(send).toHaveBeenLastCalledWith('navigate', { url: 'https://example.com' });

    const snap = await driver.call(mock, 'browser_snapshot', {});
    expect(JSON.stringify(snap.content)).toContain('ref=e17');

    await driver.call(mock, 'browser_click', { target: 'e17' });
    expect(send).toHaveBeenLastCalledWith('click', { ref: 'e17', double: false });

    await driver.call(mock, 'browser_tabs', { action: 'close', index: 0 });
    expect(send).toHaveBeenLastCalledWith('close_tab', { tab: 42 });

    const sharedClose = await driver.call(mock, 'browser_close', {});
    expect(sharedClose.isError).toBe(true);
  });

  it('rejects browser page origins but allows the signed Firefox extension origin', async () => {
    const oldId = process.env.FIREFOX_BRIDGE_EXTENSION_UUID;
    const oldPort = process.env.FIREFOX_BRIDGE_PORT;
    process.env.FIREFOX_BRIDGE_EXTENSION_UUID = '11111111-2222-3333-4444-555555555555';
    process.env.FIREFOX_BRIDGE_PORT = '19010';
    let bridge: FirefoxExtensionTransport | undefined;
    try {
      bridge = await FirefoxExtensionTransport.create();
      const website = new WebSocket('ws://127.0.0.1:19010', {
        origin: 'https://untrusted.example'
      });
      const websiteRejected = await new Promise<boolean>(resolve => {
        website.on('unexpected-response', () => { website.terminate(); resolve(true); });
        website.on('error', () => resolve(true));
        website.on('open', () => resolve(false));
      });
      expect(websiteRejected).toBe(true);
      const addon = new WebSocket('ws://127.0.0.1:19010', {
        origin: 'moz-extension://11111111-2222-3333-4444-555555555555'
      });
      await new Promise<void>((resolve, reject) => {
        addon.on('open', resolve); addon.on('error', reject);
      });
      addon.on('message', message => {
        const request = JSON.parse(message.toString());
        addon.send(JSON.stringify({ id: request.id, result: { tabs: [] } }));
      });
      expect(await bridge.send('list_tabs')).toEqual({ tabs: [] });
      addon.close();
    } finally {
      await bridge?.close();
      if (oldId === undefined) delete process.env.FIREFOX_BRIDGE_EXTENSION_UUID;
      else process.env.FIREFOX_BRIDGE_EXTENSION_UUID = oldId;
      if (oldPort === undefined) delete process.env.FIREFOX_BRIDGE_PORT;
      else process.env.FIREFOX_BRIDGE_PORT = oldPort;
    }
  });
});
