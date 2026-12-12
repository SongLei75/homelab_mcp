import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/server';

export interface BrowserConnection {
  close(): Promise<void>;
}

export interface BrowserDriver {
  readonly id: string;
  readonly supportedTools?: ReadonlySet<string>;
  /** A shared transport can multiplex task sessions without opening another listener. */
  readonly sharedConnection?: boolean;
  connect(sessionName: string): Promise<BrowserConnection>;
  call(connection: BrowserConnection, tool: string, args: Record<string, unknown>, sessionName: string): Promise<CallToolResult>;
}

export function resultError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

export function resultText(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }] };
}

export function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${name} must be a non-empty string`);
  return value;
}

export function connectServer(name: string, command: string, args: string[], extraEnv: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: `homelab-${name}-adapter`, version: '0.1.0' });
  const transport = new StdioClientTransport({
    command, args, env: { ...getDefaultEnvironment(), ...extraEnv }
  });
  return client.connect(transport).then(
    () => client,
    async error => {
      await client.close().catch(() => {});
      throw error;
    }
  );
}

type Session = {
  pending: Promise<BrowserConnection>;
  active: number;
  idle?: ReturnType<typeof setTimeout>;
};

/** Shared connection lifecycle, regardless of browser implementation. */
export class BrowserSessions {
  private readonly sessions = new Map<string, Session>();
  private closed = false;
  private readonly idleMs = 10 * 60 * 1000;

  async call(driver: BrowserDriver, tool: string, args: Record<string, unknown>, sessionName: string): Promise<CallToolResult> {
    const key = driver.sharedConnection ? driver.id : `${driver.id}\0${sessionName}`;
    if (this.closed) return resultError('Browser controller has been closed');
    let state = this.sessions.get(key);
    if (!state) {
      state = { pending: Promise.resolve().then(() => driver.connect(sessionName)), active: 0 };
      this.sessions.set(key, state);
      const created = state;
      void state.pending.catch(() => {
        if (this.sessions.get(key) === created) this.sessions.delete(key);
      });
    }
    if (state.idle) clearTimeout(state.idle);
    state.idle = undefined;
    state.active++;
    try {
      const client = await state.pending;
      return await driver.call(client, tool, args, sessionName);
    } catch (error) {
      if (this.sessions.get(key) === state) this.sessions.delete(key);
      return resultError(`Browser '${driver.id}' failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      state.active--;
      if (state.active === 0) {
        if (this.sessions.get(key) === state) {
          const current = state;
          state.idle = setTimeout(() => {
            if (this.sessions.get(key) !== current || current.active !== 0) return;
            this.sessions.delete(key);
            void current.pending.then(c => c.close()).catch(() => {});
          }, this.idleMs);
          state.idle.unref();
        } else {
          void state.pending.then(c => c.close()).catch(() => {});
        }
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const states = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(states.map(async state => {
      if (state.idle) clearTimeout(state.idle);
      const client = await state.pending.catch(() => undefined);
      if (client) await client.close().catch(() => {});
    }));
  }
}
