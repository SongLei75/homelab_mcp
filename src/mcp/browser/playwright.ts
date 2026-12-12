import type { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connectServer, type BrowserConnection, type BrowserDriver } from './client.js';
import { ensureDesktopBrowserRunning } from './desktop-launch.js';

const CLI = fileURLToPath(new URL('../../../node_modules/.bin/playwright-mcp', import.meta.url));

/** Playwright is only a driver. The controller owns public browser_* tools. */
export class PlaywrightDriver implements BrowserDriver {
  private readonly initialEmptyTabs = new WeakSet<Client>();

  constructor(readonly id: string) {}

  async connect(sessionName = 'default'): Promise<Client> {
    if (this.id === 'chrome') await ensureDesktopBrowserRunning('chrome');
    const env: Record<string, string> = {};
    if (this.id === 'chrome') {
      const token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN?.trim();
      if (!token) throw new Error('PLAYWRIGHT_MCP_EXTENSION_TOKEN is missing; Chrome extension mode is unavailable.');
      env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token;
      if (process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME) {
        env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME = process.env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME;
      }
    }
    const args = this.id === 'chrome'
      ? ['--extension', '--background', '--session-name', `HomeLab · ${sessionName}`, '--resume-session']
      : ['--headless', '--isolated', `--browser=${this.id === 'chromium' ? 'chrome' : this.id}`];
    const taskHash = createHash('sha256').update(sessionName).digest('hex').slice(0, 12);
    args.push('--output-dir', join(tmpdir(), 'homelab-playwright', String(process.pid), this.id, taskHash));
    return connectServer(`playwright-${this.id}`, CLI, args, env).then(async client => {
      if (this.id === 'chrome') {
        // The extension can resume the group but choose its original blank tab.
        // Restore a working tab inside the group without raising the browser window.
        try {
          const result = await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
          const description = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
          const tabLines = description.split('\n').filter(line => /^- \d+:/.test(line));
          const blankCurrent = tabLines.some(line => line.includes('(current)') && line.includes('(about:blank)'));
          if (tabLines.length === 1 && tabLines[0].includes('(about:blank)')) this.initialEmptyTabs.add(client);
          if (blankCurrent) {
            const lastWorking = [...tabLines].reverse().find(line =>
              !line.includes('(about:blank)') && /\]\(https?:\/\//.test(line)
            );
            const index = lastWorking?.match(/^- (\d+):/)?.[1];
            if (index !== undefined) {
              await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index: Number(index) } });
            }
          }
        } catch { /* Keep connection usable if the resume tab cannot be inspected. */ }
      }
      return client;
    });
  }

  call(connection: BrowserConnection, tool: string, args: Record<string, unknown>, _sessionName: string): Promise<CallToolResult> {
    const client = connection as Client;
    if (this.id === 'chrome') {
      // The extension allocates one blank tab for a new session. A first
      // browser_tabs(new, url) should reuse it rather than leave an orphan.
      if (tool === 'browser_tabs' && args.action === 'new') {
        const reusable = this.initialEmptyTabs.has(client);
        this.initialEmptyTabs.delete(client);
        if (reusable && typeof args.url === 'string' && args.url.length > 0) {
          return client.callTool({ name: 'browser_navigate', arguments: { url: args.url } }) as Promise<CallToolResult>;
        }
      } else if (tool !== 'browser_tabs' || args.action !== 'list') {
        if (tool !== 'browser_snapshot' && tool !== 'browser_find') this.initialEmptyTabs.delete(client);
      }
    }
    return client.callTool({ name: tool, arguments: args }) as Promise<CallToolResult>;
  }
}
