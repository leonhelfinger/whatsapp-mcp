import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { APP_EVENT_TYPES } from '../../events.js';
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  listWebhookDeliveries,
  listWebhookEndpoints,
  retryWebhookDelivery,
  summarizeWebhookDelivery,
  summarizeWebhookEndpoint,
  updateWebhookEndpoint,
  type WebhookDeliveryStatus,
} from '../../webhooks.js';
import { errorToolResult, jsonToolResult, type McpToolContext } from '../formatters.js';

const DELIVERY_STATUSES = ['pending', 'delivering', 'delivered', 'failed', 'all'] as const;

export function registerWebhookTools(server: McpServer, ctx: McpToolContext): void {
  server.tool(
    'create_webhook',
    'Registers an HTTP webhook endpoint for server events. Each matching event is POSTed as JSON with X-Webhook-Event, X-Webhook-Id, X-Webhook-Timestamp and X-Webhook-Signature (sha256=HMAC-SHA256 of "<timestamp>.<raw body>" with the endpoint secret). Returns the secret once; store it for verification.',
    {
      url: z.string().describe('http(s) URL to POST events to'),
      events: z
        .array(z.string())
        .optional()
        .describe(
          'Event names or wildcards like "message.*"; default ["*"] (all events). Available: message.received, message.sent, draft.created/updated/approved/sent/rejected/cancelled/failed, outbox.queued/sent/failed, reminder.due/satisfied, task.created/updated/completed/deleted, profile.updated, account.updated, automation.triggered'
        ),
      description: z.string().optional().describe('Optional human-readable description'),
      secret: z
        .string()
        .optional()
        .describe('Optional signing secret (at least 16 characters); generated when omitted'),
    },
    async ({ url, events, description, secret }) => {
      try {
        const endpoint = createWebhookEndpoint({
          url,
          events,
          description: description ?? null,
          secret: secret ?? null,
          createdBy: ctx.authLabel,
        });
        return jsonToolResult({
          status: 'created',
          webhook: summarizeWebhookEndpoint(endpoint, true),
          verification: {
            header: 'X-Webhook-Signature',
            format: 'sha256=<hex>',
            signed_payload: '<X-Webhook-Timestamp>.<raw request body>',
            algorithm: 'HMAC-SHA256',
          },
          note:
            'Store the secret now: list_webhooks does not return it. Deliveries are retried with exponential backoff; inspect them with list_webhook_deliveries.',
        });
      } catch (err) {
        return errorToolResult('Error creating webhook', err);
      }
    }
  );

  server.tool(
    'list_webhooks',
    'Lists configured webhook endpoints (secret omitted), their event filters, enabled state and last success/failure times.',
    {},
    async () => {
      try {
        const endpoints = listWebhookEndpoints();
        return jsonToolResult({
          count: endpoints.length,
          webhooks: endpoints.map((endpoint) => summarizeWebhookEndpoint(endpoint)),
        });
      } catch (err) {
        return errorToolResult('Error listing webhooks', err);
      }
    }
  );

  server.tool(
    'update_webhook',
    'Updates a webhook endpoint: URL, event filters, description, enabled state or signing secret.',
    {
      webhook_id: z.string().describe('Webhook id from create_webhook/list_webhooks'),
      url: z.string().optional(),
      events: z.array(z.string()).optional(),
      description: z.string().optional(),
      enabled: z.boolean().optional(),
      secret: z.string().optional().describe('New signing secret (at least 16 characters)'),
    },
    async ({ webhook_id, url, events, description, enabled, secret }) => {
      try {
        const endpoint = updateWebhookEndpoint(webhook_id, {
          ...(url !== undefined ? { url } : {}),
          ...(events !== undefined ? { events } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          ...(secret !== undefined ? { secret } : {}),
        });
        return jsonToolResult({
          status: 'updated',
          webhook: summarizeWebhookEndpoint(endpoint, false),
        });
      } catch (err) {
        return errorToolResult('Error updating webhook', err);
      }
    }
  );

  server.tool(
    'delete_webhook',
    'Deletes a webhook endpoint. Pending deliveries for it are marked failed.',
    {
      webhook_id: z.string().describe('Webhook id to delete'),
    },
    async ({ webhook_id }) => {
      try {
        const deleted = deleteWebhookEndpoint(webhook_id);
        if (!deleted) throw new Error(`Webhook "${webhook_id}" was not found.`);
        return jsonToolResult({ status: 'deleted', webhook_id });
      } catch (err) {
        return errorToolResult('Error deleting webhook', err);
      }
    }
  );

  server.tool(
    'list_webhook_deliveries',
    'Lists recent webhook delivery attempts with status, attempts, response code, next retry time and error (admin only).',
    {
      webhook_id: z.string().optional().describe('Optional webhook id filter'),
      status: z
        .enum(DELIVERY_STATUSES)
        .optional()
        .default('all')
        .describe('Delivery status filter (default: all)'),
      limit: z.number().int().min(1).max(100).optional().default(20),
    },
    async ({ webhook_id, status, limit }) => {
      try {
        const deliveries = listWebhookDeliveries({
          endpointId: webhook_id,
          status: status as WebhookDeliveryStatus | 'all',
          limit: limit || 20,
        });
        return jsonToolResult({
          count: deliveries.length,
          deliveries: deliveries.map((delivery) => ({
            ...summarizeWebhookDelivery(delivery),
            event: (() => {
              try {
                return JSON.parse(delivery.payload) as unknown;
              } catch {
                return null;
              }
            })(),
          })),
        });
      } catch (err) {
        return errorToolResult('Error listing webhook deliveries', err);
      }
    }
  );

  server.tool(
    'retry_webhook_delivery',
    'Resets a failed webhook delivery so the dispatcher retries it, clearing its attempt counter.',
    {
      delivery_id: z.string().describe('Delivery id from list_webhook_deliveries'),
    },
    async ({ delivery_id }) => {
      try {
        const delivery = retryWebhookDelivery(delivery_id);
        return jsonToolResult({
          status: 'retry_scheduled',
          delivery: summarizeWebhookDelivery(delivery),
        });
      } catch (err) {
        return errorToolResult('Error retrying webhook delivery', err);
      }
    }
  );
}

export const WEBHOOK_EVENT_TYPES = APP_EVENT_TYPES;
