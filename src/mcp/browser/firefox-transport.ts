import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { BrowserConnection } from './client.js';

type Pending = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

type Response = { id?: unknown; result?: unknown; error?: unknown };
const CONNECT_TIMEOUT_MS = 30_000;

/** Loopback transport to the signed Firefox WebExtension, no remote debugging. */
export class FirefoxExtensionTransport implements BrowserConnection {
  private socket?: WebSocket;
  private readonly pending = new Map<string, Pending>();
  private readonly server: WebSocketServer;
  private closed = false;
  private constructor(server: WebSocketServer) {
    this.server = server;
    server.on('connection', socket => {
      if (this.socket?.readyState === WebSocket.OPEN) {
        socket.close(1008, 'Only one Firefox session is supported');
        return;
      }
      this.socket = socket;
      socket.on('message', data => this.receive(data.toString()));
      socket.on('close', code => {
        if (this.socket === socket) {
          this.socket = undefined;
          this.failPending(new Error('Firefox extension disconnected'));
          if (!this.closed) console.warn(`Firefox extension disconnected (code ${code}); waiting for reconnection.`);
        }
      });
      socket.on('error', () => {});
    });
  }

  static async create(): Promise<FirefoxExtensionTransport> {
    const id = process.env.FIREFOX_BRIDGE_EXTENSION_UUID?.trim();
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
      throw new Error('FIREFOX_BRIDGE_EXTENSION_UUID is missing or invalid; Firefox extension handshake is not configured');
    }
    const port = Number(process.env.FIREFOX_BRIDGE_PORT || '9010');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('FIREFOX_BRIDGE_PORT is invalid');
    }
    const allowed = `moz-extension://${id.toLowerCase()}`;
    const server = new WebSocketServer({
      host: '127.0.0.1', port, maxPayload: 32 * 1024 * 1024,
      verifyClient({ origin, req }: { origin: string; req: IncomingMessage }) {
        const remote = req.socket.remoteAddress;
        return origin?.toLowerCase() === allowed &&
          (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1');
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        if (server.address()) return resolve();
        server.once('listening', resolve);
        server.once('error', reject);
      });
      return new FirefoxExtensionTransport(server);
    } catch (error) {
      server.close();
      throw error;
    }
  }

  private receive(payload: string): void {
    let data: Response;
    try { data = JSON.parse(payload) as Response; } catch { return; }
    if (typeof data.id !== 'string') return;
    const task = this.pending.get(data.id);
    if (!task) return;
    this.pending.delete(data.id);
    clearTimeout(task.timer);
    if (data.error) task.reject(new Error(String(data.error)));
    else task.resolve(data.result);
  }

  private failPending(error: Error): void {
    for (const [id, task] of this.pending) {
      clearTimeout(task.timer);
      this.pending.delete(id);
      task.reject(error);
    }
  }

  async send(command: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closed) throw new Error('Firefox extension bridge is closed');
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    while (this.socket?.readyState !== WebSocket.OPEN) {
      if (this.closed) throw new Error('Firefox extension bridge is closed');
      if (Date.now() > deadline) {
        console.warn(`Firefox extension did not connect within ${CONNECT_TIMEOUT_MS / 1000}s.`);
        throw new Error('Firefox extension did not connect. Verify the Browser MCP Bridge add-on is enabled in your normal Firefox profile.');
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const socket = this.socket;
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Firefox extension command timed out: ${command}`));
      }, 50000);
      this.pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, command, params }), error => {
        if (error) {
          const pending = this.pending.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(id);
            reject(error);
          }
        }
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failPending(new Error('Firefox extension bridge is closing'));
    if (this.socket) {
      this.socket.close(1000, 'Idle connection closed');
      this.socket.terminate();
      this.socket = undefined;
    }
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}
