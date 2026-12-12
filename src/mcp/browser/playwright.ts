import type { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connectServer, type BrowserConnection, type BrowserDriver } from './client.js';

const CLI = fileURLToPath(new URL('../../../node_modules/.bin/playwright-mcp', import.meta.url));

/** Playwright is only a driver. The controller owns public browser_* tools. */
export class PlaywrightDriver implements BrowserDriver {
  constructor(readonly id: string) {}

  connect(sessionName = 'default'): Promise<Client> {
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
    return client.callTool({ name: tool, arguments: args }) as Promise<CallToolResult>;
  }
}
