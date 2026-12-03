// Dedicated server-only webhook verification entrypoint (`@alore/platform-sdk/webhooks`).
export {
  AloreWebhookVerificationError,
  type HeaderBag,
  type WebhookVerificationFailureReason,
} from './errors.js';
export {
  ALORE_EVENT_TYPES,
  type AloreEvent,
  type AloreEventSubject,
  type AloreEventType,
} from './types.js';
export {
  normalizeWebhookEventType,
  verifyWebhook,
  type VerifyWebhookOptions,
  type WebhookEnvelopeProfile,
  type WebhookSecret,
  type WebhookSecretDescriptor,
  type WebhookSecretEncoding,
} from './webhook.js';
