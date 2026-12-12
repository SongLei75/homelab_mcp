import type { CallToolResult } from '@modelcontextprotocol/server';
import { writeFile } from 'node:fs/promises';
import type { BrowserConnection, BrowserDriver } from './client.js';
import { requireString, resultError, resultText } from './client.js';
import { FirefoxExtensionTransport } from './firefox-transport.js';
import { desktopBrowserPid, ensureDesktopBrowserRunning } from './desktop-launch.js';

type Args = Record<string, unknown>;
type Tab = { id: number; index: number; windowId: number; title?: string; url?: string; active: boolean };
type TaskTabs = { ids: Map<number, Tab>; selected?: number };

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
  readonly sharedConnection = true;
  readonly supportedTools = new Set([
    'browser_tabs', 'browser_navigate', 'browser_navigate_back', 'browser_snapshot',
    'browser_click', 'browser_hover', 'browser_type', 'browser_fill_form',
    'browser_select_option', 'browser_press_key', 'browser_take_screenshot',
    'browser_evaluate', 'browser_console_messages', 'browser_network_requests',
    'browser_find', 'browser_wait_for'
  ]);
  /** Firefox's signed bridge cannot create tab groups; task ownership lives here. */
  private readonly tasks = new Map<string, TaskTabs>();
  private browserPid?: number;

  async connect(): Promise<FirefoxExtensionTransport> {
    // Listen before launching Firefox so its WebExtension can connect on startup.
    const transport = await FirefoxExtensionTransport.create();
    try {
      await ensureDesktopBrowserRunning('firefox');
      const pid = await desktopBrowserPid('firefox');
      if (this.browserPid !== undefined && this.browserPid !== pid) this.tasks.clear();
      this.browserPid = pid;
      return transport;
    } catch (error) {
      await transport.close();
      throw error;
    }
  }

  async call(connection: BrowserConnection, tool: string, args: Args, sessionName = 'default'): Promise<CallToolResult> {
    const transport = connection as FirefoxExtensionTransport;
    const pid = await desktopBrowserPid('firefox');
    if (pid !== this.browserPid) {
      this.tasks.clear();
      this.browserPid = pid;
    }
    const native = (command: string, params: Args = {}) => transport.send(command, params);
    const json = async (command: string, params: Args = {}) => resultText(JSON.stringify(await native(command, params), null, 2));
    const tabs = async (): Promise<Tab[]> => {
      const result = await native('list_tabs') as { tabs: Tab[] };
      if (!Array.isArray(result.tabs)) throw new Error('Firefox extension returned an invalid tab list');
      return result.tabs;
    };
    let task = this.tasks.get(sessionName);
    if (!task) {
      task = { ids: new Map() };
      this.tasks.set(sessionName, task);
    }
    const ownedTabs = async (): Promise<Tab[]> => {
      const all = await tabs();
      const live = new Map(all.map(tab => [tab.id, tab]));
      for (const [id, previous] of task.ids) {
        const current = live.get(id);
        // Browser restarts may reuse tab IDs. Refuse to attach to a different window.
        if (!current || current.windowId !== previous.windowId) task.ids.delete(id);
        else task.ids.set(id, current);
      }
      if (task.selected !== undefined && !task.ids.has(task.selected)) task.selected = undefined;
      return all.filter(tab => task.ids.has(tab.id));
    };
    const createTab = async (): Promise<Tab> => {
      const before = await tabs();
      // The signed extension creates active tabs only. Create blank first so
      // restoring the foreground is not delayed by a page load.
      const created = await native('new_tab') as Tab;
      task.ids.set(created.id, created);
      task.selected = created.id;
      const foreground = before.find(tab => tab.active && tab.windowId === created.windowId);
      if (foreground && foreground.id !== created.id) {
        await native('select_tab', { tab: foreground.id });
      }
      return created;
    };
    const currentTab = async (): Promise<Tab> => {
      const owned = await ownedTabs();
      const chosen = owned.find(tab => tab.id === task.selected) ?? owned[0];
      if (chosen) {
        task.selected = chosen.id;
        return chosen;
      }
      return createTab();
    };
    const onTab = async (command: string, params: Args = {}) =>
      native(command, { ...params, tab: (await currentTab()).id });
    const onTabJson = async (command: string, params: Args = {}) =>
      resultText(JSON.stringify(await onTab(command, params), null, 2));
    try {
      switch (tool) {
        case 'browser_tabs': {
          const action = requireString(args.action, 'action');
          if (action === 'list') {
            const current = await ownedTabs();
            return resultText(`Firefox session: ${sessionName} (logical group)\n` +
              (current.length
                ? current.map((tab, i) => `- ${i}: ${tab.id === task.selected ? '(selected) ' : ''}[${tab.title || 'Untitled'}](${tab.url || 'about:blank'}) [tabId=${tab.id}]`).join('\n')
                : 'No tabs in this task session'));
          }
          if (action === 'new') {
            const created = await createTab();
            if (typeof args.url === 'string') {
              const url = requireString(args.url, 'url');
              const navigated = await native('navigate', { tab: created.id, url }) as Tab;
              task.ids.set(created.id, navigated);
              return resultText(JSON.stringify(navigated, null, 2));
            }
            return resultText(JSON.stringify(created, null, 2));
          }
          if (action === 'select' || action === 'close') {
            const current = await ownedTabs();
            const index = args.index;
            if (index !== undefined && (!Number.isInteger(index) || (index as number) < 0)) {
              throw new Error('index must be a non-negative integer');
            }
            const tab = index === undefined && action === 'close'
              ? current.find(item => item.id === task.selected) ?? current[0]
              : current[index as number];
            if (!tab) throw new Error('No matching tab in this task session');
            if (action === 'select') {
              // Only change the logical task target, never the user's foreground tab.
              task.selected = tab.id;
              return resultText(JSON.stringify({ ...tab, selected: true }, null, 2));
            }
            const result = await native('close_tab', { tab: tab.id });
            task.ids.delete(tab.id);
            if (task.selected === tab.id) task.selected = undefined;
            return resultText(JSON.stringify(result, null, 2));
          }
          return unsupported(tool, `unknown tab action: ${action}`);
        }
        case 'browser_navigate': {
          const tab = await currentTab();
          const navigated = await native('navigate', { tab: tab.id, url: requireString(args.url, 'url') }) as Tab;
          task.ids.set(tab.id, navigated);
          return resultText(JSON.stringify(navigated, null, 2));
        }
        case 'browser_navigate_back': return await onTabJson('go_back');
        case 'browser_snapshot': {
          if (args.boxes) return unsupported(tool, 'bounding boxes');
          if (args.filename || args.depth !== undefined) return unsupported(tool, 'filename/depth options');
          if (args.target) return unsupported(tool, 'target-scoped snapshot; use a full snapshot');
          const result = await onTab('snapshot') as { snapshot: string };
          return resultText(result.snapshot);
        }
        case 'browser_click': {
          if (args.button && args.button !== 'left') return unsupported(tool, 'middle/right click');
          if (Array.isArray(args.modifiers) && args.modifiers.length) return unsupported(tool, 'click modifiers');
          return await onTabJson('click', { ...target(args.target), double: args.doubleClick === true });
        }
        case 'browser_hover': return await onTabJson('hover', target(args.target));
        case 'browser_type': {
          if (args.slowly) return unsupported(tool, 'per-character keystroke timing');
          if (typeof args.text !== 'string') throw new Error('text must be a string');
          return await onTabJson('type', { ...target(args.target), text: args.text, clear: true, submit: args.submit === true });
        }
        case 'browser_fill_form': {
          if (!Array.isArray(args.fields)) throw new Error('fields must be an array');
          const results: unknown[] = [];
          for (const field of args.fields) {
            if (typeof field !== 'object' || !field) throw new Error('Invalid form field');
            const f = field as Args;
            if (typeof f.value !== 'string') throw new Error('Form field value must be a string');
            const element = target(f.target);
            if (f.type === 'combobox') results.push(await onTab('select_option', { ...element, value: f.value }));
            else if (f.type === 'textbox') results.push(await onTab('type', { ...element, text: f.value, clear: true }));
            else return unsupported(tool, `form field type '${f.type}'`);
          }
          return resultText(JSON.stringify(results));
        }
        case 'browser_select_option': {
          if (!Array.isArray(args.values) || args.values.length !== 1 || typeof args.values[0] !== 'string') {
            return unsupported(tool, 'exactly one option value must be supplied');
          }
          return await onTabJson('select_option', { ...target(args.target), value: args.values[0] });
        }
        case 'browser_press_key': {
          const key = requireString(args.key, 'key');
          if (key.includes('+')) return unsupported(tool, 'modifier key combinations');
          return await onTabJson('press_key', { key });
        }
        case 'browser_take_screenshot': {
          if (args.target || args.fullPage) return unsupported(tool, 'element or full-page screenshot');
          if (args.type && args.type !== 'png') return unsupported(tool, 'non-PNG screenshot format');
          const tab = await currentTab();
          const foreground = (await tabs()).find(item => item.id === tab.id)?.active;
          if (!foreground) return unsupported(tool, 'the signed add-on would bring the task tab to the foreground for screenshots');
          const result = await native('screenshot', { tab: tab.id }) as { dataUrl: string };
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
          return await onTabJson('eval', { script: source });
        }
        case 'browser_console_messages': {
          if (args.filename) return unsupported(tool, 'file output');
          return await onTabJson('get_console_logs');
        }
        case 'browser_network_requests': {
          if (args.filename) return unsupported(tool, 'file output');
          return await onTabJson('get_network', { ...(typeof args.filter === 'string' ? { filter: args.filter } : {}), include_body: false });
        }
        case 'browser_find': {
          if (args.filename) return unsupported(tool, 'file output');
          const result = await onTab('snapshot') as { snapshot: string };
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
          if (!args.text && !args.textGone) return await json('wait', { seconds: ms / 1000 });
          const expected = requireString(args.text ?? args.textGone, 'text');
          const deadline = Date.now() + ms;
          do {
            const body = await onTab('get_text') as { text: string };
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
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('Missing host permission for the tab')) {
        return resultError(`Firefox cannot inject into this tab for ${tool}. Browser-managed views such as the JSON viewer, pages without extension access, or a navigation in progress can cause this error. Use a normal HTML page or read the JSON endpoint directly.`);
      }
      return resultError(`Firefox driver ${tool}: ${message}`);
    }
  }
}
