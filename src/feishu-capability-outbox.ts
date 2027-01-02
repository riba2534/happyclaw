import {
  DefinitiveChannelDeliveryError,
  deliverChannelOutboxItem,
  type ChannelDeliveryPersistedPhase,
  type ChannelOutboxDeliveryResult,
} from './channel-outbox-delivery.js';
import {
  semanticChannelOutboxIdentity,
  stableChannelOutboxOrdinal,
  syntheticChannelProviderAck,
} from './channel-outbox-runtime-scope.js';
import {
  channelPayloadHash,
  type ChannelChatProjection,
  type ChannelOutboxItem,
  type ChannelRouteSnapshot,
} from './channel-reliability-store.js';
import type {
  FeishuCapabilityRequest,
  FeishuCapabilityResult,
} from './feishu-capability.js';
import {
  definitiveFeishuPreAcceptanceFailure,
  definitiveFeishuHttpRejection,
  DefinitiveFeishuCapabilityError,
  feishuCapabilityUuid,
  withFeishuPreAcceptanceRetry,
} from './feishu-capability.js';

export interface DeliverFeishuCapabilityMutationInput extends ChannelRouteSnapshot {
  turnRunId: string;
  requestId?: string;
  request: FeishuCapabilityRequest;
  chatProjection?: ChannelChatProjection;
  owner: string;
  execute(): Promise<FeishuCapabilityResult>;
  leaseMs?: number;
  now?: () => Date | string;
  afterPersist?: (
    phase: ChannelDeliveryPersistedPhase,
    item: ChannelOutboxItem,
  ) => void | Promise<void>;
}

export interface FeishuCapabilityMutationDelivery {
  delivery: ChannelOutboxDeliveryResult;
  /** Present only when this process performed the physical provider call. */
  result?: FeishuCapabilityResult;
}

/**
 * One Feishu mutation equals one semantic Outbox row. requestId is accepted
 * for tracing only and deliberately excluded from the identity: runner/model
 * retries allocate a fresh UUID and must not repeat the provider operation.
 */
export async function deliverFeishuCapabilityMutation(
  input: DeliverFeishuCapabilityMutationInput,
): Promise<FeishuCapabilityMutationDelivery> {
  const payload = {
    operation: input.request.operation,
    params: input.request.params ?? {},
  };
  const identity = semanticChannelOutboxIdentity({
    route: input,
    kind: 'mutation',
    payload,
  });
  const ordinal = stableChannelOutboxOrdinal(identity);
  const idempotencyKey = `${input.turnRunId}:${identity}`;
  // The physical provider request carries a Feishu uuid derived from this
  // durable row identity: a replay of the same row (ambiguous ACK, process
  // restart within the hour) can never post a second message. The broker
  // passes the same request object to `execute`, so the uuid travels with it
  // without becoming part of the payload hash.
  if (
    (input.request.operation === 'send_card' ||
      input.request.operation === 'reply_text') &&
    input.request.providerUuid === undefined
  ) {
    input.request.providerUuid = feishuCapabilityUuid(idempotencyKey);
  }
  const projectsCard =
    input.request.operation === 'send_card' ||
    (input.request.operation === 'edit_message' &&
      input.request.params?.card !== undefined);
  let providerResult: FeishuCapabilityResult | undefined;
  const delivery = await deliverChannelOutboxItem({
    provider: input.provider,
    accountId: input.accountId,
    sourceJid: input.sourceJid,
    chatId: input.chatId,
    rootId: input.rootId,
    threadId: input.threadId,
    turnRunId: input.turnRunId,
    ordinal,
    kind: 'mutation',
    payload,
    idempotencyKey,
    owner: input.owner,
    leaseMs: input.leaseMs,
    now: input.now,
    afterPersist: input.afterPersist,
    // No worker reclaims capability rows: a provider "retry later" (HTTP 429)
    // must end failed instead of an orphaned, never-retained retry_wait row.
    retryWaitPolicy: 'fail',
    delivery: {
      mode: 'single',
      send: async () => {
        try {
          providerResult = await withFeishuPreAcceptanceRetry(input.execute);
        } catch (error) {
          const rejection =
            error instanceof DefinitiveFeishuCapabilityError
              ? error
              : (definitiveFeishuPreAcceptanceFailure(error) ??
                definitiveFeishuHttpRejection(error));
          if (rejection) {
            const retryAt =
              rejection.retryAfterMs === undefined
                ? undefined
                : new Date(
                    new Date(input.now?.() ?? Date.now()).getTime() +
                      rejection.retryAfterMs,
                  ).toISOString();
            throw new DefinitiveChannelDeliveryError(rejection.message, {
              cause: rejection,
              retryAt,
            });
          }
          throw error;
        }
        if (projectsCard) {
          const { data, cardWatermarkMs } = providerResult;
          // Only the public result is returned to the runner.
          providerResult = { operation: providerResult.operation, data };
          const messageId =
            data && typeof data === 'object' && 'messageId' in data
              ? data.messageId
              : undefined;
          // A successful API response without a message ID cannot establish
          // an addressable card receipt. The delivery layer fences it as
          // uncertain and never creates a local delivered projection.
          return {
            providerMessageId: typeof messageId === 'string' ? messageId : '',
            chatProjection: input.chatProjection && {
              ...input.chatProjection,
              providerWatermarkMs: cardWatermarkMs,
            },
          };
        }
        return {
          // Legacy connector APIs do not expose a uniform mutation receipt.
          // Persist a deterministic ACK only after the operation returned
          // successfully; an exception after `sending` remains uncertain.
          providerMessageId: syntheticChannelProviderAck({
            turnRunId: input.turnRunId,
            ordinal,
            payloadHash: channelPayloadHash({ payload, providerResult }),
          }),
        };
      },
    },
  });
  return { delivery, result: providerResult };
}
