import type { CollabConfig } from '../config.js';
import type { MessageStore } from '../messages/store.js';
import type { WebhookDispatcher } from './dispatcher.js';
import { assertSafeWebhookUrl, decodeWebhookSecret } from './security.js';
import type { EventSubscriptionStore } from './store.js';

export class InvalidEventParamsError extends Error {}

export class CallbackVerificationError extends Error {
  constructor(readonly reason: 'timeout' | 'challenge_failed') {
    super('Callback verification failed');
  }
}

function invalid(message: string): never {
  throw new InvalidEventParamsError(message);
}

export class EventsService {
  constructor(
    private readonly messageStore: MessageStore,
    private readonly subStore: EventSubscriptionStore,
    private readonly dispatcher: WebhookDispatcher,
    private readonly config: CollabConfig
  ) {}

  list(): Record<string, unknown> {
    return {
      events: [
        {
          name: 'message.created',
          description: '指定频道中产生了新消息',
          delivery: ['webhook'],
          inputSchema: {
            type: 'object',
            properties: {
              channel: {
                type: 'string',
                description: '频道名称，例如 general'
              }
            },
            required: ['channel'],
            additionalProperties: false
          },
          payloadSchema: {
            type: 'object',
            properties: {
              message_id: { type: 'string' },
              channel: { type: 'string' },
              created_at: { type: 'string', format: 'date-time' }
            },
            required: ['message_id', 'channel', 'created_at']
          }
        }
      ]
    };
  }

  async subscribe(params: Record<string, unknown>, subscriberSub: string): Promise<Record<string, unknown>> {
    const name = params.name;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const delivery = (params.delivery ?? {}) as Record<string, unknown>;
    const ttlMsRaw = params.ttlMs;
    if (params.cursor !== undefined && params.cursor !== null) {
      invalid('Event replay is not supported (cursor must be null).');
    }
    if (name !== 'message.created') {
      invalid("Unsupported event name. Only 'message.created' is supported.");
    }
    if (typeof args.channel !== 'string') {
      invalid("Missing required filter argument: 'arguments.channel'.");
    }
    const channel = this.validateChannel(args.channel);

    if (delivery.mode !== 'webhook') {
      invalid("Unsupported delivery mode. Only 'webhook' is supported.");
    }
    if (typeof delivery.url !== 'string' || typeof delivery.secret !== 'string') {
      invalid("Webhook delivery requires 'url' and 'secret'.");
    }

    let normalizedUrl: string;
    try {
      normalizedUrl = (await assertSafeWebhookUrl(delivery.url, this.config)).toString();
      decodeWebhookSecret(delivery.secret);
    } catch (error) {
      invalid(error instanceof Error ? error.message : 'Invalid webhook delivery settings.');
    }

    let ttlMs = this.config.defaultSubscriptionTtlMs;
    if (ttlMsRaw !== undefined && ttlMsRaw !== null) {
      if (typeof ttlMsRaw !== 'number' || !Number.isSafeInteger(ttlMsRaw) || ttlMsRaw <= 0) {
        invalid('ttlMs must be a positive integer.');
      }
      ttlMs = Math.min(this.config.maxSubscriptionTtlMs, ttlMsRaw);
    }

    const previewSubId = this.subStore.computeSubscriptionId(
      subscriberSub, 'message.created', channel, normalizedUrl
    );
    try {
      await this.dispatcher.verifySubscriptionChallenge(normalizedUrl, delivery.secret, previewSubId);
    } catch (error) {
      throw new CallbackVerificationError(error instanceof Error && error.name === 'TimeoutError'
        ? 'timeout' : 'challenge_failed');
    }

    const saved = this.subStore.upsertSubscription({
      subscriberSub,
      eventName: 'message.created',
      channel,
      targetUrl: normalizedUrl,
      secret: delivery.secret,
      ttlMs
    });
    return {
      id: saved.subscriptionId,
      refreshBefore: new Date(saved.expiresAt).toISOString(),
      cursor: null,
      truncated: false
    };
  }

  unsubscribe(params: Record<string, unknown>, subscriberSub: string): Record<string, unknown> {
    const subscriptionId = typeof params.subscriptionId === 'string' ? params.subscriptionId : undefined;
    if (subscriptionId) {
      this.subStore.removeSubscriptionById(subscriberSub, subscriptionId);
      return {};
    }

    const name = params.name;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const delivery = (params.delivery ?? {}) as Record<string, unknown>;
    const targetUrlRaw = typeof delivery.url === 'string'
      ? delivery.url
      : typeof params.url === 'string' ? params.url : '';
    if (name !== 'message.created' || typeof args.channel !== 'string' || !targetUrlRaw) {
      invalid("events/unsubscribe requires 'name', 'arguments.channel', and 'delivery.url' (or 'subscriptionId').");
    }

    const channel = this.validateChannel(args.channel);
    let normalizedUrl: string;
    try {
      normalizedUrl = new URL(targetUrlRaw).toString();
    } catch {
      invalid('Invalid delivery URL.');
    }
    this.subStore.removeSubscription(subscriberSub, 'message.created', channel, normalizedUrl);
    return {};
  }

  private validateChannel(channel: string): string {
    try {
      return this.messageStore.validateChannel(channel);
    } catch (error) {
      invalid(error instanceof Error ? error.message : 'Invalid channel name.');
    }
  }
}
