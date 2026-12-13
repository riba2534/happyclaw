import crypto from 'node:crypto';
import type { ChannelAccount, ChannelProvider } from './types.js';
import {
  createChannelAccount,
  getDefaultChannelAccount,
  getAllRegisteredGroups,
  getLegacyChannelAccount,
  setRegisteredGroup,
  updateChannelAccount,
  updateChannelAccountAuthStatus,
} from './db.js';
import { getChannelFromJid } from './channel-prefixes.js';
import { parseChannelAddress } from './channel-address.js';
import {
  channelAccountSecretRef,
  deleteChannelAccountSecret,
  loadChannelAccountSecret,
  saveChannelAccountSecret,
  type ChannelAccountSecret,
} from './channel-account-secrets.js';
import { logger } from './logger.js';

export function ensureLegacyDefaultChannelAccount(input: {
  ownerUserId: string;
  provider: ChannelProvider;
  name: string;
  secret: ChannelAccountSecret;
  enabled: boolean;
}): ChannelAccount {
  const backfillLegacyBindings = (account: ChannelAccount): ChannelAccount => {
    for (const [jid, group] of Object.entries(getAllRegisteredGroups())) {
      if (
        group.created_by !== input.ownerUserId ||
        group.channel_account_id ||
        getChannelFromJid(jid) !== input.provider ||
        parseChannelAddress(jid)?.legacy !== true
      ) {
        continue;
      }
      setRegisteredGroup(jid, {
        ...group,
        channel_account_id: account.id,
      });
    }
    return account;
  };

  const existing = getLegacyChannelAccount(input.ownerUserId, input.provider);
  if (existing) return backfillLegacyBindings(existing);
  const currentDefault = getDefaultChannelAccount(
    input.ownerUserId,
    input.provider,
  );
  const id = crypto.randomUUID();
  const secretRef = channelAccountSecretRef(id);
  saveChannelAccountSecret(secretRef, input.secret);
  try {
    return backfillLegacyBindings(
      createChannelAccount({
        id,
        owner_user_id: input.ownerUserId,
        provider: input.provider,
        name: input.name,
        secret_ref: secretRef,
        enabled: input.enabled,
        is_default: currentDefault == null,
        is_legacy_default: true,
        auth_mode:
          input.provider === 'wechat' || input.provider === 'whatsapp'
            ? 'qr_session'
            : input.provider === 'telegram' || input.provider === 'discord'
              ? 'bot_token'
              : 'credentials',
        auth_status: 'authorized',
      }),
    );
  } catch (error) {
    deleteChannelAccountSecret(secretRef);
    throw error;
  }
}

/**
 * Account options edited in the channel-account settings. A legacy config
 * holds at most a copy from when it seeded the account, and the legacy routes
 * resave that copy on every write, so a legacy save cannot tell a change from
 * a stale value: an account that has the option keeps its own.
 */
const ACCOUNT_OPTION_KEYS: Partial<Record<ChannelProvider, readonly string[]>> =
  {
    feishu: ['domain', 'escalation'],
    telegram: ['streamingMode'],
    dingtalk: ['streamingMode'],
    discord: ['streamingMode'],
  };

/**
 * Compatibility write path for old /api/config/user-im/:provider and legacy
 * global Feishu config routes. The legacy config replaces the credentials it
 * manages; the account's own options survive, and a Feishu re-save for the
 * same appId carries forward an auto-learned ownerOpenId so the next DM
 * cannot re-claim the bot. Feishu open_ids are per app, so changing appId
 * drops ownerOpenId.
 */
export function syncDefaultChannelAccountCredentials(input: {
  ownerUserId: string;
  provider: ChannelProvider;
  name: string;
  secret: ChannelAccountSecret;
  enabled: boolean;
}): ChannelAccount {
  const account = ensureLegacyDefaultChannelAccount(input);
  let current: ChannelAccountSecret | null = null;
  try {
    current = loadChannelAccountSecret(account.secret_ref);
  } catch (err) {
    // An unreadable/corrupt secret is about to be replaced; log and proceed.
    logger.warn(
      { err, accountId: account.id, provider: input.provider },
      'Failed to load existing channel account secret before credential sync; overwriting',
    );
  }
  const secret: ChannelAccountSecret = { ...input.secret };
  for (const key of ACCOUNT_OPTION_KEYS[input.provider] ?? []) {
    if (current?.[key] !== undefined) secret[key] = current[key];
  }
  if (input.provider === 'feishu' && !secret.ownerOpenId?.trim()) {
    const currentAppId = current?.appId?.trim();
    const nextAppId = secret.appId?.trim();
    const previousOwner = current?.ownerOpenId?.trim();
    if (
      previousOwner &&
      currentAppId &&
      nextAppId &&
      currentAppId === nextAppId
    ) {
      secret.ownerOpenId = previousOwner;
    }
  }
  saveChannelAccountSecret(account.secret_ref, secret);
  updateChannelAccountAuthStatus(account.id, 'authorized');
  return (
    updateChannelAccount(account.id, input.ownerUserId, {
      enabled: input.enabled,
    }) ?? account
  );
}
