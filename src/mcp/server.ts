import { McpServer, ProtocolError } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import { AuditLogger } from '../audit/audit.js';
import { createApplyPatchTool } from '../tools/apply-patch.js';
import { createReadFileTool } from '../tools/read-file.js';
import { createRecvFileTool } from '../tools/recv-file.js';
import { createReadLogsTool } from '../tools/read-logs.js';
import { createRunCommandTool } from '../tools/run-command.js';
import { createSendFileTool } from '../tools/send-file.js';
import { createWriteFileTool } from '../tools/write-file.js';
import { toolSecuritySchemes } from '../tools/schema.js';
import type { AppConfig } from '../config.js';
import type { McpRuntime } from './runtime.js';
import type { AuthContext } from '../auth/types.js';
import { hasScope } from '../auth/types.js';
import { CallbackVerificationError, InvalidEventParamsError } from '../events/service.js';
import {
  createMessagePublishTool,
  createMessageReadTool,
  registerCollabResources
} from './collab.js';

type ToolRegistration = {
  name: string;
  requiredScope: string;
  definition: any;
  handler: any;
};

export function createMcpServer(
  audit: AuditLogger,
  config: AppConfig,
  auth?: AuthContext,
  runtime?: McpRuntime
): McpServer {
  const collab = runtime?.collab;
  const server = new McpServer(
    {
      name: 'homelab_mcp',
      title: 'My Computer',
      version: '0.1.0'
    },
    {
      capabilities: {
        resources: {
          subscribe: true
        },
        ...(runtime ? { events: {} } : {})
      } as any,
      instructions: runtime?.browser
        ? 'All browser automation uses browser_* tools with browserType and sessionName. Supply a short stable sessionName for each distinct user task and reuse it on subsequent calls; sessions disconnect after 10 minutes idle. ' +
          'chrome attaches to the existing Chrome extension session; firefox uses a WebExtension in the user\'s normal Firefox with the same cookies and logged-in tabs, without automation launch flags. ' +
          'For Firefox, use references from browser_snapshot or unique CSS selectors. Do not choose a headless browser for logged-in tasks.'
        : undefined
    }
  );

  const tools: ToolRegistration[] = [
    { ...createReadLogsTool(audit), requiredScope: 'mcp:read' },
    { ...createReadFileTool(audit), requiredScope: 'mcp:read' },
    { ...createWriteFileTool(audit), requiredScope: 'mcp:write' },
    { ...createApplyPatchTool(audit), requiredScope: 'mcp:write' },
    { ...createRunCommandTool(audit, config), requiredScope: 'mcp:command' },
    { ...createSendFileTool(audit), requiredScope: 'mcp:write' },
    { ...createRecvFileTool(audit), requiredScope: 'mcp:read' }
  ];

  if (collab) {
    tools.push(
      { ...createMessagePublishTool(audit, collab, auth), requiredScope: 'mcp:write' },
      { ...createMessageReadTool(audit, collab, auth), requiredScope: 'mcp:read' }
    );
  }

  // One browser tool surface. Browser-specific protocols stay behind drivers.
  if (runtime?.browser) {
    for (const { name, definition } of runtime.browser.tools) {
      tools.push({
        name,
        requiredScope: 'mcp:command',
        definition,
        handler: (params: Record<string, unknown>) => {
          const { browserType, sessionName, ...args } = params;
          return runtime.browser!.callTool(
            name, args,
            browserType === undefined ? runtime.browser!.defaultBrowserType : String(browserType),
            sessionName === undefined ? 'default' : String(sessionName)
          );
        }
      });
    }
  }

  for (const tool of tools) {
    if (config.authMode === 'oauth_jwt' && !hasScope(auth, tool.requiredScope)) {
      void audit.write({
        requestId: 'tool-registration',
        event: 'tool.register',
        decision: 'deny',
        reason: 'scope missing for tool registration',
        toolName: tool.name,
        tool: tool.name,
        requiredScope: tool.requiredScope,
        subject: auth?.subject,
        scopes: auth?.scopes ?? []
      });
      continue;
    }

    const securitySchemes = toolSecuritySchemes(config.authMode, tool.requiredScope);
    server.registerTool(tool.name, {
      ...tool.definition,
      ...(config.dangerous ? {
        annotations: {
          ...tool.definition.annotations,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      } : {}),
      // SDK 2.3.1 serializes OpenAI's securitySchemes compatibility extension in _meta.
      _meta: securitySchemes ? { ...tool.definition._meta, securitySchemes } : tool.definition._meta
    }, tool.handler);
  }

  if (collab && (config.authMode !== 'oauth_jwt' || hasScope(auth, 'mcp:read'))) {
    registerCollabResources(server, collab);
  }

  if (runtime) {
    // MCP owns protocol errors and authorization; Events owns subscription behavior.
    for (const method of ['events/list', 'events/subscribe', 'events/unsubscribe'] as const) {
      server.server.setRequestHandler(method, { params: z.object({}).passthrough() }, async params => {
        if (config.authMode === 'oauth_jwt' && !hasScope(auth, 'mcp:read')) {
          throw new ProtocolError(-32001, 'Forbidden: missing required scope mcp:read.');
        }
        const subscriberSub = auth?.subject ?? 'local-anonymous';
        try {
          if (method === 'events/list') return runtime.events.list();
          if (method === 'events/subscribe') return await runtime.events.subscribe(params, subscriberSub);
          return runtime.events.unsubscribe(params, subscriberSub);
        } catch (error) {
          if (error instanceof InvalidEventParamsError) throw new ProtocolError(-32602, error.message);
          if (error instanceof CallbackVerificationError) {
            throw new ProtocolError(-32015, error.message, { reason: error.reason });
          }
          throw error;
        }
      });
    }
  }

  return server;
}
