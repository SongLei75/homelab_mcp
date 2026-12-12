import type { CallToolResult } from '@modelcontextprotocol/server';
import { writeFile } from 'node:fs/promises';
import type { BrowserConnection, BrowserDriver } from './client.js';
import { requireString, resultError, resultText } from './client.js';
import { FirefoxExtensionTransport } from './firefox-transport.js';

type Args = Record<string, unknown>;
type Tab = { id: number; index: number; windowId: number; title?: string; url?: string; active: boolean };

function target(value: unknown): Args {
  const selector = requireString(value, 'target').trim();
  const ref = selector.match(/^(?:\[?ref=|uid=)?(e\d+)\]?$/);
  return ref ? { ref: ref[1] } : { selector };
}

function unsupported(tool: string, why: string): CallToolResult {
  return resultError(`Firefox extension does not support ${tool}: ${why}`);
}

/** Firefox WebExtension driver. The shared controller owns browser_* tools and sessions. */
export class FirefoxDriver implements BrowserDriver {
  readonly id = 'firefox';

  connect(): Promise<FirefoxExtensionTransport> {
    return FirefoxExtensionTransport.create();
  }

  async call(connection: BrowserConnection, tool: string, args: Args): Promise<CallToolResult> {
    const transport = connection as FirefoxExtensionTransport;
    const native = (command: string, params: Args = {}) => transport.send(command, params);
    const json = async (command: string, params: Args = {}) => resultText(JSON.stringify(await native(command, params), null, 2));
    const tabs = async (): Promise<Tab[]> => {
      const result = await native('list_tabs') as { tabs: Tab[] };
      if (!Array.isArray(result.tabs)) throw new Error('Firefox extension returned an invalid tab list');
      return result.tabs;
    };
    try {
      switch (tool) {
        case 'browser_tabs': {
          const action = requireString(args.action, 'action');
          if (action === 'list') {
            const current = await tabs();
            return resultText(current.length
              ? current.map((t, i) => `- ${i}: ${t.active ? '(active) ' : ''}[${t.title || 'Untitled'}](${t.url || 'about:blank'}) [tabId=${t.id}]`).join('\n')
              : 'No Firefox tabs');
          }
          if (action === 'new') return json('new_tab', typeof args.url === 'string' ? { url: args.url } : {});
          if (action === 'select' || action === 'close') {
            const index = args.index;
            if (index === undefined && action === 'close') return json('close_tab');
            if (!Number.isInteger(index) || (index as number) < 0) throw new Error('index must be a non-negative integer');
            const list = await tabs();
            const tab = list[index as number];
            if (!tab) throw new Error(`Firefox tab index ${index} does not exist; call browser_tabs(action=list)`);
            return json(action === 'select' ? 'select_tab' : 'close_tab', { tab: tab.id });
          }
          return unsupported(tool, `unknown tab action: ${action}`);
        }
        case 'browser_navigate': return json('navigate', { url: requireString(args.url, 'url') });
        case 'browser_navigate_back': return json('go_back');
        case 'browser_snapshot': {
          if (args.boxes) return unsupported(tool, 'bounding boxes');
          if (args.filename || args.depth !== undefined) return unsupported(tool, 'filename/depth options');
          if (args.target) return unsupported(tool, 'target-scoped snapshot; use a full snapshot');
          const result = await native('snapshot') as { snapshot: string };
          return resultText(result.snapshot);
        }
        case 'browser_click': {
          if (args.button && args.button !== 'left') return unsupported(tool, 'middle/right click');
          if (Array.isArray(args.modifiers) && args.modifiers.length) return unsupported(tool, 'click modifiers');
          return json('click', { ...target(args.target), double: args.doubleClick === true });
        }
        case 'browser_hover': return json('hover', target(args.target));
        case 'browser_type': {
          if (args.slowly) return unsupported(tool, 'per-character keystroke timing');
          if (typeof args.text !== 'string') throw new Error('text must be a string');
          return json('type', { ...target(args.target), text: args.text, clear: true, submit: args.submit === true });
        }
        case 'browser_fill_form': {
          if (!Array.isArray(args.fields)) throw new Error('fields must be an array');
          const results: unknown[] = [];
          for (const field of args.fields) {
            if (typeof field !== 'object' || !field) throw new Error('Invalid form field');
            const f = field as Args;
            if (typeof f.value !== 'string') throw new Error('Form field value must be a string');
            const element = target(f.target);
            if (f.type === 'combobox') results.push(await native('select_option', { ...element, value: f.value }));
            else if (f.type === 'textbox') results.push(await native('type', { ...element, text: f.value, clear: true }));
            else return unsupported(tool, `form field type '${f.type}'`);
          }
          return resultText(JSON.stringify(results));
        }
        case 'browser_select_option': {
          if (!Array.isArray(args.values) || args.values.length !== 1 || typeof args.values[0] !== 'string') {
            return unsupported(tool, 'exactly one option value must be supplied');
          }
          return json('select_option', { ...target(args.target), value: args.values[0] });
        }
        case 'browser_press_key': {
          const key = requireString(args.key, 'key');
          if (key.includes('+')) return unsupported(tool, 'modifier key combinations');
          return json('press_key', { key });
        }
        case 'browser_take_screenshot': {
          if (args.target || args.fullPage) return unsupported(tool, 'element or full-page screenshot');
          if (args.type && args.type !== 'png') return unsupported(tool, 'non-PNG screenshot format');
          const result = await native('screenshot') as { dataUrl: string };
          const prefix = 'data:image/png;base64,';
          if (!result.dataUrl?.startsWith(prefix)) throw new Error('Firefox extension did not return a PNG screenshot');
          const data = result.dataUrl.slice(prefix.length);
          if (typeof args.filename === 'string') {
            await writeFile(args.filename, Buffer.from(data, 'base64'));
            return resultText(`Screenshot saved to ${args.filename}`);
          }
          return { content: [{ type: 'image', data, mimeType: 'image/png' }] };
        }
        case 'browser_evaluate': {
          const script = requireString(args.function, 'function');
          if (args.target || args.element || args.filename) return unsupported(tool, 'element-scoped execution or file output');
          const source = /^(?:\s*async\s*)?(?:\([^)]*\)\s*=>|function\s*\()/s.test(script)
            ? `return (${script})();` : script;
          return json('eval', { script: source });
        }
        case 'browser_console_messages': {
          if (args.filename) return unsupported(tool, 'file output');
          return json('get_console_logs');
        }
        case 'browser_network_requests': {
          if (args.filename) return unsupported(tool, 'file output');
          return json('get_network', { ...(typeof args.filter === 'string' ? { filter: args.filter } : {}), include_body: false });
        }
        case 'browser_find': {
          if (args.filename) return unsupported(tool, 'file output');
          const result = await native('snapshot') as { snapshot: string };
          const lines = result.snapshot.split('\n');
          if (typeof args.text === 'string') {
            return resultText(lines.filter(line => line.toLowerCase().includes((args.text as string).toLowerCase())).join('\n') || 'No matches');
          }
          if (typeof args.regex === 'string') {
            const m = args.regex.match(/^\/(.*)\/([a-z]*)$/);
            const pattern = m ? new RegExp(m[1], m[2]) : new RegExp(args.regex);
            return resultText(lines.filter(line => pattern.test(line)).join('\n') || 'No matches');
          }
          return unsupported(tool, 'provide text or regex');
        }
        case 'browser_wait_for': {
          if (args.text && args.textGone) throw new Error('Cannot specify both text and textGone');
          const ms = typeof args.time === 'number' ? Math.round(args.time * 1000) : 5000;
          if (ms < 0 || ms > 30000) throw new Error('time must be 0 to 30 seconds');
          if (!args.text && !args.textGone) return json('wait', { seconds: ms / 1000 });
          const expected = requireString(args.text ?? args.textGone, 'text');
          const deadline = Date.now() + ms;
          do {
            const body = await native('get_text') as { text: string };
            const found = body.text?.includes(expected) || false;
            if (args.text ? found : !found) return resultText('Matching Firefox page state reached');
            await new Promise(resolve => setTimeout(resolve, 400));
          } while (Date.now() < deadline);
          return resultError(`Firefox timed out waiting for page text: ${expected}`);
        }
        case 'browser_close': return unsupported(tool, 'closing your everyday Firefox browser is disabled');
        default: return unsupported(tool, 'no corresponding Firefox WebExtension operation');
      }
    } catch (error) {
      return resultError(`Firefox driver ${tool}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
