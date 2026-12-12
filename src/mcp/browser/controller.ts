import { fromJsonSchema, type CallToolResult } from '@modelcontextprotocol/server';
import { BROWSER_TOOL_CATALOG } from './catalog.js';
import { BrowserSessions, resultError, type BrowserDriver } from './client.js';

type BrowserTool = {
  name: string;
  definition: {
    title?: string;
    description: string;
    inputSchema: ReturnType<typeof fromJsonSchema>;
    annotations?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  };
};

/** Driver-neutral browser control surface, analogous to a device class. */
export class BrowserController {
  private readonly drivers = new Map<string, BrowserDriver>();
  private readonly sessions = new BrowserSessions();
  private readonly catalog = new Set<string>(BROWSER_TOOL_CATALOG.map(tool => tool.name));
  readonly tools: readonly BrowserTool[];
  readonly defaultBrowserType: string;

  constructor(drivers: readonly BrowserDriver[]) {
    for (const driver of drivers) {
      if (this.drivers.has(driver.id)) throw new Error(`Duplicate browser driver: ${driver.id}`);
      this.drivers.set(driver.id, driver);
    }
    const modes = [...this.drivers.keys()];
    if (modes.length === 0) throw new Error('At least one browser driver is required');
    this.defaultBrowserType = modes.includes('chrome') ? 'chrome' : modes[0];
    this.tools = BROWSER_TOOL_CATALOG.map(tool => ({
      name: tool.name,
      definition: {
        title: tool.annotations?.title ?? tool.name,
        description: `${tool.description}. Select browserType to target a browser. ` +
          'chrome uses the existing Chrome extension session; firefox uses a signed WebExtension on the existing regular Firefox profile (no automation launch flags). ' +
          'Use a stable sessionName for each task and repeat it on every call. Chrome resumes a named tab group in background; Firefox reuses task-owned tabs in a logical session. ' +
          'Firefox element targets may be references from browser_snapshot or unique CSS selectors; unsupported features return an explicit error. Keep browserType and sessionName consistent throughout a task.',
        inputSchema: fromJsonSchema({
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            browserType: {
              type: 'string', enum: modes,
              description: 'Which installed browser driver to use',
              default: this.defaultBrowserType
            },
            sessionName: {
              type: 'string',
              description: 'Stable task identity shared across browser calls. Reuse the same name to resume the task tabs after idle disconnect; use a new name for a new task.',
              default: 'default',
              maxLength: 80
            }
          }
        } as Parameters<typeof fromJsonSchema>[0]),
        ...(tool.annotations ? { annotations: tool.annotations } : {})
      }
    }));
  }

  async callTool(name: string, args: Record<string, unknown>, browserType: string, sessionName = 'default'): Promise<CallToolResult> {
    if (!this.catalog.has(name)) return resultError(`Unknown browser tool: ${name}`);
    const identity = sessionName.trim();
    if (!identity || identity.length > 80 || /[\x00-\x1f\x7f]/.test(identity)) {
      return resultError('sessionName must be 1-80 characters without control characters');
    }
    const driver = this.drivers.get(browserType);
    if (!driver) {
      return resultError(`Unknown or disabled browserType: ${browserType}. Available: ${[...this.drivers.keys()].join(', ')}`);
    }
    return this.sessions.call(driver, name, args, identity);
  }

  close(): Promise<void> { return this.sessions.close(); }
}
