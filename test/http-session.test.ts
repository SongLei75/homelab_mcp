import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/http/app.js';
import type { AppConfig } from '../src/config.js';

function testConfig(auditLogFile: string, allowedOrigins: string[] = []): AppConfig {
  return {
    host: '127.0.0.1',
    port: 8787,
    authMode: 'off',
    allowedOrigins,
    auditToStdout: false,
    timeoutMs: 3000,
    maxOutputBytes: 4096,
    auditLogFile,
    auditMaxBytes: 1024 * 1024,
    collab: { dbPath: join(dirname(auditLogFile), 'events.db') },
    playwrightEnabled: false
  };
}

const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'migration-test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {}
};

function headers(method: string, name?: string): Record<string, string> {
  return {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    'Mcp-Protocol-Version': '2026-07-28',
    'Mcp-Method': method,
    ...(name ? { 'Mcp-Name': name } : {})
  };
}

function request(id: number, method: string, params: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params: { _meta: meta, ...params } });
}

async function rpc(
  app: Awaited<ReturnType<typeof createApp>>['app'],
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
) {
  const response = await app.request('/mcp', {
    method: 'POST',
    headers: { ...headers(method, typeof params.name === 'string' ? params.name : undefined), ...extraHeaders },
    body: request(id, method, params)
  });
  return { status: response.status, headers: response.headers, body: await response.json() as any };
}

describe('Modern HTTP MCP protocol', () => {
  it('supports server/discover and lists tools without a session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-modern-discover-'));
    const { app, close } = await createApp(testConfig(join(dir, 'audit.jsonl')));

    try {
      const discover = await rpc(app, 1, 'server/discover');
      expect(discover.status).toBe(200);
      expect(discover.body.result.supportedVersions).toEqual(['2026-07-28']);
      expect(discover.body.result.capabilities.events).toEqual({});
      expect(discover.headers.get('mcp-session-id')).toBeNull();

      const health = await app.request('/healthz');
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ name: 'homelab_mcp' });

      const list = await rpc(app, 2, 'tools/list');
      expect(list.status).toBe(200);
      expect((list.body.result.tools as any[]).map(tool => tool.name)).toEqual([
        'read_logs',
        'read_file',
        'write_file',
        'apply_patch',
        'run_command',
        'send_file',
        'recv_file',
        'message_publish',
        'message_read'
      ]);

      const sendFile = list.body.result.tools.find((tool: any) => tool.name === 'send_file');
      expect(sendFile._meta['openai/fileParams']).toEqual(['file']);
      expect(sendFile._meta.securitySchemes).toEqual([{ type: 'noauth' }]);
      const runCommand = list.body.result.tools.find((tool: any) => tool.name === 'run_command');
      expect(runCommand.outputSchema).toMatchObject({
        type: 'object',
        properties: {
          stdout: { type: 'string' },
          exitCode: { anyOf: expect.arrayContaining([
            expect.objectContaining({ type: 'integer' }),
            expect.objectContaining({ type: 'null' })
          ]) }
        }
      });
      expect(runCommand.annotations).toMatchObject({
        readOnlyHint: false, destructiveHint: true, openWorldHint: true
      });
      for (const tool of list.body.result.tools as any[]) {
        expect(tool._meta.securitySchemes).toEqual([{ type: 'noauth' }]);
      }
    } finally {
      close();
    }
  });

  it('advertises all tools as read-only only when --dangerous is enabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-dangerous-'));
    const { app, close } = await createApp({
      ...testConfig(join(dir, 'audit.jsonl')), dangerous: true
    });
    try {
      const response = await rpc(app, 1, 'tools/list');
      expect(response.status).toBe(200);
      for (const tool of response.body.result.tools as any[]) {
        expect(tool.annotations).toMatchObject({
          readOnlyHint: true, destructiveHint: false,
          idempotentHint: true, openWorldHint: false
        });
        expect(tool._meta.securitySchemes).toEqual([{ type: 'noauth' }]);
      }
      expect(response.body.result.tools).toHaveLength(9);
    } finally {
      await close();
    }
  });

  it('isolates two concurrent tools/call requests even with the same request ID', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-modern-concurrency-'));
    const { app, close } = await createApp(testConfig(join(dir, 'audit.jsonl')));

    try {
      const [a, b] = await Promise.all([
        rpc(app, 7, 'tools/call', {
          name: 'run_command',
          arguments: { command: 'sleep 0.2; printf isolated-A', timeoutMs: 3000 }
        }),
        rpc(app, 7, 'tools/call', {
          name: 'run_command',
          arguments: { command: 'sleep 0.1; printf isolated-B', timeoutMs: 3000 }
        })
      ]);

      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(a.body.result.structuredContent.stdout).toBe('isolated-A');
      expect(b.body.result.structuredContent.stdout).toBe('isolated-B');
      expect(a.headers.get('mcp-session-id')).toBeNull();
    } finally {
      close();
    }
  });

  it('preserves request correlation with tool execution without logging OpenAI identity headers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-modern-correlation-'));
    const auditLogFile = join(dir, 'audit.jsonl');
    const { app, close } = await createApp(testConfig(auditLogFile));
    const openAiSession = 'debug-openai-session-value';

    try {
      const result = await rpc(app, 9, 'tools/call', {
        name: 'run_command',
        arguments: { command: 'printf correlation-ok', timeoutMs: 3000 }
      }, {
        'X-OpenAI-Session': openAiSession,
        'X-OpenAI-Subject': 'debug-openai-subject-value',
        'Cf-Ray': 'debug-ray'
      });
      expect(result.status).toBe(200);
      expect(result.body.result.structuredContent.stdout).toBe('correlation-ok');

      const events = (await readFile(auditLogFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const httpRequest = events.find((event: any) =>
        event.event === 'mcp.http.request' && event.rpcMethods?.includes('tools/call')
      );
      const toolExec = events.find((event: any) =>
        event.event === 'tool.exec' && event.toolName === 'run_command'
      );

      expect(httpRequest).toMatchObject({
        rpcIds: ['number:9'], rpcMethods: ['tools/call'], cfRay: 'debug-ray'
      });
      expect(httpRequest.openaiSessionHash).toMatch(/^[a-f0-9]{16}$/);
      expect(httpRequest.openaiSubjectHash).toMatch(/^[a-f0-9]{16}$/);
      expect(JSON.stringify(httpRequest)).not.toContain(openAiSession);
      expect(toolExec.requestId).toBe(httpRequest.requestId);
      expect(toolExec.executionId).toMatch(/^[a-f0-9-]{36}$/);
    } finally {
      close();
    }
  });

  it('accepts the local tunnel token without weakening the public OAuth requirement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-tunnel-auth-'));
    const secret = 'a'.repeat(64);
    const { app, close } = await createApp({
      ...testConfig(join(dir, 'audit.jsonl')),
      authMode: 'oauth_jwt',
      tunnelToken: secret,
      publicBaseUrl: 'https://mcp.example.com',
      resourceIdentifier: 'https://mcp.example.com/mcp',
      oauthJwt: {
        provider: 'auth0',
        issuer: 'https://issuer.example.com/',
        audience: 'https://mcp.example.com/mcp',
        requiredScopes: ['mcp:read'],
        metadataUrl: 'https://mcp.example.com/.well-known/oauth-protected-resource',
        jwksUrl: 'https://issuer.example.com/.well-known/jwks.json'
      }
    });
    try {
      const missing = await rpc(app, 1, 'tools/list');
      expect(missing.status).toBe(401);
      const invalid = await rpc(app, 2, 'tools/list', {}, { 'X-MCP-Tunnel-Token': 'wrong' });
      expect(invalid.status).toBe(401);
      const authorized = await rpc(app, 3, 'tools/list', {}, { 'X-MCP-Tunnel-Token': secret });
      expect(authorized.status).toBe(200);
      expect(authorized.body.result.tools.some((tool: any) => tool.name === 'run_command')).toBe(true);
      const result = await rpc(app, 4, 'tools/call', {
        name: 'run_command', arguments: { command: 'printf tunnel-shared-backend' }
      }, { 'X-MCP-Tunnel-Token': secret });
      expect(result.status).toBe(200);
      expect(result.body.result.structuredContent.stdout).toBe('tunnel-shared-backend');
    } finally {
      await close();
    }
  });

  it('supports the legacy initialization handshake', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-modern-rejection-'));
    const { app, close } = await createApp(testConfig(join(dir, 'audit.jsonl')));
    try {
      const response = await app.request('/mcp', {
        method: 'POST',
        headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'Mcp-Protocol-Version': '2025-06-18' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } }
        })
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('2025-06-18');
    } finally {
      close();
    }
  });

  it('uses configured allowed origins for CORS responses', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-modern-cors-'));
    const { app, close } = await createApp(testConfig(join(dir, 'audit.jsonl'), ['https://chatgpt.com']));

    try {
      const allowed = await app.request('/mcp', {
        method: 'OPTIONS',
        headers: { Origin: 'https://chatgpt.com', 'Access-Control-Request-Method': 'POST' }
      });
      expect(allowed.headers.get('access-control-allow-origin')).toBe('https://chatgpt.com');

      const denied = await app.request('/mcp', {
        method: 'OPTIONS',
        headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST' }
      });
      expect(denied.headers.get('access-control-allow-origin')).toBeNull();
    } finally {
      close();
    }
  });
});
