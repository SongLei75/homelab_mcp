import { describe, expect, it, vi } from 'vitest';
import { BrowserSessions, type BrowserConnection, type BrowserDriver } from '../src/mcp/browser/client.js';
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

  it('uses one Firefox transport for separate named sessions and never navigates the manual tab', async () => {
    const tabs = [{ id: 42, index: 0, windowId: 1, title: 'Human A', url: 'https://manual.test/a', active: true }];
    const send = vi.fn(async (command: string, params: Record<string, unknown> = {}): Promise<unknown> => {
      if (command === 'list_tabs') return { tabs: tabs.map(tab => ({ ...tab })) };
      if (command === 'new_tab') {
        tabs.forEach(tab => { tab.active = false; });
        const tab = { id: tabs.length + 42, index: tabs.length, windowId: 1, title: 'New Tab', url: 'about:blank', active: true };
        tabs.push(tab);
        return { ...tab };
      }
      if (command === 'select_tab') {
        tabs.forEach(tab => { tab.active = tab.id === params.tab; });
        return { ...tabs.find(tab => tab.id === params.tab) };
      }
      if (command === 'navigate') {
        const tab = tabs.find(item => item.id === params.tab)!;
        tab.url = String(params.url);
        return { ...tab };
      }
      if (command === 'snapshot') return { snapshot: `# session-tab-${params.tab}\n- button "Go" [ref=e17]` };
      if (command === 'close_tab') {
        const index = tabs.findIndex(tab => tab.id === params.tab);
        if (index >= 0) tabs.splice(index, 1);
      }
      return { ok: true };
    });
    const mock = { send, close: async () => {} } as unknown as BrowserConnection;
    const driver = new FirefoxDriver();
    expect(driver.sharedConnection).toBe(true);
    const first = await driver.call(mock, 'browser_navigate', { url: 'https://task.test/alpha' }, 'alpha');
    expect(first.isError).not.toBe(true);
    expect(send).toHaveBeenLastCalledWith('navigate', { tab: 43, url: 'https://task.test/alpha' });
    expect(tabs.find(tab => tab.id === 42)?.active).toBe(true);
    expect(tabs.find(tab => tab.id === 42)?.url).toBe('https://manual.test/a');
    const snap = await driver.call(mock, 'browser_snapshot', {}, 'alpha');
    expect(JSON.stringify(snap.content)).toContain('session-tab-43');
    await driver.call(mock, 'browser_click', { target: 'e17' }, 'alpha');
    expect(send).toHaveBeenLastCalledWith('click', { tab: 43, ref: 'e17', double: false });
    const other = await driver.call(mock, 'browser_navigate', { url: 'https://task.test/beta' }, 'beta');
    expect(other.isError).not.toBe(true);
    expect(send).toHaveBeenLastCalledWith('navigate', { tab: 44, url: 'https://task.test/beta' });
    const alpha = await driver.call(mock, 'browser_tabs', { action: 'list' }, 'alpha');
    const beta = await driver.call(mock, 'browser_tabs', { action: 'list' }, 'beta');
    expect(JSON.stringify(alpha.content)).toContain('tabId=43');
    expect(JSON.stringify(alpha.content)).not.toContain('tabId=44');
    expect(JSON.stringify(beta.content)).toContain('tabId=44');
    await driver.call(mock, 'browser_navigate', { url: 'https://task.test/alpha2' }, 'alpha');
    expect(tabs).toHaveLength(3);
    expect(send).toHaveBeenLastCalledWith('navigate', { tab: 43, url: 'https://task.test/alpha2' });
    const shot = await driver.call(mock, 'browser_take_screenshot', {}, 'alpha');
    expect(shot.isError).toBe(true);
    expect(tabs.find(tab => tab.id === 42)?.active).toBe(true);
    const sharedClose = await driver.call(mock, 'browser_close', {}, 'alpha');
    expect(sharedClose.isError).toBe(true);
  });

  it('keys process sessions by task, but reuses shared Firefox connections', async () => {
    const connected: string[] = [];
    const calls: string[] = [];
    const close = vi.fn(async () => {});
    const make = (sharedConnection: boolean): BrowserDriver => ({
      id: sharedConnection ? 'fox' : 'chrome', sharedConnection,
      async connect(name: string) { connected.push(`${sharedConnection ? 'fox' : 'chrome'}:${name}`); return { close }; },
      async call(_client, _tool, _args, name) { calls.push(name); return { content: [{ type: 'text', text: name }] }; }
    });
    const controller = new BrowserController([make(false), make(true)]);
    try {
      expect(controller.tools.find(tool => tool.name === 'browser_tabs')?.definition.inputSchema).toBeDefined();
      for (const id of ['chrome', 'fox']) {
        await controller.callTool('browser_tabs', { action: 'list' }, id, 'A');
        await controller.callTool('browser_tabs', { action: 'list' }, id, 'B');
        await controller.callTool('browser_tabs', { action: 'list' }, id, 'A');
      }
      expect(connected).toEqual(['chrome:A', 'chrome:B', 'fox:A']);
      expect(calls).toEqual(['A', 'B', 'A', 'A', 'B', 'A']);
      expect((await controller.callTool('browser_tabs', { action: 'list' }, 'fox', '  ')).isError).toBe(true);
    } finally { await controller.close(); }
    expect(close).toHaveBeenCalledTimes(3);
  });

  it('closes a task connection only after 10 minutes idle and can reconnect', async () => {
    vi.useFakeTimers();
    const connections: string[] = [];
    const closed = vi.fn(async () => {});
    const driver: BrowserDriver = {
      id: 'chrome',
      async connect(name) { connections.push(name); return { close: closed }; },
      async call() { return { content: [{ type: 'text', text: 'OK' }] }; }
    };
    const sessions = new BrowserSessions();
    try {
      await sessions.call(driver, 'browser_tabs', { action: 'list' }, 'Stable Task');
      expect(connections).toEqual(['Stable Task']);
      await vi.advanceTimersByTimeAsync(599999);
      expect(closed).not.toHaveBeenCalled();
      await sessions.call(driver, 'browser_tabs', { action: 'list' }, 'Stable Task');
      await vi.advanceTimersByTimeAsync(600000);
      expect(closed).toHaveBeenCalledTimes(1);
      await sessions.call(driver, 'browser_tabs', { action: 'list' }, 'Stable Task');
      expect(connections).toEqual(['Stable Task', 'Stable Task']);
    } finally {
      await sessions.close();
      vi.useRealTimers();
    }
    expect(closed).toHaveBeenCalledTimes(2);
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
