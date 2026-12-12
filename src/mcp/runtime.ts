import type { AppConfig } from '../config.js';
import { resolveCollabConfig } from '../config.js';
import { openCollabDatabase } from '../db/sqlite.js';
import { MessageStore } from '../messages/store.js';
import { EventSubscriptionStore } from '../events/store.js';
import { WebhookDispatcher } from '../events/dispatcher.js';
import { EventsRpcHandler } from '../events/rpc.js';
import type { CollabRuntime } from './collab.js';
import { BrowserController } from './browser/controller.js';
import { createBrowserDrivers } from './browser/registry.js';

export interface McpRuntime {
  browser?: BrowserController;
  collab: CollabRuntime;
  eventsRpc: EventsRpcHandler;
  dispatcher: WebhookDispatcher;
  messageStore: MessageStore;
  subscriptionStore: EventSubscriptionStore;
  setResourceNotifier(fn: (uri: string) => void | Promise<void>): void;
  close(): Promise<void>;
}

/** Single business runtime shared by the public and local HTTP MCP connections. */
export async function createMcpRuntime(config: AppConfig): Promise<McpRuntime> {
  const options = resolveCollabConfig(config);
  const db = openCollabDatabase(options.dbPath);
  const messages = new MessageStore(db, options);
  const subscriptions = new EventSubscriptionStore(db);
  const dispatcher = new WebhookDispatcher(subscriptions, options);
  const eventsRpc = new EventsRpcHandler(messages, subscriptions, dispatcher, config, options);
  let notifier: (uri: string) => void | Promise<void> = () => {};
  dispatcher.start();
  const drivers = createBrowserDrivers({
    playwright: config.playwrightEnabled !== false,
    firefox: config.firefoxBridgeEnabled === true
  });
  const browser = drivers.length ? new BrowserController(drivers) : undefined;
  const collab: CollabRuntime = {
    messageStore: messages,
    dispatcher: { notifyNewEvent: () => dispatcher.notifyNewEvent() },
    notifyResourceUpdated(uri) { return notifier(uri); }
  };
  return {
    browser,
    collab, eventsRpc, dispatcher,
    messageStore: messages, subscriptionStore: subscriptions,
    setResourceNotifier(fn) { notifier = fn; },
    async close() {
      dispatcher.stop();
      await browser?.close();
      db.close();
    }
  };
}
