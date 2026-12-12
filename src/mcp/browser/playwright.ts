import type { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { connectServer, type BrowserConnection, type BrowserDriver } from './client.js';

const CLI = fileURLToPath(new URL('../../../node_modules/.bin/playwright-mcp', import.meta.url));

/** Playwright is only a driver. The controller owns public browser_* tools. */
export class PlaywrightDriver implements BrowserDriver {
  constructor(readonly id: string) {}

  connect(): Promise<Client> {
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
      ? ['--extension']
      : ['--headless', '--isolated', `--browser=${this.id === 'chromium' ? 'chrome' : this.id}`];
    args.push('--output-dir', join(tmpdir(), 'homelab-playwright', String(process.pid), this.id));
    return connectServer(`playwright-${this.id}`, CLI, args, env);
  }

  call(connection: BrowserConnection, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
    const client = connection as Client;
    return client.callTool({ name: tool, arguments: args }) as Promise<CallToolResult>;
  }
}
