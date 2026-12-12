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
  private readonly modesByTool = new Map<string, string[]>();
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
    this.tools = BROWSER_TOOL_CATALOG.flatMap(tool => {
      const toolModes = [...this.drivers.values()]
        .filter(driver => !driver.supportedTools || driver.supportedTools.has(tool.name))
        .map(driver => driver.id);
      if (!toolModes.length) return [];
      this.modesByTool.set(tool.name, toolModes);
      return [{
        name: tool.name,
        definition: {
          title: tool.annotations?.title ?? tool.name,
          description: `${tool.description}. Select browserType and reuse sessionName for the same task.` +
            (toolModes.includes('firefox')
              ? ' Firefox targets may be snapshot references or unique CSS selectors; unsupported options return an error.'
              : ''),
          inputSchema: fromJsonSchema({
            ...tool.inputSchema,
            properties: {
              ...tool.inputSchema.properties,
              browserType: {
                type: 'string', enum: toolModes,
                description: 'Which installed browser driver to use',
                default: toolModes.includes(this.defaultBrowserType) ? this.defaultBrowserType : toolModes[0]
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
      }];
    });
  }

  async callTool(name: string, args: Record<string, unknown>, browserType: string, sessionName = 'default'): Promise<CallToolResult> {
    const modes = this.modesByTool.get(name);
    if (!modes) return resultError(`Unknown browser tool: ${name}`);
    const identity = sessionName.trim();
    if (!identity || identity.length > 80 || /[\x00-\x1f\x7f]/.test(identity)) {
      return resultError('sessionName must be 1-80 characters without control characters');
    }
    if (!modes.includes(browserType)) {
      return resultError(`Unsupported browserType for ${name}: ${browserType}. Available: ${modes.join(', ')}`);
    }
    const driver = this.drivers.get(browserType)!;
    return this.sessions.call(driver, name, args, identity);
  }

  close(): Promise<void> { return this.sessions.close(); }
}
