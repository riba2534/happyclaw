import './load-env.js'; // 必须最先执行：加载 .env 到 process.env，供后续模块（config/web 等）读取
import { ChildProcess, execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';

import {
  ASSISTANT_NAME,
  CONTAINER_IMAGE,
  CONTAINER_MEMORY_LIMIT,
  DATA_DIR,
  GROUPS_DIR,
  STORE_DIR,
  CONVERSATION_AGENT_ARCHIVE_DAYS,
  TIMEZONE,
  isDockerAvailable,
} from './config.js';
import { resolveOomLoopAction } from './container-memory-limit.js';
import { detectImageMimeType } from './image-detector.js';
import {
  classifyImSendFailure,
  ImDeliveryPhaseError,
  imSendFailurePolicy,
  isUncertainAfterAcceptImError,
  retryUnscopedImSend,
  type ImSendFailureRef,
  preAcceptImDeliveryError,
} from './im-send-retry-policy.js';
import { createIpcSendDeduplicator } from './ipc-send-dedup.js';
import { writeExclusiveIpcResult } from './ipc-exclusive-result.js';
import {
  DEFAULT_IPC_WATCHER_FALLBACK_MS,
  IpcWatcherManager,
  resolveScopedIpcRoots,
  type IpcProcessScope,
} from './ipc-watcher-manager.js';
import { pruneIdleIpcNamespaces } from './ipc-namespace-prune.js';
import { RouterCursorPersistence } from './router-cursor-persistence.js';
import {
  deliverTextAndLocalImages,
  prepareLocalImages,
  type PreparedLocalImage,
} from './im-local-attachments.js';
import {
  acknowledgeIpcReplyTurn,
  decideAssistantPrimaryProjection,
  isGenuineReplyResult,
  occupiesPrimaryReplyDeliverySlot,
  resolveHeldReplyDbText,
  setIpcReplyInputTurn,
  shouldSkipRetryAfterLateError,
  wasGenuineReplyDeliveredForInput,
  type IpcReplyTurnTracker,
} from './reply-delivery.js';
import {
  ActiveTurnOutputRegistry,
  TurnOutputCoordinator,
  type TurnMessageDeliveryRole,
} from './turn-output-coordinator.js';
import { preserveUnacknowledgedProactiveFinal } from './proactive-final-recovery.js';
import {
  canDeleteAcknowledgedIpcSource,
  resolveHostIpcLogicalChatJid,
  MEDIA_ROUTE_UNAVAILABLE_ERROR,
  NATIVE_ROUTE_UNAVAILABLE_ERROR,
  QUIET_RUN_MEDIA_HELD_ERROR,
  routeHostIpcOutput,
} from './host-ipc-output-router.js';
import { resolveBoundWorkspaceJid } from './workspace-attribution.js';
import {
  resolveCompatibleChannelBatchAnchor,
  resolveForwardBundleBatchAnchor,
} from './forward-bundle-batch.js';
import {
  buildInterruptedReply,
  buildSteeredReply,
  buildStoppedReply,
  stripRedundantCompletionPreamble,
} from './reply-finalization.js';
export { buildInterruptedReply } from './reply-finalization.js';
import {
  hasUnfinishedProactiveOutput,
  resolveTurnOutcome,
} from './turn-outcome.js';
import { finalizeChannelCardAfterDelivery } from './channel-card-finalization.js';
import { persistUncertainStreamingDelivery } from './channel-streaming-uncertainty.js';
import { resolveContainerOutputInputTurnId } from './channel-output-correlation.js';
import { SteeringTransitionRegistry } from './steering-transition.js';
import {
  isProviderAcknowledgeableInputId,
  selectBatchProcessingIndicatorOwners,
  type ProcessingIndicatorInput,
  type ProcessingIndicatorOwner,
} from './processing-indicator-batch.js';
import {
  channelOutboxFailureDetail,
  channelRejectionAgentGuidance,
  describeChannelDeliveryFailure,
  feishuCardStaticFallbackText,
  feishuCardUncertainCause,
  rememberChannelOutboxFailure,
  withChannelFailureReason,
  type ChannelDeliveryFailureDetail,
} from './channel-delivery-failure.js';
import { setImDownloadRootResolver } from './im-downloader.js';
import { escapeFeishuPanelInline } from './feishu-cards/sections.js';
import {
  inQueueOrder,
  isCancelledInput,
  resolveFollowUpMode,
} from './follow-up-policy.js';
import {
  discardStartupTypedIpcDeliveries,
  isIpcInputPayloadFilename,
  isIpcTaskResultFile,
} from './ipc-delivery-recovery.js';
import {
  DeferredOutOfBandCursorLedger,
  hasEarlierCursorMessage,
  hasUncoveredCursorMessageThrough,
  settlesIpcReceipts,
} from './delivery-cursor.js';
import {
  backfillSystemMainModelBinding,
  installSystemMainModelConfigResolver,
} from './model-binding-backfill.js';
import {
  AvailableGroup,
  ContainerInput,
  ContainerOutput,
  runContainerAgent,
  runHostAgent,
  runAgentWithModelFallback,
  runnerLivenessFor,
  willClearSessionOnProviderSwitch,
  writeGroupsSnapshot,
} from './container-runner.js';
import {
  decideStuckRunnerRecovery,
  resolveRunnerCpuActivity,
} from './stuck-runner-recovery.js';
import { parseStuckRunnerForceRestartMs } from './stuck-runner-config.js';
import { resolveFeishuCliBoundAccountId } from './feishu-cli-runtime.js';
import { isValidWorkspaceFolderName } from './workspace-folder.js';
import {
  accountFailureNotice,
  PROVIDER_CONTEXT_OVERFLOW_USER_NOTICE,
  resolveProviderFailureClass,
} from './provider-failure.js';
import { isProviderQuotaControlOutput } from './provider-quota-observation.js';
import {
  closeDatabase,
  deleteExpiredSessions,
  getExpiredSessionIds,
  ensureChatExists,
  excludeMessageFromHistoryRecovery,
  ensureUserHomeGroup,
  getAllChats,
  getAllChatJids,
  getAllRegisteredGroups,
  hasContainerModeGroups,
  getJidsByFolder,
  getLastGroupSync,
  getRegisteredGroup,
  getAgentBuilderInputMessage,
  getMessageChannelTurnContext,
  getMessage,
  listInboundMessagesById,
  cancelPendingInboundMessage,
  getMessageCursor,
  learnFeishuDirectChatMode,
  getUserById,
  getMessagesSince,
  getMessagesSinceBounded,
  resolveMessageCursorSequence,
  getRouterCursorRows,
  persistRouterState,
  getRouterStateByPrefix,
  deleteRouterState,
  getUserHomeGroup,
  getUserPinnedSessions,
  forceActiveAdminRuntimesToHost,
  initDatabase,
  listUsers,
  setLastGroupSync,
  setRegisteredGroup,
  setRouterState,
  setSession,
  deleteSession,
  deleteWorkspaceSessions,
  storeMessageDirect,
  updateLatestMessageTokenUsage,
  updateChatName,
  createAgent,
  getAgent,
  updateAgentStatus,
  updateAgentLastImJid,
  archiveInactiveConversationAgents,
  deleteCompletedAgents,
  getAgentStatusMap,
  deleteImGroupRecord,
  markAllRunningTaskAgentsAsError,
  upsertSubagentCheckpoint,
  listSubagentCheckpointsForInputs,
  pruneSubagentCheckpoints,
  markStaleSpawnAgentsAsError,
  listActiveConversationAgents,
  getSession,
  getSessionAgentIdentity,
  getAgentProfileForWorkspace,
  getWorkspaceInteractionMode,
  getWorkspaceProcessVisibility,
  getLastAgentMessageIdForTurn,
  pruneOrphanMessageIngestSequences,
  pruneOrphanTurnTraces,
  getSessionInteractionMode,
  setSessionInteractionMode,
  listAgentsByJid,
  getGroupsByOwner,
  getMessagesPage,
  cleanupOldDailyUsage,
  cleanupOldBillingAuditLog,
  getImContextBinding,
  getImContextBindingByRootMessageId,
  upsertImContextBinding,
  touchImContextBindingActivity,
  updateAgentContextInfo,
  backfillEmptyAllowlistsForChannelAccount,
  getChannelMount,
  setChannelMountChangeListener,
  migrateAgentProfileAutoCompactWindow,
  getChannelAccount,
  listChannelAccountsForUser,
  listEnabledChannelAccounts,
  updateChannelAccountAuthStatus,
  updateChannelAccountStatus,
  cancelQueuedFollowUpsAtCutoff,
  moveMessagesToIngestTail,
  cancelQueuedFollowUp,
  withdrawQueuedFollowUp,
  listQueuedChannelFollowUps,
  listQueuedAutomationFollowUps,
  claimNextQueuedFollowUpBatch,
  getQueuedFollowUp,
  getQueuedFollowUpChatJids,
  listQueuedFollowUps,
  moveQueuedFollowUp,
  prioritizeQueuedFollowUp,
  releaseQueuedFollowUp,
  releaseQueuedFollowUpBatch,
  restorePromotingFollowUpBatch,
  setMessageFollowUp,
  toLocalMonthString,
  updateQueuedFollowUpContent,
} from './db.js';
import {
  createWorkspaceMemory,
  forgetWorkspaceMemory,
  getWorkspaceMemory,
  getWorkspaceMemorySnapshot,
  searchWorkspaceMemory,
  summarizeMemorySnapshotForLog,
  updateWorkspaceMemory,
  WorkspaceMemoryServiceError,
} from './memory-service.js';
import { type WorkspaceMemoryMutationContext } from './memory-store.js';
import {
  isHappyClawBootstrapTurn,
  isHappyClawOwnerProfileRuntimeStructurallyEligible,
} from './happyclaw-bootstrap.js';
import {
  acknowledgeHappyClawOwnerIntroduction,
  claimHappyClawOwnerIntroduction,
  clearHappyClawOwnerPreferredAddress,
  getHappyClawOwnerProfileProjection,
  OwnerProfileStoreError,
  setHappyClawOwnerPreferredAddress,
  skipHappyClawOwnerIntroduction,
  type HappyClawOwnerProfileProjection,
} from './owner-profile-store.js';
import {
  buildWorkspaceMemoryUpdateInput,
  isWorkspaceMemoryMutation,
  isWorkspaceMemoryOwnerTurn,
  workspaceMemoryWriteRejection,
} from './workspace-memory-ipc.js';
import {
  isTrustedOwnerClaimSource,
  isWorkspaceOwnerImSender,
  isWorkspaceOwnerInput,
  type WorkspaceOwnerIdentityLookup,
} from './workspace-owner-identity.js';
import {
  grantWorkspaceMemoryTurnToCurrentRunner,
  verifyAndConsumeWorkspaceMemoryMutation,
  verifyWorkspaceMemoryCapability,
} from './workspace-memory-capability.js';
import {
  buildSessionMountUpdate,
  buildDetachedWorkspaceUpdate,
  buildNativeThreadWorkspaceUpdate,
  buildWorkspaceMountUpdate,
  hasRemainingThreadMapMount,
  isBindableSession,
  isNativeContextContainer,
  unbindChannelMount,
  attachDefaultChannelAccountMount,
  normalizeChannelBindingPolicy,
  upgradeNativeContextChannelMount,
  injectChannelMountRuntimePort,
} from './channel-mount-service.js';
import { isThreadMapCapableChat } from './im-channel-capabilities.js';
// feishu.js deprecated exports are no longer needed; imManager handles all connections
import { imManager } from './im-manager.js';
import {
  reconcileChannelReliabilityOnStartup,
  startChannelReliabilityRecoveryLoop,
} from './channel-reliability-recovery.js';
import {
  deliverChannelOutboxItem,
  reconcileChannelOutboxDeliveries,
  type ChannelOutboxDeliveryOutcome,
} from './channel-outbox-delivery.js';
import {
  ActiveChannelOutboxScopeRegistry,
  semanticChannelOutboxIdentity,
  stableChannelOutboxOrdinal,
  syntheticChannelProviderAck,
  type ActiveChannelOutboxScope,
} from './channel-outbox-runtime-scope.js';
import {
  cancelChannelTurnRunById,
  cancelRetryWaitChannelTurnsForInputs,
  completeRecoveredChannelTurnRun,
  EXPLICIT_STOP_REASON,
  finalizeStreamingCardRecord,
  getStreamingCardRecord,
  cancelStaleRetryWaitChannelTurns,
  getChannelInboxByExternalMessage,
  getPrimaryStreamingCardForTurn,
  listNonterminalChannelTurnRuns,
  cleanupChannelReliability,
  hasDeliveredChannelImageWithContentHash,
  getDeliveredChannelOutboxForTurn,
  getFailedChannelOutboxForTurn,
  getChannelOutboxItem,
  markFeishuCapacityReplacementDelivered,
  getChannelTurnRun,
  getUncertainChannelOutboxForTurn,
  CHANNEL_RELIABILITY_TERMINAL_STATUSES,
  type ChannelOutboxItem,
} from './channel-reliability-store.js';
import { prepareWeChatTextChunks } from './wechat-outbound.js';
import { deliverFeishuScopedText } from './feishu-scoped-text-delivery.js';
import { ChannelTurnRuntime } from './channel-turn-runtime.js';
import {
  createChannelInboundRouter,
  hasExplicitChannelBinding as hasExplicitChannelBindingForRoute,
  type ChannelInboundRoutingDeps,
} from './channel-inbound-routing.js';
import {
  resolveInputChannelReplySource,
  resolveOutputChannelReplySource,
  resolveBatchChannelReplySource,
  selectChannelReplyBatch,
} from './channel-reply-source.js';
import { migrateLegacyWhatsAppAuthDir } from './whatsapp-auth.js';
import {
  canonicalizeWhatsAppConversationJid,
  resolveWhatsAppConversationAliasFromGroups,
} from './whatsapp-jid.js';
import {
  appendStreamingSessionAnswer,
  getChannelType,
  closeStreamingSessionWithoutAnswer,
  isStreamingSessionSettled,
  type StreamingSession,
  type ChannelMessageDeliveryOptions,
} from './im-channel.js';
import {
  PROACTIVE_TAIL_INTERRUPTION_NOTICE,
  type ProactiveTurnEnding,
  buildInteractionTextOutboxPayload,
  isProactiveControlPlaneSuccess,
  projectProgressForWeb,
  projectSdkStreamEventForWeb,
  proactiveClosingNote,
  publishesFrameworkAnswer,
  resolveFrozenIpcInteractionMode,
  resolveRuntimeInteractionMode,
  shouldResolveFrameworkPrimaryAnswer,
  shouldSendProactiveTailInterruptionNotice,
  usesNativeMessagePresentation,
} from './workspace-interaction-runtime.js';
import {
  resolveSourceInteractionMode,
  selectSourceInteractionModePrefix,
  sessionInteractionModeChanged,
} from './channel-interaction-mode.js';

import {
  channelConversationJid,
  parseChannelAddress,
} from './channel-address.js';
import {
  matchesChannelAccountAuthorization,
  matchesChannelPairTarget,
} from './channel-admission.js';
import {
  registerStreamingSession,
  unregisterStreamingSession,
  hasActiveStreamingSession,
  abortAllStreamingSessions,
  registerMessageIdMapping,
  getStreamingSession,
  StreamingCardController,
} from './feishu-streaming-card.js';
import {
  findSessionsBySpec,
  findWorkspaceBySpec,
  formatContextMessages,
  formatWorkspaceList,
  formatSystemStatus,
  resolveBoundChatTarget,
  resolveLocationInfo,
  resolveSessionTarget,
  checkImOwnerCommand,
  isDirectMessageJid,
  OWNER_REQUIRED_IM_COMMANDS,
  TRUSTED_OWNER_GROUP_IM_COMMAND_REJECTION,
  type BoundChatTarget,
  type ImOwnerCheckOptions,
  type WorkspaceInfo,
} from './im-command-utils.js';
import { runModelCommand } from './im-model-command.js';
import { sortSessionsForList } from './session-order.js';
import { resolveImGroupDefaults } from './im-group-defaults.js';
import { canSendCrossGroupMessage as canSendCrossGroupMessagePure } from './cross-group-acl.js';
import { resolveIpcDeliveryTargetGroup } from './ipc-delivery-routing.js';
import { invalidateSessionCache, type WebDeps } from './web-context.js';
import {
  isWebOriginTurn,
  notifyWebTurn,
  type WebTurnNotice,
} from './web-push.js';
import { StreamingBuffer } from './streaming-buffer.js';
import { resolveEffectiveAgentProfile } from './agent-profile-runtime.js';
import {
  AgentBuilderTurnRegistry,
  agentBuilderTurnScope,
  getAgentBuilderRuntimeRejection,
  isAgentBuilderOwnerInput,
  isAutomationTurnInput,
  ownerImIdFromDirectConversationJid,
  ownerImIdFromPersistedSender,
  resolveTrustedDirectOwnerUpgrade,
  type DelegationTurn,
} from './agent-builder-turn-auth.js';
import {
  ActiveChannelTurnRegistry,
  channelTurnScope,
} from './channel-turn-registry.js';
import type {
  FeishuCapabilityOperation,
  FeishuCapabilityRequest,
} from './feishu-capability.js';
import { isFeishuCapabilityMutation } from './feishu-capability.js';
import { deliverFeishuCapabilityMutation } from './feishu-capability-outbox.js';
import {
  applyObservedFeishuCardUpdate,
  feishuCardProjectionTarget,
  flushFeishuCardProjections,
} from './feishu-card-projection.js';
import {
  discardPreparedAgentDraft,
  getAgentCapabilityCatalogForBuilder,
  getAgentBuilderDraftForBuilder,
  getAgentProfileForBuilder,
  listAgentProfilesForBuilder,
  prepareAgentBuilderDraft,
  publishAgentBuilderDraft,
  type AgentBuilderActor,
} from './agent-builder.js';
import {
  loadChannelAccountSecret,
  saveChannelAccountSecret,
} from './channel-account-secrets.js';
import {
  ensureLegacyDefaultChannelAccount,
  syncDefaultChannelAccountCredentials,
} from './channel-account-migration.js';
import { resolveChannelAccountFallbackWorkspace } from './channel-account-routing.js';
import { testChannelAccountCredentials } from './channel-account-connectivity.js';
import { hasAgentProfilePrompts } from './agent-profile-prompts.js';
import { toRunnerAgentProfile } from './runner-agent-profile.js';
import { listOtherActiveUsers } from './single-user-host-guard.js';
import {
  isAdminHostOnlyEffective,
  isSingleUserHost,
} from './deployment-mode.js';
import {
  assignWorkspaceRootDirIfNew,
  ensureWorkspaceDirs,
  getWorkspaceRootOccupancy,
  setWorkspaceRootResolver,
  workspaceDirOf,
} from './workspace-dir.js';
import { getRootForNewWorkspaces } from './workspace-root.js';
import {
  getFeishuProviderConfigWithSource,
  getTelegramProviderConfig,
  getTelegramProviderConfigWithSource,
  getUserFeishuConfig,
  getUserTelegramConfig,
  getUserQQConfig,
  getUserWeChatConfig,
  getUserDingTalkConfig,
  getUserDiscordConfig,
  getUserWhatsAppConfig,
  getSystemSettings,
  getLegacySystemAutoCompactWindow,
  saveUserFeishuConfig,
  saveFeishuOwnerOpenId,
  saveUserTelegramConfig,
  saveUserWeChatConfig,
} from './runtime-config.js';
import type {
  FeishuConnectConfig,
  TelegramConnectConfig,
  QQConnectConfig,
  WeChatConnectConfig,
  DingTalkConnectConfig,
  DiscordConnectConfig,
  WhatsAppConnectConfig,
} from './im-manager.js';
import {
  GroupQueue,
  type IpcDeliveryReceipt,
  type IpcDeliveryTarget,
  type MessageRetrySnapshot,
  type IpcPrePublishAdmission,
} from './group-queue.js';
import {
  createAutomationCore,
  listAcknowledgedAutomationRuns,
} from './automation-service.js';
import { setAutomationService } from './routes/automations.js';
import {
  AutomationError,
  type AutomationActor,
  type AutomationRunOutcome,
  type AutomationScheduler,
} from './automation-contract.js';
import type { AutomationIpcRequest } from './automation.js';
import {
  AutomationTurnTracker,
  automationRunIdOf,
  cancelAutomationInputs,
  isAutomationRunSilenced,
  createAutomationRuntimeDeps,
  deriveAutomationActor,
  handleAutomationIpc,
  isAutomationIpcType,
  isLegacyTaskIpcType,
  LEGACY_TASK_IPC_ERROR,
  automationCardTitle,
  isAutomationRunLive,
  isEndedAutomationInput,
  rememberRecoveredAutomationRun,
  setAutomationRuntimeService,
  settleAutomationRun,
  withAutomationRunContext,
} from './automation-runtime.js';
import {
  checkBillingAccessFresh,
  formatBillingAccessDeniedMessage,
  runScheduledSubscriptionExpiry,
  isBillingEnabled,
  getUserConcurrentContainerLimit,
  reconcileMonthlyUsage,
} from './billing.js';
import { recordUsageEvent } from './usage-service.js';
import { InputUsageProjection } from './input-usage-projection.js';
import { ProactiveProgressCarry, TurnTraceTracker } from './turn-trace.js';
import {
  AgentProfile,
  ChannelMessageMeta,
  ChannelTurnContext,
  MessageCursor,
  NewMessage,
  RegisteredGroup,
  InteractionMode,
  ProcessVisibility,
  StreamEvent,
  SubAgent,
  ChannelAccount,
  FollowUpMode,
  QueuedFollowUp,
  FollowUpActionResult,
  MessageSourceKind,
  MessageFinalizationReason,
} from './types.js';
import {
  buildNativeThreadRouteJid,
  resolveNativeThreadContext,
  type NativeThreadContext,
} from './channel-native-context.js';
import { resolveChannelConversationKind } from './channel-conversation-kind.js';
import {
  resolveFeishuConversationPlan,
  type ActiveFeishuContext,
  type FeishuConversationPlan,
} from './feishu-conversation-policy.js';
import { isUnknownFeishuSenderAllowed } from './im-audience-policy.js';
import { applyFeishuTransportIssue } from './channel-account-transport.js';
import {
  isSenderAdmittedByGroupPolicy,
  mentionImId,
  type ChannelCommandMention,
} from './im-group-audience.js';
import { normalizeFeishuBrand } from './feishu-domain.js';
import { logger } from './logger.js';
import { checkOwnerActive } from './owner-gate.js';
import {
  canExecuteOnHost,
  HOST_EXECUTION_FORBIDDEN_ERROR,
} from './host-execution-policy.js';
import {
  parseContainerConfig,
  validateOwnerAdditionalMounts,
} from './mount-security.js';
import {
  agentIdOfJid,
  ensureAgentDirectories,
  isInternalOnlyAgentOutput,
  isRealpathInside,
  isSystemMaintenanceNoise,
  stripAgentInternalTags,
  sessionClaudeDir,
  stripVirtualJidSuffix,
} from './utils.js';
import { normalizeImageAttachment } from './message-attachments.js';
import { inlineStoredImage } from './attachment-store.js';
import { runStorageRetention } from './storage-retention.js';
import {
  startWebServer,
  broadcastToWebClients,
  broadcastNewMessage,
  broadcastContextUsage,
  broadcastTyping,
  broadcastStreamEvent,
  observeSessionBackgroundTaskStreamEvent,
  finalizeSessionBackgroundTasksOnRunnerExit,
  broadcastAgentStatus,
  broadcastTitleGenerating,
  broadcastBillingUpdate,
  broadcastWhatsAppStatus,
  broadcastChannelAccountStatus,
  shutdownTerminals,
  shutdownWebServer,
  getActiveStreamingTexts,
  clearStreamingSnapshot,
  broadcastAutomationEvent,
  broadcastWorkItemEvent,
  broadcastFollowUpUpdate,
  broadcastMessageTrace,
  broadcastUsageLimitWait,
  getSessionLiveActivity,
} from './web.js';
import {
  handleSessionInspectIpc,
  isSessionInspectIpcType,
  type SessionInspectDeps,
} from './session-inspect-service.js';
import { ProactiveCommentaryRelay } from './process-commentary.js';
import {
  copiesGroupMessage,
  decideTeamInbound,
  teamInputFrameOf,
  readTeamInput,
  type TeamInboundDecision,
} from './team-gate.js';
import {
  admitDelegatedWorkerInput,
  isBlockedDelegatedWorker,
  restoreCancelledWorkerAnswer,
  countOpenWorkItems,
  followupCopyIdsOf,
  endDelegatingRequests,
  failDelegatedWorkerRun,
  handleWorkIpc,
  isDelegatedReportInput,
  isWorkIpcType,
  mayRunTeamMode,
  onTeamMessageStored,
  teamRouteStillHolds,
  reconcileAllTeamGroups,
  reconcileDelegatedWorkItems,
  reconcileTeamGroup,
  resolveTeamGroup,
  resolveTeamRole,
  resumePendingTeamReplies,
  runnerWorkMode,
  teamLaneOf,
  teamGateDeps,
  teamInputItemFor,
  teamIpcRefusal,
  type TeamGroupContext,
} from './work-item-service.js';
import {
  deliverTeamReplyThroughOutbox,
  laneJidOf,
  setWorkItemRuntimeHooks,
  type TeamReplyOutcome,
  type TeamReplyRequest,
} from './work-item-runtime.js';
import type { TeamRole } from './work-items.js';
import { installSkillForUser, deleteSkillForUser } from './routes/skills.js';
import { skillMutationTurnRejection } from './skill-ipc-authorization.js';
import {
  getUsageLimitWait,
  takeSessionHistoryReinjection,
} from './runtime-state-store.js';
import {
  CAPABILITY_CHANGE_HISTORY_INTRO,
  invalidateSessionAfterRunnerExit,
} from './capability-runtime-mutation.js';
import {
  armUsageLimitResume,
  bindUsageLimitWaitHost,
  endUsageLimitWait,
  formatUsageLimitResumeTime,
  formatUsageLimitWaitNotice,
  listPendingUsageLimitWaits,
  rearmUsageLimitWaitsAfterRestart,
} from './usage-limit-wait.js';
import { verifyPairingCode } from './telegram-pairing.js';
import { sdkQuery } from './sdk-query.js';
import {
  executeSessionReset,
  executeFreshWindowReset,
  FRESH_WINDOW_FAILURE_REPLY,
  FRESH_WINDOW_SUCCESS_REPLY,
  setAfterSessionReset,
} from './commands.js';
import {
  captureWorkspaceSnapshot,
  formatFreshWindowHandoff,
} from './fresh-window.js';
import {
  reconcileSessionWorktrees,
  resolveWorkspaceProjectRoot,
} from './session-worktree.js';
import {
  claimOwner,
  claimOwnerFromMention,
  releaseOwner,
  addToAllowlist,
  removeFromAllowlist,
  persistGroupUpdate,
} from './group-owner.js';
import { buildRecentConversationHistoryContext } from './conversation-history.js';
import {
  buildSubagentCheckpointContext,
  SUBAGENT_CHECKPOINT_RETENTION_MS,
} from './subagent-checkpoint.js';
import {
  collectKnownReferenceAttachmentIndexes,
  collectReferencedMessageIds,
  formatMessages as formatPromptMessages,
} from './message-prompt.js';
export { escapeXml } from './message-prompt.js';

/**
 * The agent's view of a batch: an automation input carries its run context,
 * and inputs released from the durable queue together keep its order.
 */
export function formatMessages(
  ...[messages, options]: Parameters<typeof formatPromptMessages>
): string {
  // Team inputs carry their header (candidate, assignment, follow-up, report)
  // as a hidden item the formatter frames the escaped body with.
  return formatPromptMessages(
    withAutomationRunContext(inQueueOrder(messages)),
    {
      ...options,
      frameOf: teamInputFrameOf,
    },
  );
}

/**
 * Inputs no person typed: automation runs, team-mode inputs the host
 * composed, and prompts of the retired
 * scheduled tasks that are only kept for history. They never wake a
 * usage-limit wait or vouch for an IM owner.
 */
function isUnattendedInput(message: NewMessage): boolean {
  return (
    automationRunIdOf(message) !== null ||
    message.source_kind === 'work_item_input' ||
    message.source_kind === 'scheduled_task_prompt' ||
    !!message.task_id
  );
}

/**
 * Inputs that are history, not work: legacy 定时任务 prompts (never replayed)
 * and automation inputs whose run is no longer live in the database (settled,
 * cancelled, its automation or session deleted, billing denied), including
 * after a restart. They are consumed so nothing executes them; the rest is
 * returned in order. Every path that takes a batch for a runner goes
 * through this.
 */
function dropNonReplayableInputs(
  laneJid: string,
  messages: NewMessage[],
): NewMessage[] {
  const stale = messages.filter(isEndedAutomationInput);
  if (stale.length === 0) return messages;
  for (const message of stale) {
    completeOutOfBandMessage(laneJid, {
      timestamp: message.timestamp,
      id: message.id,
      sequence: message.ingest_sequence,
    });
  }
  const staleIds = new Set(stale.map((message) => message.id));
  return messages.filter((message) => !staleIds.has(message.id));
}

/** A reply card; an automation run's card carries the automation's name. */
function createReplyStreamingSession(
  ...[jid, onCardCreated, lifecycle, inputId]: Parameters<
    typeof imManager.createStreamingSession
  >
): ReturnType<typeof imManager.createStreamingSession> {
  const title = automationCardTitle(inputId);
  return imManager.createStreamingSession(
    jid,
    onCardCreated,
    lifecycle,
    inputId,
    title ? { title } : undefined,
  );
}

/** An automation input consumed without a terminal of its own. */
const UNSETTLED_RUN_OUTCOME: AutomationRunOutcome = {
  status: 'interrupted',
  error: '运行在产生结果前结束',
};

/** The automation run of the input `messageId` among `messages`, or null. */
function automationRunIdForInput(
  messages: readonly NewMessage[],
  messageId: string,
): string | null {
  const message = messages.find((candidate) => candidate.id === messageId);
  return message ? automationRunIdOf(message) : null;
}
import { scanHostMarketplaces } from './plugin-importer.js';
import { expandMessagesIfNeeded } from './plugin-expander-core.js';
import { makeExpandContext } from './plugin-expander-context.js';
import type { ExpandContext } from './plugin-expander-context.js';
import { persistPluginExpansion } from './plugin-expander-store.js';

// Export the resolved zone (not raw TZ) so children share the scheduler clock
process.env.TZ = TIMEZONE;

const GROUP_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const execFileAsync = promisify(execFile);
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9_-]+$/;
const OOM_EXIT_RE = /code 137/;

function buildWebTraceUrl(
  folder: string | undefined,
  turnId?: string,
): string | null {
  const base =
    process.env.HAPPYCLAW_WEB_URL ||
    process.env.PUBLIC_BASE_URL ||
    process.env.WEB_BASE_URL;
  if (!base || !folder) return null;
  const url = new URL(`/chat/${encodeURIComponent(folder)}`, base);
  if (turnId) url.searchParams.set('turn', turnId);
  url.searchParams.set('trace', '1');
  return url.toString();
}

/**
 * Feed a stream event into a Feishu streaming card controller.
 * Centralizes the event → card mapping for both main and sub-agent handlers.
 */
export function feedStreamEventToCard(
  session: StreamingSession,
  se: StreamEvent,
  accumulatedText: string,
  traceUrl?: string | null,
): void {
  if (traceUrl && session instanceof StreamingCardController) {
    session.setTraceUrl(traceUrl);
  }
  switch (se.eventType) {
    case 'text_delta':
      if (se.text) session.append(accumulatedText);
      break;
    case 'thinking_delta':
      // 子 Agent（SDK Task）的思考带 parentToolUseId，在 task 面板独立呈现；
      // 混入主卡思考面板会反复重新激活 thinking 态并污染内容（Web 端
      // applyStreamEvent 与服务端快照均已隔离，此处对齐）。
      if (se.parentToolUseId) break;
      if (se.text) {
        session.appendThinking(se.text);
      } else if (!accumulatedText) {
        // Only call setThinking() when no text was appended
        // (appendThinking already sets thinking=true and triggers card creation)
        session.setThinking();
      }
      break;
    case 'tool_use_start':
      if (se.toolUseId && se.toolName) {
        // Tool-only/model-reasoning turns may legally emit no text_delta for
        // minutes. Create the primary projection from deterministic host
        // activity instead of leaving the user with no card until Result.
        session.setThinking();
        session.startTool(se.toolUseId, se.toolName);
        // Feishu streaming card wants richer metadata (skillName / nested /
        // raw toolInput for AskUserQuestion). Attach separately so the
        // StreamingSession union's common signature stays tight.
        if (
          session instanceof StreamingCardController &&
          (se.skillName || se.isNested || se.toolInput)
        ) {
          session.setToolMeta(se.toolUseId, {
            skillName: se.skillName,
            isNested: se.isNested,
            toolInput: se.toolInput,
          });
        }
        const label = se.skillName ? `技能 ${se.skillName}` : se.toolName;
        session.setSystemStatus(`正在使用 ${label}…`);
        session.pushRecentEvent(`🔄 ${label}`);
      }
      break;
    case 'tool_use_end':
      if (se.toolUseId) {
        const info = session.getToolInfo(se.toolUseId);
        session.endTool(se.toolUseId, false);
        if (info) session.pushRecentEvent(`✅ ${info.name}`);
      }
      break;
    case 'tool_result': {
      // Surface the (truncated + sanitized) tool output in the timeline so the
      // card shows *what* a tool returned, aligning with Claude Code's trace.
      if (se.toolResult) {
        const resultInfo = se.toolUseId
          ? session.getToolInfo(se.toolUseId)
          : undefined;
        const toolLabel = resultInfo?.name
          ? `\`${resultInfo.name.replace(/[`\r\n]/g, ' ')}\` `
          : '';
        // Tool output is untrusted text inside card Markdown: escape tags,
        // mentions, pipes and line breaks, and cut on code points.
        const resultPreview = escapeFeishuPanelInline(
          Array.from(se.toolResult).slice(0, 120).join(''),
        );
        session.pushRecentEvent(
          `↳ <font color='grey'>结果</font> ${toolLabel}${resultPreview}`,
        );
      }
      break;
    }
    case 'tool_progress':
      if (se.toolUseId && se.toolInputSummary) {
        session.updateToolSummary(se.toolUseId, se.toolInputSummary);
      }
      // AskUserQuestion 等工具的结构化输入（questions/options）经 tool_progress
      // 的 toolInput 字段下发（非 toolInputSummary，因流式 tool_use_start 时 input 恒空）。
      // 写入 tc.toolInput 以驱动飞书 ASK 面板渲染，与 Web 端 applyStreamEvent 对齐。
      if (
        se.toolUseId &&
        se.toolInput &&
        session instanceof StreamingCardController
      ) {
        session.setToolMeta(se.toolUseId, { toolInput: se.toolInput });
      }
      break;
    case 'status':
      if (se.statusText && se.statusText !== 'interrupted') {
        session.setThinking();
        session.setSystemStatus(
          se.statusText === 'requesting'
            ? '正在处理…'
            : se.statusText === 'compacting'
              ? '正在整理上下文…'
              : se.statusText,
        );
      }
      break;
    case 'hook_started':
      session.setHook({
        hookName: se.hookName || '',
        hookEvent: se.hookEvent || '',
      });
      break;
    case 'hook_response':
      if (se.hookName) {
        session.pushRecentEvent(`✅ Hook: ${se.hookName}`);
      }
      session.setHook(null);
      break;
    case 'todo_update':
      if (se.todos) session.setTodos(se.todos);
      break;
    case 'task_start':
      if (se.toolUseId) {
        session.setThinking();
        const label = se.taskDescription
          ? `Task: ${se.taskDescription.slice(0, 40)}`
          : 'Task';
        if (session instanceof StreamingCardController) {
          session.updateTask(se.toolUseId, {
            title: se.taskDescription || se.toolInputSummary || 'Task',
            status: 'running',
            subagentType: se.subagentType,
            summary: se.summary,
          });
        }
        session.startTool(se.toolUseId, label);
        session.setSystemStatus(
          se.taskDescription
            ? `正在执行任务：${se.taskDescription.slice(0, 80)}`
            : '正在执行子任务…',
        );
        session.pushRecentEvent(`🚀 ${label}`);
      }
      break;
    case 'task_progress': {
      const id = se.toolUseId || se.taskId;
      if (id && session instanceof StreamingCardController) {
        session.updateTask(id, {
          title: se.taskDescription || 'Task',
          status: 'running',
          subagentType: se.subagentType,
          lastToolName: se.lastToolName,
          summary: se.summary || se.taskSummary,
        });
      }
      if (se.summary)
        session.pushRecentEvent(`🔄 Task: ${se.summary.slice(0, 60)}`);
      break;
    }
    case 'task_updated': {
      const id = se.toolUseId || se.taskId;
      if (id && session instanceof StreamingCardController) {
        const patchStatus = se.taskPatch?.status;
        session.updateTask(id, {
          status:
            patchStatus === 'completed'
              ? 'completed'
              : patchStatus === 'failed' ||
                  patchStatus === 'killed' ||
                  patchStatus === 'stopped' ||
                  patchStatus === 'aborted'
                ? 'error'
                : se.taskPatch?.is_backgrounded
                  ? 'backgrounded'
                  : 'running',
          summary:
            se.summary || se.taskPatch?.description || se.taskPatch?.error,
        });
      }
      break;
    }
    case 'task_notification':
      if (se.toolUseId || se.taskId) {
        const id = se.toolUseId || se.taskId || '';
        if (session instanceof StreamingCardController) {
          session.updateTask(id, {
            status: se.taskStatus === 'completed' ? 'completed' : 'error',
            summary: se.taskSummary || se.summary,
          });
        }
        session.endTool(id, false);
        const label = se.taskSummary
          ? `Task: ${se.taskSummary.slice(0, 40)}`
          : 'Task 完成';
        session.pushRecentEvent(`✅ ${label}`);
      }
      break;
    case 'hook_progress':
      // Update hook state (no card push needed — card already shows hook indicator)
      session.setHook({
        hookName: se.hookName || '',
        hookEvent: se.hookEvent || '',
      });
      break;
    case 'usage':
      if (se.usage) session.patchUsageNote(se.usage);
      break;
    case 'usage_progress':
      // The Web's live totals; a card shows the settled usage only.
      break;
    case 'permission_denied': {
      // A denied tool call is a real signal (the agent wanted to do something
      // it wasn't allowed to) — render it in red so it stands out from the
      // grey routine-event stream instead of being buried as plain text.
      const pd = se.permissionDenied;
      const toolName = pd?.toolName || se.toolName || '';
      const reason = pd?.reason || pd?.message || se.summary || '';
      const toolPart = toolName ? ` \`${toolName}\`` : '';
      const reasonPart = reason
        ? ` <font color='grey'>${reason.slice(0, 80)}</font>`
        : '';
      session.pushRecentEvent(
        `🚫 <text_tag color='red'>权限拒绝</text_tag>${toolPart}${reasonPart}`,
      );
      break;
    }
    case 'memory_recall':
    case 'compact_boundary':
    case 'notification':
    case 'prompt_suggestion':
      if (se.summary || se.title) {
        // memory_recall / compact_boundary carry the matched memory or the
        // pre-compaction summary in `detail`; surface it (clamped) after the
        // headline so the runtime trace shows *what* was recalled/compacted,
        // not just that it happened.
        const detail = se.detail
          ? ` <font color='grey'>${se.detail.slice(0, 120)}</font>`
          : '';
        session.pushRecentEvent(
          `${se.title || se.eventType}: ${(se.summary || '').slice(0, 80)}${detail}`,
        );
      }
      if (se.eventType === 'compact_boundary') {
        session.setSystemStatus(se.summary || '上下文已压缩');
      }
      break;
    case 'context_audit':
      // Context audits describe HappyClaw/Claude runtime wiring. Keep them in
      // service logs for operators, but never leak framework internals into a
      // user's conversation or streaming card.
      if (se.contextAudit?.warnings?.length) {
        logger.warn(
          { warnings: se.contextAudit.warnings },
          'Agent context audit warning',
        );
      }
      break;
    case 'raw_sdk_event':
      if (se.displayLevel === 'primary') {
        session.pushRecentEvent(
          `${se.title || se.rawType || 'SDK'}: ${(se.summary || '').slice(0, 80)}`,
        );
      }
      break;
    case 'init':
      // Internal signal, no card display needed
      break;
  }
}

let registeredGroups: Record<string, RegisteredGroup> = {};
let lastAgentTimestamp: Record<string, MessageCursor> = {};
// Recovery-safe cursor: only advances when an agent actually finishes processing.
// Startup recovery uses this to detect IPC-injected but unprocessed messages.
let lastCommittedCursor: Record<string, MessageCursor> = {};
// Every write to either map must mark the entry dirty so saveState() persists it.
const routerCursorPersistence = new RouterCursorPersistence();
const deferredOutOfBandCursors = new DeferredOutOfBandCursorLedger();

/** Set both cursors directly (no max-merge) and persist. */
function setCursors(jid: string, cursor: MessageCursor): void {
  const resolved = resolveMessageCursorSequence(cursor, jid);
  lastAgentTimestamp[jid] = resolved;
  lastCommittedCursor[jid] = resolved;
  routerCursorPersistence.markDirty('next_pull', jid);
  routerCursorPersistence.markDirty('committed', jid);
  saveState();
}

/**
 * Advance only the next-pull cursor (lastAgentTimestamp) so the next poll
 * skips this message; lastCommittedCursor stays put so recovery still
 * detects unprocessed earlier messages on crash.
 *
 * Use for plugin-expander system replies that are delivered out-of-band
 * (no agent involvement) when the same batch still has earlier user
 * messages destined for the agent. Without this, a crash between the
 * reply commit and the agent finishing processing of the earlier
 * messages would lose them (#18 P2-bug-2).
 *
 * Comparison uses the host-assigned ingest sequence. Legacy cursors retain
 * the old `(timestamp,id)` fallback only until load/first use upgrades them.
 */
function advanceNextPullCursorOnly(
  jid: string,
  candidate: MessageCursor,
): void {
  candidate = resolveMessageCursorSequence(candidate, jid);
  const current = lastAgentTimestamp[jid];
  const target =
    current && isCursorAfter(current, candidate) ? current : candidate;
  lastAgentTimestamp[jid] = target;
  routerCursorPersistence.markDirty('next_pull', jid);
  saveState();
}

/**
 * Advance cursors to `candidate`, never regressing behind existing position.
 *
 * Comparison uses the host-assigned ingest sequence so provider clocks and
 * random IDs cannot regress the cursor. Pre-fix, only timestamps were compared, so a `/cmd`
 * reply that ran `setCursors` to (T,m2) followed by the agent processing
 * a plain m1 with the same timestamp T would call `advanceCursors(T,m1)`
 * → cursor regressed to m1 → next poll re-read m2 and reply re-fired.
 */
function advanceCursors(jid: string, candidate: MessageCursor): void {
  candidate = resolveMessageCursorSequence(candidate, jid);
  const currentPull = lastAgentTimestamp[jid];
  lastAgentTimestamp[jid] =
    currentPull && isCursorAfter(currentPull, candidate)
      ? currentPull
      : candidate;
  const currentCommitted = lastCommittedCursor[jid];
  lastCommittedCursor[jid] =
    currentCommitted && isCursorAfter(currentCommitted, candidate)
      ? currentCommitted
      : candidate;
  routerCursorPersistence.markDirty('next_pull', jid);
  routerCursorPersistence.markDirty('committed', jid);
  saveState();
}

function rewindNextPullCursorToCommitted(jid: string): void {
  lastAgentTimestamp[jid] = lastCommittedCursor[jid] || EMPTY_CURSOR;
  routerCursorPersistence.markDirty('next_pull', jid);
  saveState();
}

function commitIpcDeliveryReceipts(receipts: IpcDeliveryReceipt[]): void {
  const touchedJids = new Set<string>();
  for (const receipt of receipts) {
    advanceCursors(receipt.chatJid, receipt.cursor);
    touchedJids.add(receipt.chatJid);
  }
  for (const jid of touchedJids) {
    flushDeferredOutOfBandMessages(jid);
  }
}

/** Advance host-side provider coalescing ownership when the runner reports
 * that a queued IPC turn—not merely an accepted future turn—became current. */
function bindRunnerActiveIpcCoverage(
  runnerJid: string,
  receipts: IpcDeliveryReceipt[] | undefined,
): void {
  if (!receipts?.length) return;
  const coveredCursors = receipts
    .flatMap((receipt) => receipt.coveredCursors ?? [receipt.cursor])
    .map((cursor) => ({ ...cursor }))
    .sort((a, b) => {
      if (a.sequence !== undefined && b.sequence !== undefined) {
        return a.sequence - b.sequence;
      }
      if (a.timestamp !== b.timestamp)
        return a.timestamp < b.timestamp ? -1 : 1;
      if (a.id === b.id) return 0;
      return a.id < b.id ? -1 : 1;
    });
  if (coveredCursors.length === 0) return;
  const queryId = queue.getActiveQueryId(runnerJid);
  if (!queryId) return;
  queue.setCurrentQueryCoverage(runnerJid, queryId, {
    coveredCursors,
    cursor: coveredCursors[coveredCursors.length - 1],
  });
}

function hasEarlierPendingMessage(
  jid: string,
  candidate: MessageCursor,
): boolean {
  const sinceCursor = lastCommittedCursor[jid] || EMPTY_CURSOR;
  const resolvedCandidate = resolveMessageCursorSequence(candidate, jid);
  if (
    hasEarlierCursorMessage(
      getMessagesSince(jid, sinceCursor),
      resolvedCandidate,
    )
  ) {
    return true;
  }
  const queuedPending = listQueuedFollowUps(jid).filter((item) =>
    isCursorAfter(
      {
        timestamp: item.timestamp,
        id: item.id,
        sequence: item.ingest_sequence,
      },
      sinceCursor,
    ),
  );
  return hasEarlierCursorMessage(queuedPending, resolvedCandidate);
}

function createIpcDeliveryTarget(
  chatJid: string,
  messages: Array<{
    timestamp: string;
    id: string;
    ingest_sequence?: number;
    source_jid?: string;
    chat_jid?: string;
  }>,
): IpcDeliveryTarget | undefined {
  if (messages.length === 0) return undefined;
  const unique = new Map<
    string,
    { timestamp: string; id: string; sequence?: number; sourceJid?: string }
  >();
  for (const message of messages) {
    const candidateSourceJid = message.source_jid ?? message.chat_jid;
    const cursor = {
      timestamp: message.timestamp,
      id: message.id,
      sequence: message.ingest_sequence,
      ...(candidateSourceJid && getChannelType(candidateSourceJid)
        ? { sourceJid: candidateSourceJid }
        : {}),
    };
    unique.set(
      cursor.sequence !== undefined
        ? `sequence:${cursor.sequence}`
        : `${cursor.timestamp}\u0000${cursor.id}`,
      cursor,
    );
  }
  const coveredCursors = [...unique.values()].sort((a, b) => {
    if (a.sequence !== undefined && b.sequence !== undefined) {
      return a.sequence - b.sequence;
    }
    if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });
  return {
    chatJid,
    coveredCursors,
    cursor: coveredCursors[coveredCursors.length - 1],
  };
}

function hasUncoveredPendingMessage(receipt: IpcDeliveryReceipt): boolean {
  const sinceCursor = lastCommittedCursor[receipt.chatJid] || EMPTY_CURSOR;
  const covered =
    receipt.coveredCursors && receipt.coveredCursors.length > 0
      ? receipt.coveredCursors
      : [receipt.cursor];
  return hasUncoveredCursorMessageThrough(
    getMessagesSince(receipt.chatJid, sinceCursor),
    resolveMessageCursorSequence(receipt.cursor, receipt.chatJid),
    covered.map((cursor) => ({
      ...cursor,
      sequence: resolveMessageCursorSequence(cursor, receipt.chatJid).sequence,
    })),
  );
}

/** Complete an out-of-band reply/drop without crossing earlier work that an
 * active runner accepted but has not receipted yet. */
function completeOutOfBandMessage(jid: string, candidate: MessageCursor): void {
  candidate = resolveMessageCursorSequence(candidate, jid);
  if (hasEarlierPendingMessage(jid, candidate)) {
    advanceNextPullCursorOnly(jid, candidate);
    deferredOutOfBandCursors.defer(jid, candidate);
  } else {
    advanceCursors(jid, candidate);
    flushDeferredOutOfBandMessages(jid);
    flushAcknowledgedIpcForJid(jid);
  }
}

/** Complete stored inputs (rows carrying their own `ingest_sequence`) out of
 * band, in ingest order. A cursor names its position `sequence` instead, so
 * this signature refuses one; pass cursors to completeOutOfBandCursors. */
function completeOutOfBandMessages(
  jid: string,
  messages: ReadonlyArray<{
    timestamp: string;
    id: string;
    ingest_sequence?: number;
    sequence?: never;
  }>,
): void {
  completeOutOfBandCursors(
    jid,
    messages.map((message) => ({
      timestamp: message.timestamp,
      id: message.id,
      sequence: message.ingest_sequence,
    })),
  );
}

/** Complete cursors out of band, in ingest order. A stored row names its
 * position `ingest_sequence` instead, so this signature refuses one; pass rows
 * to completeOutOfBandMessages. */
function completeOutOfBandCursors(
  jid: string,
  cursors: ReadonlyArray<MessageCursor & { ingest_sequence?: never }>,
): void {
  const ordered = [...cursors].sort((a, b) => {
    if (a.sequence !== undefined && b.sequence !== undefined) {
      return a.sequence - b.sequence;
    }
    return a.timestamp === b.timestamp
      ? a.id.localeCompare(b.id)
      : a.timestamp.localeCompare(b.timestamp);
  });
  for (const cursor of ordered) completeOutOfBandMessage(jid, cursor);
}

function flushDeferredOutOfBandMessages(jid: string): void {
  deferredOutOfBandCursors.flush(
    jid,
    (cursor) => hasEarlierPendingMessage(jid, cursor),
    (cursor) => advanceCursors(jid, cursor),
  );
}

function flushAcknowledgedIpcForJid(jid: string): void {
  queue.flushAcknowledgedIpcDeliveries(jid, commitIpcDeliveryReceipts);
}

function clearPersistedIpcDeliveriesForChats(chatJids: Set<string>): number {
  if (chatJids.size === 0) return 0;
  const ipcRoot = path.join(DATA_DIR, 'ipc');
  let removed = 0;
  const visit = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const filepath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(filepath);
        continue;
      }
      if (!entry.isFile() || !isIpcInputPayloadFilename(entry.name)) continue;
      try {
        const payload = JSON.parse(fs.readFileSync(filepath, 'utf8')) as {
          receipt?: { chatJid?: unknown };
        };
        const chatJid = payload.receipt?.chatJid;
        if (typeof chatJid === 'string' && chatJids.has(chatJid)) {
          fs.unlinkSync(filepath);
          removed++;
        }
      } catch (err) {
        logger.warn(
          { filepath, err },
          'Failed to inspect persisted IPC delivery during recovery',
        );
      }
    }
  };
  visit(ipcRoot);
  return removed;
}
let runnerSupervisorRunning = false;
let ipcWatcherRunning = false;
let shuttingDown = false;
/** Fires automations; started after startup recovery, stopped first on shutdown. */
let automationScheduler: AutomationScheduler | null = null;

let ipcWatcherManager: IpcWatcherManager | null = null;
/** JIDs already persisted by the shutdown handler — prevents finally blocks from duplicating. */
const shutdownSavedJids = new Set<string>();

const queue = new GroupQueue();
/** Live state `session_list` / `session_get` read besides the database. */
const sessionInspectDeps: SessionInspectDeps = {
  queueStatus: () => queue.getStatus(),
  liveActivity: getSessionLiveActivity,
};
const EMPTY_CURSOR: MessageCursor = { timestamp: '', id: '', sequence: 0 };
const terminalWarmupInFlight = new Set<string>();
const STUCK_RUNNER_CHECK_INTERVAL_MS = 30_000;
const STUCK_RUNNER_IDLE_MS = 3 * 60 * 1000;
// Recovery grace ceiling. IPC-injected work measures this
// against its dedicated debt clock so ordinary runner output cannot postpone
// the ceiling; other candidates use their uninterrupted idle age (#618).
const STUCK_RUNNER_FORCE_RESTART_MS = parseStuckRunnerForceRestartMs(
  process.env.STUCK_RUNNER_FORCE_RESTART_MINUTES,
);

// OOM auto-recovery: consecutive OOM (exit code 137) exits per session, keyed
// `folder#agentId` and persisted as router_state `oom_exits:<key>`. After
// OOM_AUTO_RESET_THRESHOLD consecutive OOMs the session is reset.
const consecutiveOomExits: Record<string, number> = {};
const OOM_AUTO_RESET_THRESHOLD = 2;

function recordSessionOomExit(key: string): number {
  const count = (consecutiveOomExits[key] || 0) + 1;
  consecutiveOomExits[key] = count;
  setRouterState(`oom_exits:${key}`, String(count));
  logger.warn(
    { key, consecutive: count, threshold: OOM_AUTO_RESET_THRESHOLD },
    'OOM exit detected (code 137)',
  );
  return count;
}

function clearSessionOomExits(key: string): void {
  if (!consecutiveOomExits[key]) return;
  delete consecutiveOomExits[key];
  deleteRouterState(`oom_exits:${key}`);
}

type ReplyRouteAdmission = (
  sourceJid: string | null,
  inputTurnId: string,
  inputCursor?: MessageCursor,
  coveredInputs?: Array<{ id: string; sourceJid?: string }>,
  receipt?: IpcDeliveryReceipt,
) => IpcPrePublishAdmission | false;
const activeRouteAdmissions = new Map<string, ReplyRouteAdmission>();
type ChannelTurnActivationRequest = {
  inputTurnId: string;
  queryRunId: string;
  activationSequence: number;
  runnerInstanceId: string;
};
const activeChannelTurnActivators = new Map<
  string,
  (request: ChannelTurnActivationRequest) => void
>();

function createChannelTurnActivator(options: {
  scope: string;
  queueJid: string;
  initialInputId: string;
  initialQueryRunId: string | null;
  resolveContext: (inputTurnId: string) => ChannelTurnContext | undefined;
  isCompleted: (inputTurnId: string) => boolean;
}): (request: ChannelTurnActivationRequest) => void {
  let runnerId: string | null = null;
  let sequence = 0;
  let inputId = options.initialInputId;
  const retiredInputIds = new Set<string>();
  return (request) => {
    // A can report idle before its queued B file is drained, and C can then
    // reserve a new query. B retains the identity of its own publication.
    const admittedQueryId =
      request.inputTurnId === options.initialInputId
        ? options.initialQueryRunId
        : queue.getPublishedIpcQueryId(options.queueJid, request.inputTurnId);
    if (!admittedQueryId || request.queryRunId !== admittedQueryId) {
      throw new Error('Channel activation belongs to a superseded query.');
    }
    if (
      runnerId === request.runnerInstanceId &&
      (request.activationSequence <= sequence ||
        retiredInputIds.has(request.inputTurnId))
    ) {
      throw new Error('Channel activation was superseded by a newer input.');
    }
    if (options.isCompleted(request.inputTurnId)) {
      throw new Error('Channel input has already completed.');
    }
    const context = options.resolveContext(request.inputTurnId);
    if (runnerId !== request.runnerInstanceId) {
      retiredInputIds.clear();
    } else if (inputId !== request.inputTurnId) {
      retiredInputIds.add(inputId);
    }
    // Non-Feishu inputs clear or replace the old binding only when the runner
    // really starts them, never when they are merely queued on the host.
    bindActiveChannelTurn(options.scope, request.inputTurnId, context);
    runnerId = request.runnerInstanceId;
    sequence = request.activationSequence;
    inputId = request.inputTurnId;
  };
}

function activateRequestedChannelTurn(
  data: Record<string, unknown>,
  sourceGroup: string,
  ipcAgentId: string,
): void {
  if (
    typeof data.requestId !== 'string' ||
    !SAFE_REQUEST_ID_RE.test(data.requestId) ||
    typeof data.inputTurnId !== 'string' ||
    typeof data.queryRunId !== 'string' ||
    typeof data.runnerInstanceId !== 'string' ||
    !Number.isSafeInteger(data.activationSequence) ||
    Number(data.activationSequence) < 1 ||
    !verifyAndConsumeWorkspaceMemoryMutation(
      { groupFolder: sourceGroup, agentId: ipcAgentId },
      data,
      data.mutationSignature,
    )
  ) {
    throw new Error('Invalid or expired channel turn activation.');
  }
  const scope = channelTurnScope(sourceGroup, ipcAgentId);
  const activate = activeChannelTurnActivators.get(scope);
  if (!activate) throw new Error('Channel runner is no longer active.');
  activate(data as unknown as ChannelTurnActivationRequest);
}

function invokeActiveRouteAdmission(
  folder: string,
  sourceJid: string | null,
  receipt: IpcDeliveryReceipt | undefined,
  runtimeAgentId?: string,
): IpcPrePublishAdmission | false {
  if (!receipt) return false;
  const admission = activeRouteAdmissions.get(
    channelTurnScope(folder, runtimeAgentId),
  );
  return admission
    ? admission(
        sourceJid,
        receipt.deliveryId,
        receipt.cursor,
        (receipt.coveredCursors ?? [receipt.cursor]).map((cursor) => ({
          id: cursor.id,
          sourceJid: cursor.sourceJid,
        })),
        receipt,
      )
    : false;
}

// Exact active-turn trackers shared with the independent IPC watcher. Keeping
// only the currently running object avoids stale timestamps/message-id reuse
// across later turns and sibling JIDs that share one folder.
const activeIpcReplyTurnTrackers = new Map<string, IpcReplyTurnTracker>();

// Foreground send_message(progress/final) joins the one host-owned primary
// reply instead of creating an independent provider message. Bindings are
// exact to (workspace/agent scope, immutable input turn).
// Internal runaway-loop fuse, deliberately not configurable. It is a process
// safety invariant rather than a product policy or quota for the model to spend.
const MAX_REPLIES_PER_TURN = 20;
const activeTurnOutputs = new ActiveTurnOutputRegistry(MAX_REPLIES_PER_TURN);
/** Progress of proactive turns whose failed attempt will run again. */
const proactiveProgressCarry = new ProactiveProgressCarry();

/**
 * Per-turn reply fuse shared by every user-visible IPC delivery path.
 *
 * `send_message`, `send_image`, `send_file` and `feishu_send_card` all spend
 * the same budget through `recordDeliveredUtterance`, so they must all consult
 * it before delivering. Gating only one of them lets the unchecked paths drain
 * the budget silently and then refuse the single path that does check.
 *
 * A delivery without an `inputTurnId` is never blocked: it is not recorded
 * against a turn either, so it spends nothing.
 */
function canDeliverTurnUtterance(
  sourceGroup: string,
  ipcAgentId: string,
  inputTurnId: unknown,
): boolean {
  if (typeof inputTurnId !== 'string' || !inputTurnId) return true;
  return activeTurnOutputs.canDeliverUtterance({
    scopeKey: channelTurnScope(sourceGroup, ipcAgentId),
    inputTurnId,
  });
}

/**
 * Count a delivery as speech of its turn: it spends the reply fuse, and an
 * automation run that sent something does not end as a quiet one. A Proactive
 * turn is also acknowledged by it, so a later runner error does not replay the
 * input. An Assistant turn still owes its answer: such an error replays it,
 * and the artifact is sent again.
 */
function recordTurnUtterance(
  sourceGroup: string,
  ipcAgentId: string,
  inputTurnId: unknown,
): void {
  if (typeof inputTurnId !== 'string' || !inputTurnId) return;
  activeTurnOutputs.recordDeliveredUtterance({
    scopeKey: channelTurnScope(sourceGroup, ipcAgentId),
    inputTurnId,
  });
}

/**
 * Store what send_image or send_file sent on a chat message and show it. The
 * message belongs to its turn, like a send_message text: a Proactive turn that
 * sends nothing after it hangs its progress there.
 */
function storeAgentAttachmentMessage(
  chatJid: string,
  content: string,
  attachment: object,
  inputTurnId: unknown,
): void {
  const attachments = JSON.stringify([attachment]);
  const turnId =
    typeof inputTurnId === 'string' && inputTurnId ? inputTurnId : undefined;
  const timestamp = new Date().toISOString();
  ensureChatExists(chatJid);
  const id = storeMessageDirect(
    crypto.randomUUID(),
    chatJid,
    'happyclaw-agent',
    ASSISTANT_NAME,
    content,
    timestamp,
    true,
    { attachments, meta: { turnId, sourceKind: 'sdk_send_message' } },
  );
  broadcastNewMessage(chatJid, {
    id,
    chat_jid: chatJid,
    sender: 'happyclaw-agent',
    sender_name: ASSISTANT_NAME,
    content,
    attachments,
    timestamp,
    is_from_me: true,
    turn_id: turnId ?? null,
    session_id: null,
    sdk_message_uuid: null,
    source_kind: 'sdk_send_message',
    finalization_reason: null,
  });
}

// Host-owned current-turn registry. Agent Builder authorization never trusts
// turn/chat/task claims from the runner's writable IPC JSON.
const activeAgentBuilderTurns = new AgentBuilderTurnRegistry();

// Exact credential-free provider context for the user input currently being
// answered. Feishu broker IPC is authorized against this host-owned registry;
// runner-supplied chat/account claims are never trusted.
const activeChannelTurns = new ActiveChannelTurnRegistry();

// Durable output identity for the currently executing channel turn. Runtime
// keys match the IPC routing keys; exact route matching inside the registry
// prevents one thread/account from borrowing another thread's outbox.
const activeChannelOutboxScopes = new ActiveChannelOutboxScopeRegistry();

// ── 卡片挂起完成机制的共享工具 ──
// 挂起卡内各 turn 文本之间的分隔线（最终定稿卡片正文按时间序拼接各 turn）。
const HELD_TURN_DIVIDER = '\n\n---\n\n';
// agent-runner 截断续写触顶放弃时发出的机器状态标记（与
// container/agent-runner/src/index.ts 的 emit 保持字面一致），主进程据此
// 把挂起中的卡片收口，不再等一个永远不会来的 healthy result。
const TRUNCATION_EXHAUSTED_STATUS = 'truncation_continue_exhausted';
// 会话挂起卡 finalizer 注册表（key: virtualChatJid），由 web.ts / IM 注入点
// 在注入成功回调里显式触发。
const activeHeldCardFinalizers = new Map<
  string,
  (sourceJid?: string | null, inputTurnId?: string) => void
>();

interface PreparedFollowUp {
  messages: NewMessage[];
  replies: Array<{ item: QueuedFollowUp; text: string }>;
}

/** The session lane a follow-up's chat JID names. */
function resolveFollowUpRuntime(chatJid: string): {
  baseChatJid: string;
  agentId: string;
  effectiveGroup: RegisteredGroup;
} | null {
  const agentId = agentIdOfJid(chatJid);
  if (!agentId) return null;
  const baseChatJid = stripVirtualJidSuffix(chatJid);
  let group = registeredGroups[baseChatJid] ?? getRegisteredGroup(baseChatJid);
  if (!group) {
    const agent = getAgent(agentId);
    if (agent) {
      group =
        registeredGroups[agent.chat_jid] ?? getRegisteredGroup(agent.chat_jid);
    }
  }
  if (!group) return null;
  return {
    baseChatJid,
    agentId,
    effectiveGroup: resolveEffectiveGroup(group).effectiveGroup,
  };
}

async function prepareFollowUp(
  items: QueuedFollowUp[],
): Promise<PreparedFollowUp> {
  const item = items[items.length - 1];
  const runtime = resolveFollowUpRuntime(item.chat_jid);
  if (!runtime) return { messages: items, replies: [] };
  const expandContext = buildExpandContext(
    item.chat_jid,
    runtime.effectiveGroup,
    runtime.agentId,
  );
  if (!expandContext) return { messages: items, replies: [] };
  const { toSend, replies } = await expandMessagesIfNeeded(
    items,
    expandContext,
    undefined,
    persistPluginExpansion,
  );
  return {
    messages: toSend,
    replies: replies.map((reply) => ({
      item: reply.originalMsg,
      text: reply.text,
    })),
  };
}

async function completeFollowUpReply(
  item: QueuedFollowUp,
  replyText: string,
  opts?: { advanceCursor?: boolean },
): Promise<boolean> {
  const runId = item.delivery_run_id || crypto.randomUUID();
  const deliveryUpdatedAt = new Date().toISOString();
  const sourceJid = item.source_jid || item.chat_jid;
  const followUpRuntime = resolveFollowUpRuntime(item.chat_jid);
  if (!followUpRuntime) return false;
  const delivery = await sendPluginExpanderReply(item.chat_jid, replyText, {
    originalMessageId: item.id,
    groupFolder: followUpRuntime.effectiveGroup.folder,
    imRouteJid: getChannelType(sourceJid) ? sourceJid : null,
    agentId: followUpRuntime.agentId,
  });
  if (!delivery.acknowledged) return false;
  const released = releaseQueuedFollowUp(
    item.chat_jid,
    item.id,
    runId,
    deliveryUpdatedAt,
  );
  if (!released) return false;
  if (opts?.advanceCursor !== false) {
    completeOutOfBandMessage(item.chat_jid, {
      timestamp: item.timestamp,
      id: item.id,
      sequence: item.ingest_sequence,
    });
  }
  broadcastFollowUpUpdate(item.chat_jid, {
    id: item.id,
    delivery_status: 'released',
    delivery_run_id: runId,
    delivery_updated_at: deliveryUpdatedAt,
  });
  if (getChannelType(sourceJid)) {
    await clearStandaloneProcessingIndicator(item.chat_jid, sourceJid, item.id);
  }
  return true;
}

function enqueueReleasedFollowUp(item: QueuedFollowUp): void {
  const runtime = resolveFollowUpRuntime(item.chat_jid);
  if (!runtime) return;
  queue.enqueueTask(item.chat_jid, `follow-up:${item.id}`, async () => {
    return processAgentConversation(runtime.baseChatJid, runtime.agentId);
  });
}

function injectPreparedFollowUp(
  items: QueuedFollowUp[],
  prepared: PreparedFollowUp,
  runId: string,
): 'sent' | 'no_active' | 'cancelled' {
  const item = items[items.length - 1];
  if (items.some((queued) => !getQueuedFollowUp(queued.chat_jid, queued.id))) {
    // A sibling may have been cancelled during prepare/reply awaits. Mirror the
    // prepare-cancel path: restore remaining promoting rows to queued so they
    // stay claimable. Without this, siblings stay stuck in promoting
    // (invisible to getMessagesSince and claimNext) until process restart.
    const remaining = items.filter(
      (queued) =>
        getQueuedFollowUp(queued.chat_jid, queued.id)?.delivery_status ===
        'promoting',
    );
    if (remaining.length > 0 && !restorePromotingFollowUpBatch(remaining)) {
      logger.error(
        {
          chatJid: item.chat_jid,
          messageIds: remaining.map((queued) => queued.id),
          runId,
        },
        'Failed to restore promoting follow-ups after sibling cancel',
      );
    }
    return 'cancelled';
  }
  const linkedAnchor = resolveForwardBundleBatchAnchor(items);
  const sourceJid =
    linkedAnchor?.context.sourceJid || item.source_jid || item.chat_jid;
  const deliveryTarget = createIpcDeliveryTarget(item.chat_jid, items);
  const runtime = resolveFollowUpRuntime(item.chat_jid);
  const channelContext = resolveBatchChannelContext(
    prepared.messages,
    item.chat_jid,
    runtime?.agentId,
  );
  const knownReferencedMessageIds = collectPersistedReferencedMessageIds(
    item.chat_jid,
    prepared.messages,
  );
  const images = collectMessageImages(item.chat_jid, prepared.messages, {
    knownMessageIds: knownReferencedMessageIds,
  });
  if (!runtime) return releaseFollowUpToColdReader(items, runId);
  const interactionBatch = selectRuntimeInteractionBatch(
    prepared.messages,
    runtime.effectiveGroup,
    item.chat_jid,
    getAgent(runtime.agentId)?.kind === 'spawn' ? 'spawn' : 'conversation',
    resolveTeamRole(runtime.agentId),
  );
  // A claimed mixed-mode batch is released intact to the durable cold reader,
  // which selects a compatible prefix without consuming the remainder.
  const result = interactionBatch.hasDeferredMessages
    ? 'no_active'
    : queue.sendMessage(
        item.chat_jid,
        formatMessages(prepared.messages, {
          knownMessageIds: knownReferencedMessageIds,
        }),
        images.length > 0 ? images : undefined,
        (receipt) => {
          if (receipt) {
            activeAgentBuilderTurns.enqueueBatch(
              agentBuilderTurnScope(
                runtime.effectiveGroup.folder,
                runtime.agentId,
              ),
              (receipt.coveredCursors ?? [receipt.cursor]).map((cursor) => ({
                chatJid: receipt.chatJid,
                messageId: cursor.id,
                runtimeTurnId: receipt.deliveryId,
                automationRunId: automationRunIdForInput(
                  prepared.messages,
                  cursor.id,
                ),
              })),
            );
            grantWorkspaceMemoryTurnToCurrentRunner(
              {
                groupFolder: runtime.effectiveGroup.folder,
                agentId: runtime.agentId,
              },
              receipt.deliveryId,
            );
          }
          activeHeldCardFinalizers.get(item.chat_jid)?.(
            sourceJid,
            receipt?.deliveryId,
          );
        },
        sourceJid,
        deliveryTarget,
        channelContext,
        (receipt) =>
          invokeActiveRouteAdmission(
            runtime.effectiveGroup.folder,
            sourceJid,
            receipt,
            runtime.agentId,
          ),
        {
          // The same Feishu CLI identity a cold start would bind (the turn's
          // Feishu account, else the workspace's), so a batch never inherits
          // the identity of whichever Bot started the warm container.
          feishuCliAccountId:
            (runtime.effectiveGroup.executionMode || 'container') ===
            'container'
              ? resolveFeishuCliBoundAccountId({
                  channelContext,
                  workspaceChannelAccountId:
                    runtime.effectiveGroup.channel_account_id,
                })
              : null,
          interactionMode: interactionBatch.interactionMode,
        },
      );

  if (result === 'sent') {
    const deliveryUpdatedAt = new Date().toISOString();
    const released = releaseQueuedFollowUpBatch(
      items,
      runId,
      deliveryUpdatedAt,
    );
    if (!released) {
      logger.error(
        {
          chatJid: item.chat_jid,
          messageIds: items.map((queued) => queued.id),
          runId,
        },
        'Follow-up was injected but its durable queue claim could not be released',
      );
    }
    if (deliveryTarget) {
      queue.setCurrentQueryCoverage(item.chat_jid, runId, deliveryTarget);
      advanceNextPullCursorOnly(item.chat_jid, deliveryTarget.cursor);
    }
    broadcastFollowUpBatchUpdate(
      item.chat_jid,
      released ? items : [],
      runId,
      deliveryUpdatedAt,
    );
    return 'sent';
  }

  return releaseFollowUpToColdReader(items, runId);
}

/**
 * The runner disappeared between preparation and injection. Make the rows
 * visible to the normal cold-start reader so they can be recovered safely.
 */
function releaseFollowUpToColdReader(
  items: QueuedFollowUp[],
  runId: string,
): 'no_active' {
  const item = items[items.length - 1];
  const deliveryUpdatedAt = new Date().toISOString();
  const released = releaseQueuedFollowUpBatch(items, runId, deliveryUpdatedAt);
  broadcastFollowUpBatchUpdate(
    item.chat_jid,
    released ? items : [],
    runId,
    deliveryUpdatedAt,
  );
  enqueueReleasedFollowUp(item);
  return 'no_active';
}

/**
 * Tell clients a queued batch was released. Each row needs its own
 * transition: clients hide queued rows and only reveal one in the transcript
 * when a `released` transition names it, so a bare queue refresh left the
 * released inputs invisible until a full reload.
 */
function broadcastFollowUpBatchUpdate(
  chatJid: string,
  releasedItems: Array<Pick<QueuedFollowUp, 'id'>>,
  runId: string,
  deliveryUpdatedAt: string,
): void {
  if (releasedItems.length === 0) {
    broadcastFollowUpUpdate(chatJid);
    return;
  }
  for (const released of releasedItems) {
    broadcastFollowUpUpdate(chatJid, {
      id: released.id,
      delivery_status: 'released',
      delivery_run_id: runId,
      delivery_updated_at: deliveryUpdatedAt,
    });
  }
}

/**
 * Re-admit group inputs that waited in the durable queue: a `/disallow`, an
 * owner change or a switch to owner_only made while they waited applies to
 * them too. A withdrawn input is cancelled and leaves the visible queue
 * exactly like a user cancel. Private chats are not audience-gated.
 */
function withdrawQueuedInputsOutsideAudience(chatJid: string): void {
  for (const item of listQueuedChannelFollowUps(chatJid)) {
    const sender = queuedInputImSender(item);
    if (!sender) continue;
    const sourceJid = item.source_jid!;
    const conversationJid = channelConversationJid(
      stripVirtualJidSuffix(sourceJid),
    );
    const group =
      registeredGroups[conversationJid] ?? getRegisteredGroup(conversationJid);
    if (isDirectImConversation(conversationJid, group)) continue;
    if (isSenderAllowedInGroup(sourceJid, sender.imId)) continue;
    const withdrawn = withdrawQueuedInput(chatJid, item.id);
    logger.info(
      { chatJid, messageId: item.id, withdrawn },
      'Queued input withdrawn: its sender is no longer in the response audience',
    );
  }
}

/**
 * The channel sender of a queued input, or null when it is not one (Web,
 * scheduled task, system input). Decided by what was persisted with it, not
 * by the chat JID a Web user may also post to: its ChannelTurnContext names
 * the provider; without one only a sender in the provider's own format
 * (`tg:42`, `qq:…`) is a channel sender. Feishu inputs always carry one.
 */
function queuedInputImSender(
  item: QueuedFollowUp,
): { imId: string | undefined } | null {
  const sourceJid = item.source_jid;
  const provider = sourceJid ? getChannelType(sourceJid) : null;
  if (!sourceJid || !provider) return null;
  let imId: string | undefined;
  if (item.source_kind === 'work_item_input') {
    const header = readTeamInput(item.attachments);
    // A team input the host composed from a group message (a follow-up
    // copy, a hand-back) is that person's message: its own sender is the
    // host. Any other (a delegated item's report, riding the chat route of
    // the input that delegated it) is nobody's.
    if (header && !copiesGroupMessage(header)) return null;
    imId = header?.facts?.senderImId;
  } else {
    imId = ownerImIdFromPersistedSender(sourceJid, item.sender) ?? undefined;
  }
  if (item.channel_context) {
    return item.channel_context.provider === provider ? { imId } : null;
  }
  return provider !== 'feishu' && imId ? { imId } : null;
}

/**
 * Withdraw a queued input like a user cancel: it and any forward root it
 * covers leave the queue together. False when it was no longer queued.
 */
function withdrawQueuedInput(chatJid: string, messageId: string): boolean {
  const deliveryUpdatedAt = new Date().toISOString();
  const withdrawn = withdrawQueuedFollowUp(
    chatJid,
    messageId,
    deliveryUpdatedAt,
  );
  if (!withdrawn) return false;
  for (const input of [withdrawn.item, ...withdrawn.coveredRoots]) {
    settleCancelledFollowUp(chatJid, input, deliveryUpdatedAt);
  }
  return true;
}

/**
 * The inputs of a prepared batch that may still run, checked right before
 * the runner starts. A batch of only ended automation inputs does not start:
 * its turns are cancelled and it is committed (null). A run never shares its
 * batch (the reply route key carries its id), so a mixed batch is not
 * expected; if one appears, it runs without the ended inputs and commits as
 * one batch.
 */
function runnableBatchInputs(
  laneJid: string,
  messages: NewMessage[],
  runtimes: Map<string, ChannelTurnRuntime>,
  commitBatch: () => void,
): NewMessage[] | null {
  const runnable = messages.filter(
    (message) => !isEndedAutomationInput(message),
  );
  if (runnable.length === messages.length) return messages;
  if (runnable.length > 0) {
    logger.warn(
      {
        laneJid,
        ended: messages
          .filter((message) => !runnable.includes(message))
          .map((message) => message.id),
      },
      'Batch mixed ended automation inputs with others; running without them',
    );
    return runnable;
  }
  for (const inputTurnId of [...runtimes.keys()]) {
    settleInterruptedChannelTurn(
      runtimes,
      inputTurnId,
      'Automation run ended before its turn started',
    );
  }
  commitBatch();
  return null;
}

/** Queued automation inputs whose run ended leave the queue unexecuted. */
function withdrawQueuedInputsOfEndedRuns(chatJid: string): void {
  for (const item of listQueuedAutomationFollowUps(chatJid)) {
    if (isEndedAutomationInput(item)) withdrawQueuedInput(chatJid, item.id);
  }
}

async function dispatchNextQueuedFollowUp(chatJid: string): Promise<void> {
  const reservedRunId = queue.reserveNextQuery(
    chatJid,
    isBlockedDelegatedWorker,
  );
  if (!reservedRunId) return;
  withdrawQueuedInputsOutsideAudience(chatJid);
  withdrawQueuedInputsOfEndedRuns(chatJid);
  const items = claimNextQueuedFollowUpBatch(chatJid, reservedRunId);
  if (items.length === 0) {
    queue.releaseQueryReservation(chatJid, reservedRunId);
    return;
  }
  const batchCoverage = createIpcDeliveryTarget(chatJid, items);
  if (batchCoverage) {
    queue.setCurrentQueryCoverage(chatJid, reservedRunId, batchCoverage);
  }
  queue.announceReservedQuery(chatJid, reservedRunId);
  for (const queued of items) {
    queued.delivery_run_id = reservedRunId;
    queued.delivery_status = 'promoting';
  }
  broadcastFollowUpUpdate(chatJid);

  let prePublishedIndicatorOwners: ProcessingIndicatorOwner[] = [];
  try {
    const prepared = await prepareFollowUp(items);
    if (items.some((queued) => !getQueuedFollowUp(chatJid, queued.id))) {
      restorePromotingFollowUpBatch(
        items.filter((queued) => getQueuedFollowUp(chatJid, queued.id)),
      );
      broadcastFollowUpUpdate(chatJid);
      queue.releaseQueryReservation(chatJid, reservedRunId, true);
      return;
    }
    // Claimed follow-up rows stay delivery_status='promoting', which
    // getMessagesSince excludes. While prepared.messages (toSend) or earlier
    // replies remain pending, never advance cursors past them; defer those
    // advances until after a successful inject (or full cancel with no
    // remaining agent items), and leave them unadvanced on no_active.
    const deferredFollowUpReplyCursors: MessageCursor[] = [];
    const remainingReplyIds = new Set(
      prepared.replies.map((reply) => reply.item.id),
    );
    const completeFollowUpReplyCursor = (item: QueuedFollowUp): void => {
      remainingReplyIds.delete(item.id);
      const resolvedCursor = resolveMessageCursorSequence(
        {
          timestamp: item.timestamp,
          id: item.id,
          sequence: item.ingest_sequence,
        },
        item.chat_jid,
      );
      const pendingBatchSiblings = [
        ...prepared.messages,
        ...prepared.replies
          .filter((reply) => remainingReplyIds.has(reply.item.id))
          .map((reply) => reply.item),
      ];
      if (hasEarlierCursorMessage(pendingBatchSiblings, resolvedCursor)) {
        deferredFollowUpReplyCursors.push(resolvedCursor);
        return;
      }
      completeOutOfBandMessage(item.chat_jid, resolvedCursor);
    };
    for (const reply of prepared.replies) {
      const completed = await completeFollowUpReply(reply.item, reply.text, {
        advanceCursor: false,
      });
      if (completed) completeFollowUpReplyCursor(reply.item);
      if (!completed) {
        const remaining = items.filter((queued) =>
          getQueuedFollowUp(chatJid, queued.id),
        );
        if (remaining.length > 0 && !restorePromotingFollowUpBatch(remaining)) {
          logger.error(
            {
              chatJid,
              messageIds: remaining.map((queued) => queued.id),
              runId: reservedRunId,
            },
            'Failed to restore queued follow-ups after a plugin reply failure',
          );
        }
        broadcastFollowUpUpdate(chatJid);
        queue.releaseQueryReservation(chatJid, reservedRunId);
        const retryTimer = setTimeout(() => {
          void dispatchNextQueuedFollowUp(chatJid);
        }, 1_000);
        retryTimer.unref();
        return;
      }
    }
    const agentMessageIds = new Set(
      prepared.messages.map((message) => message.id),
    );
    const agentItems = items.filter((queued) => agentMessageIds.has(queued.id));
    if (agentItems.length === 0) {
      queue.releaseQueryReservation(chatJid, reservedRunId, true);
      return;
    }
    prePublishedIndicatorOwners = selectBatchProcessingIndicatorOwners(
      agentItems.map((queued) => ({
        id: queued.id,
        sourceJid: queued.source_jid,
      })),
      getChannelType(chatJid) ? chatJid : null,
    );
    // GroupQueue can announce idle while the old turn's provider cleanup is
    // still settling. The Session's acknowledgement chain orders delete(A)
    // before add(B) without making the hand-off wait for either provider
    // call, so a slow reaction API cannot delay the next batch.
    void clearTrackedProcessingIndicators(chatJid);
    void beginBatchAckReactions(chatJid, prePublishedIndicatorOwners);
    const result = injectPreparedFollowUp(agentItems, prepared, reservedRunId);
    if (result === 'sent') {
      // The active main/agent admission map now owns terminal cleanup.
      prePublishedIndicatorOwners = [];
      if (deferredFollowUpReplyCursors.length > 0) {
        completeOutOfBandCursors(chatJid, deferredFollowUpReplyCursors);
      }
    } else {
      void clearUntrackedBatchAckReactions(
        chatJid,
        prePublishedIndicatorOwners,
      );
      prePublishedIndicatorOwners = [];
    }
    if (result === 'cancelled') {
      const hasSurvivingAgentSibling = agentItems.some((queued) =>
        Boolean(getQueuedFollowUp(chatJid, queued.id)),
      );
      if (
        !hasSurvivingAgentSibling &&
        deferredFollowUpReplyCursors.length > 0
      ) {
        completeOutOfBandCursors(chatJid, deferredFollowUpReplyCursors);
      }
      broadcastFollowUpUpdate(chatJid);
      queue.releaseQueryReservation(chatJid, reservedRunId, true);
    } else if (result !== 'sent') {
      queue.releaseQueryReservation(chatJid, reservedRunId);
    }
  } catch (err) {
    void clearUntrackedBatchAckReactions(chatJid, prePublishedIndicatorOwners);
    prePublishedIndicatorOwners = [];
    const remaining = items.filter((queued) =>
      getQueuedFollowUp(chatJid, queued.id),
    );
    if (remaining.length > 0 && !restorePromotingFollowUpBatch(remaining)) {
      logger.error(
        {
          chatJid,
          messageIds: remaining.map((queued) => queued.id),
          runId: reservedRunId,
        },
        'Failed to restore the remaining queued follow-up batch',
      );
    }
    queue.releaseQueryReservation(chatJid, reservedRunId);
    broadcastFollowUpUpdate(chatJid);
    logger.error(
      { err, chatJid, messageIds: items.map((queued) => queued.id) },
      'Failed to prepare queued follow-up',
    );
    const retryTimer = setTimeout(() => {
      void dispatchNextQueuedFollowUp(chatJid);
    }, 1_000);
    retryTimer.unref();
  }
}

function dispatchQueuedFollowUpFamily(completedChatJid: string): void {
  // A running workspace may be addressed through a sibling Web/IM JID that
  // resolves to the same serialized runner. Try the completing JID first, then
  // every durable queue. reserveNextQuery() atomically lets only the first JID
  // from this runner family claim the next turn.
  const candidates = new Set([
    completedChatJid,
    ...getQueuedFollowUpChatJids(),
  ]);
  for (const chatJid of candidates) {
    void dispatchNextQueuedFollowUp(chatJid);
  }
}

function promoteFollowUp(
  chatJid: string,
  messageId: string,
  expectedRunId: string | null,
): FollowUpActionResult {
  // Resolve the run at click time. A queued card can outlive the run it was
  // created under; explicitly sending it now must behave like a fresh direct
  // steer, not fail because its original run id became stale.
  const activeRunId = queue.getActiveQueryId(chatJid);
  const item = prioritizeQueuedFollowUp(
    chatJid,
    messageId,
    activeRunId ?? expectedRunId,
  );
  if (!item) {
    return { ok: false, message: '这条排队消息已被处理或取消。' };
  }
  broadcastFollowUpUpdate(chatJid);
  if (!activeRunId && endUsageLimitWait(chatJid, 'new_input')) {
    // Sending a parked input now ends its usage-limit wait early.
    releaseQueuedFollowUpsToColdReader(chatJid, {
      enqueue: !queue.hasPendingInputTask(chatJid),
    });
    return {
      ok: true,
      state: 'queued',
      message: '已结束等待，正在重新发送。',
      item,
    };
  }
  if (!activeRunId) {
    dispatchQueuedFollowUpFamily(chatJid);
    // No idle runner took it: none runs for the lane, or the one running is
    // closing. A cold start reads it as its first turn: one already waiting
    // (for a container slot, or behind the closing runner), else a new one.
    if (getQueuedFollowUp(chatJid, messageId)?.delivery_status === 'queued') {
      releaseQueuedFollowUpsToColdReader(chatJid, {
        enqueue: !queue.hasPendingInputTask(chatJid),
      });
    }
    return {
      ok: true,
      state: 'queued',
      message: '当前回复已结束，这条消息将作为下一轮优先发送。',
      item,
    };
  }
  return interruptAndRunFollowUp(chatJid, messageId, activeRunId);
}

function cancelFollowUp(
  chatJid: string,
  messageId: string,
): FollowUpActionResult {
  const deliveryUpdatedAt = new Date().toISOString();
  const item = cancelQueuedFollowUp(chatJid, messageId, deliveryUpdatedAt);
  if (!item) return { ok: false, message: '这条排队消息已被处理或取消。' };
  settleCancelledFollowUp(chatJid, item, deliveryUpdatedAt);
  return { ok: true, state: 'cancelled', message: '已取消排队消息。', item };
}

/** Close, announce and un-indicate an input that left the durable queue. */
function settleCancelledFollowUp(
  chatJid: string,
  item: QueuedFollowUp,
  deliveryUpdatedAt: string,
): void {
  cancelAutomationInputs([item], 'withdrawn');
  closeRetryWaitTurnsForWithdrawnInputs(
    channelTurnScopeForInput(chatJid, item.source_jid),
    [item.id],
    'Queued input cancelled',
  );
  // A resumed turn still owns its slot and wait count until settlement.
  if (listQueuedFollowUps(chatJid).length === 0) {
    if (getUsageLimitWait(chatJid)?.state === 'waiting') {
      endUsageLimitWait(chatJid, 'cancelled');
    }
    restoreCancelledWorkerAnswer(chatJid);
  }
  broadcastFollowUpUpdate(chatJid, {
    id: item.id,
    delivery_status: 'cancelled',
    delivery_run_id: item.delivery_run_id,
    delivery_updated_at: deliveryUpdatedAt,
  });
  const indicatorJid =
    item.source_jid && getChannelType(item.source_jid)
      ? item.source_jid
      : getChannelType(chatJid)
        ? chatJid
        : null;
  if (indicatorJid) {
    void clearStandaloneProcessingIndicator(chatJid, indicatorJid, item.id);
  }
}

function editFollowUp(
  chatJid: string,
  messageId: string,
  content: string,
): FollowUpActionResult {
  const item = updateQueuedFollowUpContent(chatJid, messageId, content);
  if (!item) return { ok: false, message: '这条消息已开始发送，无法再编辑。' };
  broadcastFollowUpUpdate(chatJid);
  return { ok: true, state: 'queued', message: '已更新排队消息。', item };
}

function reorderFollowUp(
  chatJid: string,
  messageId: string,
  direction: 'up' | 'down',
): FollowUpActionResult {
  const item = moveQueuedFollowUp(chatJid, messageId, direction);
  if (!item) return { ok: false, message: '消息顺序已变化，请刷新后重试。' };
  broadcastFollowUpUpdate(chatJid);
  return { ok: true, state: 'queued', message: '已调整排队顺序。', item };
}

// Claude Agent SDK reports both an explicit Stop and a follow-up steer as the
// same `status: interrupted` event. Keep the product intent beside the queue
// interrupt so the stream finalizer can present the two transitions correctly.
// The registry also guards the SDK race where the superseded turn's buffered
// final arrives after interrupt() has already been requested.
const steeringTransitions = new SteeringTransitionRegistry();

function markSteeringInterrupt(chatJid: string): void {
  steeringTransitions.mark(chatJid);
}

function clearSteeringInterrupt(chatJid: string): void {
  steeringTransitions.clear(chatJid);
}

function resolveSteeringInterrupt(chatJid: string, turnId?: string): boolean {
  return steeringTransitions.resolveInterrupted(chatJid, turnId);
}

function interruptAndRunFollowUp(
  chatJid: string,
  messageId: string,
  _expectedRunId: string,
): FollowUpActionResult {
  const first = listQueuedFollowUps(chatJid)[0];
  if (!first || first.id !== messageId) {
    return {
      ok: false,
      state: 'queued',
      message: '为保证消息顺序，只能中断后立即执行队首消息。',
      item: getQueuedFollowUp(chatJid, messageId) ?? undefined,
    };
  }
  const activeRunId = queue.getActiveQueryId(chatJid);
  if (activeRunId) markSteeringInterrupt(chatJid);
  if (!activeRunId || !queue.interruptQuery(chatJid, activeRunId)) {
    clearSteeringInterrupt(chatJid);
    // The query can become idle after the caller observed activeRunId but
    // before this interrupt reaches GroupQueue.  Kick the durable dispatcher
    // so the newly queued steer cannot be stranded in that race window.
    dispatchQueuedFollowUpFamily(chatJid);
    return {
      ok: true,
      state: 'queued',
      message: '当前回复已结束，这条消息将作为下一轮优先发送。',
      item: getQueuedFollowUp(chatJid, messageId) ?? undefined,
    };
  }
  // Steering is terminal for the superseded input family. The newly queued
  // follow-up has not been admitted/tracked yet, so exact cleanup here cannot
  // erase the replacement turn's provider reaction.
  void clearTrackedProcessingIndicators(chatJid);
  broadcastFollowUpUpdate(chatJid);
  return {
    ok: true,
    state: 'interrupting',
    message: '正在根据这条消息调整当前任务。',
    item: first,
  };
}

/**
 * `/steer` is a durable direction change, not a single-message queue barrier.
 * The command stays in arrival order with the Session's existing pending
 * inputs; after the current generation is interrupted, the next snapshot
 * drains them as one batch.
 */
function steerQueuedFollowUpBatch(
  chatJid: string,
  messageId: string,
): FollowUpActionResult {
  const item = getQueuedFollowUp(chatJid, messageId);
  if (!item) {
    return { ok: false, message: '这条引导消息已被处理或取消。' };
  }
  const activeRunId = queue.getActiveQueryId(chatJid);
  if (activeRunId) markSteeringInterrupt(chatJid);
  if (!activeRunId || !queue.interruptQuery(chatJid, activeRunId)) {
    clearSteeringInterrupt(chatJid);
    dispatchQueuedFollowUpFamily(chatJid);
    return {
      ok: true,
      state: 'queued',
      message: '当前回复已结束，引导将随下一批消息处理。',
      item,
    };
  }
  void clearTrackedProcessingIndicators(chatJid);
  broadcastFollowUpUpdate(chatJid);
  return {
    ok: true,
    state: 'interrupting',
    message: '正在根据新指令调整当前任务。',
    item,
  };
}

/**
 * Hand a lane's durable queue to the cold-start reader as one batch and, by
 * default, schedule the run that reads it. Returns whether any was released.
 */
function releaseQueuedFollowUpsToColdReader(
  chatJid: string,
  options: { enqueue?: boolean } = {},
): boolean {
  // A usage-limit reset replays the parked turn itself, not a new answer.
  // Take a slot now or keep the existing queue for the next release.
  if (
    isBlockedDelegatedWorker(chatJid) &&
    (getUsageLimitWait(chatJid)?.state !== 'resumed' ||
      !admitDelegatedWorkerInput(chatJid, []))
  )
    return false;
  withdrawQueuedInputsOutsideAudience(chatJid);
  withdrawQueuedInputsOfEndedRuns(chatJid);
  const recoveryRunId = `recovery:${crypto.randomUUID()}`;
  const items = claimNextQueuedFollowUpBatch(chatJid, recoveryRunId);
  if (items.length === 0) return false;
  const deliveryUpdatedAt = new Date().toISOString();
  const released = releaseQueuedFollowUpBatch(
    items,
    recoveryRunId,
    deliveryUpdatedAt,
  );
  broadcastFollowUpBatchUpdate(
    chatJid,
    released ? items : [],
    recoveryRunId,
    deliveryUpdatedAt,
  );
  if (options.enqueue !== false) {
    enqueueReleasedFollowUp(items[items.length - 1]);
  }
  return released;
}

/** A warm or cold reader can find an answer stored before the host went down
 * but not yet admitted. Leave its cursor alone while it waits for a slot. */
function admitWorkerBatch(
  jid: string,
  role: TeamRole | null,
  messages: readonly { id: string }[],
): boolean {
  if (
    !messages.length ||
    role?.role !== 'worker' ||
    role.origin !== 'delegated'
  )
    return true;
  if (
    admitDelegatedWorkerInput(
      jid,
      messages.map((m) => m.id),
    )
  )
    return true;
  broadcastFollowUpUpdate(jid);
  return false;
}

/** A worker regained capacity. An active turn hands off at query idle;
 * an idle runner reserves synchronously, otherwise start a cold reader. */
function resumeDelegatedWorkerQueue(laneJid: string): void {
  if (
    shuttingDown ||
    queue.getActiveQueryId(laneJid) ||
    queue.hasArmedRetry(laneJid) ||
    getUsageLimitWait(laneJid)?.state === 'waiting'
  )
    return;
  void dispatchNextQueuedFollowUp(laneJid);
  if (!queue.getActiveQueryId(laneJid)) {
    releaseQueuedFollowUpsToColdReader(laneJid, {
      enqueue: !queue.hasPendingInputTask(laneJid),
    });
  }
}

/** Fence off answers released to a cold reader that has not taken them yet.
 * Runs in the delegated item's stop transaction, before any lane callback. */
function cancelReleasedWorkerAnswers(laneJid: string): void {
  for (const input of getMessagesSince(
    laneJid,
    lastAgentTimestamp[laneJid] || EMPTY_CURSOR,
  )) {
    if (input.delivery_status !== 'released') continue;
    cancelPendingInboundMessage(laneJid, input.id);
  }
}

/** `waitingLanes` resume on their own usage-limit timers instead. */
function recoverDurableFollowUps(
  waitingLanes: ReadonlySet<string> = new Set(),
): void {
  for (const chatJid of getQueuedFollowUpChatJids()) {
    if (waitingLanes.has(chatJid)) continue;
    releaseQueuedFollowUpsToColdReader(chatJid);
  }
}

// ── Usage-limit waits (policy and timers: src/usage-limit-wait.ts) ──

/**
 * The durable inputs a waiting provider failure parks: the failed batch and
 * everything else still pending in the lane, so only input that arrives
 * after the wait began can end it.
 */
function usageLimitParkedMessageIds(
  laneJid: string,
  output: ContainerOutput,
  batch: readonly { id: string }[],
): string[] {
  const covered = ipcReceiptMessageIds(output);
  const pending = getMessagesSince(
    laneJid,
    lastCommittedCursor[laneJid] || EMPTY_CURSOR,
  ).map((message) => message.id);
  return [
    ...new Set([
      ...(covered.length > 0 ? covered : batch.map((message) => message.id)),
      ...pending,
    ]),
  ];
}

/**
 * Put an input waiting for a usage-limit reset back in its lane's durable
 * queue, where it stays visible, editable, reorderable and cancellable until
 * the resume timer releases it, and tell its channel once when it continues.
 * Returns the note for the input's streaming card.
 */
function parkInputForUsageLimitWait(input: {
  laneJid: string;
  agentId: string;
  inputId: string;
  messageIds: readonly string[];
  replySourceImJid: string | null;
  turnScope: string;
  presentation: 'native' | 'default';
}): string | null {
  const wait = getUsageLimitWait(input.laneJid);
  if (!wait || wait.state !== 'waiting') return null;
  for (const messageId of input.messageIds) {
    setMessageFollowUp(input.laneJid, messageId, {
      mode: 'queue',
      status: 'queued',
      // "Send now" names the run it steers; a parked input has none running.
      runId: `usage-limit:${input.inputId}`,
    });
  }
  broadcastFollowUpUpdate(input.laneJid);
  armUsageLimitResume(wait);
  broadcastUsageLimitWait(input.laneJid, wait);
  if (input.replySourceImJid) {
    // Keyed by the input: later waits of the same input send nothing.
    void deliverTerminalFailureNotice({
      logicalChatJid: input.laneJid,
      scopeKey: input.turnScope,
      targetJid: input.replySourceImJid,
      originalInputTurnId: input.inputId,
      noticeKey: 'usage-limit-wait',
      text: formatUsageLimitWaitNotice(wait.resumeAt),
      agentId: input.agentId,
      presentation: input.presentation,
    }).catch((err) =>
      logger.warn(
        { err, laneJid: input.laneJid },
        'Usage-limit wait notice failed',
      ),
    );
  }
  return `额度用尽，预计 ${formatUsageLimitResumeTime(wait.resumeAt)} 自动继续`;
}

/**
 * New input ends the lane's wait: its parked inputs join the batch the
 * caller is about to read. Returns true when they were released.
 */
function releaseUsageLimitWaitForNewInput(laneJid: string): boolean {
  return (
    !!endUsageLimitWait(laneJid, 'new_input') &&
    releaseQueuedFollowUpsToColdReader(laneJid, { enqueue: false })
  );
}

/** A discarded wait takes the input it parked along. */
function cancelQueuedInputsOfLane(laneJid: string): void {
  const deliveryUpdatedAt = new Date().toISOString();
  for (const item of cancelQueuedFollowUpsAtCutoff(
    laneJid,
    deliveryUpdatedAt,
    isDelegatedReportInput,
  )) {
    settleCancelledFollowUp(laneJid, item, deliveryUpdatedAt);
  }
}

// ── IPC send_message 跨重试去重 ──
// 错误退避重试会把整个 prompt 从头重跑，agent 在失败前已执行的 send_message
// 会被原样再执行一遍，经 IPC watcher 即时送达用户（重复刷消息）。
//
// 关键：抑制必须严格限定在「重试重放」窗口，否则会误杀合法的重复内容
// （周期自动化每次报告相同文案、用户明确要求重发同一句话）。因此始终记录
// 每条 send 的指纹，但仅当该源 group 当前正处于失败重试轮次（retryCount>0）
// 时，命中已记录的指纹才抑制——正常首轮永不抑制。
const ipcSendDedup = createIpcSendDeduplicator({
  getRetryCount: (jid) => queue.getRetryCount(jid),
  getJidsByFolder,
});
function isRetryDuplicateIpcSend(
  sourceGroup: string,
  chatJid: string,
  text: string,
): boolean {
  return ipcSendDedup.isRetryDuplicate(sourceGroup, chatJid, text);
}

function recordSuccessfulIpcSend(
  sourceGroup: string,
  chatJid: string,
  text: string,
): void {
  ipcSendDedup.recordSuccessfulSend(sourceGroup, chatJid, text);
}

// Track consecutive IM send failures per JID for auto-unbind
const imSendFailCounts = new Map<string, number>();
const IM_SEND_FAIL_THRESHOLD = 3;

// Track consecutive IM health check failures per JID for safe auto-unbind
const imHealthCheckFailCounts = new Map<string, number>();
const IM_HEALTH_CHECK_FAIL_THRESHOLD = 3;
const RELATIVE_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.svg',
]);

/** Reply tools use the immutable source captured for their exact input. */
function resolveImRoute(opts: {
  ipcAgentId: string;
  sourceGroup: string;
  inputTurnId?: string;
}): string | null {
  if (!opts.inputTurnId) return null;
  return (
    activeChannelOutboxScopes.resolveInputScope(
      channelTurnScope(opts.sourceGroup, opts.ipcAgentId),
      opts.inputTurnId,
    )?.sourceJid ?? null
  );
}

/** The input came from an IM chat, whether or not its route is still open. */
function inputCameFromIm(
  scopeKey: string,
  logicalChatJid: string,
  inputTurnId: string,
): boolean {
  return (
    activeTurnOutputs.sourceOf(scopeKey, inputTurnId) === 'im' ||
    !!resolveInputChannelReplySource(
      getAgentBuilderInputMessage(logicalChatJid, inputTurnId)?.source_jid,
    )
  );
}

/**
 * Where send_image and send_file deliver for an input: its open IM route, the
 * route of a quiet automation run once it escalated, or, only for an input
 * that did not come from an IM chat, the Web conversation (no route, no
 * error). An IM input without a route fails closed.
 */
function resolveMediaTarget(input: {
  sourceGroup: string;
  ipcAgentId: string;
  logicalChatJid: string;
  inputTurnId?: string;
}): { imRoute: string | null; held?: boolean; error?: string } {
  const imRoute = resolveImRoute(input);
  if (imRoute || !input.inputTurnId) return { imRoute };
  const scopeKey = channelTurnScope(input.sourceGroup, input.ipcAgentId);
  const held = activeTurnOutputs.heldImRouteOf(scopeKey, input.inputTurnId);
  if (held) {
    return held.open
      ? { imRoute: held.routeJid, held: true }
      : { imRoute: null, error: QUIET_RUN_MEDIA_HELD_ERROR };
  }
  return inputCameFromIm(scopeKey, input.logicalChatJid, input.inputTurnId)
    ? { imRoute: null, error: MEDIA_ROUTE_UNAVAILABLE_ERROR }
    : { imRoute: null };
}

function detachThreadMapWorkspace(
  targetMainJid?: string,
  excludingImJid?: string,
): void {
  if (!targetMainJid) return;
  if (hasRemainingThreadMapMount(targetMainJid, excludingImJid)) return;
  const workspaceJid = resolveWorkspaceJid(targetMainJid);
  if (!workspaceJid) return;
  const workspace =
    registeredGroups[workspaceJid] ?? getRegisteredGroup(workspaceJid);
  if (!workspace) return;

  const updatedWorkspace = buildDetachedWorkspaceUpdate(workspace);
  setRegisteredGroup(workspaceJid, updatedWorkspace);
  registeredGroups[workspaceJid] = updatedWorkspace;
}

function markThreadMapWorkspace(targetMainJid?: string): void {
  if (!targetMainJid) return;
  const workspaceJid = resolveWorkspaceJid(targetMainJid);
  if (!workspaceJid) return;
  const workspace =
    registeredGroups[workspaceJid] ?? getRegisteredGroup(workspaceJid);
  if (!workspace) return;
  const updatedWorkspace = buildNativeThreadWorkspaceUpdate(workspace);
  if (
    updatedWorkspace.conversation_source === workspace.conversation_source &&
    updatedWorkspace.conversation_nav_mode === workspace.conversation_nav_mode
  ) {
    return;
  }
  setRegisteredGroup(workspaceJid, updatedWorkspace);
  registeredGroups[workspaceJid] = updatedWorkspace;
}

/**
 * Persist an activation change. A topic container keeps its workspace mount;
 * any other chat is bound to one session or to nothing, so a workspace target
 * left on it is dropped rather than written as a session mount without a
 * session.
 */
function persistActivationAwareGroupUpdate(
  chatJid: string,
  previous: RegisteredGroup,
  candidate: RegisteredGroup,
): boolean {
  const threadMapped = isNativeContextContainer(chatJid, candidate);
  if (threadMapped && candidate.target_agent_id) return false;

  const updated = !candidate.target_main_jid
    ? candidate
    : threadMapped
      ? buildWorkspaceMountUpdate(
          candidate,
          candidate.target_main_jid,
          'thread_map',
          {
            activationMode: candidate.activation_mode,
            ownerImId: candidate.owner_im_id ?? null,
          },
        )
      : {
          ...candidate,
          target_main_jid: undefined,
          binding_mode: 'single_context' as const,
        };
  persistGroupUpdate(chatJid, updated, registeredGroups);
  if (previous.binding_mode === 'thread_map' && !threadMapped) {
    detachThreadMapWorkspace(previous.target_main_jid, chatJid);
  }
  if (threadMapped) markThreadMapWorkspace(updated.target_main_jid);
  return true;
}

/** Unbinding leaves a discoverable, silent channel with no runtime target. */
function unbindImGroup(jid: string, reason: string): boolean {
  const group = registeredGroups[jid] ?? getRegisteredGroup(jid);
  if (!group) return false;
  const previousWorkspace = group.target_main_jid;
  const wasThreadMap = group.binding_mode === 'thread_map';
  registeredGroups[jid] = unbindChannelMount(jid, group);
  if (wasThreadMap) detachThreadMapWorkspace(previousWorkspace, jid);
  imSendFailCounts.delete(jid);
  imHealthCheckFailCounts.delete(jid);
  logger.info({ jid }, reason);
  return true;
}

/**
 * Remove an IM group entirely (jid record + chat history + pinned refs + send/health counters).
 * Use this when the group is detected as dead — bot kicked, group disbanded,
 * health-check repeatedly unreachable, or consecutive send failures.
 *
 * Differs from unbindImGroup() which only clears target_* fields (used for
 * user-initiated soft unbind where the IM group itself is still alive).
 */
export function removeImGroupRecord(jid: string, reason: string): void {
  const group = registeredGroups[jid] ?? getRegisteredGroup(jid);
  if (!group) return;
  const detachedThreadTarget =
    group.binding_mode === 'thread_map' ? group.target_main_jid : undefined;
  deleteImGroupRecord(jid);
  delete registeredGroups[jid];
  if (detachedThreadTarget) {
    detachThreadMapWorkspace(detachedThreadTarget, jid);
  }
  imSendFailCounts.delete(jid);
  imHealthCheckFailCounts.delete(jid);
  logger.info(
    {
      jid,
      hadTargetAgent: !!group.target_agent_id,
      hadTargetMain: !!group.target_main_jid,
    },
    reason,
  );
}

/**
 * Resolve the workspace folder an IM chat should use for file downloads and
 * execution context. Bound targets take precedence over the source IM folder.
 */
function resolveEffectiveFolder(chatJid: string): string | undefined {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return undefined;

  if (group.target_agent_id) {
    const agent = getAgent(group.target_agent_id);
    const agentParent = agent
      ? (registeredGroups[agent.chat_jid] ?? getRegisteredGroup(agent.chat_jid))
      : null;
    return agentParent?.folder || group.folder;
  }

  if (group.target_main_jid) {
    const targetGroup =
      registeredGroups[group.target_main_jid] ??
      getRegisteredGroup(group.target_main_jid);
    return targetGroup?.folder || group.target_main_jid.replace(/^web:/, '');
  }

  return group.folder;
}

/**
 * Resolve the effective group for a non-home group by finding its sibling home group.
 * Non-home groups use their own executionMode/customCwd — no owner fallback.
 * Populates registeredGroups cache as a side-effect.
 */
function resolveEffectiveGroup(group: RegisteredGroup): {
  effectiveGroup: RegisteredGroup;
  isHome: boolean;
} {
  // If the group already has an explicit binding, keep it — do NOT overwrite it by searching for is_home
  // This fixes the bug where binding an IM group to a non-home workspace would lose the binding on restart
  if (group.target_agent_id || group.target_main_jid) {
    // Still inherit runtime properties (executionMode/customCwd/created_by) from home sibling
    if (!group.is_home) {
      const siblingJids = getJidsByFolder(group.folder);
      for (const jid of siblingJids) {
        const sibling = registeredGroups[jid] ?? getRegisteredGroup(jid);
        if (sibling && !registeredGroups[jid]) registeredGroups[jid] = sibling;
        if (sibling?.is_home) {
          return {
            effectiveGroup: {
              ...group,
              executionMode: sibling.executionMode,
              customCwd: sibling.customCwd || group.customCwd,
              created_by: group.created_by || sibling.created_by,
              is_home: true,
            },
            isHome: true,
          };
        }
      }
    }
    return { effectiveGroup: group, isHome: !!group.is_home };
  }

  // Only auto-resolve to home sibling if there is NO explicit binding
  if (group.is_home) return { effectiveGroup: group, isHome: true };

  const siblingJids = getJidsByFolder(group.folder);
  for (const jid of siblingJids) {
    const sibling = registeredGroups[jid] ?? getRegisteredGroup(jid);
    if (sibling && !registeredGroups[jid]) registeredGroups[jid] = sibling;
    if (sibling?.is_home) {
      return {
        effectiveGroup: {
          ...group,
          executionMode: sibling.executionMode,
          customCwd: sibling.customCwd || group.customCwd,
          created_by: group.created_by || sibling.created_by,
          is_home: true,
        },
        isHome: true,
      };
    }
  }

  return { effectiveGroup: group, isHome: false };
}

/** Recursively search for a file by name in subdirectories (max 3 levels). */
function findFileInSubdirs(
  dir: string,
  fileName: string,
  depth = 0,
): string | null {
  if (depth > 3) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === fileName) return fullPath;
      if (entry.isDirectory()) {
        const found = findFileInSubdirs(fullPath, fileName, depth + 1);
        if (found) return found;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/** Resolve the owner's home folder for memory mounting. Non-home groups read owner's home memory. */
function resolveOwnerHomeFolder(group: RegisteredGroup): string {
  if (group.created_by) {
    return getUserHomeGroup(group.created_by)?.folder || group.folder;
  }
  return group.folder;
}

function buildWorkspaceOwnerIdentityLookup(
  ownerUserId: string,
  workspaceFolder: string,
): WorkspaceOwnerIdentityLookup {
  return {
    ownerUserId,
    workspaceFolder,
    homeFolder: getUserHomeGroup(ownerUserId)?.folder,
    registration: (jid: string) =>
      registeredGroups[jid] ?? getRegisteredGroup(jid),
    ownerRegistrations: () => getGroupsByOwner(ownerUserId),
  };
}

function resolveHappyClawOwnerProfileForTurn(input: {
  group: RegisteredGroup;
  profile: AgentProfile | undefined;
  turnId?: string;
  runtimeAgentId: string;
  runtimeAgentKind: 'task' | 'conversation' | 'spawn';
}): HappyClawOwnerProfileProjection | undefined {
  if (
    !isHappyClawBootstrapTurn({
      turnId: input.turnId,
      isHome: input.group.is_home === true,
      isDefaultProfile: input.profile?.is_default === true,
    }) ||
    input.runtimeAgentKind !== 'conversation'
  ) {
    return undefined;
  }
  const ownerId = input.group.created_by;
  const owner = ownerId ? getUserById(ownerId) : undefined;
  if (!ownerId || owner?.status !== 'active') return undefined;
  // Match requireOwnerProfileActor: anchor the owner's IM identity across
  // their Home and workspace registrations (including auto_feishu and legacy
  // topic groups whose own row never captured owner_im_id).
  const ownerIdentity = buildWorkspaceOwnerIdentityLookup(
    ownerId,
    input.group.folder,
  );
  try {
    activeAgentBuilderTurns.requireExactActiveOwnerHumanTurn(
      agentBuilderTurnScope(input.group.folder, input.runtimeAgentId),
      input.turnId,
      getAgentBuilderInputMessage,
      (persistedInput) => isWorkspaceOwnerInput(persistedInput, ownerIdentity),
    );
  } catch {
    // A Home group can admit non-owner audience turns. Owner Profile data and
    // first-wake onboarding are intentionally absent from those turns.
    return undefined;
  }
  const workspaceJid = getJidsByFolder(input.group.folder).find((jid) =>
    jid.startsWith('web:'),
  );
  if (!workspaceJid) return undefined;
  try {
    return getHappyClawOwnerProfileProjection(workspaceJid);
  } catch {
    return undefined;
  }
}

function isHappyClawOwnerProfileRuntimeEligible(input: {
  group: RegisteredGroup;
  profile: AgentProfile | undefined;
  runtimeAgentKind: 'task' | 'conversation' | 'spawn';
}): boolean {
  return isHappyClawOwnerProfileRuntimeStructurallyEligible({
    isHome: input.group.is_home === true,
    isDefaultProfile: input.profile?.is_default === true,
    runtimeAgentKind: input.runtimeAgentKind,
  });
}

/** Resolve only host-persisted routing metadata; message text and runner payloads cannot choose a mode. */
function resolveTrustedInteractionMode(
  group: RegisteredGroup,
  sourceJid: string | null | undefined,
  agentKind: 'conversation' | 'spawn' = 'conversation',
): InteractionMode {
  return resolveSourceInteractionMode(
    {
      workspaceFolder: group.folder,
      workspaceMode: getWorkspaceInteractionMode(group.folder),
      sourceJid,
      agentKind,
    },
    {
      getMount: (source) =>
        getChannelMount(source) ??
        getChannelMount(channelConversationJid(source)),
      getWorkspaceFolder: (jid) =>
        (registeredGroups[jid] ?? getRegisteredGroup(jid))?.folder,
    },
  );
}

function selectRuntimeInteractionBatch(
  messages: NewMessage[],
  group: RegisteredGroup,
  logicalJid: string,
  agentKind: 'conversation' | 'spawn',
  teamRole: TeamRole | null = null,
) {
  // Team-mode router and worker sessions always run proactive: their final
  // SDK text is never published, they speak through the team tools.
  if (teamRole) {
    return selectSourceInteractionModePrefix(
      messages,
      () => 'proactive',
      'proactive',
    );
  }
  const workspaceMode = resolveRuntimeInteractionMode(
    getWorkspaceInteractionMode(group.folder),
    { agentKind },
  );
  return selectSourceInteractionModePrefix(
    messages,
    (message) => {
      if (agentKind === 'spawn') return 'assistant';
      return resolveTrustedInteractionMode(
        group,
        message.source_jid || message.chat_jid || logicalJid,
        agentKind,
      );
    },
    workspaceMode,
  );
}

function resetSessionForInteractionModeMismatch(
  group: RegisteredGroup,
  requiredMode: InteractionMode,
  agentId: string,
  agentKind: 'conversation' | 'spawn',
): boolean {
  if (
    !sessionInteractionModeChanged({
      sessionId: getSession(group.folder, agentId),
      storedMode: getSessionInteractionMode(group.folder, agentId),
      legacyMode: resolveRuntimeInteractionMode(
        getWorkspaceInteractionMode(group.folder),
        { agentKind },
      ),
      requiredMode,
    })
  )
    return false;
  // Only the SDK resume token is invalidated. Persisted messages, mounts and
  // sibling sessions are retained and the normal fresh-history path runs.
  deleteSession(group.folder, agentId);
  logger.info(
    { groupFolder: group.folder, agentId, requiredMode },
    'Reset SDK resume after source interaction contract changed',
  );
  return true;
}

function hasSessionAgentProfileMismatch(
  groupFolder: string,
  agentId: string,
  profile: AgentProfile | undefined,
): boolean {
  if (!profile) return false;
  const current = getSessionAgentIdentity(groupFolder, agentId);
  if (!current) return false;

  const hasLegacyUntrackedIdentity =
    !current.agent_profile_id && !current.identity_hash;
  if (
    hasLegacyUntrackedIdentity &&
    !hasAgentProfilePrompts(profile) &&
    profile.prompt_mode === 'append'
  ) {
    return false;
  }

  if (current.identity_hash !== profile.identity_hash) return true;
  if (
    current.agent_profile_version != null &&
    current.agent_profile_version !== profile.version
  ) {
    return true;
  }
  return !!current.agent_profile_id && current.agent_profile_id !== profile.id;
}

function resetConversationSessionForAgentProfileMismatch(
  group: RegisteredGroup,
  agentId: string,
  profile: AgentProfile | undefined,
): boolean {
  if (!hasSessionAgentProfileMismatch(group.folder, agentId, profile)) {
    return false;
  }
  deleteSession(group.folder, agentId);
  logger.info(
    {
      groupFolder: group.folder,
      agentId,
      agentProfileId: profile?.id,
      identityHash: profile?.identity_hash,
    },
    'Cleared conversation agent Claude session after AgentProfile identity changed',
  );
  return true;
}

/**
 * Write usage records from a usage event to the database.
 * Handles both modelUsage (per-model breakdown) and legacy flat format.
 * When modelUsage is present, per-model cache tokens are read directly from each model entry.
 */
function writeUsageRecords(opts: {
  userId: string;
  groupFolder: string;
  messageId?: string;
  agentId: string;
  source: string;
  usage: {
    eventId?: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    cacheCreationInputTokens: number;
    reasoningTokens?: number;
    costUSD: number;
    durationMs: number;
    numTurns: number;
    modelUsage?: Record<
      string,
      {
        inputTokens: number;
        outputTokens: number;
        cacheReadInputTokens: number;
        cacheCreationInputTokens: number;
        reasoningTokens?: number;
        costUSD: number;
      }
    >;
  };
}): ReturnType<typeof recordUsageEvent> {
  const { userId, groupFolder, messageId, agentId, source, usage } = opts;
  return recordUsageEvent({
    userId,
    groupFolder,
    agentId,
    messageId,
    eventId: usage.eventId,
    source,
    usage,
  });
}

/**
 * Detect Feishu interactive card JSON and extract readable text for web display.
 * Returns null if the text is not a Feishu card.
 */
function extractFeishuCardText(text: string): string | null {
  if (!text.startsWith('{"type":"interactive"')) return null;
  try {
    const card = JSON.parse(text);
    if (card.type !== 'interactive' || !card.card) return null;
    const parts: string[] = [];
    // Extract header title
    const title = card.card.header?.title?.content;
    if (title) parts.push(`**${title}**\n`);
    // Extract markdown content from elements
    for (const el of card.card.elements || []) {
      if (el.tag === 'markdown' && el.content) {
        parts.push(el.content);
      } else if (el.tag === 'column_set') {
        for (const col of el.columns || []) {
          for (const colEl of col.elements || []) {
            if (colEl.tag === 'markdown' && colEl.content) {
              parts.push(colEl.content);
            }
          }
        }
      } else if (el.tag === 'note') {
        for (const noteEl of el.elements || []) {
          if (noteEl.content) parts.push(`_${noteEl.content}_`);
        }
      }
    }
    return parts.length > 0 ? parts.join('\n\n') : null;
  } catch {
    return null;
  }
}

/**
 * The directory a run of workspace `folder` (as session `agentId`) works in,
 * where relative paths the Agent reports and IM files handed to it resolve:
 * a worktree session's worktree, a Host custom directory, or the workspace's
 * own directory.
 */
function agentWorkingRoot(folder: string, agentId?: string | null): string {
  const workspaceJid = findWebJidForFolder(folder);
  const workspace = workspaceJid
    ? (registeredGroups[workspaceJid] ?? getRegisteredGroup(workspaceJid))
    : undefined;
  return workspace
    ? resolveWorkspaceProjectRoot(
        resolveEffectiveGroup(workspace).effectiveGroup,
        { agentId },
      )
    : workspaceDirOf(folder);
}

/**
 * Where an IM file for `folder` lands. Connectors pass the admitted route, so
 * a chat routed to a worktree session gets the file in that worktree, where
 * the Agent resolves the relative path it is told.
 */
function imDownloadRoot(folder: string, routeJid: string): string {
  return agentWorkingRoot(folder, agentIdOfJid(routeJid));
}

/** Send a message to an IM channel with automatic fail-count tracking and auto-unbind. */
function extractLocalImImagePaths(
  text: string,
  groupFolder?: string,
  agentId?: string | null,
): string[] {
  if (!groupFolder || !text) return [];

  const seen = new Set<string>();
  const imagePaths: string[] = [];
  const candidates: string[] = [];
  const markdownImageRe = /!\[[^\]]*]\(([^)]+)\)/g;
  const taggedImageRe = /\[图片:\s*([^\]\n]+)\]/g;

  const pushCandidate = (raw: string): void => {
    const trimmed = raw.trim().replace(/^<|>$/g, '');
    const pathToken = trimmed
      .split(/\s+/)[0]
      ?.trim()
      .replace(/^['"]|['"]$/g, '');
    if (
      !pathToken ||
      pathToken.startsWith('/') ||
      pathToken.startsWith('data:') ||
      /^[a-z]+:\/\//i.test(pathToken)
    ) {
      return;
    }
    candidates.push(pathToken);
  };

  for (const match of text.matchAll(markdownImageRe)) {
    pushCandidate(match[1] || '');
  }
  for (const match of text.matchAll(taggedImageRe)) {
    pushCandidate(match[1] || '');
  }
  // Most replies name no image: skip resolving the working root.
  if (candidates.length === 0) return [];
  const workspaceRoot = path.resolve(agentWorkingRoot(groupFolder, agentId));

  for (const candidate of candidates) {
    const resolved = path.resolve(workspaceRoot, candidate);
    const ext = path.extname(resolved).toLowerCase();
    if (!RELATIVE_IMAGE_EXTENSIONS.has(ext)) continue;
    if (
      resolved !== workspaceRoot &&
      !resolved.startsWith(workspaceRoot + path.sep)
    )
      continue;
    // Symlink-escape protection: reject paths whose realpath leaves the
    // workspace (a symlink with an in-workspace lexical path could otherwise
    // exfiltrate arbitrary host/other-user files via IM).
    if (!isRealpathInside(resolved, workspaceRoot)) continue;
    if (seen.has(resolved)) continue;
    try {
      if (!fs.statSync(resolved).isFile()) continue;
      seen.add(resolved);
      imagePaths.push(resolved);
    } catch {
      continue;
    }
  }

  return imagePaths;
}

/**
 * Generic IM operation retry with linear backoff (2s, 4s, 6s).
 * Returns true on success, false when all retries are exhausted.
 */
const IM_SEND_MAX_RETRIES = 3;
const IM_SEND_RETRY_DELAY_MS = 2_000;

interface ChannelOutboxDeliveryRef {
  scopeKey: string;
  operationKey: string;
  scopeToken: string;
  ordinalSlot?: string;
}

function childChannelOutboxRef(
  ref: ChannelOutboxDeliveryRef,
  suffix: string,
): ChannelOutboxDeliveryRef {
  return {
    ...ref,
    operationKey: `${ref.operationKey}:${suffix}`,
    ordinalSlot: `${ref.ordinalSlot ?? 'message'}:${suffix}`,
  };
}

class ScopedChannelDeliveryError extends Error {
  readonly deliveryPhase: 'rejected' | 'uncertain';
  readonly outboxItemId?: string;

  constructor(
    readonly status: Exclude<ChannelOutboxDeliveryOutcome, 'delivered'>,
    message: string,
    options: { cause?: unknown; outboxItemId?: string } = {},
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'ScopedChannelDeliveryError';
    this.outboxItemId = options.outboxItemId;
    // `failed` and `retry_wait` rows were explicitly refused by the provider
    // (now, or "try later"): nothing became visible. Mapping `retry_wait` to
    // uncertain made settlement neither fail nor complete the Turn and fall
    // through to re-running the whole Agent turn.
    this.deliveryPhase =
      status === 'failed' || status === 'retry_wait' ? 'rejected' : 'uncertain';
  }
}

/**
 * Structured provider reason for the scoped failure, when the connector
 * reported one (DLP refusal, recalled anchor, rate limit).
 */
function scopedDeliveryFailureDetail(
  error: unknown,
): ChannelDeliveryFailureDetail | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (current instanceof ScopedChannelDeliveryError) {
      const remembered = channelOutboxFailureDetail(current.outboxItemId);
      if (remembered) return remembered;
    }
    current = (current as { cause?: unknown }).cause;
  }
  const described = describeChannelDeliveryFailure(error);
  return described.kind ? described : undefined;
}

/**
 * The provider input a turn-scoped output answers (outbound P2-1). A Turn's
 * correlation id is the native id of the input that triggered it; Feishu
 * private chats reply to it instead of guessing the chat's latest inbound
 * message. Host ids (Web, scheduled prompts) are passed through as well: the
 * connector refuses to anchor on anything that is not its own message.
 */
function turnInputAnchorOptions(item: { turnRunId: string }): {
  inputMessageId?: string;
} {
  const correlationId = getChannelTurnRun(item.turnRunId)?.correlationId;
  return correlationId ? { inputMessageId: correlationId } : {};
}

/**
 * A `#agent:` JID is a logical session address, never a transport route.
 * Handing it to a connector produced unroutable sends that were then
 * misclassified; refuse before any provider call.
 */
function isLogicalSessionSendTarget(jid: string): boolean {
  return jid.includes('#agent:');
}

class ScopedChannelPartialDeliveryError extends ScopedChannelDeliveryError {
  readonly code = 'CHANNEL_DELIVERY_PARTIAL';

  constructor(
    readonly deliveredOutputs: number,
    readonly totalOutputs: number,
    tail: ScopedChannelDeliveryError,
  ) {
    super(
      tail.status,
      `Channel delivery is partial: ${deliveredOutputs}/${totalOutputs} physical outputs were acknowledged; ${tail.message}`,
      { cause: tail },
    );
    this.name = 'ScopedChannelPartialDeliveryError';
  }
}

/**
 * `inputTurnId` is the correlation key runner-side MCP output resolves against,
 * so it must be the id the runner actually reports — its IPC deliveryId for a
 * warm turn, or ContainerInput.turnId for the cold startup turn.
 *
 * The runtime's own `inputTurnId` only matches on the cold path, where the
 * durable message id and the runner turn id are the same value. Warm admission
 * starts the runtime from the native message id (durable turn idempotency) but
 * hands the runner a random deliveryId, so those callers must pass the
 * deliveryId explicitly or every MCP-sent output would fail closed.
 */
function bindChannelOutboxScope(
  key: string,
  runtime: ChannelTurnRuntime,
  route: {
    provider: string;
    accountId: string;
    sourceJid: string;
    chatId: string;
    rootId?: string | null;
    threadId?: string | null;
  },
  inputTurnId: string | undefined = runtime.inputTurnId,
): ActiveChannelOutboxScope {
  return activeChannelOutboxScopes.bind(key, {
    ...route,
    rootId: route.rootId ?? null,
    threadId: route.threadId ?? null,
    turnRunId: runtime.runId,
    inputTurnId,
    owner: `happyclaw-outbox:${process.pid}:${runtime.runId}`,
  });
}

function channelOutboxRefForInput(
  scopeKey: string,
  targetJid: string,
  inputTurnId: unknown,
  operationKey: string,
): ChannelOutboxDeliveryRef | undefined {
  if (typeof inputTurnId !== 'string' || !inputTurnId) return undefined;
  const scope = activeChannelOutboxScopes.resolveInput(
    scopeKey,
    inputTurnId,
    targetJid,
  );
  return {
    scopeKey,
    // A missing exact scope must fail closed in deliverScopedChannelOutput;
    // never let an old MCP output borrow the newest warm turn's scope.
    scopeToken: scope?.token ?? `missing:${inputTurnId}`,
    operationKey,
  };
}

async function deliverScopedChannelOutput(
  targetJid: string,
  ref: ChannelOutboxDeliveryRef | undefined,
  input: {
    kind: 'text' | 'card' | 'image' | 'file';
    payload: unknown;
    send: (item: ChannelOutboxItem) => Promise<void>;
    failure?: { error?: unknown };
  },
): Promise<boolean | null> {
  if (!ref) return null;
  if (isLogicalSessionSendTarget(targetJid)) {
    logger.error(
      { targetJid, operationKey: ref.operationKey },
      'Refused channel side effect addressed to a logical #agent: session JID',
    );
    if (input.failure) {
      input.failure.error = new ScopedChannelDeliveryError(
        'failed',
        `Invalid channel send target (logical session JID): ${targetJid}`,
      );
    }
    return false;
  }
  const scope = activeChannelOutboxScopes.resolveToken(
    ref.scopeKey,
    ref.scopeToken,
    targetJid,
  );
  if (!scope) {
    logger.error(
      {
        targetJid,
        scopeKey: ref.scopeKey,
        operationKey: ref.operationKey,
        // Carries the unresolved correlation id as `missing:<inputTurnId>` when
        // the lookup failed, which is what distinguishes a genuinely expired
        // scope from a correlation-key mismatch.
        scopeToken: ref.scopeToken,
      },
      'Suppressed channel side effect because its exact outbox scope is unavailable',
    );
    if (input.failure) {
      input.failure.error = new ScopedChannelDeliveryError(
        'failed',
        'Exact outbox scope is unavailable',
      );
    }
    return false;
  }
  // The scope projection deliberately outlives a single input turn so a late
  // duplicate callback resolves the same delivered Outbox row. That must not
  // become an open window: once the turn itself reached a terminal state, its
  // output window is closed and anything still arriving is out of bounds.
  // Proactive mode makes this reachable in normal operation, because the
  // contract explicitly lets a model keep working after a send.
  const scopeTurnRun = getChannelTurnRun(scope.turnRunId);
  if (
    !scopeTurnRun ||
    (CHANNEL_RELIABILITY_TERMINAL_STATUSES.turns as readonly string[]).includes(
      scopeTurnRun.status,
    )
  ) {
    logger.error(
      {
        targetJid,
        turnRunId: scope.turnRunId,
        turnStatus: scopeTurnRun?.status ?? 'missing',
        operationKey: ref.operationKey,
      },
      'Suppressed channel side effect because its turn already closed its output window',
    );
    if (input.failure) {
      input.failure.error = new ScopedChannelDeliveryError(
        'cancelled',
        'Channel turn already closed its output window',
      );
    }
    return false;
  }
  const uncertainSibling = getUncertainChannelOutboxForTurn(scope.turnRunId);
  if (uncertainSibling) {
    logger.warn(
      {
        targetJid,
        turnRunId: scope.turnRunId,
        uncertainOutboxItemId: uncertainSibling.id,
        operationKey: ref.operationKey,
      },
      'Blocked channel side effect until uncertain turn is manually reconciled',
    );
    if (input.failure) {
      input.failure.error = new ScopedChannelDeliveryError(
        'uncertain',
        uncertainSibling.error ??
          'Earlier physical channel output is uncertain; automatic replay is blocked',
      );
    }
    return false;
  }
  const semanticIdentity = semanticChannelOutboxIdentity({
    route: scope,
    kind: input.kind,
    payload: input.payload,
    ordinalSlot: ref.ordinalSlot,
  });
  const ordinal = stableChannelOutboxOrdinal(semanticIdentity);
  const result = await deliverChannelOutboxItem({
    provider: scope.provider,
    accountId: scope.accountId,
    sourceJid: scope.sourceJid,
    chatId: scope.chatId,
    rootId: scope.rootId,
    threadId: scope.threadId,
    turnRunId: scope.turnRunId,
    ordinal,
    kind: input.kind,
    payload: input.payload,
    idempotencyKey: `${scope.turnRunId}:${semanticIdentity}`,
    owner: scope.owner,
    // No worker reclaims a turn-scoped `retry_wait` row; a provider "retry
    // later" must end `failed` so settlement can fail (and notify) instead
    // of re-running the whole Agent turn.
    retryWaitPolicy: 'fail',
    // Feishu derives its 1h-idempotent `uuid` from (deliveryId, chunkIndex);
    // the same row replayed once converges an ACK-lost send. The lease must
    // outlive both attempts, or a successful replay lands as `lease_lost`.
    ...(scope.provider === 'feishu'
      ? {
          replayUncertainOnce: { delayMs: FEISHU_UNCERTAIN_REPLAY_DELAY_MS },
          leaseMs: FEISHU_OUTBOX_LEASE_MS,
        }
      : {}),
    delivery: {
      mode: 'single',
      send: async ({ item }) => {
        // deliverChannelOutboxItem persists `sending` before entering here.
        await input.send(item);
        return {
          providerMessageId: syntheticChannelProviderAck({
            turnRunId: scope.turnRunId,
            ordinal,
            payloadHash: item.payloadHash,
          }),
        };
      },
    },
  });
  if (result.status !== 'delivered') {
    // The row persists only the message. Keep the structured provider
    // reason (recalled anchor, DLP refusal) for settlement and tool results;
    // it is deliberately not chained as `cause`, so the outcome class stays
    // the row status.
    if (result.cause !== undefined) {
      rememberChannelOutboxFailure(result.itemId, result.cause);
    }
    if (input.failure) {
      input.failure.error = new ScopedChannelDeliveryError(
        result.status,
        result.error ?? `Channel delivery ended as ${result.status}`,
        { outboxItemId: result.itemId },
      );
    }
    logger.warn(
      {
        targetJid,
        turnRunId: scope.turnRunId,
        outboxItemId: result.itemId,
        outboxStatus: result.status,
        operationKey: ref.operationKey,
        error: result.error,
      },
      result.status === 'uncertain'
        ? 'Channel delivery outcome is uncertain; automatic replay blocked'
        : 'Durable channel delivery did not complete',
    );
  }
  return result.status === 'delivered';
}

async function retryImOperation(
  label: string,
  imJid: string,
  fn: () => Promise<void>,
  failure?: ImSendFailureRef,
): Promise<boolean> {
  const result = await retryUnscopedImSend(fn, {
    maxAttempts: IM_SEND_MAX_RETRIES,
    delayMs: IM_SEND_RETRY_DELAY_MS,
    onAttemptFailure: (err, attempt) => {
      if (failure) {
        failure.error = err;
        failure.outcome = classifyImSendFailure(err);
      }
      logger.warn(
        { imJid, attempt, label, err },
        'IM operation attempt failed',
      );
    },
  });
  if (failure) {
    failure.error = result.error;
    failure.outcome =
      result.outcome === 'delivered' ? undefined : result.outcome;
  }
  if (!result.ok) {
    logger.error({ imJid, label }, 'IM operation failed after all retries');
  }
  return result.ok;
}

async function settleFeishuCapacityReplacement(
  failure: unknown,
  budget: number,
): Promise<void> {
  const id =
    failure instanceof ScopedChannelDeliveryError
      ? failure.outboxItemId
      : undefined;
  const item = id ? getChannelOutboxItem(id) : undefined;
  if (
    !item ||
    !markFeishuCapacityReplacementDelivered(item.id, item.payloadHash, budget)
  ) {
    throw new Error(
      'Feishu replacement pages were acknowledged but their rejected parent could not be durably retired',
    );
  }
}

/**
 * Send an IM message with retry.
 * On final failure, increments imSendFailCounts and may auto-unbind the IM group.
 */
async function sendImWithRetry(
  imJid: string,
  text: string,
  localImagePaths: string[],
  outbox?: ChannelOutboxDeliveryRef,
  deliveryOptions?: ChannelMessageDeliveryOptions,
  outboxMetadata?: {
    deliveryRole?: TurnMessageDeliveryRole | null;
    inputTurnId?: string | null;
    logicalChatJid?: string | null;
  },
  failure?: ImSendFailureRef,
): Promise<boolean> {
  let ok: boolean;
  const sendFailure = failure ?? {};
  const durableScoped = outbox !== undefined;
  if (!durableScoped && isLogicalSessionSendTarget(imJid)) {
    // Not evidence of an unhealthy chat: never count it toward auto-unbind.
    sendFailure.error = new ImDeliveryPhaseError(
      'rejected',
      `Invalid channel send target (logical session JID): ${imJid}`,
    );
    sendFailure.outcome = 'rejected';
    logger.error(
      { imJid },
      'Refused IM send addressed to a logical #agent: session JID',
    );
    return false;
  }
  if (durableScoped) {
    ok = true;
    const weChat = getChannelType(imJid) === 'wechat';
    const feishuNative =
      getChannelType(imJid) === 'feishu' &&
      deliveryOptions?.presentation === 'native';
    const textChunks = text
      ? weChat
        ? prepareWeChatTextChunks(text)
        : [text]
      : [];
    let textPhysicalOutputs = textChunks.length;
    let totalPhysicalOutputs = textPhysicalOutputs + localImagePaths.length;
    let deliveredOutputs = 0;

    const recordTailFailure = (tail: unknown): void => {
      const scopedTail =
        tail instanceof ScopedChannelDeliveryError
          ? tail
          : new ScopedChannelDeliveryError(
              'busy',
              tail instanceof Error
                ? tail.message
                : 'Physical channel output did not complete',
              { cause: tail },
            );
      sendFailure.error =
        deliveredOutputs > 0
          ? new ScopedChannelPartialDeliveryError(
              deliveredOutputs,
              totalPhysicalOutputs,
              scopedTail,
            )
          : scopedTail;
    };

    if (feishuNative && text) {
      const textResult = await deliverFeishuScopedText(text, {
        onCapacityResolved: settleFeishuCapacityReplacement,
        send: async (page) => {
          const pageFailure: { error?: unknown } = {};
          const delivered = await deliverScopedChannelOutput(
            imJid,
            childChannelOutboxRef(outbox!, page.slot),
            {
              kind: 'text',
              payload: buildInteractionTextOutboxPayload(
                page.text,
                'native',
                outboxMetadata,
              ),
              send: (item) =>
                imManager.sendMessage(imJid, page.text, [], {
                  ...turnInputAnchorOptions(item),
                  ...deliveryOptions,
                  deliveryId: item.id,
                  chunkIndex: page.index,
                  physicalOutput: true,
                }),
              failure: pageFailure,
            },
          );
          return { delivered: delivered === true, error: pageFailure.error };
        },
      });
      deliveredOutputs = textResult.deliveredOutputs;
      textPhysicalOutputs = textResult.totalOutputs;
      totalPhysicalOutputs = textPhysicalOutputs + localImagePaths.length;
      ok = textResult.delivered;
      if (!ok) recordTailFailure(textResult.error);
    } else {
      for (let index = 0; index < textChunks.length; index++) {
        const chunk = textChunks[index]!;
        const chunkFailure: { error?: unknown } = {};
        const delivered = await deliverScopedChannelOutput(
          imJid,
          childChannelOutboxRef(outbox!, weChat ? `text:${index}` : 'text'),
          {
            kind: 'text',
            payload: buildInteractionTextOutboxPayload(
              chunk,
              deliveryOptions?.presentation,
              outboxMetadata,
            ),
            send: (item) =>
              imManager.sendMessage(imJid, chunk, [], {
                ...turnInputAnchorOptions(item),
                ...deliveryOptions,
                deliveryId: item.id,
                chunkIndex: index,
                physicalOutput: weChat,
              }),
            failure: chunkFailure,
          },
        );
        if (delivered !== true) {
          ok = false;
          recordTailFailure(chunkFailure.error);
          break;
        }
        deliveredOutputs += 1;
      }
    }

    for (let index = 0; ok && index < localImagePaths.length; index++) {
      const imagePath = localImagePaths[index];
      let imageBuffer: Buffer;
      let contentHash: string;
      let mimeType: string;
      try {
        imageBuffer = fs.readFileSync(imagePath);
        contentHash = crypto
          .createHash('sha256')
          .update(imageBuffer)
          .digest('hex');
        mimeType = detectImageMimeType(imageBuffer);
      } catch (error) {
        ok = false;
        recordTailFailure(
          new ScopedChannelDeliveryError(
            'failed',
            `Image attachment preflight failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          ),
        );
        break;
      }
      if (
        imageAlreadyDeliveredInTurn(
          activeChannelOutboxScopes.resolveToken(
            outbox!.scopeKey,
            outbox!.scopeToken,
            imJid,
          ) ?? undefined,
          imageBuffer,
        )
      ) {
        // The same image is already visible in this Turn; a second copy
        // under this text's attachment slot would be a duplicate.
        deliveredOutputs += 1;
        continue;
      }
      const delivered = await deliverScopedChannelOutput(
        imJid,
        childChannelOutboxRef(outbox!, `image:${index}`),
        {
          kind: 'image',
          payload: {
            fileName: path.basename(imagePath),
            contentHash,
          },
          // One physical attachment per outbox row. A later attachment failure
          // therefore cannot cause the already delivered body to be resent.
          send: (item) =>
            imManager.sendImage(
              imJid,
              imageBuffer,
              mimeType,
              undefined,
              path.basename(imagePath),
              {
                ...turnInputAnchorOptions(item),
                deliveryId: item.id,
                chunkIndex: textPhysicalOutputs + index,
                physicalOutput: weChat,
              },
            ),
          failure: sendFailure,
        },
      );
      if (delivered !== true) {
        ok = false;
        recordTailFailure(sendFailure.error);
        break;
      }
      deliveredOutputs += 1;
    }
  } else {
    const connectorDeliveryOptions: ChannelMessageDeliveryOptions = {
      ...deliveryOptions,
      deliveryId: deliveryOptions?.deliveryId ?? crypto.randomUUID(),
      chunkIndex: deliveryOptions?.chunkIndex ?? 0,
    };
    let preparedImages: PreparedLocalImage[];
    let textPhysicalOutputs: number;
    try {
      preparedImages = prepareLocalImages(localImagePaths);
      const sendsText = text.length > 0 || preparedImages.length === 0;
      textPhysicalOutputs = sendsText
        ? getChannelType(imJid) === 'wechat'
          ? prepareWeChatTextChunks(text).length
          : 1
        : 0;
    } catch (error) {
      const preflightError = preAcceptImDeliveryError(
        'Local image attachment preflight failed before provider send',
        error,
      );
      sendFailure.error = preflightError;
      sendFailure.outcome = 'pre_accept';
      if (failure) {
        failure.error = preflightError;
        failure.outcome = 'pre_accept';
      }
      logger.error(
        { imJid, err: preflightError },
        'IM local image preflight failed',
      );
      return false;
    }
    // Task/notice sends have no outbox fence. An ETIMEDOUT after the
    // provider accepted the request must not physically resend.
    const result = await retryUnscopedImSend(
      async () => {
        await deliverTextAndLocalImages({
          text,
          images: preparedImages,
          sendText: () =>
            imManager.sendMessage(imJid, text, [], connectorDeliveryOptions),
          sendImage: (image, index) =>
            imManager.sendImage(
              imJid,
              image.buffer,
              image.mimeType,
              undefined,
              image.fileName,
              {
                ...connectorDeliveryOptions,
                chunkIndex:
                  (connectorDeliveryOptions.chunkIndex ?? 0) +
                  textPhysicalOutputs +
                  index,
                physicalOutput: getChannelType(imJid) === 'wechat',
              },
            ),
        });
      },
      {
        maxAttempts: IM_SEND_MAX_RETRIES,
        delayMs: IM_SEND_RETRY_DELAY_MS,
        onAttemptFailure: (err, attempt) => {
          sendFailure.error = err;
          logger.warn(
            { imJid, attempt, label: 'send_message', err },
            'IM operation attempt failed',
          );
        },
      },
    );
    if (result.error !== undefined) sendFailure.error = result.error;
    sendFailure.outcome =
      result.outcome === 'delivered' ? undefined : result.outcome;
    ok = result.ok;
    if (!ok) {
      logger.error(
        { imJid, label: 'send_message' },
        'IM operation failed after all retries',
      );
    }
  }
  if (ok) {
    imSendFailCounts.delete(imJid);
    return true;
  }
  // `uncertain` is not evidence that the channel is unhealthy. In particular,
  // do not auto-unbind a Bot merely because its ACK was lost after acceptance.
  if (durableScoped) return false;
  if (isUncertainAfterAcceptImError(sendFailure.error)) return false;
  // Missing/expired/quota-exhausted WeChat context is a user-refreshable
  // delivery prerequisite, not evidence that the chat itself is dead.
  if (!imSendFailurePolicy(sendFailure.error).countsTowardChannelRemoval) {
    return false;
  }
  // All retries exhausted — track cumulative failures
  const count = (imSendFailCounts.get(imJid) ?? 0) + 1;
  imSendFailCounts.set(imJid, count);
  if (count >= IM_SEND_FAIL_THRESHOLD) {
    try {
      removeImGroupRecord(
        imJid,
        'Auto-removed IM group after consecutive send failures',
      );
    } catch (unbindErr) {
      logger.error({ imJid, unbindErr }, 'Failed to auto-remove IM group');
    }
  }
  return false;
}

/**
 * Feishu Outbox timing. A primary send times out after 15s; one row may add
 * a format-fallback request and bounded in-call rate-limit backoff (~7s),
 * and is replayed once after a short delay when its ACK is lost. The row
 * lease (not renewed during a send) must cover all of it:
 * 2 × (2 × 15s + 7s) + 1s ≈ 75s, rounded up.
 */
const FEISHU_UNCERTAIN_REPLAY_DELAY_MS = 1_000;
const FEISHU_OUTBOX_LEASE_MS = 120_000;

/** Upper bound for an unreclaimed `retry_wait` channel Turn. */
const CHANNEL_RETRY_WAIT_TURN_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const CHANNEL_MANUAL_RECONCILIATION_NOTICE =
  '刚才的回复可能没有完整送达。为避免重复消息，系统未自动重发；如内容不完整，重新发送问题即可。';
const CHANNEL_DEFINITIVE_REJECTION_NOTICE =
  '刚才的回复未能送达当前渠道，完整内容已保存在 HappyClaw Web。你可以前往 Web 查看，或稍后重新发送问题。';
const CHANNEL_PARTIAL_REJECTION_NOTICE =
  '刚才的回复仅部分送达当前渠道，完整内容已保存在 HappyClaw Web。为避免重复消息，系统未自动重发。';

/**
 * Surface a crash-after-delivery fence to the exact native route. The notice
 * itself uses an independent auxiliary Turn: an uncertain effect on the
 * original Turn must not block the warning that tells the user why automatic
 * replay stopped.
 */
async function deliverChannelManualReconciliationNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  targetJid: string;
  runtime: ChannelTurnRuntime;
  agentId?: string | null;
  presentation?: 'default' | 'native';
  route: {
    provider: string;
    accountId: string;
    sourceJid: string;
    chatId: string;
    rootId?: string | null;
    threadId?: string | null;
  };
}): Promise<boolean> {
  const delivered = await deliverIndependentChannelSystemNotice({
    logicalChatJid: input.logicalChatJid,
    scopeKey: input.scopeKey,
    targetJid: input.targetJid,
    route: input.route,
    agentId: input.agentId,
    originalInputTurnId: input.runtime.inputTurnId,
    originalRunId: input.runtime.runId,
    noticeKey: 'manual-reconciliation',
    text: CHANNEL_MANUAL_RECONCILIATION_NOTICE,
    presentation: input.presentation,
  });
  if (delivered) return true;

  // The native warning can itself fail. Preserve an auditable Web-visible
  // terminal error instead of leaving the session looking permanently stuck.
  sendSystemMessage(
    input.logicalChatJid,
    'delivery_uncertain',
    CHANNEL_MANUAL_RECONCILIATION_NOTICE,
  );
  return true;
}

async function deliverChannelDefinitiveFailureNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  targetJid: string;
  runtime: ChannelTurnRuntime;
  agentId?: string | null;
  presentation?: 'default' | 'native';
  partial?: boolean;
  /** Provider reason (e.g. DLP refusal) so the user knows what to change. */
  reason?: string;
  route: {
    provider: string;
    accountId: string;
    sourceJid: string;
    chatId: string;
    rootId?: string | null;
    threadId?: string | null;
  };
}): Promise<boolean> {
  const noticeText = withChannelFailureReason(
    input.partial
      ? CHANNEL_PARTIAL_REJECTION_NOTICE
      : CHANNEL_DEFINITIVE_REJECTION_NOTICE,
    input.reason,
  );
  const delivered = await deliverIndependentChannelSystemNotice({
    logicalChatJid: input.logicalChatJid,
    scopeKey: input.scopeKey,
    targetJid: input.targetJid,
    route: input.route,
    agentId: input.agentId,
    originalInputTurnId: input.runtime.inputTurnId,
    originalRunId: input.runtime.runId,
    noticeKey: 'definitive-delivery-failure',
    text: noticeText,
    presentation: input.presentation,
  });
  if (delivered) return true;
  sendSystemMessage(input.logicalChatJid, 'delivery_rejected', noticeText);
  return true;
}

/**
 * Close a Turn whose Outbox has a definitively refused row.
 *
 * A vanished target (the user recalled the anchor message, or the bot can no
 * longer post there) is not a failure the user needs to hear about: the Turn
 * closes quietly as cancelled and no notice is sent to the gone anchor. Any
 * other refusal fails the Turn and tells the user why (e.g. the DLP reason).
 */
async function settleChannelTurnDefinitiveFailure(input: {
  runtime: ChannelTurnRuntime;
  failedDelivery: ChannelOutboxItem;
  notice?: Omit<
    Parameters<typeof deliverChannelDefinitiveFailureNotice>[0],
    'runtime' | 'partial' | 'reason'
  >;
}): Promise<{ settled: boolean; notified: boolean }> {
  const { runtime, failedDelivery } = input;
  const detail = channelOutboxFailureDetail(failedDelivery.id);
  if (detail?.targetUnavailable) {
    const settled = runtime.cancel(
      `Channel reply target unavailable for ${failedDelivery.id}${detail.reason ? `: ${detail.reason}` : ''}`,
    );
    logger.info(
      {
        runId: runtime.runId,
        outboxItemId: failedDelivery.id,
        code: detail.code,
      },
      'Closed channel turn quietly: its reply target is no longer available',
    );
    return { settled, notified: true };
  }
  const partialFailure = Boolean(
    getDeliveredChannelOutboxForTurn(runtime.runId),
  );
  const settled = runtime.fail(
    partialFailure
      ? `Channel delivery was partial before ${failedDelivery.id} was definitively rejected`
      : `Channel delivery ${failedDelivery.id} was definitively rejected`,
  );
  const notified = input.notice
    ? await deliverChannelDefinitiveFailureNotice({
        ...input.notice,
        runtime,
        partial: partialFailure,
        reason: detail?.reason,
      })
    : true;
  return { settled, notified };
}

async function deliverIndependentChannelSystemNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  targetJid: string;
  originalInputTurnId: string;
  originalRunId: string;
  noticeKey: string;
  text: string;
  sender?: string;
  senderName?: string;
  agentId?: string | null;
  presentation?: 'default' | 'native';
  messageMeta?: {
    turnId?: string;
    sessionId?: string;
    sourceKind?: MessageSourceKind;
    finalizationReason?: MessageFinalizationReason;
  };
  /** Native-only notices must never pollute the canonical Web transcript. */
  projectToWeb?: boolean;
  route: {
    provider: string;
    accountId: string;
    sourceJid: string;
    chatId: string;
    rootId?: string | null;
    threadId?: string | null;
  };
}): Promise<boolean> {
  // A team-mode lane never posts framework notices to its group: only the
  // team tools speak there. The notice stays in the lane's Web transcript.
  if (resolveTeamRole(agentIdOfJid(input.logicalChatJid))) {
    if (input.projectToWeb !== false) {
      await sendMessageWithOutcome(input.logicalChatJid, input.text, {
        sendToIM: false,
        messageId: `sys_notice_${input.originalInputTurnId}:${input.noticeKey}`,
      });
    }
    return true;
  }
  const noticeRuntime = ChannelTurnRuntime.start({
    ...input.route,
    externalMessageId: `${input.originalInputTurnId}:system-notice:${input.noticeKey}`,
    correlationId: input.originalInputTurnId,
    agentId: input.agentId,
  });
  if (noticeRuntime.executionDisposition === 'defer') {
    noticeRuntime.dispose();
    return false;
  }
  const scope = bindChannelOutboxScope(
    input.scopeKey,
    noticeRuntime,
    input.route,
  );
  try {
    // An uncertain notice might already be visible. Never send a sibling;
    // preserve the Web audit record and let an operator reconcile provider
    // state instead of risking duplicate warnings.
    let acknowledged = Boolean(
      getUncertainChannelOutboxForTurn(noticeRuntime.runId),
    );
    const noticeFailure: ImSendFailureRef = {};
    if (!acknowledged) {
      acknowledged = await sendImWithRetry(
        input.targetJid,
        input.text,
        [],
        {
          scopeKey: input.scopeKey,
          scopeToken: scope.token,
          operationKey: `system-notice:${input.noticeKey}`,
          ordinalSlot: `system-notice:${input.noticeKey}`,
        },
        input.presentation === 'native'
          ? { presentation: 'native' }
          : undefined,
        undefined,
        noticeFailure,
      );
    }
    const becameUncertain = Boolean(
      getUncertainChannelOutboxForTurn(noticeRuntime.runId),
    );
    if (!acknowledged && !becameUncertain) {
      if (noticeRuntime.executionDisposition === 'execute') {
        // Nothing reclaims a notice Turn in `retry_wait`: its Outbox row was
        // refused (e.g. the anchor was recalled), the window closed, or
        // another owner holds it. Close it; callers keep the Web record.
        const failureStatus =
          noticeFailure.error instanceof ScopedChannelDeliveryError
            ? noticeFailure.error.status
            : 'unknown';
        noticeRuntime.fail(
          `System notice ${input.noticeKey} was not delivered (${failureStatus})`,
        );
      }
      return false;
    }

    if (noticeRuntime.executionDisposition === 'execute') {
      if (becameUncertain) {
        noticeRuntime.interrupt(
          `System notice ${input.noticeKey} delivery is uncertain; manual reconciliation required`,
        );
      } else {
        noticeRuntime.markFinalizing();
        noticeRuntime.complete({
          originalRunId: input.originalRunId,
          noticeKey: input.noticeKey,
          delivered: true,
        });
      }
    }

    if (input.projectToWeb === false) return true;

    const msgId = `sys_notice_${noticeRuntime.runId}`;
    const timestamp = new Date().toISOString();
    ensureChatExists(input.logicalChatJid);
    storeMessageDirect(
      msgId,
      input.logicalChatJid,
      input.sender ?? '__reconciliation__',
      input.senderName ?? ASSISTANT_NAME,
      input.text,
      timestamp,
      true,
      {
        sourceJid: input.targetJid,
        meta: {
          turnId: input.messageMeta?.turnId,
          sessionId: input.messageMeta?.sessionId,
          sourceKind: input.messageMeta?.sourceKind,
          finalizationReason: input.messageMeta?.finalizationReason,
        },
      },
    );
    broadcastNewMessage(input.logicalChatJid, {
      id: msgId,
      chat_jid: input.logicalChatJid,
      sender: input.sender ?? '__reconciliation__',
      sender_name: input.senderName ?? ASSISTANT_NAME,
      content: input.text,
      timestamp,
      is_from_me: true,
      source_jid: input.targetJid,
      turn_id: input.messageMeta?.turnId ?? null,
      session_id: input.messageMeta?.sessionId ?? null,
      source_kind: input.messageMeta?.sourceKind ?? null,
      finalization_reason: input.messageMeta?.finalizationReason ?? null,
    });
    return true;
  } finally {
    activeChannelOutboxScopes.unbind(input.scopeKey, scope);
    noticeRuntime.dispose();
  }
}

async function deliverProactiveTailInterruptionNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  inputTurnId: string;
  agentId?: string | null;
  targetJid?: string | null;
  scope?: ActiveChannelOutboxScope;
}): Promise<boolean> {
  const scopeRoute = input.scope?.chatId
    ? {
        provider: input.scope.provider,
        accountId: input.scope.accountId,
        sourceJid: input.scope.sourceJid,
        chatId: input.scope.chatId,
        rootId: input.scope.rootId,
        threadId: input.scope.threadId,
      }
    : null;
  const route =
    scopeRoute ??
    (input.targetJid ? resolveDurableChannelRoute(input.targetJid) : null);
  if (input.targetJid && route) {
    const delivered = await deliverIndependentChannelSystemNotice({
      logicalChatJid: input.logicalChatJid,
      scopeKey: input.scopeKey,
      targetJid: input.targetJid,
      originalInputTurnId: input.inputTurnId,
      originalRunId: input.scope?.turnRunId ?? `proactive:${input.inputTurnId}`,
      noticeKey: 'proactive-tail-interruption',
      text: PROACTIVE_TAIL_INTERRUPTION_NOTICE,
      sender: '__system__',
      senderName: 'system',
      agentId: input.agentId,
      presentation: 'native',
      route,
    });
    if (delivered) return true;
  }

  // Web-only sessions, and native notices that could not be acknowledged,
  // still receive a durable system record explaining why no replay occurred.
  sendSystemMessage(
    input.logicalChatJid,
    'proactive_interrupted',
    PROACTIVE_TAIL_INTERRUPTION_NOTICE,
  );
  return true;
}

/**
 * Best-effort channel copy of a terminal failure that the caller has already
 * recorded for Web and settled (cursor committed). Card channels also show
 * the failure on their streaming card, but Telegram/WhatsApp/WeChat have no
 * card and would otherwise stay silent. A lost notice is only logged: holding
 * the cursor for it would replay the Agent, re-spend the model and could
 * duplicate a reply that was already delivered.
 */
async function deliverTerminalFailureNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  targetJid: string | null;
  originalInputTurnId: string;
  noticeKey: string;
  text: string;
  agentId?: string | null;
  presentation?: 'default' | 'native';
}): Promise<void> {
  if (!input.targetJid) return;
  let route: ReturnType<typeof resolveDurableChannelRoute> = null;
  let delivered = false;
  try {
    route = resolveDurableChannelRoute(input.targetJid);
    delivered = route
      ? await deliverIndependentChannelSystemNotice({
          logicalChatJid: input.logicalChatJid,
          scopeKey: input.scopeKey,
          targetJid: input.targetJid,
          originalInputTurnId: input.originalInputTurnId,
          originalRunId: `terminal-notice:${input.originalInputTurnId}`,
          noticeKey: input.noticeKey,
          text: input.text,
          sender: '__system__',
          senderName: 'system',
          agentId: input.agentId,
          presentation: input.presentation,
          // The caller already wrote the canonical Web system record.
          projectToWeb: false,
          route,
        })
      : false;
  } catch (err) {
    logger.warn(
      { err, targetJid: input.targetJid, noticeKey: input.noticeKey },
      'Terminal failure notice threw before channel delivery',
    );
  }
  if (!delivered) {
    logger.warn(
      {
        chatJid: input.logicalChatJid,
        targetJid: input.targetJid,
        inputTurnId: input.originalInputTurnId,
        noticeKey: input.noticeKey,
        routeResolved: Boolean(route),
      },
      'Terminal failure notice not delivered to channel; Web record kept, input stays settled',
    );
  }
}

/**
 * Steers waiting for the model to begin the turn they interrupt, by lane.
 * An interrupt consumes the turn's input, and that input is in the SDK
 * session only once the model has begun on it: steering a Worker that is
 * still starting would lose its whole assignment. Memory is enough: a
 * restart ends the turn, and its input runs again before the queued steer.
 */
const heldSteers = new Map<string, string[]>();

/** The model has begun a lane's turn: a steer held for it interrupts it. */
function releaseHeldSteer(laneJid: string): void {
  const messageIds = heldSteers.get(laneJid) ?? [];
  heldSteers.delete(laneJid);
  for (const messageId of messageIds) {
    // Refused when the input has run or was withdrawn meanwhile. One interrupt
    // serves them all: the whole queue is the next batch.
    if (steerQueuedFollowUpBatch(laneJid, messageId).ok) return;
  }
}

/**
 * Admit an input the host composed (an automation run's, a team input) like
 * an inbound follow-up: behind an active turn it becomes a visible queued
 * item, and `steer` interrupts that turn for it.
 */
function admitComposedLaneInput(input: {
  laneJid: string;
  messageId: string;
  sourceJid: string;
  mode?: 'queue' | 'steer';
}): 'started' | 'queued' | 'steered' {
  const held =
    input.mode === 'steer' && !queue.hasActiveQueryBegun(input.laneJid);
  const { disposition } = handleIncomingFollowUp({
    targetJid: input.laneJid,
    sourceJid: input.sourceJid,
    messageId: input.messageId,
    senderImId: '',
    requestedMode: held ? 'queue' : (input.mode ?? 'queue'),
  });
  if (disposition === 'started') return 'started';
  if (held) {
    heldSteers.set(input.laneJid, [
      ...(heldSteers.get(input.laneJid) ?? []),
      input.messageId,
    ]);
  }
  broadcastFollowUpUpdate(input.laneJid);
  return held || disposition === 'steered' ? 'steered' : 'queued';
}

/**
 * A proactive session's SDK final is never published. For a team lane that
 * is every turn by design (it speaks through the team tools, never
 * send_message), so it is only a debug line there.
 */
function logSuppressedProactiveFinal(
  teamRole: TeamRole | null,
  fields: Record<string, unknown>,
): void {
  const message =
    'Suppressed Proactive agent SDK final without send_message delivery';
  if (teamRole) logger.debug(fields, message);
  else logger.warn(fields, message);
}

/** Post one team reply (team mode) through the durable Outbox. */
function deliverTeamReply(
  request: TeamReplyRequest,
): Promise<TeamReplyOutcome> {
  const route = resolveDurableChannelRoute(request.channelJid);
  if (!route || route.provider !== 'feishu') {
    // The account may not be connected yet: try again later.
    return Promise.resolve({
      ok: false,
      error: 'The group has no Feishu delivery route.',
      retryable: true,
    });
  }
  return deliverTeamReplyThroughOutbox(request, route, (context, capability) =>
    imManager.executeFeishuCapability(request.channelJid, context, capability),
  );
}

function resolveDurableChannelRoute(targetJid: string): {
  provider: string;
  accountId: string;
  sourceJid: string;
  chatId: string;
  rootId: string | null;
  threadId: string | null;
} | null {
  const address = parseChannelAddress(targetJid);
  if (!address) return null;
  const group = getRegisteredGroup(channelConversationJid(targetJid));
  const accountId = address.channelAccountId ?? group?.channel_account_id;
  if (!accountId) return null;
  return {
    provider: address.provider,
    accountId,
    sourceJid: targetJid,
    chatId: address.externalChatId,
    rootId: address.rootMessageId ?? null,
    threadId: address.threadId ?? null,
  };
}

/**
 * A final reply that references a local image the Agent already delivered in
 * this Turn (e.g. via `send_image`) must not send a second copy under the
 * final-reply slot. Matched by content hash on the Turn's delivered rows.
 */
function imageAlreadyDeliveredInTurn(
  scope: ActiveChannelOutboxScope | undefined,
  imageBuffer: Buffer,
): boolean {
  if (!scope) return false;
  const contentHash = crypto
    .createHash('sha256')
    .update(imageBuffer)
    .digest('hex');
  try {
    const delivered = hasDeliveredChannelImageWithContentHash(
      scope.turnRunId,
      contentHash,
    );
    if (delivered) {
      logger.info(
        { turnRunId: scope.turnRunId, contentHash },
        'Skipped final-reply image already delivered in this turn',
      );
    }
    return delivered;
  } catch (err) {
    logger.warn(
      { err, turnRunId: scope.turnRunId },
      'Could not check delivered images for this turn',
    );
    return false;
  }
}

async function sendTaskImageWithRetry(
  targetJid: string,
  imageBuffer: Buffer,
  mimeType: string,
  caption?: string,
  fileName?: string,
  outbox?: ChannelOutboxDeliveryRef,
  failure?: ImSendFailureRef,
): Promise<boolean> {
  if (isLogicalSessionSendTarget(targetJid)) {
    logger.error(
      { targetJid },
      'Refused IM image addressed to a logical #agent: session JID',
    );
    return false;
  }
  if (!imManager.isChannelAvailableForJid(targetJid)) return false;
  const channelType = getChannelType(targetJid);
  if (channelType === 'feishu' && outbox && caption) {
    // Feishu historically publishes the image before its caption. Keep that
    // order while giving each caption page its own durable physical receipt.
    const imageDelivered = await sendTaskImageWithRetry(
      targetJid,
      imageBuffer,
      mimeType,
      undefined,
      fileName,
      childChannelOutboxRef(outbox, 'image'),
      failure,
    );
    if (!imageDelivered) return false;
    const captions = await deliverFeishuScopedText(caption, {
      slot: 'caption',
      onCapacityResolved: settleFeishuCapacityReplacement,
      send: async (page) => {
        const pageFailure: { error?: unknown } = {};
        const delivered = await deliverScopedChannelOutput(
          targetJid,
          childChannelOutboxRef(outbox, page.slot),
          {
            kind: 'text',
            payload: {
              text: page.text,
              role: 'image_caption',
              presentation: 'native',
            },
            send: (item) =>
              imManager.sendMessage(targetJid, page.text, [], {
                ...turnInputAnchorOptions(item),
                presentation: 'native',
                deliveryId: item.id,
                chunkIndex: page.index + 1,
                physicalOutput: true,
              }),
            failure: pageFailure,
          },
        );
        return { delivered: delivered === true, error: pageFailure.error };
      },
    });
    if (!captions.delivered && failure) {
      const tail =
        captions.error instanceof ScopedChannelDeliveryError
          ? captions.error
          : new ScopedChannelDeliveryError(
              'busy',
              'Feishu caption was not acknowledged',
              { cause: captions.error },
            );
      failure.error = new ScopedChannelPartialDeliveryError(
        1 + captions.deliveredOutputs,
        1 + captions.totalOutputs,
        tail,
      );
    }
    return captions.delivered;
  }

  const separatesImageCaption =
    channelType === 'wechat' ||
    channelType === 'dingtalk' ||
    channelType === 'wecom';
  let effectiveOutbox = outbox;
  let effectiveCaption = caption;
  let captionChunkCount = 0;

  if (separatesImageCaption && outbox && caption) {
    const captionChunks =
      channelType === 'wechat' ? prepareWeChatTextChunks(caption) : [caption];
    captionChunkCount = captionChunks.length;
    let acknowledgedCaptions = 0;
    for (let index = 0; index < captionChunks.length; index++) {
      const chunk = captionChunks[index]!;
      const delivered = await deliverScopedChannelOutput(
        targetJid,
        childChannelOutboxRef(outbox, `caption:${index}`),
        {
          kind: 'text',
          payload: { text: chunk, role: 'image_caption' },
          send: (item) =>
            imManager.sendMessage(targetJid, chunk, [], {
              ...turnInputAnchorOptions(item),
              deliveryId: item.id,
              chunkIndex: index,
              physicalOutput: true,
            }),
        },
      );
      if (delivered !== true) {
        if (acknowledgedCaptions > 0) {
          logger.warn(
            {
              targetJid,
              acknowledgedOutputs: acknowledgedCaptions,
              totalOutputs: captionChunks.length + 1,
            },
            'Image delivery is partial after caption chunk failure',
          );
        }
        return false;
      }
      acknowledgedCaptions += 1;
    }
    effectiveCaption = undefined;
    effectiveOutbox = childChannelOutboxRef(outbox, 'image');
  }

  const scoped = await deliverScopedChannelOutput(targetJid, effectiveOutbox, {
    kind: 'image',
    payload: {
      mimeType,
      caption: effectiveCaption ?? null,
      fileName: fileName ?? null,
      contentHash: crypto
        .createHash('sha256')
        .update(imageBuffer)
        .digest('hex'),
    },
    send: (item) =>
      imManager.sendImage(
        targetJid,
        imageBuffer,
        mimeType,
        effectiveCaption,
        fileName,
        {
          ...turnInputAnchorOptions(item),
          deliveryId: item.id,
          chunkIndex: captionChunkCount,
          physicalOutput: separatesImageCaption,
        },
      ),
  });
  if (scoped !== null) {
    if (!scoped && captionChunkCount > 0) {
      logger.warn(
        {
          targetJid,
          acknowledgedOutputs: captionChunkCount,
          totalOutputs: captionChunkCount + 1,
        },
        'Image delivery is partial after image send failure',
      );
    }
    return scoped;
  }
  return retryImOperation(
    'send_task_image',
    targetJid,
    () =>
      imManager.sendImage(targetJid, imageBuffer, mimeType, caption, fileName),
    failure,
  );
}

async function sendTaskFileWithRetry(
  targetJid: string,
  filePath: string,
  fileName: string,
  outbox?: ChannelOutboxDeliveryRef,
  failure?: ImSendFailureRef,
): Promise<boolean> {
  if (isLogicalSessionSendTarget(targetJid)) {
    logger.error(
      { targetJid },
      'Refused IM file addressed to a logical #agent: session JID',
    );
    return false;
  }
  if (!imManager.isChannelAvailableForJid(targetJid)) return false;
  if (outbox) {
    const scoped = await deliverScopedChannelOutput(targetJid, outbox, {
      kind: 'file',
      payload: {
        fileName,
        contentHash: crypto
          .createHash('sha256')
          .update(fs.readFileSync(filePath))
          .digest('hex'),
      },
      send: (item) =>
        imManager.sendFile(targetJid, filePath, fileName, {
          ...turnInputAnchorOptions(item),
          deliveryId: item.id,
          chunkIndex: 0,
          physicalOutput: getChannelType(targetJid) === 'wechat',
        }),
    });
    if (scoped !== null) return scoped;
  }
  return retryImOperation(
    'send_task_file',
    targetJid,
    () => imManager.sendFile(targetJid, filePath, fileName),
    failure,
  );
}

/**
 * Stable, machine-readable refusal for the per-turn reply fuse.
 *
 * The model must be able to tell "stop talking" from "retry later"; collapsing
 * every failure into one opaque string is what makes a looping model retry
 * forever. The limit itself is never stated, so it cannot be treated as a quota.
 */
const REPLY_LIMIT_REACHED_ERROR =
  'reply_limit_reached: this turn has already delivered its maximum number of user-visible messages. Do not retry or rephrase; end the turn now.';

function isCursorAfter(candidate: MessageCursor, base: MessageCursor): boolean {
  if (candidate.sequence !== undefined && base.sequence !== undefined) {
    return candidate.sequence > base.sequence;
  }
  if (candidate.timestamp > base.timestamp) return true;
  if (candidate.timestamp < base.timestamp) return false;
  return candidate.id > base.id;
}

function normalizeCursor(value: unknown): MessageCursor {
  if (typeof value === 'string') {
    return { timestamp: value, id: '' };
  }
  if (
    value &&
    typeof value === 'object' &&
    typeof (value as { timestamp?: unknown }).timestamp === 'string'
  ) {
    const maybeId = (value as { id?: unknown }).id;
    const maybeSequence = (value as { sequence?: unknown }).sequence;
    return {
      timestamp: (value as { timestamp: string }).timestamp,
      id: typeof maybeId === 'string' ? maybeId : '',
      ...(typeof maybeSequence === 'number' &&
      Number.isSafeInteger(maybeSequence) &&
      maybeSequence >= 0
        ? { sequence: maybeSequence }
        : {}),
    };
  }
  return { ...EMPTY_CURSOR };
}

/**
 * Web Push: the notice that tells the conversation's owner, on their other
 * devices, that a Web-typed input finished or failed; null when the turn is
 * not one that is pushed. `imSourceJid` is the IM chat the input came from,
 * when it did: that IM notifies by itself. Never throws.
 */
function webTurnPushNotice(input: {
  agentId: string;
  kind: 'reply' | 'error';
  text: string;
  imSourceJid: string | null;
  automationRunId: string | null;
}): WebTurnNotice | null {
  try {
    const agent = getAgent(input.agentId);
    if (!agent) return null;
    const group = getRegisteredGroup(agent.chat_jid);
    if (!group) return null;
    if (
      !isWebOriginTurn({
        imSourceJid: input.imSourceJid,
        automationRunId: input.automationRunId,
        teamLane: teamLaneOf(agent) !== null,
        sessionKind: agent.kind,
        sessionSourceKind: agent.source_kind,
      })
    ) {
      return null;
    }
    return {
      ownerUserId: group.created_by,
      kind: input.kind,
      workspaceName: group.name,
      sessionName: agent.name,
      text: input.text,
      conversation: {
        chatJid: agent.chat_jid,
        folder: group.folder,
        agentId: agent.id,
      },
    };
  } catch (err) {
    logger.warn({ err, agentId: input.agentId }, 'Web push dispatch failed');
    return null;
  }
}

/** Push a turn outcome when it is one that is pushed. Never throws. */
function pushWebTurnOutcome(
  input: Parameters<typeof webTurnPushNotice>[0],
): void {
  const notice = webTurnPushNotice(input);
  if (notice) void notifyWebTurn(notice);
}

function sendSystemMessage(jid: string, type: string, detail: string): void {
  const msgId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  ensureChatExists(jid);
  storeMessageDirect(
    msgId,
    jid,
    '__system__',
    'system',
    `${type}:${detail}`,
    timestamp,
    true,
  );
  broadcastNewMessage(jid, {
    id: msgId,
    chat_jid: jid,
    sender: '__system__',
    sender_name: 'system',
    content: `${type}:${detail}`,
    timestamp,
    is_from_me: true,
  });
}

function sendBillingDeniedMessage(jid: string, content: string): string {
  const msgId = `sys_quota_${Date.now()}`;
  const timestamp = new Date().toISOString();
  ensureChatExists(jid);
  storeMessageDirect(
    msgId,
    jid,
    '__billing__',
    ASSISTANT_NAME,
    content,
    timestamp,
    true,
  );
  broadcastNewMessage(jid, {
    id: msgId,
    chat_jid: jid,
    sender: '__billing__',
    sender_name: ASSISTANT_NAME,
    content,
    timestamp,
    is_from_me: true,
  });
  return msgId;
}

/** The quota notice a non-admin owner over quota gets instead of a turn. */
function billingDeniedNoticeOf(
  ownerId: string | null | undefined,
): string | null {
  if (!ownerId || !isBillingEnabled()) return null;
  const owner = getUserById(ownerId);
  if (!owner || owner.role === 'admin') return null;
  const access = checkBillingAccessFresh(ownerId, owner.role);
  return access.allowed ? null : formatBillingAccessDeniedMessage(access);
}

/**
 * Answer a session batch with the quota notice instead of running it: on the
 * batch's IM route when it has one, else in the session's Web transcript. The
 * batch is consumed; a notice the channel did not acknowledge leaves it for a
 * retry (false).
 */
async function answerSessionBatchWithBillingNotice(input: {
  laneJid: string;
  folder: string;
  agentId: string;
  text: string;
  messages: NewMessage[];
  replySourceImJid: string | null;
}): Promise<boolean> {
  failDelegatedWorkerRun(input.agentId, '额度不足，无法运行');
  const last = input.messages[input.messages.length - 1];
  if (input.replySourceImJid) {
    const route = resolveDurableChannelRoute(input.replySourceImJid);
    const acknowledged = route
      ? await deliverIndependentChannelSystemNotice({
          logicalChatJid: input.laneJid,
          scopeKey: channelTurnScope(input.folder, input.agentId),
          targetJid: input.replySourceImJid,
          originalInputTurnId: last.id,
          originalRunId: `billing:${last.id}`,
          noticeKey: 'billing-denied',
          text: input.text,
          sender: '__billing__',
          agentId: input.agentId,
          route,
        })
      : false;
    if (!acknowledged) {
      logger.warn(
        { laneJid: input.laneJid, messageId: last.id },
        'Quota notice not acknowledged; preserving input cursor for retry',
      );
      return false;
    }
  } else {
    sendBillingDeniedMessage(input.laneJid, input.text);
  }
  completeOutOfBandMessages(input.laneJid, input.messages);
  await clearStandaloneProcessingIndicatorsForMessages(
    input.laneJid,
    input.messages,
  );
  logger.info(
    { laneJid: input.laneJid, messageCount: input.messages.length },
    'Billing access denied, session batch answered with the quota notice',
  );
  return true;
}

type PluginReplyOptions = {
  originalMessageId: string;
  groupFolder: string;
  imRouteJid?: string | null;
  agentId: string;
};

/**
 * A plugin command answered without the agent. When the command was an
 * automation run's prompt, the reply is the run's result: it settles the run,
 * and a quiet run keeps it on the Web.
 */
async function sendPluginExpanderReply(
  jid: string,
  content: string,
  options: PluginReplyOptions,
): Promise<{ messageId: string; acknowledged: boolean }> {
  const original = getAgentBuilderInputMessage(jid, options.originalMessageId);
  const runId = original ? automationRunIdOf(original) : null;
  const delivery = await deliverPluginExpanderReply(jid, content, {
    ...options,
    imRouteJid: isAutomationRunSilenced(runId) ? null : options.imRouteJid,
  });
  if (runId && delivery.acknowledged) {
    settleAutomationRun(runId, { status: 'success', resultText: content });
  }
  return delivery;
}

/**
 * Persist + broadcast a plugin-expander system reply (e.g. command conflict,
 * docker container offline). Mirrors `sendBillingDeniedMessage` but uses the
 * `__plugin__` synthetic sender so audits can distinguish the two paths.
 *
 * When `imRouteJid` is a connected IM channel, also fan the reply out to that
 * channel so users on Feishu / Telegram / QQ / DingTalk see the response —
 * without this, plugin-expander system replies (conflict / offline-runner /
 * etc.) would silently drop on IM and the slash command appears to no-op
 * (#20 P1-1).
 */
async function deliverPluginExpanderReply(
  jid: string,
  content: string,
  options: PluginReplyOptions,
): Promise<{ messageId: string; acknowledged: boolean }> {
  const msgId = `sys_plugin_${crypto
    .createHash('sha256')
    .update(`${jid}:${options.originalMessageId}`)
    .digest('hex')
    .slice(0, 24)}`;
  const timestamp = new Date().toISOString();
  ensureChatExists(jid);
  storeMessageDirect(
    msgId,
    jid,
    '__plugin__',
    ASSISTANT_NAME,
    content,
    timestamp,
    true,
  );
  broadcastNewMessage(jid, {
    id: msgId,
    chat_jid: jid,
    sender: '__plugin__',
    sender_name: ASSISTANT_NAME,
    content,
    timestamp,
    is_from_me: true,
  });
  const imRouteJid = options.imRouteJid;
  if (!imRouteJid || !getChannelType(imRouteJid)) {
    return { messageId: msgId, acknowledged: true };
  }
  const address = parseChannelAddress(imRouteJid);
  const routeGroup = address
    ? getRegisteredGroup(channelConversationJid(imRouteJid))
    : undefined;
  const accountId = address?.channelAccountId ?? routeGroup?.channel_account_id;
  if (!address || !accountId) {
    logger.error(
      { jid, imRouteJid, originalMessageId: options.originalMessageId },
      'Suppressed plugin-expander IM reply without an exact channel account',
    );
    return { messageId: msgId, acknowledged: false };
  }

  const runtime = ChannelTurnRuntime.start({
    provider: address.provider,
    accountId,
    sourceJid: imRouteJid,
    chatId: address.externalChatId,
    rootId: address.rootMessageId,
    threadId: address.threadId,
    externalMessageId: `${options.originalMessageId}:plugin-expander-reply`,
    correlationId: options.originalMessageId,
    agentId: options.agentId,
    sessionId: getSession(options.groupFolder, options.agentId) ?? null,
  });
  if (runtime.executionDisposition !== 'execute') {
    const disposition = runtime.executionDisposition;
    if (disposition === 'manual_reconciliation') {
      const notified = await deliverChannelManualReconciliationNotice({
        logicalChatJid: jid,
        scopeKey: channelTurnScope(options.groupFolder, options.agentId),
        targetJid: imRouteJid,
        runtime,
        agentId: options.agentId,
        route: {
          provider: address.provider,
          accountId,
          sourceJid: imRouteJid,
          chatId: address.externalChatId,
          rootId: address.rootMessageId,
          threadId: address.threadId,
        },
      });
      runtime.dispose();
      return { messageId: msgId, acknowledged: notified };
    }
    const existing = getChannelTurnRun(runtime.runId);
    runtime.dispose();
    return {
      messageId: msgId,
      acknowledged: existing?.status === 'completed',
    };
  }

  const scopeKey = channelTurnScope(options.groupFolder, options.agentId);
  const scope = bindChannelOutboxScope(scopeKey, runtime, {
    provider: address.provider,
    accountId,
    sourceJid: imRouteJid,
    chatId: address.externalChatId,
    rootId: address.rootMessageId,
    threadId: address.threadId,
  });
  let acknowledged = false;
  try {
    acknowledged = await sendImWithRetry(imRouteJid, content, [], {
      scopeKey,
      scopeToken: scope.token,
      operationKey: `plugin-expander:${options.originalMessageId}:${msgId}`,
      ordinalSlot: 'plugin-expander-reply',
    });
    if (acknowledged) {
      acknowledged =
        runtime.markFinalizing() &&
        runtime.complete({
          cursorCommitted: true,
          replyDelivered: true,
          inputTurnId: options.originalMessageId,
        });
    } else {
      const uncertain = getUncertainChannelOutboxForTurn(runtime.runId);
      if (uncertain) {
        runtime.interrupt(
          `Plugin-expander delivery ${uncertain.id} is uncertain; manual reconciliation required`,
        );
      } else {
        runtime.retry('Plugin-expander reply was not physically acknowledged');
      }
    }
  } finally {
    activeChannelOutboxScopes.unbind(scopeKey, scope);
    runtime.dispose();
  }
  return { messageId: msgId, acknowledged };
}

async function clearSessionRuntimeFiles(
  folder: string,
  agentId: string,
): Promise<void> {
  const claudeDir = sessionClaudeDir(folder, agentId);
  if (!fs.existsSync(claudeDir)) return;

  let cleared = false;
  try {
    for (const entry of fs.readdirSync(claudeDir)) {
      if (entry === 'settings.json') continue;
      fs.rmSync(path.join(claudeDir, entry), { recursive: true, force: true });
    }
    cleared = true;
  } catch {
    logger.info(
      { folder, agentId },
      'Direct session cleanup failed, trying Docker fallback',
    );
  }

  // Single-user host mode never runs Docker; the files a container left
  // behind stay until an admin removes them.
  if (!cleared && !isSingleUserHost()) {
    try {
      await execFileAsync(
        'docker',
        [
          'run',
          '--rm',
          '-v',
          `${claudeDir}:/target`,
          CONTAINER_IMAGE,
          'sh',
          '-c',
          'find /target -mindepth 1 -not -name settings.json -exec rm -rf {} + 2>/dev/null; exit 0',
        ],
        { timeout: 15_000 },
      );
    } catch (err) {
      logger.error({ folder, agentId, err }, 'Docker fallback cleanup failed');
    }
  }
}

/**
 * Whether an IM chat is a 1:1 conversation. Feishu JIDs do not encode the
 * chat type, so the persisted provider chat mode decides; an unknown Feishu
 * chat is treated as a group (fail closed for owner-scoped reads).
 */
function isDirectImConversation(
  chatJid: string,
  group: RegisteredGroup | undefined,
  /** Provider-reported chat type of the current message, when known. */
  chatType?: string,
): boolean {
  if (chatType === 'p2p') return true;
  if (chatType === 'group') return false;
  if (isDirectMessageJid(chatJid)) return true;
  return (
    resolveChannelConversationKind(channelConversationJid(chatJid), {
      feishu_chat_mode: group?.feishu_chat_mode,
      feishu_group_message_type: group?.feishu_group_message_type,
    }) === 'direct'
  );
}

/**
 * Persist `feishu_chat_mode = 'p2p'` the first time the provider reports a
 * chat as 1:1. Chats bound through IM `/bind` or a default workspace never
 * stored their mode, which made every owner/target rule treat a private
 * chat as a group. Only fills a missing mode; never touches group/topic.
 */
function learnFeishuDirectChat(
  chatJid: string,
  chatType: string | undefined,
): void {
  if (chatType !== 'p2p' || getChannelType(chatJid) !== 'feishu') return;
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group || group.feishu_chat_mode) return;
  try {
    if (learnFeishuDirectChatMode(chatJid) && registeredGroups[chatJid]) {
      registeredGroups[chatJid] = {
        ...registeredGroups[chatJid],
        feishu_chat_mode: 'p2p',
      };
    }
  } catch (err) {
    logger.warn({ err, chatJid }, 'Failed to persist Feishu direct chat mode');
  }
}

/**
 * Read commands that expose the owner's data beyond this chat's own
 * conversation: `/list` enumerates every workspace and session of the owner,
 * `/recall` summarizes Session history that may include the owner's private
 * Web inputs. In group chats they are owner-only; `/status` and `/where`
 * only describe this chat's own binding and stay available to members.
 */
const GROUP_OWNER_ONLY_READ_IM_COMMANDS: ReadonlySet<string> = new Set([
  'list',
  'ls',
  'recall',
  'rc',
]);

function isVerifiedImWorkspaceOwner(
  chatJid: string,
  group: RegisteredGroup | undefined,
  senderImId: string | undefined,
): boolean {
  if (
    !group ||
    !senderImId ||
    !group.created_by ||
    group.owner_claim_source === 'transfer_reset'
  ) {
    return false;
  }
  return isWorkspaceOwnerImSender(
    chatJid,
    senderImId,
    buildWorkspaceOwnerIdentityLookup(group.created_by, group.folder),
  );
}

/**
 * How checkImOwnerCommand treats this sender in this chat: a direct chat, or a
 * group sender the host verified as the workspace owner. Slash commands and
 * runtime controls (/clear, /fresh) both gate through this, so the two keep
 * one owner boundary.
 */
function imOwnerCheckOptions(
  chatJid: string,
  group: RegisteredGroup | undefined,
  senderImId: string | undefined,
  chatType?: string,
): ImOwnerCheckOptions {
  const isDirect = isDirectImConversation(chatJid, group, chatType);
  return {
    isDirect,
    isVerifiedWorkspaceOwner:
      !isDirect && isVerifiedImWorkspaceOwner(chatJid, group, senderImId),
  };
}

function checkGroupOwnerOnlyRead(
  cmd: string,
  chatJid: string,
  group: RegisteredGroup | undefined,
  senderImId: string | undefined,
  chatType?: string,
  isVerifiedWorkspaceOwner = false,
): string | null {
  if (!GROUP_OWNER_ONLY_READ_IM_COMMANDS.has(cmd)) return null;
  if (isDirectImConversation(chatJid, group, chatType)) return null;
  if (!senderImId) return '⚠️ 该通道暂不支持此命令（缺少发送者身份）';
  if (
    isVerifiedWorkspaceOwner &&
    group &&
    group.owner_claim_source !== 'transfer_reset' &&
    (!group.owner_im_id ||
      group.owner_im_id === senderImId ||
      group.owner_claim_source === 'explicit')
  ) {
    return null;
  }
  if (!group?.owner_im_id) {
    return '⚠️ 群聊中该命令仅限工作区 owner 使用；请由工作区主人在私聊配对或在 Web 中配置 owner 后执行';
  }
  if (senderImId !== group.owner_im_id) {
    return '⚠️ 群聊中只有工作区 owner 才能执行此命令';
  }
  if (!isTrustedOwnerClaimSource(group.owner_claim_source)) {
    return `⚠️ ${TRUSTED_OWNER_GROUP_IM_COMMAND_REJECTION}`;
  }
  return null;
}

/**
 * Slash command handler for IM channels (Feishu/Telegram).
 * Returns a reply string on success, or null if command not recognized.
 * @param senderImId 发送者的 IM 标识符（如飞书 open_id），由支持的 IM 通道传入
 */
async function handleCommand(
  chatJid: string,
  command: string,
  senderImId?: string,
  mentions?: ChannelCommandMention[],
  /** Routed native metadata (topic/thread) of the command message, if known. */
  messageMeta?: ChannelMessageMeta,
): Promise<string | null> {
  const parts = command.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const rawArgs = command.slice(parts[0].length).trim();

  // Owner gate for destructive IM commands. See OWNER_REQUIRED_IM_COMMANDS
  // doc in im-command-utils.ts for the exclusion rationale (notably
  // /owner_mention stays open as the bootstrap path for unowned groups).
  learnFeishuDirectChat(chatJid, messageMeta?.chatType);
  let group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);

  // DM auto-claim: in a 1:1 IM chat the sender is unambiguously the owner, so
  // claim them on the first owner-required command instead of forcing a
  // separate /owner_mention (pure friction for a single-person DM). Group
  // chats never auto-claim — isDirectMessageJid returns false for them, so the
  // first commander can't silently grab ownership. Feishu already auto-sets
  // owner_im_id via its DM owner-learn path, so this only kicks in for the
  // non-Feishu channels that buildOnNewChat leaves unowned.
  if (
    OWNER_REQUIRED_IM_COMMANDS.has(cmd) &&
    group &&
    !group.owner_im_id &&
    group.owner_claim_source !== 'transfer_reset' &&
    senderImId &&
    isDirectMessageJid(chatJid)
  ) {
    const claimed = claimOwner(group, senderImId, 'trusted_direct');
    persistGroupUpdate(chatJid, claimed, registeredGroups);
    group = claimed;
    logger.info(
      { chatJid, senderImId },
      'Auto-claimed DM owner on first owner-required command',
    );
  }

  const ownerOptions = imOwnerCheckOptions(
    chatJid,
    group,
    senderImId,
    messageMeta?.chatType,
  );
  const ownerCheck = checkImOwnerCommand(cmd, group, senderImId, ownerOptions);
  if (!ownerCheck.ok) {
    return `⚠️ ${ownerCheck.reason}`;
  }
  const groupReadRejection = checkGroupOwnerOnlyRead(
    cmd,
    chatJid,
    group,
    senderImId,
    messageMeta?.chatType,
    ownerOptions.isVerifiedWorkspaceOwner,
  );
  if (groupReadRejection) return groupReadRejection;

  switch (cmd) {
    case 'clear':
      return handleClearCommand(chatJid, messageMeta);
    case 'fresh':
      return handleFreshCommand(chatJid, rawArgs, messageMeta);
    case 'model':
      return handleModelCommand(chatJid, rawArgs, messageMeta);
    case 'list':
    case 'ls':
      return handleListCommand(chatJid);
    case 'status':
      return handleStatusCommand(chatJid);
    case 'recall':
    case 'rc':
      return handleRecallCommand(chatJid, messageMeta);
    case 'where':
      return handleWhereCommand(chatJid);
    case 'unbind':
      return handleUnbindCommand(chatJid);
    case 'bind':
      return handleBindCommand(chatJid, rawArgs);
    case 'new':
      return handleNewCommand(chatJid, rawArgs);
    case 'require_mention':
      return handleRequireMentionCommand(chatJid, rawArgs, senderImId);
    case 'owner_mention':
      return handleOwnerMentionCommand(chatJid, senderImId);
    case 'release_owner':
      return handleReleaseOwnerCommand(chatJid);
    case 'sw':
    case 'spawn':
      return handleSpawnCommand(chatJid, rawArgs, chatJid, messageMeta);
    case 'allow':
      return handleAllowCommand(chatJid, senderImId, mentions);
    case 'disallow':
      return handleDisallowCommand(chatJid, senderImId, mentions);
    case 'allowlist':
      return handleAllowlistCommand(chatJid);
    default:
      return null;
  }
}

const UNBOUND_CHAT_REPLY = '本聊天未绑定会话。';

/**
 * The session `/clear`, `/fresh` and `/recall` act on: in a topic container
 * the existing session of this message's topic, otherwise the one session
 * the chat is bound to. Lookup only; the reply to send when there is none.
 */
function resolveCommandSession(
  command: string,
  chatJid: string,
  group: RegisteredGroup | undefined,
  messageMeta?: ChannelMessageMeta,
): BoundChatTarget | string {
  if (!group) return UNBOUND_CHAT_REPLY;
  const lookupGroup = (jid: string) =>
    registeredGroups[jid] ?? getRegisteredGroup(jid);
  if (isNativeContextContainer(chatJid, group)) {
    const thread =
      messageMeta?.nativeContextType === 'thread'
        ? resolveNativeThreadContext(messageMeta)
        : null;
    if (!thread) {
      return `📭 话题群中每个话题是独立会话，请在具体话题内发送 /${command}。`;
    }
    const binding = getImContextBinding(chatJid, 'thread', thread.contextId);
    return (
      (binding &&
        resolveSessionTarget(binding.agent_id, lookupGroup, getAgent)) ||
      '📭 该话题暂无会话记录'
    );
  }
  return (
    resolveBoundChatTarget(group, lookupGroup, getAgent) ?? UNBOUND_CHAT_REPLY
  );
}

async function handleClearCommand(
  chatJid: string,
  messageMeta?: ChannelMessageMeta,
): Promise<string> {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  const target = resolveCommandSession('clear', chatJid, group, messageMeta);
  if (typeof target === 'string') return target;

  try {
    await executeSessionReset(
      target.baseChatJid,
      target.folder,
      {
        queue,
        broadcast: broadcastNewMessage,
        setLastAgentTimestamp: setCursors,
      },
      target.agentId,
    );
    return 'Session context cleared.';
  } catch (err) {
    logger.error(
      {
        chatJid,
        targetChatJid: target.targetChatJid,
        targetFolder: target.folder,
        agentId: target.agentId,
        err,
      },
      'handleCommand /clear failed',
    );
    return '清除上下文失败，请稍后重试';
  }
}

async function handleFreshCommand(
  chatJid: string,
  rawNotes: string,
  messageMeta?: ChannelMessageMeta,
): Promise<string> {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  const target = resolveCommandSession('fresh', chatJid, group, messageMeta);
  if (typeof target === 'string') return target;

  try {
    const targetGroup =
      registeredGroups[target.baseChatJid] ??
      getRegisteredGroup(target.baseChatJid);
    const snapshotCwd = targetGroup
      ? resolveWorkspaceProjectRoot(targetGroup, { agentId: target.agentId })
      : workspaceDirOf(target.folder);
    const snapshot = await captureWorkspaceSnapshot(snapshotCwd);
    const handoff = formatFreshWindowHandoff({
      notes: rawNotes,
      snapshot,
    });
    await executeFreshWindowReset(
      target.baseChatJid,
      target.folder,
      {
        queue,
        broadcast: broadcastNewMessage,
        setLastAgentTimestamp: setCursors,
      },
      {
        agentId: target.agentId,
        handoff,
      },
    );
    return FRESH_WINDOW_SUCCESS_REPLY;
  } catch (err) {
    logger.error(
      {
        chatJid,
        targetChatJid: target.targetChatJid,
        targetFolder: target.folder,
        agentId: target.agentId,
        err,
      },
      'handleCommand /fresh failed',
    );
    return FRESH_WINDOW_FAILURE_REPLY;
  }
}

/**
 * `/model`: the model of the session this message routes to, resolved like
 * `/clear`. The workspace owner chooses (the owner gate already ran), so IM
 * offers what the owner's Web picker offers.
 */
function handleModelCommand(
  chatJid: string,
  rawArgs: string,
  messageMeta?: ChannelMessageMeta,
): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  const target = resolveCommandSession('model', chatJid, group, messageMeta);
  if (typeof target === 'string') return target;
  const workspace =
    registeredGroups[target.baseChatJid] ??
    getRegisteredGroup(target.baseChatJid);
  const owner = workspace?.created_by
    ? getUserById(workspace.created_by)
    : undefined;
  if (!workspace || !owner || owner.status !== 'active') {
    return '⚠️ 无法确定工作区主人，不能切换模型';
  }
  // The same check every other Host path makes, so a privilege being revoked
  // already counts as gone.
  if (
    (workspace.executionMode || 'container') === 'host' &&
    !canExecuteOnHost(owner)
  ) {
    return '⚠️ 宿主机工作区需要管理员权限';
  }
  try {
    return runModelCommand({
      args: rawArgs,
      workspace,
      workspaceJid: target.baseChatJid,
      agentId: target.agentId,
      chooser: owner,
      runners: queue,
    });
  } catch (err) {
    logger.error(
      { chatJid, agentId: target.agentId, err },
      'handleCommand /model failed',
    );
    return '切换模型失败，请稍后重试';
  }
}

/**
 * The user's workspaces as pure WorkspaceInfo[], each with its sessions in
 * the shared list order (the user's pins first, then most recent activity).
 */
function collectWorkspaces(userId: string): WorkspaceInfo[] {
  const ownedGroups = getGroupsByOwner(userId);
  const pins = getUserPinnedSessions(userId);

  const seen = new Set<string>();
  const workspaces: WorkspaceInfo[] = [];

  for (const g of ownedGroups) {
    if (!g.jid.startsWith('web:')) continue;
    if (seen.has(g.folder)) continue;
    seen.add(g.folder);

    const agents = sortSessionsForList(
      listAgentsByJid(g.jid)
        .filter((a) => a.kind === 'conversation')
        .map((a) => ({ ...a, pinned_at: pins[a.id] ?? null })),
    ).map((a) => ({ id: a.id, name: a.name, status: a.status }));

    workspaces.push({ jid: g.jid, folder: g.folder, name: g.name, agents });
  }

  return workspaces;
}

const BIND_TARGET_NOT_FOUND =
  '未找到目标。先用 /list 查看工作区和会话短 ID，再执行 /bind <工作区>/<会话短ID>';

/**
 * `/bind <workspace>[/<session>]`: the workspace, and the one session whose
 * short id starts with, or whose name is, the part after the slash. The
 * reply to send instead when there is no such workspace or session, the
 * part after the slash is empty, it names several sessions, or the session
 * is one chats cannot bind to.
 */
function resolveBindingTarget(
  userId: string,
  rawSpec: string,
):
  | {
      workspace: WorkspaceInfo;
      session: WorkspaceInfo['agents'][number] | null;
    }
  | string {
  const spec = rawSpec.trim();
  const slash = spec.indexOf('/');
  const workspace = findWorkspaceBySpec(
    collectWorkspaces(userId),
    slash < 0 ? spec : spec.slice(0, slash),
  );
  if (!workspace) return BIND_TARGET_NOT_FOUND;
  if (slash < 0) return { workspace, session: null };

  const sessionSpec = spec.slice(slash + 1).trim();
  if (!sessionSpec) {
    return '请在 / 后写会话短 ID 或名称：/bind <工作区>/<会话短ID>';
  }
  const matches = findSessionsBySpec(workspace.agents, sessionSpec);
  if (matches.length === 0) return BIND_TARGET_NOT_FOUND;
  if (matches.length > 1) {
    return [
      '匹配到多个会话，请写更长的短 ID：',
      ...matches.map((item) => `· ${item.name} [${item.id.slice(0, 8)}]`),
    ].join('\n');
  }
  if (!isBindableSession(getAgent(matches[0].id))) {
    return '这个会话不能绑定聊天（团队、自动化或话题的会话）。';
  }
  return { workspace, session: matches[0] };
}

/**
 * Find the primary web JID for a folder (the one used for web:xxx groups).
 */
function findWebJidForFolder(folder: string): string | null {
  for (const [jid, group] of Object.entries(registeredGroups)) {
    if (group.folder === folder && jid.startsWith('web:')) return jid;
  }
  const jids = getJidsByFolder(folder);
  for (const jid of jids) {
    if (jid.startsWith('web:')) return jid;
  }
  return null;
}

function handleListCommand(chatJid: string): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';

  const userId = group.created_by;
  if (!userId) return '无法确定用户身份';

  const workspaces = collectWorkspaces(userId);
  if (workspaces.length === 0) return '没有可用的工作区';

  const location = resolveChatLocation(group);
  return (
    formatWorkspaceList(
      workspaces,
      location.folder,
      location.sessionJid ? (group.target_agent_id ?? null) : null,
    ) +
    '\n💡 /bind <工作区> 新建会话并绑定 · /bind <工作区>/<会话短ID> 绑定已有会话'
  );
}

function resolveChatLocation(group: RegisteredGroup) {
  return resolveLocationInfo(
    group,
    (jid) => registeredGroups[jid] ?? getRegisteredGroup(jid),
    getAgent,
    resolveWorkspaceJid,
  );
}

function handleStatusCommand(chatJid: string): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';

  const location = resolveChatLocation(group);
  const queueStatus = queue.getStatus();
  const settings = getSystemSettings();

  // The bound session's own lane, active or waiting.
  const sessionJid = location.sessionJid;
  const isActive =
    !!sessionJid &&
    queueStatus.groups.some((g) => g.jid === sessionJid && g.active);
  const waitingIndex = sessionJid
    ? queueStatus.waitingGroupJids.indexOf(sessionJid)
    : -1;
  const queuePosition =
    !isActive && waitingIndex >= 0 ? waitingIndex + 1 : null;

  const status = formatSystemStatus(
    location,
    {
      activeContainerCount: queueStatus.activeContainerCount,
      activeHostProcessCount: queueStatus.activeHostProcessCount,
      maxContainers: settings.maxConcurrentContainers,
      waitingCount: queueStatus.waitingCount,
      waitingGroupJids: queueStatus.waitingGroupJids,
    },
    isActive,
    queuePosition,
  );
  // Team mode: how much work the group has going (ids only, no titles).
  return resolveTeamGroup(chatJid)
    ? `${status}\n团队模式：进行中的工作项 ${countOpenWorkItems(chatJid)} 个`
    : status;
}

function handleWhereCommand(chatJid: string): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';

  const location = resolveChatLocation(group);
  const lines = [`📍 当前绑定: ${location.locationLine}`];
  if (location.replyPolicy) {
    lines.push(`🔁 回复策略: ${location.replyPolicy}`);
  }
  return lines.join('\n');
}

function handleUnbindCommand(chatJid: string): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';
  if (!unbindImGroup(chatJid, 'IM slash command unbind')) {
    return '解绑失败，请稍后重试。';
  }
  return '已解绑。后续消息不会触发回复，请在 HappyClaw 中重新绑定后使用。';
}

function isAdminHostOnlyOwner(ownerId: string | null | undefined): boolean {
  if (!ownerId || !isAdminHostOnlyEffective()) return false;
  return canExecuteOnHost(getUserById(ownerId));
}

/**
 * `/bind <workspace>/<session>` binds the chat to that session; `/bind
 * <workspace>` makes a new session there, named after the chat, and binds
 * it. A topic container binds the workspace itself: each topic gets its own
 * session.
 */
function handleBindCommand(chatJid: string, rawSpec: string): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';
  const userId = group.created_by;
  if (!userId) return '无法确定当前聊天所属用户';
  if (!rawSpec)
    return '用法: /bind <工作区> 新建会话并绑定，或 /bind <工作区>/<会话短ID>';

  const resolved = resolveBindingTarget(userId, rawSpec);
  if (typeof resolved === 'string') return resolved;
  const { workspace } = resolved;

  let updated: RegisteredGroup;
  let display: string;
  if (isNativeContextContainer(chatJid, group)) {
    if (resolved.session) {
      return '飞书话题群只能绑定工作区，不能绑定单个会话。请使用 /bind <工作区>。';
    }
    updated = buildWorkspaceMountUpdate(group, workspace.jid, 'thread_map', {
      replyPolicy: 'source_only',
    });
    display = `${workspace.name}（每个话题一个会话）`;
  } else {
    let sessionId = resolved.session?.id;
    display = `${workspace.name} / ${resolved.session?.name}`;
    if (!sessionId) {
      const name = group.name?.trim() || '新对话';
      const created = createAutoImConversationAgent({
        userId,
        sourceJid: chatJid,
        groupFolder: workspace.folder,
        name,
      });
      if (!created) return '新建会话失败，请稍后重试。';
      sessionId = created.agentId;
      display = `${workspace.name} / ${name}（新会话）`;
    }
    updated = buildSessionMountUpdate(group, sessionId, {
      replyPolicy: 'source_only',
    });
  }
  setRegisteredGroup(chatJid, updated);
  registeredGroups[chatJid] = updated;
  if (updated.binding_mode === 'thread_map') {
    markThreadMapWorkspace(updated.target_main_jid);
  }
  imSendFailCounts.delete(chatJid);
  imHealthCheckFailCounts.delete(chatJid);
  return `已切换到 ${display}\n🔁 回复策略: source_only`;
}

async function handleNewCommand(
  chatJid: string,
  rawName: string,
): Promise<string> {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';
  const userId = group.created_by;
  if (!userId) return '无法确定当前聊天所属用户';

  const name = rawName.trim();
  if (!name) return '用法: /new <工作区名称>';
  if (name.length > 50) return '名称过长（最多 50 字符）';

  // Create a new workspace (same pattern as routes/groups.ts POST)
  const newJid = `web:${crypto.randomUUID()}`;
  const folder = `flow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();

  const newGroup: RegisteredGroup = {
    name,
    folder,
    added_at: now,
    executionMode: isAdminHostOnlyOwner(userId)
      ? 'host'
      : getUserById(userId)?.role === 'admin' && !(await isDockerAvailable())
        ? 'host'
        : 'container',
    created_by: userId,
  };

  // Register the workspace
  registerGroup(newJid, newGroup);
  ensureChatExists(newJid);
  updateChatName(newJid, name);
  const threadMapCapable = isThreadMapCapableChat({
    channel_type: getChannelType(chatJid),
    chat_mode: group.feishu_chat_mode,
    group_message_type: group.feishu_group_message_type,
    native_context_type: group.native_context_type,
  });
  let updated: RegisteredGroup;
  let targetLabel: string;
  if (threadMapCapable) {
    updated = buildWorkspaceMountUpdate(group, newJid, 'thread_map', {
      replyPolicy: 'source_only',
    });
    markThreadMapWorkspace(newJid);
    targetLabel = '工作区';
  } else {
    const created = createAutoImConversationAgent({
      userId,
      sourceJid: chatJid,
      groupFolder: folder,
      name: group.name || '默认会话',
    });
    if (!created) return `工作区「${name}」已创建，但自动创建绑定会话失败。`;
    updated = buildSessionMountUpdate(group, created.agentId, {
      replyPolicy: 'source_only',
    });
    targetLabel = `会话「${group.name || '默认会话'}」`;
  }
  setRegisteredGroup(chatJid, updated);
  registeredGroups[chatJid] = updated;
  imSendFailCounts.delete(chatJid);
  imHealthCheckFailCounts.delete(chatJid);

  return `工作区「${name}」已创建，并绑定到${targetLabel}\n📁 ${folder}\n🔁 回复策略: source_only\n\n发送 /unbind 可解除绑定`;
}

function handleRequireMentionCommand(
  chatJid: string,
  rawArgs: string,
  senderImId?: string,
): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  // owner_im_id 已存在时，无论 activation_mode 是什么，非 owner 都不能改 activation_mode：
  // 否则任意成员可以 /require_mention false 把群从 auto/when_mentioned/owner_mentioned 翻成
  // always，相当于聊天提权。owner_im_id 未设置时仍放行（bootstrap path）。
  if (group.owner_im_id) {
    if (!senderImId || senderImId !== group.owner_im_id) {
      return '⚠️ 只有工作区 owner 才能修改此设置';
    }
  }

  const action = rawArgs.trim().toLowerCase();
  if (group.feishu_chat_mode === 'p2p') {
    return '飞书私聊始终直接响应，不支持 @ 激活模式。';
  }
  if (action === 'true') {
    // 如果当前是 owner_mentioned 模式，切换为 when_mentioned 但保留 owner
    // 注意：不清空 owner_im_id —— owner 是工作区认领标识，非 owner 通过
    // 切换 activation_mode 不应该获得清掉 owner、再 /owner_mention 自我夺权的能力。
    if (group.activation_mode === 'owner_mentioned') {
      const updated: RegisteredGroup = {
        ...group,
        require_mention: true,
        activation_mode: 'when_mentioned',
      };
      if (!persistActivationAwareGroupUpdate(chatJid, group, updated)) {
        return '需要 @ 模式会为每个话题创建独立会话，请先把当前聊天绑定到工作区。';
      }
      return '已从「仅 owner 响应」切换为「需要 @机器人」模式，所有人 @机器人 均可触发';
    }
    const updated: RegisteredGroup = { ...group, require_mention: true };
    if (!persistActivationAwareGroupUpdate(chatJid, group, updated)) {
      return '需要 @ 模式会为每个话题创建独立会话，请先把当前聊天绑定到工作区。';
    }
    return '已开启：群聊中需要 @机器人 才会响应';
  } else if (action === 'false') {
    // 关闭 require_mention 时退出 owner_mentioned 模式，但保留 owner_im_id：
    // owner 身份是工作区的安全锚点（owner-required 命令依据它鉴权），不能因为
    // 切换激活策略就被任意人通过 /require_mention false 重置。
    const updated: RegisteredGroup = {
      ...group,
      require_mention: false,
      activation_mode: 'always',
    };
    persistActivationAwareGroupUpdate(chatJid, group, updated);
    return '已关闭：群聊中所有消息都会响应，无需 @机器人';
  } else if (!action) {
    const current = group.require_mention === true;
    return `当前 require_mention: ${current}\n\n用法:\n/require_mention true — 需要 @机器人\n/require_mention false — 全量响应`;
  }
  return '用法: /require_mention true|false';
}

/**
 * /owner_mention 命令：将当前发送者认领为群组 owner（owner-only 命令的鉴权锚点）。
 * 仅写入 owner_im_id，不修改 activation_mode —— 群组的激活策略（auto / always /
 * when_mentioned / owner_mentioned）保持不变。
 * 已有 owner 时（任意 activation_mode），只有当前 owner 本人可幂等地重发，
 * 其他人会被拒绝以防夺权。
 */
function handleOwnerMentionCommand(
  chatJid: string,
  senderImId?: string,
): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  if (!senderImId) {
    return '无法识别发送者身份，请在飞书或钉钉群聊中使用此命令';
  }

  if (group.owner_claim_source === 'transfer_reset') {
    return '⚠️ 此会话刚完成凭据转移，请重新配对或在 Web 中配置 owner';
  }

  // 已有 owner 时，任意 activation_mode 下都拒绝非 owner 的认领，避免任意人通过
  // /owner_mention 覆盖已存在的 owner_im_id（哪怕群组当前是 'auto' / 'always' /
  // 'when_mentioned' 模式，owner_im_id 也可能由 /allow 回填或别处设置过）。
  // 当前 sender 就是 owner 本人时允许，保持幂等。
  if (group.owner_im_id && group.owner_im_id !== senderImId) {
    return '⚠️ 该群组已有 owner，无法重新认领';
  }

  // 仅认领 owner，不强制切换 activation_mode：用户当前的群组激活策略（auto /
  // always / when_mentioned）保持不变，避免 bootstrap 时被意外改成「仅 owner 响应」。
  const updated = claimOwnerFromMention(group, senderImId);
  persistGroupUpdate(chatJid, updated, registeredGroups);

  logger.info(
    { chatJid, senderImId, activationMode: updated.activation_mode },
    'Owner claimed via /owner_mention command',
  );

  return `已认领工作区 owner\n\n你的 IM 标识: ${senderImId}\n后续 /clear、/bind、/spawn 等 owner-only 命令将以你为准。\n群组激活策略保持不变（当前: ${updated.activation_mode ?? 'auto'}）。`;
}

/**
 * /release_owner 命令：当前 owner 主动释放 owner 身份（reclaim path）。
 * `checkImOwnerCommand` 已在 handleCommand 顶部确保 sender === owner_im_id。
 * 同时清空 sender_allowlist（避免新 owner 被旧 owner 的白名单锁死、/allow 也
 * 无法自救），并把 owner_mentioned 模式降级为 when_mentioned（否则清掉 owner
 * 后 isGroupOwnerMessage 永远返回 false，bot 会在群里全员沉默）。
 */
function handleReleaseOwnerCommand(chatJid: string): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前工作区';
  const updated = releaseOwner(group);
  persistGroupUpdate(chatJid, updated, registeredGroups);
  logger.info({ chatJid }, 'Owner released via /release_owner');
  return '✅ 已释放 owner 身份。白名单已清空，激活策略已调整为 when_mentioned（如原本是 owner-only）。下一位用户可发送 /owner_mention 重新认领。';
}

/**
 * /allow @成员 命令：将 @提及的成员加入发言者白名单（仅 owner 可操作）。
 */
function handleAllowCommand(
  chatJid: string,
  senderImId?: string,
  mentions?: ChannelCommandMention[],
): string {
  if (!senderImId) return '无法识别发送者身份';
  let group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  // Backfill owner_im_id if the group was registered before the user-level
  // ownerOpenId was known (e.g., bot added to group first, owner DM'd later).
  // Only backfill when the sender matches the user-level ownerOpenId.
  if (
    !group.owner_im_id &&
    group.owner_claim_source !== 'transfer_reset' &&
    group.created_by
  ) {
    const userOwnerOpenId = getUserFeishuConfig(group.created_by)?.ownerOpenId;
    if (userOwnerOpenId && userOwnerOpenId === senderImId) {
      const updated = claimOwner(group, senderImId, 'auto_feishu');
      persistGroupUpdate(chatJid, updated, registeredGroups);
      group = updated;
      logger.info(
        { chatJid, senderImId },
        'Backfilled owner_im_id via /allow (matched user-level ownerOpenId)',
      );
    }
  }

  if (!group.owner_im_id) {
    return getChannelType(chatJid) === 'feishu'
      ? '尚未识别到 owner，请先向机器人发一条私信以完成身份识别'
      : '尚未认领 owner，请 owner 先在群内发送 /owner_mention 认领';
  }
  if (group.owner_im_id !== senderImId) {
    return '只有 bot owner 才能修改白名单';
  }

  const toAdd = (mentions ?? [])
    .map(mentionImId)
    .filter((id): id is string => !!id && id !== senderImId);

  if (toAdd.length === 0) {
    return '请 @提及 要加入白名单的群成员：/allow @成员';
  }

  const { group: updated, added } = addToAllowlist(group, senderImId, toAdd);
  if (added.length === 0) {
    return '这些成员已在白名单中';
  }
  persistGroupUpdate(chatJid, updated, registeredGroups);
  logger.info(
    { chatJid, senderImId, added },
    'Members added to sender allowlist',
  );

  return `已将 ${added.length} 名成员加入白名单（当前共 ${updated.sender_allowlist!.length} 人）`;
}

/**
 * /disallow @成员 命令：将 @提及的成员从发言者白名单移除（仅 owner 可操作）。
 * owner 本人不能被移除。
 */
function handleDisallowCommand(
  chatJid: string,
  senderImId?: string,
  mentions?: ChannelCommandMention[],
): string {
  if (!senderImId) return '无法识别发送者身份';
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  if (!group.owner_im_id || group.owner_im_id !== senderImId) {
    return '只有 bot owner 才能修改白名单';
  }
  if (!group.sender_allowlist || group.sender_allowlist.length === 0) {
    return '白名单为空';
  }

  const toRemove = (mentions ?? [])
    .map(mentionImId)
    .filter((id): id is string => !!id);

  if (toRemove.length === 0) {
    return '请 @提及 要从白名单移除的群成员：/disallow @成员';
  }
  if (toRemove.includes(senderImId)) {
    return 'Owner 不能将自己移出白名单';
  }

  const { group: updated, removed } = removeFromAllowlist(group, toRemove);
  if (removed === 0) {
    // Nothing matched — skip the no-op persist (mirrors handleAllowCommand's
    // early return when added.length === 0; avoids a redundant full-row write).
    return `这些成员不在白名单中（当前共 ${group.sender_allowlist!.length} 人）`;
  }
  persistGroupUpdate(chatJid, updated, registeredGroups);
  logger.info(
    { chatJid, senderImId, removed: toRemove },
    'Members removed from sender allowlist',
  );

  return `已将 ${removed} 名成员从白名单移除（当前共 ${updated.sender_allowlist!.length} 人）`;
}

/**
 * /allowlist 命令：查看当前群组的发言者白名单。
 */
function handleAllowlistCommand(chatJid: string): string {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  const allowlist = group.sender_allowlist;
  if (allowlist === undefined || allowlist === null) {
    return '当前群组未启用白名单模式（所有人均可触发）';
  }
  if (allowlist.length === 0) {
    const ownerHint =
      getChannelType(chatJid) === 'feishu'
        ? '未识别（请先向机器人发一条私信）'
        : '未认领（请在群内发送 /owner_mention）';
    return `白名单模式已启用，当前无人可触发。\nOwner: ${group.owner_im_id ?? ownerHint}`;
  }

  const ownerMark = (id: string) =>
    id === group.owner_im_id ? ' (owner)' : '';
  const lines = allowlist.map((id, i) => `${i + 1}. ${id}${ownerMark(id)}`);
  return `白名单（${allowlist.length} 人）：\n${lines.join('\n')}`;
}

const recallCooldowns = new Map<string, number>();

/**
 * The Session this exact command message routes to. In a topic container
 * it is the existing session of the message's topic; without routed topic
 * metadata the command cannot name one and is refused. Lookup only:
 * `/recall` never creates a topic Session.
 */
function resolveRecallTarget(
  chatJid: string,
  group: RegisteredGroup,
  messageMeta?: ChannelMessageMeta,
): BoundChatTarget | string {
  if (isNativeContextContainer(chatJid, group)) {
    return resolveCommandSession('recall', chatJid, group, messageMeta);
  }

  let routed: ReturnType<ReturnType<typeof buildResolveEffectiveChatJid>>;
  try {
    // Side-effect free for non-topic chats: it never creates Sessions.
    routed = buildResolveEffectiveChatJid()(chatJid, messageMeta);
  } catch (err) {
    logger.warn({ err, chatJid }, '/recall: route resolution failed');
    routed = null;
  }
  if (!routed) return UNBOUND_CHAT_REPLY;
  return (
    resolveSessionTarget(
      routed.agentId,
      (jid) => registeredGroups[jid] ?? getRegisteredGroup(jid),
      getAgent,
    ) ?? '当前会话不存在，请重新绑定后再试。'
  );
}

async function handleRecallCommand(
  chatJid: string,
  messageMeta?: ChannelMessageMeta,
): Promise<string> {
  logger.info({ chatJid }, '/recall command received');

  const now = Date.now();
  const lastRecall = recallCooldowns.get(chatJid) || 0;
  if (now - lastRecall < 10000) {
    return '⏳ 请稍后再试（冷却中）';
  }
  recallCooldowns.set(chatJid, now);

  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) {
    logger.warn({ chatJid }, '/recall: no registered group found');
    return UNBOUND_CHAT_REPLY;
  }

  const resolvedTarget = resolveRecallTarget(chatJid, group, messageMeta);
  if (typeof resolvedTarget === 'string') return resolvedTarget;
  const { targetChatJid: targetJid, locationLine } = resolvedTarget;

  const header = `🧠 ${locationLine}`;

  // Fetch recent messages for summarization. A cancelled input (recalled,
  // cut by /break) is not part of the history the summary describes.
  const messages = getMessagesPage(targetJid, undefined, 10).filter(
    (msg) => !isCancelledInput(msg),
  );
  logger.info(
    { chatJid, targetJid, messageCount: messages.length },
    '/recall: fetched messages',
  );

  if (messages.length === 0) return `${header}\n\n📭 该对话暂无消息记录`;

  // Build chronological transcript
  const transcript = messages
    .reverse()
    .map((msg) => {
      const who = msg.is_from_me ? 'AI' : msg.sender_name || '用户';
      const text = (msg.content || '').slice(0, 300);
      return `${who}: ${text}`;
    })
    .join('\n');

  logger.info(
    { chatJid, transcriptLen: transcript.length },
    '/recall: built transcript, calling Claude CLI',
  );

  // Try to summarize via Claude CLI
  const summary = await summarizeWithClaude(transcript);
  if (summary) {
    logger.info(
      { chatJid, summaryLen: summary.length },
      '/recall: summary generated successfully',
    );
    return `${header}\n\n${summary}`;
  }

  logger.warn(
    { chatJid },
    '/recall: summary failed, falling back to raw messages',
  );

  // Fallback: raw context of the same exact Session if CLI unavailable.
  // `messages` was already reversed into chronological order above.
  const context = formatContextMessages(messages, 200);
  if (!context) return `${header}\n\n📭 该对话暂无消息记录`;
  return header + context;
}

/**
 * Summarize a conversation transcript using Claude Agent SDK.
 * Uses the provider configured in the web settings page.
 */
async function summarizeWithClaude(transcript: string): Promise<string | null> {
  const prompt = `请用简洁的中文总结以下对话的要点和进展，重点说明讨论了什么、达成了什么结论、还有什么待办事项。不要逐条翻译，而是提炼核心信息。\n\n${transcript}`;
  const model = process.env.RECALL_MODEL || undefined;
  return sdkQuery(prompt, { model, timeout: 30_000 });
}

/**
 * After an agent conversation's first reply finalizes, upgrade the placeholder
 * title to an LLM-generated one. Fire-and-forget; optimistically flips
 * title_source to 'auto' up-front so concurrent replies don't double-trigger.
 */
async function generateAndApplyLLMTitle(
  agentId: string,
  chatJid: string,
  virtualChatJid: string,
): Promise<void> {
  updateAgentContextInfo(agentId, { title_source: 'auto' });

  // Notify clients that title generation has started → show loading indicator.
  broadcastTitleGenerating(chatJid, agentId, true);

  let finalName: string | undefined;
  try {
    const recent = getMessagesPage(virtualChatJid, undefined, 6)
      .slice()
      .reverse();
    const firstUser = recent.find((m) => !m.is_from_me);
    const firstAI = recent.find((m) => m.is_from_me);
    if (!firstUser) return;

    const userText = (firstUser.content || '').slice(0, 500);
    const aiText = (firstAI?.content || '').slice(0, 500);
    const prompt =
      `根据以下对话生成一个简洁的中文标题，用于在会话列表中展示。要求：\n` +
      `- 不超过 16 个字符\n` +
      `- 概括用户的核心诉求\n` +
      `- 不要加标点、引号、emoji、括号\n` +
      `- 直接输出标题，不要解释\n\n` +
      `用户: ${userText}\n` +
      (aiText ? `AI: ${aiText}\n` : '');

    const raw = await sdkQuery(prompt, { timeout: 20_000 });
    if (!raw) return;

    const cleaned = raw
      .trim()
      .split('\n')[0]
      .replace(/^["'「『《【\[(]+|["'」』》】\])]+$/g, '')
      .trim()
      .slice(0, 20);
    if (!cleaned) return;

    // Re-check title_source: user may have manually renamed during the LLM window.
    const currentAgent = getAgent(agentId);
    if (currentAgent?.title_source !== 'auto') {
      logger.info(
        `[llm-title] skip applying generated title for agent=${agentId} because title_source=${currentAgent?.title_source}`,
      );
    } else {
      updateAgentContextInfo(agentId, { name: cleaned });
      updateChatName(virtualChatJid, cleaned);
      finalName = cleaned;
    }
  } catch (err) {
    logger.warn(
      {
        err: (err as Error).message?.slice(0, 200),
        agentId,
      },
      'LLM title generation failed',
    );
  } finally {
    // Always clear loading indicator, whether LLM succeeded, returned empty, or threw.
    broadcastTitleGenerating(chatJid, agentId, false, finalName);
  }
}

// ─── /sw & /spawn: parallel task spawning ────────────────────────

interface SpawnOrigin {
  /** The session the command came from; the task's result goes back there. */
  originJid: string;
  workspaceJid: string;
  effectiveGroup: RegisteredGroup;
  /** The IM route the command arrived on: its topic inside a topic group. */
  imRouteJid: string;
}

/**
 * The session a /spawn command came from: a Web session's runtime JID, the
 * session of this message's topic in a topic group, or the session an IM chat
 * is bound to. Returns the reply text when there is none.
 */
function resolveSpawnOrigin(
  chatJid: string,
  messageMeta?: ChannelMessageMeta,
): SpawnOrigin | string {
  let sessionId = agentIdOfJid(chatJid);
  let imRouteJid = chatJid;
  if (!sessionId) {
    const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
    const target = resolveCommandSession('sw', chatJid, group, messageMeta);
    if (typeof target === 'string') return target;
    sessionId = target.agentId;
    const thread =
      group && isNativeContextContainer(chatJid, group)
        ? resolveNativeThreadContext(messageMeta)
        : null;
    if (thread) {
      imRouteJid = buildNativeThreadRouteJid(
        chatJid,
        thread.contextId,
        thread.rootMessageId,
      );
    }
  }
  const session = getAgent(sessionId);
  if (session?.kind !== 'conversation') return UNBOUND_CHAT_REPLY;
  const workspace =
    registeredGroups[session.chat_jid] ?? getRegisteredGroup(session.chat_jid);
  if (!workspace) return UNBOUND_CHAT_REPLY;
  return {
    originJid: `${session.chat_jid}#agent:${session.id}`,
    workspaceJid: session.chat_jid,
    effectiveGroup: resolveEffectiveGroup(workspace).effectiveGroup,
    imRouteJid,
  };
}

async function handleSpawnCommand(
  chatJid: string,
  rawMessage: string,
  imChatJid?: string,
  messageMeta?: ChannelMessageMeta,
): Promise<string> {
  const message = rawMessage.trim();
  if (!message) return '用法: /sw <任务描述>\n在当前工作区创建并行任务';

  const origin = resolveSpawnOrigin(chatJid, messageMeta);
  if (typeof origin === 'string') return origin;
  const { originJid, workspaceJid, effectiveGroup } = origin;
  const sourceImJid = imChatJid ? origin.imRouteJid : undefined;
  const userId = effectiveGroup.created_by;
  if (!userId) return '无法确定当前聊天所属用户';

  const now = new Date().toISOString();
  const agentId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const user = getUserById(userId);
  const senderName = user?.display_name || user?.username || userId;
  const truncatedName =
    message.length > 30 ? message.slice(0, 30) + '…' : message;
  const agentName = `⚡ ${truncatedName}`;

  // Create agent record
  const newAgent: SubAgent = {
    id: agentId,
    group_folder: effectiveGroup.folder,
    chat_jid: workspaceJid,
    name: agentName,
    prompt: '',
    status: 'idle',
    kind: 'spawn',
    created_by: userId,
    created_at: now,
    completed_at: null,
    result_summary: null,
    last_im_jid: sourceImJid ?? null,
    spawned_from_jid: originJid,
  };
  createAgent(newAgent);

  // Create IPC + session directories
  ensureAgentDirectories(effectiveGroup.folder, agentId);

  // Create virtual chat + store user's message in it
  const virtualChatJid = `${workspaceJid}#agent:${agentId}`;
  ensureChatExists(virtualChatJid);
  updateChatName(virtualChatJid, agentName);
  storeMessageDirect(
    messageId,
    virtualChatJid,
    userId,
    senderName,
    message,
    now,
    false,
    sourceImJid ? { sourceJid: sourceImJid } : undefined,
  );
  broadcastNewMessage(virtualChatJid, {
    id: messageId,
    chat_jid: virtualChatJid,
    sender: userId,
    sender_name: senderName,
    content: message,
    timestamp: now,
    is_from_me: false,
  });

  broadcastAgentStatus(
    workspaceJid,
    agentId,
    'idle',
    agentName,
    '',
    undefined,
    'spawn',
  );

  // For IM-originated /sw, mirror the command into the session so its Web
  // transcript shows what was requested. Web path handles this in web.ts.
  if (sourceImJid) {
    ensureChatExists(originJid);
    const cmdId = crypto.randomUUID();
    storeMessageDirect(
      cmdId,
      originJid,
      userId,
      senderName,
      `/sw ${message}`,
      now,
      false,
      {
        meta: { sourceKind: 'user_command' },
      },
    );
    // The echo is a record, not the session's next input.
    completeOutOfBandMessage(
      originJid,
      getMessageCursor(originJid, cmdId) ?? { timestamp: now, id: cmdId },
    );
    broadcastNewMessage(originJid, {
      id: cmdId,
      chat_jid: originJid,
      sender: userId,
      sender_name: senderName,
      content: `/sw ${message}`,
      timestamp: now,
      is_from_me: false,
    });
  }

  // Enqueue task to start the agent
  const taskId = `spawn:${agentId}:${Date.now()}`;
  queue.enqueueTask(virtualChatJid, taskId, async () => {
    return processAgentConversation(workspaceJid, agentId);
  });

  logger.info(
    {
      chatJid,
      originJid,
      agentId,
      userId,
      sourceImJid,
      folder: effectiveGroup.folder,
    },
    '/spawn command: agent created and enqueued',
  );

  const shortId = agentId.slice(0, 4);
  return `⚡ 并行任务已启动 [${shortId}]: ${truncatedName}`;
}

async function setTyping(
  jid: string,
  isTyping: boolean,
  leaseId?: string,
  transportJid = jid,
): Promise<void> {
  // Skip Feishu Reaction when a streaming card is active — the card itself
  // serves as a live typing indicator.
  if (isTyping && hasActiveStreamingSession(transportJid)) {
    broadcastTyping(jid, isTyping);
    return;
  }
  await imManager.setTyping(transportJid, isTyping, leaseId);
  broadcastTyping(jid, isTyping);
}

/**
 * Provider acknowledgement reactions (Feishu OnIt) of one Session run on a
 * per-Session promise chain. Ordering is preserved — the previous batch's
 * delete always reaches the provider before the next batch's add — while
 * neither waits on the Agent: a slow reaction API no longer delays the
 * runner start or a queued hand-off. Each operation still reports its own
 * outcome to its caller.
 */
const ackIndicatorChains = new Map<string, Promise<void>>();

function runAckIndicatorOp<T>(
  logicalJid: string,
  op: () => Promise<T>,
): Promise<T> {
  const previous = ackIndicatorChains.get(logicalJid) ?? Promise.resolve();
  const result = previous.then(op, op);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  ackIndicatorChains.set(logicalJid, tail);
  void tail.then(() => {
    if (ackIndicatorChains.get(logicalJid) === tail) {
      ackIndicatorChains.delete(logicalJid);
    }
  });
  return result;
}

async function clearStandaloneProcessingIndicator(
  logicalJid: string,
  transportJid: string,
  inputTurnId: string,
): Promise<void> {
  // Enqueue the provider delete before awaiting anything so it keeps its
  // place on the Session's acknowledgement chain.
  const ackClear = runAckIndicatorOp(logicalJid, () =>
    imManager.clearAckReaction(transportJid, inputTurnId),
  );
  await setTyping(logicalJid, false, inputTurnId, transportJid);
  let ackCleared = false;
  await ackClear.then(
    () => {
      ackCleared = true;
    },
    (err) => {
      logger.debug(
        { err, logicalJid, transportJid, inputTurnId },
        'Failed to clear standalone exact processing indicator',
      );
    },
  );
  if (ackCleared) untrackProcessingIndicator(logicalJid, inputTurnId);
}

async function clearStandaloneProcessingIndicatorsForMessages(
  logicalJid: string,
  messages: Array<Pick<NewMessage, 'id' | 'source_jid' | 'chat_jid'>>,
): Promise<void> {
  for (const message of messages) {
    const sourceJid = message.source_jid || message.chat_jid;
    if (!getChannelType(sourceJid)) continue;
    await clearStandaloneProcessingIndicator(logicalJid, sourceJid, message.id);
  }
}

const trackedProcessingIndicators = new Map<string, Map<string, string>>();
const trackedTypingIndicators = new Map<
  string,
  Map<string, { transportJid: string; ready: Promise<void> }>
>();

function trackProcessingIndicator(
  logicalJid: string,
  inputTurnId: string,
  transportJid: string,
): void {
  let inputs = trackedProcessingIndicators.get(logicalJid);
  if (!inputs) {
    inputs = new Map<string, string>();
    trackedProcessingIndicators.set(logicalJid, inputs);
  }
  inputs.set(inputTurnId, transportJid);
}

/**
 * Runs of one Session are serialized, so a reaction still tracked when a cold
 * run starts belongs to a run that ended without a terminal clear: its runner
 * exited mid-turn and the input is replayed, now together with a newer message
 * that shows the batch's only OnIt. Nothing else would remove the older one.
 */
function releaseSupersededAckReactions(
  logicalJid: string,
  owners: ProcessingIndicatorOwner[],
): void {
  const current = new Set(owners.map((owner) => owner.inputTurnId));
  const tracked = [...(trackedProcessingIndicators.get(logicalJid) ?? [])];
  for (const [inputTurnId, transportJid] of tracked) {
    if (current.has(inputTurnId)) continue;
    void runAckIndicatorOp(logicalJid, () =>
      imManager.clearAckReaction(transportJid, inputTurnId),
    ).then(
      () => untrackProcessingIndicator(logicalJid, inputTurnId),
      (err) => {
        logger.debug(
          { err, logicalJid, transportJid, inputTurnId },
          'Failed to clear a superseded acknowledgement reaction',
        );
      },
    );
  }
}

async function activateBatchProcessingIndicators(
  logicalJid: string,
  inputs: ProcessingIndicatorInput[],
  fallbackTransportJid?: string | null,
): Promise<ProcessingIndicatorOwner[]> {
  const owners = selectBatchProcessingIndicatorOwners(
    inputs,
    fallbackTransportJid,
  );
  releaseSupersededAckReactions(logicalJid, owners);
  for (const owner of owners) {
    trackProcessingIndicator(logicalJid, owner.inputTurnId, owner.transportJid);
  }
  // Enqueued, not awaited: the Agent starts while the reaction is added.
  void beginBatchAckReactions(logicalJid, owners);
  return owners;
}

/**
 * Team mode: an inferred candidate is a message nobody addressed to the bot;
 * the router judging it shows nothing in the group. Explicit candidates and
 * work item follow-ups get the usual OnIt.
 */
function isQuietTeamInput(laneJid: string, inputId: string): boolean {
  const input = getAgentBuilderInputMessage(laneJid, inputId);
  const header = input ? readTeamInput(input.attachments) : null;
  return (
    header?.tag === 'team_candidate' && header.facts?.strength === 'inferred'
  );
}

function beginBatchAckReactions(
  logicalJid: string,
  owners: ProcessingIndicatorOwner[],
): Promise<void> {
  const reactable = owners.filter(
    (owner) =>
      getChannelType(owner.transportJid) === 'feishu' &&
      isProviderAcknowledgeableInputId(owner.transportJid, owner.inputTurnId) &&
      !isQuietTeamInput(logicalJid, owner.inputTurnId),
  );
  if (reactable.length === 0) return Promise.resolve();
  return runAckIndicatorOp(logicalJid, async () => {
    await Promise.all(
      reactable.map((owner) =>
        imManager
          .beginAckReaction(owner.transportJid, owner.inputTurnId)
          .catch((err) => {
            logger.warn(
              { err, logicalJid, ...owner },
              'Failed to add active batch acknowledgement reaction',
            );
          }),
      ),
    );
  });
}

function clearUntrackedBatchAckReactions(
  logicalJid: string,
  owners: ProcessingIndicatorOwner[],
): Promise<void> {
  const feishuOwners = owners.filter(
    (owner) => getChannelType(owner.transportJid) === 'feishu',
  );
  if (feishuOwners.length === 0) return Promise.resolve();
  return runAckIndicatorOp(logicalJid, async () => {
    await Promise.allSettled(
      feishuOwners.map((owner) =>
        imManager.clearAckReaction(owner.transportJid, owner.inputTurnId),
      ),
    );
  });
}

function untrackProcessingIndicator(
  logicalJid: string,
  inputTurnId: string,
): void {
  const inputs = trackedProcessingIndicators.get(logicalJid);
  inputs?.delete(inputTurnId);
  if (inputs?.size === 0) trackedProcessingIndicators.delete(logicalJid);
}

function trackTypingIndicator(
  logicalJid: string,
  leaseId: string,
  transportJid: string,
  ready: Promise<void>,
): void {
  let leases = trackedTypingIndicators.get(logicalJid);
  if (!leases) {
    leases = new Map();
    trackedTypingIndicators.set(logicalJid, leases);
  }
  // Observe acquisition failure immediately to avoid an unhandled rejection;
  // a later clear still sends the provider stop because some adapters install
  // their local lease before the provider call settles.
  const observedReady = ready.catch((err) => {
    logger.debug(
      { err, logicalJid, leaseId, transportJid },
      'Processing typing indicator acquisition failed',
    );
  });
  leases.set(leaseId, { transportJid, ready: observedReady });
}

function untrackTypingIndicator(logicalJid: string, leaseId: string): void {
  const leases = trackedTypingIndicators.get(logicalJid);
  leases?.delete(leaseId);
  if (leases?.size === 0) trackedTypingIndicators.delete(logicalJid);
}

async function clearTrackedTypingIndicator(
  logicalJid: string,
  leaseId: string,
  fallbackTransportJid?: string,
): Promise<void> {
  const owner = trackedTypingIndicators.get(logicalJid)?.get(leaseId);
  if (owner) {
    await owner.ready;
    await setTyping(logicalJid, false, leaseId, owner.transportJid);
    untrackTypingIndicator(logicalJid, leaseId);
    return;
  }
  if (fallbackTransportJid) {
    await setTyping(logicalJid, false, leaseId, fallbackTransportJid);
  }
}

/**
 * Runs on one logical chat are serialized, so any typing lease still tracked
 * when a new run has acquired its own belongs to an earlier run that ended
 * without a terminal clear — typically a runner closed mid-turn and replayed
 * with a larger batch keyed by a newer input id. The replay owns the
 * indicator now; the superseded leases would otherwise keep the IM typing
 * pulse alive with no reply behind it until the adapter's lease expiry.
 * Call only after the new lease is acquired so the indicator never gaps.
 */
async function releaseSupersededTypingIndicators(
  logicalJid: string,
  currentLeaseId: string,
): Promise<void> {
  const leases = trackedTypingIndicators.get(logicalJid);
  if (!leases) return;
  const superseded = [...leases.keys()].filter(
    (leaseId) => leaseId !== currentLeaseId,
  );
  if (superseded.length === 0) return;
  logger.info(
    { logicalJid, currentLeaseId, superseded },
    'Releasing typing leases superseded by a new run',
  );
  await Promise.allSettled(
    superseded.map((leaseId) =>
      clearTrackedTypingIndicator(logicalJid, leaseId),
    ),
  );
}

async function clearTrackedProcessingIndicators(
  logicalJid: string,
): Promise<void> {
  // Snapshot and enqueue synchronously: a batch tracked after this call (the
  // next hand-off) is not part of this cleanup, and its add is chained after
  // these deletes even though neither waits for the other's caller.
  const inputs = [...(trackedProcessingIndicators.get(logicalJid) ?? [])];
  const typingLeases = trackedTypingIndicators.get(logicalJid);
  const ackCleared =
    inputs.length > 0
      ? runAckIndicatorOp(logicalJid, async () => {
          const results = await Promise.allSettled(
            inputs.map(([inputTurnId, transportJid]) =>
              imManager.clearAckReaction(transportJid, inputTurnId),
            ),
          );
          results.forEach((result, index) => {
            if (result.status === 'fulfilled') {
              untrackProcessingIndicator(logicalJid, inputs[index]![0]);
            }
          });
        })
      : Promise.resolve();
  await Promise.allSettled([
    ackCleared,
    ...inputs.map(([inputTurnId, transportJid]) =>
      setTyping(logicalJid, false, inputTurnId, transportJid),
    ),
    ...[...(typingLeases ?? [])].map(async ([leaseId]) => {
      await clearTrackedTypingIndicator(logicalJid, leaseId);
    }),
  ]);
}

interface SendMessageOptions {
  /** Stable logical message id for replay-safe Web projection. */
  messageId?: string;
  /** Display snapshot for the exact immutable input; never a billing increment. */
  tokenUsage?: NonNullable<StreamEvent['usage']>;
  /** Whether to forward the reply to the IM channel (Feishu/Telegram). Defaults to true for IM JIDs. */
  sendToIM?: boolean;
  /** IM 渠道实际发送的文本（默认与 text 相同）。挂起序列合并时 text 为
   * 全量合并正文（入库/Web），纯文本 IM 渠道无法编辑已发消息，只发本 turn
   * 增量，避免每个 turn 重发一遍全量。 */
  imTextOverride?: string;
  /** Pre-computed local image paths to attach to IM messages. Avoids redundant filesystem scans. */
  localImagePaths?: string[];
  /** Stable durable-output identity for a reply produced inside an active turn. */
  channelOutbox?: ChannelOutboxDeliveryRef;
  /** Message source identifier for frontend routing. */
  source?: string;
  /** Completed Claude Code Workflow snapshots associated with this reply. */
  workflowRuns?: NonNullable<StreamEvent['workflowRun']>[];
  /**
   * Store the thinking summary and execution trace collected for the turn this
   * message belongs to (turn_traces), before the message is announced so the
   * announcement can say `has_trace`. `keep` retains the collected trace for a
   * later message of the same held reply sequence.
   */
  turnTrace?: { tracker: TurnTraceTracker; inputId: string; keep?: boolean };
  /** Announce the message with `web_push` (the server pushes this reply). */
  webPush?: boolean;
  /** Metadata used to preserve Claude SDK turn semantics for persisted messages. */
  messageMeta?: {
    turnId?: string;
    sessionId?: string;
    sdkMessageUuid?: string;
    sourceKind?: MessageSourceKind;
    finalizationReason?: MessageFinalizationReason;
  };
}

/**
 * One-time migration: copy system-level IM config → admin's per-user config.
 * Safe to call repeatedly — writes a flag file after first successful run.
 */
function migrateSystemIMToPerUser(): void {
  const flagFile = path.join(DATA_DIR, 'config', '.im-config-migrated');
  if (fs.existsSync(flagFile)) return;

  try {
    // Find first admin user
    const adminResult = listUsers({
      status: 'active',
      role: 'admin',
      page: 1,
      pageSize: 1,
    });
    const admin = adminResult.users[0];
    if (!admin) {
      // No admin yet (fresh install) — nothing to migrate
      return;
    }

    let migratedFeishu = false;
    let migratedTelegram = false;

    // Feishu: copy system config → admin per-user (if admin has no per-user config)
    const existingUserFeishu = getUserFeishuConfig(admin.id);
    if (!existingUserFeishu) {
      const { config: sysFeishu, source: feishuSource } =
        getFeishuProviderConfigWithSource();
      if (feishuSource !== 'none' && sysFeishu.appId && sysFeishu.appSecret) {
        saveUserFeishuConfig(admin.id, {
          appId: sysFeishu.appId,
          appSecret: sysFeishu.appSecret,
          enabled: sysFeishu.enabled,
        });
        migratedFeishu = true;
      }
    }

    // Telegram: copy system config → admin per-user (if admin has no per-user config)
    const existingUserTelegram = getUserTelegramConfig(admin.id);
    if (!existingUserTelegram) {
      const { config: sysTelegram, source: telegramSource } =
        getTelegramProviderConfigWithSource();
      if (telegramSource !== 'none' && sysTelegram.botToken) {
        saveUserTelegramConfig(admin.id, {
          botToken: sysTelegram.botToken,
          proxyUrl: sysTelegram.proxyUrl,
          enabled: sysTelegram.enabled,
        });
        migratedTelegram = true;
      }
    }

    // Write flag file (even if nothing was migrated — to avoid re-checking)
    fs.mkdirSync(path.dirname(flagFile), { recursive: true });
    fs.writeFileSync(flagFile, new Date().toISOString() + '\n', 'utf-8');

    if (migratedFeishu || migratedTelegram) {
      logger.info(
        {
          adminId: admin.id,
          feishu: migratedFeishu,
          telegram: migratedTelegram,
        },
        'Migrated system-level IM config to admin per-user config',
      );
    }
  } catch (err) {
    logger.warn(
      { err },
      'Failed to migrate system-level IM config (non-fatal)',
    );
  }
}

function loadState(): void {
  // Load from SQLite
  const loadedCursors = routerCursorPersistence.load(
    getRouterCursorRows(),
    (value, jid) => resolveMessageCursorSequence(normalizeCursor(value), jid),
  );
  lastAgentTimestamp = loadedCursors.nextPull;
  lastCommittedCursor = loadedCursors.committed;
  const prunedCursors = pruneCursorState();
  if (prunedCursors > 0) {
    logger.info(
      { prunedCursors },
      'Pruned message cursors for chats that no longer exist',
    );
  }

  // Do not synthesize a missing committed cursor from the next-pull cursor.
  // A crash can persist next-pull immediately after IPC acceptance while the
  // corresponding receipt is still uncommitted. Treating that position as
  // committed would turn an upgrade/startup heuristic into silent data loss.
  // Legacy installs may replay once from EMPTY_CURSOR; at-least-once is the
  // intentional safety trade-off.

  registeredGroups = getAllRegisteredGroups();

  // Preserve chosen sessions and their transcripts while retiring legacy
  // mention-created thread maps and mirror reply policies.
  for (const [jid, group] of Object.entries(registeredGroups)) {
    if (!getChannelType(jid)) continue;
    const updated = normalizeChannelBindingPolicy(jid, group);
    if (updated === group) continue;
    setRegisteredGroup(jid, updated);
    registeredGroups[jid] = updated;
    if (
      group.binding_mode === 'thread_map' &&
      updated.binding_mode !== 'thread_map'
    ) {
      detachThreadMapWorkspace(group.target_main_jid, jid);
    }
  }

  // Restore persisted OOM counters
  for (const { key, value } of getRouterStateByPrefix('oom_exits:')) {
    const sessionKey = key.slice('oom_exits:'.length);
    const count = parseInt(value, 10);
    if (!sessionKey.includes('#')) {
      // A per-workspace counter: no session reads it.
      deleteRouterState(key);
    } else if (count > 0) {
      consecutiveOomExits[sessionKey] = count;
      logger.info({ sessionKey, count }, 'Restored OOM counter from DB');
    }
  }

  // Auto-register default groups from config/default-groups.json
  const defaultGroupsPath = path.resolve(
    process.cwd(),
    'config',
    'default-groups.json',
  );
  if (fs.existsSync(defaultGroupsPath)) {
    try {
      const defaults = JSON.parse(
        fs.readFileSync(defaultGroupsPath, 'utf-8'),
      ) as Array<{
        jid: string;
        name: string;
        folder: string;
      }>;
      for (const g of defaults) {
        if (!registeredGroups[g.jid]) {
          registerGroup(g.jid, {
            name: g.name,
            folder: g.folder,
            added_at: new Date().toISOString(),
          });
        }
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to load default groups config');
    }
  }

  // Ensure every active user has an owner-specific home group (is_home=true).
  try {
    // Paginate through all active users
    const activeUsers: Array<{ id: string; role: string; username: string }> =
      [];
    {
      let page = 1;
      while (true) {
        const result = listUsers({ status: 'active', page, pageSize: 200 });
        activeUsers.push(...result.users);
        if (activeUsers.length >= result.total) break;
        page++;
      }
    }
    for (const user of activeUsers) {
      // Guests are read-only viewers of their owner's workspaces; they never
      // get a Home, Agent Profile or workspace of their own.
      if (user.role === 'guest') continue;
      const homeJid = ensureUserHomeGroup(
        user.id,
        user.role as 'admin' | 'member',
        user.username,
      );
      // Always refresh this entry from DB to pick up any patches (is_home, executionMode, etc.)
      const freshGroup = getRegisteredGroup(homeJid);
      if (freshGroup) {
        registeredGroups[homeJid] = freshGroup;
      } else if (!registeredGroups[homeJid]) {
        registeredGroups = getAllRegisteredGroups();
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to ensure user home groups');
  }

  // Enforce execution mode on all is_home groups:
  // - admin home → host mode
  // - member home → container mode
  for (const [jid, group] of Object.entries(registeredGroups)) {
    if (!group.is_home) continue;

    const owner = group.created_by ? getUserById(group.created_by) : undefined;
    const expectedMode = owner?.role === 'admin' ? 'host' : 'container';

    if (group.executionMode !== expectedMode) {
      group.executionMode = expectedMode;
      setRegisteredGroup(jid, group);
      registeredGroups[jid] = group;
      // 清除旧 session，避免恢复不兼容的 session
      logger.info(
        { folder: group.folder, expectedMode },
        'Clearing stale sessions during execution mode migration',
      );
      deleteWorkspaceSessions(group.folder);
    }
  }

  // Repair persisted runtime rows on every startup as well as on the settings
  // transition. This also makes ADMIN_HOST_ONLY_MODE=true safe on first boot.
  if (isAdminHostOnlyEffective()) {
    const migration = forceActiveAdminRuntimesToHost();
    if (migration.affectedGroups.length > 0) {
      registeredGroups = getAllRegisteredGroups();
      for (const folder of migration.affectedFolders) {
        deleteWorkspaceSessions(folder);
      }
      logger.info(
        { migratedGroups: migration.affectedGroups.length },
        'Repaired administrator runtimes for host-only mode',
      );
    }
  }
  // The settings route refuses this state; an environment variable alone
  // can still reach it. Other users keep their accounts and Container
  // workspaces, which cannot run while Docker is not used.
  if (isSingleUserHost()) {
    const activeUsers = listOtherActiveUsers('');
    if (activeUsers.length > 1) {
      logger.warn(
        { users: activeUsers.map((user) => user.username) },
        'Single-user host mode with more than one active user; deactivate the others',
      );
    }
  }

  logger.info(
    { groupCount: Object.keys(registeredGroups).length },
    'State loaded',
  );
}

/**
 * Cursor persistence. Per-chat cursors are rows in router_cursors and only
 * the ones marked dirty by the mutation helpers are written, in one
 * transaction. pruneCursorState() drops cursors of chats that no longer
 * exist (73% of production keys were dead web sessions).
 */
function saveState(): void {
  const cursorChanges = routerCursorPersistence.collectChanges({
    nextPull: lastAgentTimestamp,
    committed: lastCommittedCursor,
  });
  if (cursorChanges.length === 0) return;
  persistRouterState({ state: [], cursors: cursorChanges });
  routerCursorPersistence.acknowledge(cursorChanges);
}

/** Drop cursor entries for chats that no longer exist. Safe: a chat row is
 * the FK parent of its messages, so a missing chat has no messages to skip
 * and a recreated chat starts empty anyway. Returns pruned key count. */
function pruneCursorState(): number {
  const validJids = new Set(getAllChatJids());
  let pruned = 0;
  for (const key of Object.keys(lastAgentTimestamp)) {
    if (!validJids.has(key)) {
      delete lastAgentTimestamp[key];
      routerCursorPersistence.markDirty('next_pull', key);
      pruned += 1;
    }
  }
  for (const key of Object.keys(lastCommittedCursor)) {
    if (!validJids.has(key)) {
      delete lastCommittedCursor[key];
      routerCursorPersistence.markDirty('committed', key);
      pruned += 1;
    }
  }
  if (pruned > 0) saveState();
  return pruned;
}

function registerGroup(jid: string, group: RegisteredGroup): void {
  // 严格校验 folder 名：注册路径来自 IPC（agent register_group 工具）和直接调用，
  // folder 会直接拼到 path.join(GROUPS_DIR, ...) 上。任何含 `..`、绝对路径或
  // 路径分隔符的 folder 都会让 mkdir/写入跑出 GROUPS_DIR 之外（agent
  // bypass-permissions 模式下完全可达）。规则与典型 unix 目录命名一致。
  if (!group.folder || !isValidWorkspaceFolderName(group.folder)) {
    throw new Error(`registerGroup: invalid folder name: ${group.folder}`);
  }

  if (isAdminHostOnlyOwner(group.created_by)) {
    group = { ...group, executionMode: 'host' };
  }

  // register_group is reachable from an agent IPC channel. Treat its
  // containerConfig as untrusted and apply the same structural, privilege and
  // filesystem policy checks as the HTTP creation route.
  const parsedContainerConfig = parseContainerConfig(group.containerConfig);
  if (parsedContainerConfig.error) {
    throw new Error(
      `registerGroup: invalid container config: ${parsedContainerConfig.error}`,
    );
  }
  const additionalMounts = parsedContainerConfig.config?.additionalMounts ?? [];
  if (additionalMounts.length > 0) {
    if (group.executionMode === 'host') {
      throw new Error(
        'registerGroup: additional mounts require container execution mode',
      );
    }
    const validated = validateOwnerAdditionalMounts(
      additionalMounts,
      group,
      group.created_by ? getUserById(group.created_by) : undefined,
    );
    group = {
      ...group,
      containerConfig: {
        ...parsedContainerConfig.config,
        version: 1,
        additionalMounts: validated.map((mount) => mount.persisted),
      },
    };
  } else if (parsedContainerConfig.config) {
    group = { ...group, containerConfig: parsedContainerConfig.config };
  }

  registeredGroups[jid] = group;
  setRegisteredGroup(jid, group, { replaceContainerConfig: true });

  // A new Host workspace without a custom directory lives in the workspace
  // root; everything else (Container workspaces, IM chat rows sharing a
  // workspace folder) uses the folder's directory as it is.
  assignWorkspaceRootDirIfNew(jid, group);
  ensureWorkspaceDirs(group.folder);

  logger.info(
    // `name` is pino's logger-name field; it would replace the log prefix.
    { jid, groupName: group.name, folder: group.folder },
    'Group registered',
  );
}

/**
 * Sync group metadata from Feishu.
 * Fetches all bot groups and stores their names in the database.
 * Called on startup, daily, and on-demand via IPC.
 */
async function syncGroupMetadata(force = false): Promise<void> {
  // Check if we need to sync (skip if synced recently, unless forced)
  if (!force) {
    const lastSync = getLastGroupSync();
    if (lastSync) {
      const lastSyncTime = new Date(lastSync).getTime();
      const now = Date.now();
      if (now - lastSyncTime < GROUP_SYNC_INTERVAL_MS) {
        logger.debug({ lastSync }, 'Skipping group sync - synced recently');
        return;
      }
    }
  }

  // Every Feishu bot has its own visible group set. Sync all connected
  // account-scoped sockets; stopping after the first/default bot leaves stale
  // metadata for every secondary account.
  const connectedUserIds = imManager.getConnectedUserIds();
  let syncedAccounts = 0;
  for (const uid of connectedUserIds) {
    try {
      syncedAccounts += await imManager.syncAllFeishuGroups(uid);
    } catch (error) {
      logger.warn({ error, uid }, 'Feishu user group sync failed; continuing');
    }
  }
  // A manual per-user discovery must not postpone this shared daily repair
  // pass for every other user. Only the all-user scheduler advances the legacy
  // global checkpoint.
  if (syncedAccounts > 0) setLastGroupSync();
}

let feishuSyncInterval: ReturnType<typeof setInterval> | null = null;

function ensureFeishuSyncScheduler(): void {
  if (feishuSyncInterval) return;
  syncGroupMetadata().catch((err) =>
    logger.error({ err }, 'Initial Feishu group sync failed'),
  );
  feishuSyncInterval = setInterval(() => {
    syncGroupMetadata().catch((err) =>
      logger.error({ err }, 'Periodic group sync failed'),
    );
  }, GROUP_SYNC_INTERVAL_MS);
}

/**
 * Get available groups list for the agent.
 * Returns groups ordered by most recent activity.
 */
function getAvailableGroups(): AvailableGroup[] {
  const chats = getAllChats();
  const registeredJids = new Set(Object.keys(registeredGroups));

  return chats
    .filter((c) => c.jid !== '__group_sync__' && c.jid.startsWith('feishu:'))
    .map((c) => ({
      jid: c.jid,
      name: c.name,
      lastActivity: c.last_message_time,
      isRegistered: registeredJids.has(c.jid),
    }));
}

/**
 * Build an ExpandContext for plugin slash-command expansion. Resolves the
 * runtime owner / cwd / executionMode / active container name.
 *
 * Returns null when the group has no resolvable owner — in that case callers
 * skip expansion and fall through to the raw message. Plugin commands require
 * a per-user runtime so an ownerless group simply has no plugins to expand.
 *
 * `ownerOverride` lets callers pin a specific owner when a caller already
 * resolved the workspace identity.
 */
function buildExpandContext(
  chatJid: string,
  group: RegisteredGroup,
  agentId: string,
): ExpandContext | null {
  const ownerId = group.created_by;
  if (
    (group.executionMode || 'container') === 'host' &&
    !canExecuteOnHost(ownerId ? getUserById(ownerId) : undefined)
  ) {
    // Plugin slash commands may execute inline Bash before the Agent runner is
    // started. Apply the same live host authorization boundary here so a
    // downgraded owner cannot bypass the runHostAgent gate.
    return null;
  }
  const resolvedAgentId =
    agentId ??
    (chatJid.includes('#agent:')
      ? chatJid.slice(chatJid.indexOf('#agent:') + '#agent:'.length) || null
      : null);
  return makeExpandContext({
    chatJid,
    groupFolder: group.folder,
    ownerId,
    executionMode: group.executionMode,
    customCwd:
      (group.executionMode || 'container') === 'host'
        ? resolveWorkspaceProjectRoot(group, { agentId: resolvedAgentId })
        : group.customCwd,
    workspaceDir: workspaceDirOf(group.folder),
    // Single-user host mode never runs `docker exec`: with no container
    // the expander answers instead of running a container `!` command.
    containerName: isSingleUserHost()
      ? null
      : queue.getActiveContainerName(chatJid),
  });
}

function collectPersistedReferencedMessageIds(
  chatJid: string,
  messages: NewMessage[],
): Set<string> {
  const replayForwardMaterial = new Set<string>();
  for (const message of messages) {
    for (const reference of message.channel_context?.message
      .referencedMessages ?? []) {
      if (
        (reference.contentLink?.kind === 'forward_bundle' ||
          reference.contentLink?.kind === 'rapid_topic_bundle') &&
        reference.contentLink.role === 'forwarded_content'
      ) {
        // A coalescing interrupt may happen after the root was persisted but
        // before it reached the SDK transcript. Keep the replacement note
        // self-contained instead of treating DB presence as delivery proof.
        replayForwardMaterial.add(reference.id);
      }
    }
  }
  return new Set(
    [...collectReferencedMessageIds(messages)].filter(
      (messageId) =>
        !replayForwardMaterial.has(messageId) &&
        Boolean(getMessage(chatJid, messageId)),
    ),
  );
}

function resolveBatchChannelContext(
  messages: NewMessage[],
  workspaceJid: string,
  sessionAgentId?: string | null,
): ChannelTurnContext | undefined {
  if (messages.length === 0) return undefined;
  const contexts = messages.map((message) => message.channel_context);
  if (contexts.some((context) => !context)) return undefined;
  const latest = contexts[contexts.length - 1]!;
  const routeKey = (context: ChannelTurnContext): string =>
    [
      context.provider,
      context.channelAccountId ?? '',
      context.sourceJid,
      context.chat.id,
      context.message.threadId ?? '',
      context.message.rootId ?? '',
    ].join('\u0000');
  const sameRoute = contexts.every(
    (context) => routeKey(context!) === routeKey(latest),
  );
  const linkedAnchor = sameRoute
    ? undefined
    : resolveForwardBundleBatchAnchor(messages);
  const compatibleAnchor = sameRoute
    ? undefined
    : resolveCompatibleChannelBatchAnchor(messages);
  if (!sameRoute && !compatibleAnchor) return undefined;
  const selectedContext =
    linkedAnchor?.context ?? compatibleAnchor?.context ?? latest;
  const selectedMessage =
    linkedAnchor?.message ??
    compatibleAnchor?.message ??
    messages[messages.length - 1];
  return {
    ...selectedContext,
    targetJid: selectedMessage.chat_jid,
    workspaceJid,
    sessionAgentId: sessionAgentId ?? null,
  };
}

function bindActiveChannelTurn(
  scope: string,
  correlationId: string | undefined,
  context: ChannelTurnContext | undefined,
): void {
  if (!correlationId || !context) {
    activeChannelTurns.set(scope, null);
    return;
  }
  activeChannelTurns.set(scope, {
    correlationId,
    sourceJid: context.sourceJid,
    context,
  });
}

export function collectMessageImages(
  chatJid: string,
  messages: NewMessage[],
  options: { knownMessageIds?: ReadonlySet<string> } = {},
): Array<{ data: string; mimeType: string }> {
  const images: Array<{ data: string; mimeType: string }> = [];
  const knownMessageIds = options.knownMessageIds ?? new Set<string>();
  for (const msg of messages) {
    if (!msg.attachments) continue;
    try {
      const parsed = JSON.parse(msg.attachments);
      if (!Array.isArray(parsed)) continue;
      const excludedIndexes = collectKnownReferenceAttachmentIndexes(
        msg,
        knownMessageIds,
      );
      for (let index = 0; index < parsed.length; index++) {
        if (excludedIndexes.has(index)) continue;
        const stored = inlineStoredImage(parsed[index]);
        if (stored?.unavailable) {
          logger.warn(
            { chatJid, messageId: msg.id, index },
            'Message image is no longer on disk, the agent goes without it',
          );
        }
        const item = normalizeImageAttachment(stored, {
          onMimeMismatch: ({ declaredMime, detectedMime }) => {
            logger.warn(
              { chatJid, messageId: msg.id, declaredMime, detectedMime },
              'Attachment MIME mismatch detected, using detected MIME',
            );
          },
        });
        if (!item) continue;
        images.push({ data: item.data, mimeType: item.mimeType });
      }
    } catch (err) {
      logger.warn(
        { chatJid, messageId: msg.id },
        'Failed to parse message attachments',
      );
    }
  }
  return images;
}

/** A paired/registered direct chat is already bound to one HappyClaw user.
 * Learn that chat's provider-native owner identity from its first durable human
 * message so natural-language owner workflows do not require a bootstrap slash
 * command. Group chats remain explicit-claim only. */
function learnDirectMessageOwners(
  ownerUserId: string,
  messages: NewMessage[],
): void {
  for (const message of messages) {
    if (isUnattendedInput(message) || !message.sender) continue;
    const sourceJid = message.source_jid || message.chat_jid;
    const conversationJid = channelConversationJid(sourceJid);
    if (!isDirectMessageJid(conversationJid)) continue;
    const sourceGroup =
      registeredGroups[conversationJid] ?? getRegisteredGroup(conversationJid);
    if (!sourceGroup || sourceGroup.created_by !== ownerUserId) {
      continue;
    }
    const ownerImId = resolveTrustedDirectOwnerUpgrade(
      sourceJid,
      message.sender,
      sourceGroup.owner_im_id,
      sourceGroup.owner_claim_source,
    );
    if (!ownerImId) continue;
    const claimed = claimOwner(sourceGroup, ownerImId, 'trusted_direct');
    persistGroupUpdate(conversationJid, claimed, registeredGroups);
    logger.info(
      { conversationJid, ownerUserId },
      'Learned IM owner from a trusted direct message',
    );
  }
}

/** Push the owner's fresh quota usage to their clients after a usage event. */
function broadcastOwnerBillingUsage(ownerId: string | null | undefined): void {
  if (!ownerId) return;
  const owner = getUserById(ownerId);
  if (!owner || owner.role === 'admin') return;
  const access = checkBillingAccessFresh(ownerId, owner.role);
  if (access.usage) broadcastBillingUpdate(ownerId, { ...access });
}

/** Sub-agent Tasks still running in each session lane's runner. */
const runningSubagentTasksByLane = new Map<string, Set<string>>();
const NON_SUBAGENT_TASK_TYPES = new Set(['local_bash', 'monitor', 'mcp_task']);

/**
 * Follow a session's sub-agent (SDK Task) lifecycle from one stream event:
 * checkpoint the Task against the DB input whose turn launched it, and keep
 * the lane's set of running Tasks, which holds an idle container from being
 * reclaimed. Shell, monitor and MCP tasks are not sub-agents;
 * `nonSubagentTaskIds` remembers theirs for the runner's lifetime.
 */
function trackSubagentTaskEvent(input: {
  laneJid: string;
  folder: string;
  event: StreamEvent;
  inputMessageId: () => string;
  nonSubagentTaskIds: Set<string>;
}): void {
  const { event: se, laneJid, nonSubagentTaskIds } = input;
  const isNonSubagentTask = NON_SUBAGENT_TASK_TYPES.has(se.taskType ?? '');
  if (isNonSubagentTask) {
    if (se.toolUseId) nonSubagentTaskIds.add(se.toolUseId);
    if (se.taskId) nonSubagentTaskIds.add(se.taskId);
    return;
  }
  const running = (): Set<string> => {
    let set = runningSubagentTasksByLane.get(laneJid);
    if (!set) {
      set = new Set();
      runningSubagentTasksByLane.set(laneJid, set);
    }
    return set;
  };
  if (
    se.toolUseId &&
    (se.eventType === 'task_start' ||
      (se.eventType === 'tool_use_start' && se.toolName === 'Task'))
  ) {
    running().add(se.toolUseId);
    upsertSubagentCheckpoint({
      taskId: se.toolUseId,
      groupFolder: input.folder,
      chatJid: laneJid,
      inputMessageId: input.inputMessageId(),
      description: se.taskDescription || se.toolInputSummary || '',
    });
    return;
  }
  if (se.eventType === 'tool_use_end' && se.toolUseId) {
    runningSubagentTasksByLane.get(laneJid)?.delete(se.toolUseId);
    return;
  }
  if (
    se.eventType === 'task_notification' &&
    se.taskId &&
    !nonSubagentTaskIds.has(se.taskId) &&
    (!se.toolUseId || !nonSubagentTaskIds.has(se.toolUseId))
  ) {
    runningSubagentTasksByLane.get(laneJid)?.delete(se.taskId);
    upsertSubagentCheckpoint({
      taskId: se.taskId,
      groupFolder: input.folder,
      chatJid: laneJid,
      inputMessageId: input.inputMessageId(),
      status:
        se.taskStatus === 'completed'
          ? 'completed'
          : se.taskStatus === 'stopped' || se.taskStatus === 'killed'
            ? 'stopped'
            : 'failed',
      summary: se.taskSummary?.slice(0, 2000) ?? null,
      resultText: se.taskResult?.slice(0, 16_000) ?? null,
    });
  }
}

/**
 * Tell the clients which message carries a proactive turn's stored trace. The
 * turn is settling around this call: a failure here must not stop the idle
 * status and the cursor commit that follow it.
 */
function announceTurnTrace(
  messageChatJid: string,
  messageId: string,
  turnId: string,
): void {
  try {
    broadcastMessageTrace(messageChatJid, messageId, turnId);
  } catch (err) {
    logger.warn(
      { err, chatJid: messageChatJid, messageId, turnId },
      'Failed to announce a stored turn trace',
    );
  }
}

/** The workspace and session a terminal runtime JID names, if it is one. */
function resolveTerminalSession(
  sessionJid: string,
): { group: RegisteredGroup; agent: SubAgent } | null {
  const agentId = agentIdOfJid(sessionJid);
  const agent = agentId ? getAgent(agentId) : undefined;
  if (
    !agent ||
    agent.kind !== 'conversation' ||
    `${agent.chat_jid}#agent:${agent.id}` !== sessionJid
  ) {
    return null;
  }
  const group =
    registeredGroups[agent.chat_jid] ?? getRegisteredGroup(agent.chat_jid);
  if (!group) return null;
  const { effectiveGroup } = resolveEffectiveGroup(group);
  if ((effectiveGroup.executionMode || 'container') === 'host') return null;
  return { group: effectiveGroup, agent };
}

/**
 * Start a container for a session's terminal when the session has none: a
 * runner that answers one system prompt and then idles, so `docker exec` has
 * a container to attach to. It starts a fresh SDK session that is never kept
 * (the session's transcript and resume state stay untouched), takes no
 * conversation input, and the session's next turn closes it and starts its own
 * runner.
 */
async function runTerminalWarmup(sessionJid: string): Promise<void> {
  const target = resolveTerminalSession(sessionJid);
  if (!target) return;
  const { group, agent } = target;
  logger.info({ sessionJid }, 'Starting terminal warmup run');

  const warmupReadyToken = '<terminal_ready>';
  const warmupPrompt = [
    '这是系统触发的终端预热请求。',
    `请只回复 ${warmupReadyToken}，不要回复其它内容，也不要调用工具。`,
  ].join(' ');
  const agentProfile = resolveEffectiveAgentProfile(
    getAgentProfileForWorkspace(group.folder, group.created_by),
  );
  const interactionMode = resolveRuntimeInteractionMode(
    getWorkspaceInteractionMode(group.folder),
    { agentKind: 'conversation' },
  );
  const isHome = !!group.is_home;
  const owner = group.created_by ? getUserById(group.created_by) : undefined;
  const isAdminHome = isHome && owner?.role === 'admin';

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const warmupIdleCloseMs = runnerLivenessFor(group).idleCloseMs;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.debug({ sessionJid }, 'Terminal warmup idle timeout');
      queue.closeStdin(sessionJid);
    }, warmupIdleCloseMs);
  };

  ipcWatcherManager?.watchRuntime(group.folder, { agentId: agent.id });
  try {
    const output = await runAgentWithModelFallback(
      runContainerAgent,
      group,
      {
        prompt: warmupPrompt,
        groupFolder: group.folder,
        chatJid: agent.chat_jid,
        interactionMode,
        isHome,
        isAdminHome,
        agentBuilderEnabled: false,
        agentId: agent.id,
        agentName: agent.name,
        agentProfile: toRunnerAgentProfile(agentProfile),
      },
      (proc, identifier, selectedProviderId) =>
        queue.registerProcess(sessionJid, proc, {
          containerName: identifier,
          groupFolder: group.folder,
          displayName: identifier,
          agentId: agent.id,
          selectedProviderId,
          interactionMode,
        }),
      async (result) => {
        queue.markRunnerActivity(sessionJid);
        // The warmup answer is never shown. Its idle timer starts once the
        // first query settles.
        if (result.status !== 'stream' && result.status !== 'error') {
          resetIdleTimer();
        }
      },
      resolveOwnerHomeFolder(group),
    );
    logger.info(
      { sessionJid, status: output.status, error: output.error },
      'Terminal warmup run ended',
    );
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    ipcWatcherManager?.unwatchRuntime(group.folder, { agentId: agent.id });
  }
}

function ensureTerminalContainerStarted(sessionJid: string): boolean {
  if (!resolveTerminalSession(sessionJid)) return false;
  if (
    queue.hasDirectActiveRunner(sessionJid) ||
    terminalWarmupInFlight.has(sessionJid)
  ) {
    return true;
  }

  terminalWarmupInFlight.add(sessionJid);
  const queued = queue.enqueueTask(
    sessionJid,
    `terminal-warmup:${sessionJid}`,
    async () => {
      try {
        await runTerminalWarmup(sessionJid);
      } finally {
        terminalWarmupInFlight.delete(sessionJid);
      }
    },
    {
      acceptsInput: false,
      onDropped: () => terminalWarmupInFlight.delete(sessionJid),
    },
  );
  if (!queued) terminalWarmupInFlight.delete(sessionJid);
  return true;
}

interface SendMessageOutcome {
  messageId?: string;
  /** True only after the canonical DB row and its WebSocket broadcast both
   * complete. Kept separate from an IM connector ACK. */
  webProjected: boolean;
  /** True only when the logical target actually received the message. For an
   * IM JID this requires connector success; for a Web/virtual JID it requires
   * successful persistence+broadcast. */
  targetDelivered: boolean;
  /** Exact physical delivery evidence retained even when Web projection
   * succeeds independently. */
  failure?: ImSendFailureRef;
}

async function sendMessageWithOutcome(
  jid: string,
  text: string,
  options: SendMessageOptions = {},
): Promise<SendMessageOutcome> {
  const isIMChannel = getChannelType(jid) !== null;
  const sendToIM = options.sendToIM ?? isIMChannel;
  let targetDelivered = false;
  let webProjected = false;
  const failure: ImSendFailureRef = {};
  try {
    if (sendToIM && isIMChannel) {
      try {
        const imText = options.imTextOverride ?? text;
        const localImagePaths =
          options.localImagePaths ??
          extractLocalImImagePaths(
            imText,
            resolveEffectiveFolder(jid),
            agentIdOfJid(jid),
          );
        targetDelivered = await sendImWithRetry(
          jid,
          imText,
          localImagePaths,
          options.channelOutbox,
          undefined,
          undefined,
          failure,
        );
      } catch (err) {
        failure.error = err;
        failure.outcome = classifyImSendFailure(err);
        logger.error({ jid, err }, 'Failed to send message to IM channel');
      }
    }

    // Persist assistant reply so Web polling can render it and clear waiting state.
    const msgId = options.messageId ?? crypto.randomUUID();
    const timestamp = new Date().toISOString();
    ensureChatExists(jid);
    const persistedMsgId = storeMessageDirect(
      msgId,
      jid,
      'happyclaw-agent',
      ASSISTANT_NAME,
      text,
      timestamp,
      true,
      {
        meta: options.messageMeta,
        tokenUsage: options.tokenUsage
          ? JSON.stringify(options.tokenUsage)
          : undefined,
      },
    );
    if (options.tokenUsage) {
      updateLatestMessageTokenUsage(
        jid,
        JSON.stringify(options.tokenUsage),
        persistedMsgId,
        options.tokenUsage.costUSD,
      );
    }
    if (!sendToIM || !isIMChannel) targetDelivered = true;
    const hasTrace = options.turnTrace
      ? options.turnTrace.tracker.persist({
          chatJid: jid,
          inputId: options.turnTrace.inputId,
          turnId: options.messageMeta?.turnId,
          keep: options.turnTrace.keep,
        })
      : false;

    broadcastNewMessage(
      jid,
      {
        id: persistedMsgId,
        chat_jid: jid,
        sender: 'happyclaw-agent',
        sender_name: ASSISTANT_NAME,
        content: text,
        timestamp,
        is_from_me: true,
        has_trace: hasTrace || undefined,
        turn_id: options.messageMeta?.turnId ?? null,
        token_usage: options.tokenUsage
          ? JSON.stringify(options.tokenUsage)
          : undefined,
        session_id: options.messageMeta?.sessionId ?? null,
        sdk_message_uuid: options.messageMeta?.sdkMessageUuid ?? null,
        source_kind: options.messageMeta?.sourceKind ?? null,
        finalization_reason: options.messageMeta?.finalizationReason ?? null,
        workflow_runs: options.workflowRuns,
        ...(options.webPush ? { web_push: true } : {}),
      },
      undefined,
      options.source,
    );
    webProjected = true;
    logger.info({ jid, length: text.length, sendToIM }, 'Message sent');
    // Skip agent_reply broadcast for scheduled tasks to avoid clearing
    // streaming state of a concurrently running session.
    // Safe because scheduled tasks never trigger typing indicators, so there's
    // no typing state to clear. The message is still delivered via new_message.
    if (!options.source) {
      broadcastToWebClients(jid, text);
    }
    return {
      messageId: persistedMsgId,
      targetDelivered,
      webProjected,
      ...(failure.error !== undefined || failure.outcome !== undefined
        ? { failure }
        : {}),
    };
  } catch (err) {
    logger.error({ jid, err }, 'Failed to send message');
    return {
      targetDelivered,
      webProjected,
      ...(failure.error !== undefined || failure.outcome !== undefined
        ? { failure }
        : {}),
    };
  }
}

function buildOverflowPartialReply(partialText: string): string {
  const trimmed = partialText.trimEnd();
  return trimmed
    ? `${trimmed}\n\n---\n*⚠️ 上下文压缩中，稍后自动继续*`
    : '*⚠️ 上下文压缩中，稍后自动继续*';
}

/**
 * Save any in-progress streaming responses to DB before shutdown.
 * Without this, partial bot responses are lost when the service restarts.
 */
function saveInterruptedStreamingMessages(): void {
  const activeTexts = getActiveStreamingTexts();
  if (activeTexts.size === 0) return;

  logger.info(
    { count: activeTexts.size },
    'Saving interrupted streaming messages to DB',
  );

  streamingBuffer.saveInterrupted(
    activeTexts,
    (jid, text) => {
      const interruptedText = buildInterruptedReply(text);
      const msgId = crypto.randomUUID();
      const timestamp = new Date().toISOString();
      ensureChatExists(jid);
      storeMessageDirect(
        msgId,
        jid,
        'happyclaw-agent',
        ASSISTANT_NAME,
        interruptedText,
        timestamp,
        true,
        {
          meta: {
            sourceKind: 'interrupt_partial',
            finalizationReason: 'shutdown',
          },
        },
      );
      shutdownSavedJids.add(jid);
    },
    (jid) => {
      shutdownSavedJids.add(jid);
    },
  );
}

const streamingBuffer = new StreamingBuffer(
  path.join(DATA_DIR, 'streaming-buffer'),
  {
    getActiveTexts: getActiveStreamingTexts,
    persistInterrupted: (jid, text, reason) => {
      const msgId = crypto.randomUUID();
      const timestamp = new Date().toISOString();
      ensureChatExists(jid);
      storeMessageDirect(
        msgId,
        jid,
        'happyclaw-agent',
        ASSISTANT_NAME,
        buildInterruptedReply(text),
        timestamp,
        true,
        {
          meta: {
            sourceKind: 'interrupt_partial',
            finalizationReason: reason,
          },
        },
      );
    },
  },
);

// Thin production wrapper around the pure helper in ./cross-group-acl.ts so
// the helper can be unit-tested without booting all of index.ts.
function canSendCrossGroupMessage(
  isAdminHome: boolean,
  isHome: boolean,
  sourceFolder: string,
  sourceGroupEntry: RegisteredGroup | undefined,
  targetGroup: RegisteredGroup | undefined,
): boolean {
  return canSendCrossGroupMessagePure(
    isAdminHome,
    isHome,
    sourceFolder,
    sourceGroupEntry,
    targetGroup,
    (jid) => registeredGroups[jid] ?? getRegisteredGroup(jid),
    (agentId) => getAgent(agentId)?.group_folder,
  );
}

function getIpcDeliveryTargetGroup(
  chatJid: string,
): RegisteredGroup | undefined {
  return resolveIpcDeliveryTargetGroup(
    chatJid,
    (jid) => registeredGroups[jid] ?? getRegisteredGroup(jid),
  );
}

/**
 * Fold a runner-supplied IM JID to the workspace it is bound to, so IPC output
 * is attributed to the same workspace inbound routing selected. Returns null
 * for unbound chats; callers keep the raw JID in that case.
 */
function resolveIpcOutputWorkspaceJid(chatJid: string): string | null {
  return resolveBoundWorkspaceJid(chatJid, {
    getRegisteredGroup: (jid) =>
      registeredGroups[jid] ?? getRegisteredGroup(jid),
    getAgent,
    getJidsByFolder,
    getChannelMount,
  });
}

function startIpcWatcher(): void {
  if (ipcWatcherRunning) {
    logger.debug('IPC watcher already running, skipping duplicate start');
    return;
  }
  ipcWatcherRunning = true;

  const ipcBaseDir = path.join(DATA_DIR, 'ipc');
  fs.mkdirSync(ipcBaseDir, { recursive: true });

  const fsp = fs.promises;

  const processGroupIpc = async (
    sourceGroup: string,
    scope: IpcProcessScope = { all: true },
  ) => {
    if (shuttingDown) return;
    // Determine if this IPC directory belongs to an admin home group
    const sourceFolderEntries = Object.values(registeredGroups).filter(
      (group) => group.folder === sourceGroup,
    );
    // A home runtime can serve sibling channel JIDs that share its folder.
    // Prefer the home record so folder-level IPC gets the identity of the
    // process that actually owns it, independent of object insertion order.
    const sourceGroupEntry =
      sourceFolderEntries.find((group) => group.is_home) ??
      sourceFolderEntries[0];
    const sourceOwner = sourceGroupEntry?.created_by
      ? getUserById(sourceGroupEntry.created_by)
      : undefined;
    const isAdminHome =
      !!sourceGroupEntry?.is_home && sourceOwner?.role === 'admin';
    const isHome = !!sourceGroupEntry?.is_home;

    // Every session runner has its own root, `agents/{agentId}`. Only full
    // sweeps enumerate every historical namespace of the folder; a watcher
    // event names the exact runtime root that changed.
    const groupIpcRoot = path.join(ipcBaseDir, sourceGroup);
    let ipcRoots: Array<{ path: string; agentId: string }> = [];
    if (scope.all) {
      try {
        const agentEntries = await fsp.readdir(
          path.join(groupIpcRoot, 'agents'),
          { withFileTypes: true },
        );
        ipcRoots = resolveScopedIpcRoots(
          groupIpcRoot,
          agentEntries
            .filter((entry) => entry.isDirectory())
            .map((entry) => ({ agentId: entry.name })),
        );
      } catch {
        /* agents dir may not exist */
      }
    } else {
      ipcRoots = resolveScopedIpcRoots(groupIpcRoot, scope.namespaces);
    }

    for (const { path: ipcRoot, agentId: ipcAgentId } of ipcRoots) {
      // Team-mode sessions never message a chat themselves. Looked up only
      // once this root has a message to judge.
      let ipcTeamSessionMemo: boolean | undefined;
      const ipcTeamSession = (): boolean =>
        (ipcTeamSessionMemo ??= !!resolveTeamRole(ipcAgentId));
      const messagesDir = path.join(ipcRoot, 'messages');
      const messageResultsDir = path.join(ipcRoot, 'message-results');
      const tasksDir = path.join(ipcRoot, 'tasks');

      await cleanupStaleIpcMessageResults(messageResultsDir);

      // Process messages from this group's IPC directory
      try {
        const messageEntries = await fsp.readdir(messagesDir);
        const messageFiles = messageEntries.filter((f) => f.endsWith('.json'));
        for (const file of messageFiles) {
          const filePath = path.join(messagesDir, file);
          let messageRequestId: string | undefined;
          let messageResultWritten = false;
          try {
            const raw = await fsp.readFile(filePath, 'utf-8');
            const data = JSON.parse(raw);
            messageRequestId =
              typeof data.requestId === 'string' ? data.requestId : undefined;
            // A team session reaches people only through its work tools.
            const teamRefusal = ipcTeamSession()
              ? teamIpcRefusal(data.type, undefined)
              : null;
            if (teamRefusal) {
              messageResultWritten = writeIpcMessageResult(
                messageResultsDir,
                messageRequestId,
                { success: false, error: teamRefusal },
              );
              logger.warn(
                { sourceGroup, agentId: ipcAgentId, type: data.type },
                'Rejected a tool a team-mode session may not use',
              );
              if (
                !canDeleteAcknowledgedIpcSource(
                  messageRequestId,
                  messageResultWritten,
                )
              ) {
                throw new Error('Failed to acknowledge refused team request');
              }
              await fsp.unlink(filePath);
              continue;
            }
            if (
              data.type === 'message' &&
              (typeof data.chatJid !== 'string' ||
                !data.chatJid ||
                typeof data.text !== 'string' ||
                !data.text)
            ) {
              messageResultWritten = writeIpcMessageResult(
                messageResultsDir,
                messageRequestId,
                { success: false, error: 'Invalid message request.' },
              );
              if (
                !canDeleteAcknowledgedIpcSource(
                  messageRequestId,
                  messageResultWritten,
                )
              ) {
                throw new Error(
                  'Failed to acknowledge invalid message request',
                );
              }
              await fsp.unlink(filePath);
              continue;
            }
            if (
              data.type === 'image' &&
              (typeof data.chatJid !== 'string' ||
                !data.chatJid ||
                typeof data.imageBase64 !== 'string' ||
                !data.imageBase64)
            ) {
              messageResultWritten = writeIpcMessageResult(
                messageResultsDir,
                messageRequestId,
                { success: false, error: 'Invalid image request.' },
              );
              if (
                !canDeleteAcknowledgedIpcSource(
                  messageRequestId,
                  messageResultWritten,
                )
              ) {
                throw new Error('Failed to acknowledge invalid image request');
              }
              await fsp.unlink(filePath);
              continue;
            }
            if (data.type === 'message' && data.chatJid && data.text) {
              const targetGroup = getIpcDeliveryTargetGroup(data.chatJid);
              let messageDelivered = false;
              // Set when the session has no IM route for this input: the
              // canonical Web copy is the only delivery.
              let webOnlyInput = false;
              let messageStaged = false;
              let messageDeliveryError: string | undefined;
              let messageDeliveryUncertain = false;
              let messageDeliveryRejected = false;
              let webFallbackProjected = false;
              const messageDeliveryFailure: { error?: unknown } = {};
              let nativeFailureNotice:
                | {
                    scopeKey: string;
                    targetJid: string;
                    inputTurnId: string;
                    scope: ActiveChannelOutboxScope;
                    reason?: string;
                  }
                | undefined;
              let nativeDeliveryAcknowledged = false;
              let stagedDisposition:
                | 'staged_progress'
                | 'staged_final'
                | undefined;
              const frozenIpcMode = resolveFrozenIpcInteractionMode(
                data.interactionMode,
                {
                  spawnAgent: getAgent(ipcAgentId)?.kind !== 'conversation',
                },
              );
              if (!frozenIpcMode.valid) {
                messageResultWritten = writeIpcMessageResult(
                  messageResultsDir,
                  messageRequestId,
                  {
                    success: false,
                    error: 'Invalid frozen interaction mode.',
                  },
                );
                if (
                  !canDeleteAcknowledgedIpcSource(
                    messageRequestId,
                    messageResultWritten,
                  )
                ) {
                  throw new Error(
                    'Failed to acknowledge invalid frozen interaction mode',
                  );
                }
                await fsp.unlink(filePath);
                continue;
              }
              const ipcInteractionMode = frozenIpcMode.mode;
              const authorized = canSendCrossGroupMessage(
                isAdminHome,
                isHome,
                sourceGroup,
                sourceGroupEntry,
                targetGroup,
              );
              // A quiet automation run speaks in the Web only, until it
              // escalates: then it speaks on the route it held back, like any
              // IM turn, but without an Outbox, having no channel Turn there.
              const heldImRoute =
                typeof data.inputTurnId === 'string' && data.inputTurnId
                  ? activeTurnOutputs.heldImRouteOf(
                      channelTurnScope(sourceGroup, ipcAgentId),
                      data.inputTurnId,
                    )
                  : undefined;
              const openHeldRoute = heldImRoute?.open
                ? heldImRoute.routeJid
                : null;
              const ipcImRoute =
                openHeldRoute ??
                resolveImRoute({
                  inputTurnId: data.inputTurnId,
                  ipcAgentId,
                  sourceGroup,
                });
              const hostOutputRoute = routeHostIpcOutput(
                {
                  sourceGroup,
                  agentId: ipcAgentId,
                  inputTurnId: data.inputTurnId,
                  text: data.text,
                  deliveryRole: data.deliveryRole,
                  authorized,
                  interactionMode: ipcInteractionMode,
                  // The channel the input came from, recorded when its turn
                  // was bound, and whether its own reply route is still open.
                  turnSource: openHeldRoute
                    ? 'im'
                    : typeof data.inputTurnId === 'string' && data.inputTurnId
                      ? activeTurnOutputs.sourceOf(
                          channelTurnScope(sourceGroup, ipcAgentId),
                          data.inputTurnId,
                        )
                      : undefined,
                  imRouteAvailable: !!ipcImRoute,
                },
                activeTurnOutputs,
              );
              // The Web transcript and completion notices use the same text,
              // including when replay deduplication skips the physical send.
              const webText =
                hostOutputRoute.path === 'separate_provider'
                  ? extractFeishuCardText(data.text) || data.text
                  : data.text;
              const stagingAttempted =
                hostOutputRoute.path === 'primary_projection';
              if (hostOutputRoute.path === 'primary_projection') {
                messageDelivered = hostOutputRoute.delivered;
                messageStaged = hostOutputRoute.staged;
                stagedDisposition = hostOutputRoute.disposition;
                if (hostOutputRoute.stageResult.accepted) {
                  logger.info(
                    {
                      sourceGroup,
                      agentId: ipcAgentId,
                      inputTurnId: data.inputTurnId,
                      deliveryRole: hostOutputRoute.deliveryRole,
                      duplicate: hostOutputRoute.stageResult.duplicate,
                    },
                    'IPC send_message joined the active primary reply',
                  );
                } else {
                  logger.warn(
                    {
                      sourceGroup,
                      agentId: ipcAgentId,
                      inputTurnId: data.inputTurnId,
                      deliveryRole: hostOutputRoute.deliveryRole,
                      reason: hostOutputRoute.stageResult.reason,
                    },
                    'IPC send_message could not join its exact active primary reply',
                  );
                }
              }
              if (messageStaged || stagingAttempted) {
                // Staged progress/final text intentionally has no independent
                // DB/IM side effect. SDK Result will finalize the same primary
                // answer; a failed staging attempt must not fall through into
                // the legacy separate-message path.
              } else if (hostOutputRoute.path === 'rejected') {
                messageDeliveryRejected = true;
                messageDeliveryError =
                  hostOutputRoute.reason === 'conflicting_final'
                    ? 'A different final has already sealed this input turn; the second final was not sent.'
                    : hostOutputRoute.reason === 'native_route_unavailable'
                      ? NATIVE_ROUTE_UNAVAILABLE_ERROR
                      : 'Unauthorized message target.';
                logger.warn(
                  {
                    sourceGroup,
                    agentId: ipcAgentId,
                    inputTurnId: data.inputTurnId,
                    deliveryRole: hostOutputRoute.deliveryRole,
                    reason: hostOutputRoute.reason,
                  },
                  'Rejected IPC send_message before provider delivery',
                );
              } else if (
                isRetryDuplicateIpcSend(sourceGroup, data.chatJid, data.text)
              ) {
                // The deduplicator only records confirmed deliveries, so a
                // replay hit is itself evidence that the prior attempt reached
                // the user. Failed attempts are deliberately never recorded.
                messageDelivered = true;
                nativeDeliveryAcknowledged = true;
                logger.info(
                  { sourceGroup, chatJid: data.chatJid },
                  'Duplicate IPC send_message suppressed (retry replay window)',
                );
              } else if (authorized) {
                // Sessions route to their runtime JIDs so output appears in
                // that session.
                const effectiveChatJid = resolveHostIpcLogicalChatJid({
                  sourceChatJid: data.chatJid,
                  agentId: ipcAgentId,
                  agentChatJid: getAgent(ipcAgentId)?.chat_jid,
                  resolveWorkspaceJid: resolveIpcOutputWorkspaceJid,
                });

                // Every native send, including conversation agents, resolves
                // its input source and uses the Turn Outbox.
                // DB/Web stores markdown extracted from a Feishu card; the
                // connector receives the original JSON/text payload.
                {
                  if (ipcImRoute) {
                    if (
                      typeof data.inputTurnId !== 'string' ||
                      !data.inputTurnId
                    ) {
                      messageDelivered = false;
                      logger.error(
                        {
                          sourceGroup,
                          agentId: ipcAgentId,
                          chatJid: data.chatJid,
                        },
                        'Suppressed IPC send_message without an immutable inputTurnId',
                      );
                    } else {
                      const messageScopeKey = channelTurnScope(
                        sourceGroup,
                        ipcAgentId,
                      );
                      const messageScope =
                        activeChannelOutboxScopes.resolveInput(
                          messageScopeKey,
                          data.inputTurnId,
                          ipcImRoute,
                        );
                      if (
                        !activeTurnOutputs.canDeliverUtterance({
                          scopeKey: messageScopeKey,
                          inputTurnId: data.inputTurnId,
                        })
                      ) {
                        // Runaway-loop fuse. Already delivered messages stand;
                        // the model gets a stable machine-readable reason so it
                        // can tell "stop talking" from "retry later".
                        messageDelivered = false;
                        messageDeliveryError = REPLY_LIMIT_REACHED_ERROR;
                        logger.warn(
                          {
                            sourceGroup,
                            agentId: ipcAgentId,
                            inputTurnId: data.inputTurnId,
                          },
                          'Suppressed IPC send_message: per-turn reply limit reached',
                        );
                      } else {
                        messageDelivered = await sendImWithRetry(
                          ipcImRoute,
                          data.text,
                          extractLocalImImagePaths(
                            data.text,
                            sourceGroup,
                            ipcAgentId,
                          ),
                          openHeldRoute
                            ? undefined
                            : channelOutboxRefForInput(
                                messageScopeKey,
                                ipcImRoute,
                                data.inputTurnId,
                                `ipc-message:${messageRequestId ?? file}`,
                              ),
                          usesNativeMessagePresentation(ipcInteractionMode)
                            ? { presentation: 'native' }
                            : undefined,
                          {
                            deliveryRole: hostOutputRoute.deliveryRole,
                            inputTurnId: data.inputTurnId,
                            logicalChatJid: effectiveChatJid,
                          },
                          messageDeliveryFailure,
                        );
                        nativeDeliveryAcknowledged = messageDelivered;
                        const partialFailure =
                          messageDeliveryFailure.error instanceof
                          ScopedChannelPartialDeliveryError
                            ? messageDeliveryFailure.error
                            : undefined;
                        if (
                          !messageDelivered &&
                          messageScope &&
                          getUncertainChannelOutboxForTurn(
                            messageScope.turnRunId,
                          )
                        ) {
                          messageDeliveryUncertain = true;
                          messageDeliveryError = partialFailure
                            ? `Message delivery is partial: ${partialFailure.deliveredOutputs}/${partialFailure.totalOutputs} physical outputs were acknowledged and the next outcome is uncertain. Do not retry, sleep, switch to a card, or call a raw channel API; the framework will notify the user.`
                            : 'Message delivery is uncertain or fenced by an earlier uncertain channel mutation. Do not retry, sleep, switch to a card, or call a raw channel API; the framework will notify the user.';
                        } else if (
                          !messageDelivered &&
                          messageDeliveryFailure.error instanceof
                            ScopedChannelDeliveryError &&
                          messageDeliveryFailure.error.status === 'failed'
                        ) {
                          messageDeliveryRejected = true;
                          const rejectionDetail = scopedDeliveryFailureDetail(
                            messageDeliveryFailure.error,
                          );
                          // A vanished target (recalled anchor) gets no
                          // notice: the user withdrew the message.
                          nativeFailureNotice =
                            messageScope && !rejectionDetail?.targetUnavailable
                              ? {
                                  scopeKey: messageScopeKey,
                                  targetJid: ipcImRoute,
                                  inputTurnId: data.inputTurnId,
                                  scope: messageScope,
                                  reason: rejectionDetail?.reason,
                                }
                              : undefined;
                          messageDeliveryError =
                            (partialFailure
                              ? `The native channel accepted ${partialFailure.deliveredOutputs}/${partialFailure.totalOutputs} physical outputs before definitively rejecting the tail: ${messageDeliveryFailure.error.message}. `
                              : `The native channel definitively did not accept this message: ${messageDeliveryFailure.error.message}. `) +
                            channelRejectionAgentGuidance(rejectionDetail);
                        } else if (!messageDelivered && partialFailure) {
                          messageDeliveryUncertain = true;
                          messageDeliveryError = `Message delivery is partial: ${partialFailure.deliveredOutputs}/${partialFailure.totalOutputs} physical outputs were acknowledged before the tail was fenced as ${partialFailure.status}. Do not retry; the complete answer remains available in HappyClaw Web.`;
                        }
                      }
                    }
                  } else if (
                    !heldImRoute &&
                    inputCameFromIm(
                      channelTurnScope(sourceGroup, ipcAgentId),
                      effectiveChatJid,
                      data.inputTurnId,
                    )
                  ) {
                    // The session is owned by a native channel, so a missing
                    // route means the route is unavailable — not that this is a
                    // Web-only session. Reporting "delivered" here told the
                    // model its message had reached the user while the IM side
                    // stayed silent, which in Proactive mode (no published SDK
                    // final) meant the user saw nothing at all.
                    messageDelivered = false;
                    messageDeliveryError =
                      'Message could not be delivered: this session is bound to a native channel whose route is currently unavailable.';
                    logger.error(
                      {
                        sourceGroup,
                        agentId: ipcAgentId,
                        chatJid: data.chatJid,
                      },
                      'Suppressed IPC send_message: native-owned session has no resolvable route',
                    );
                  } else {
                    // A genuinely Web-only logical session, or a quiet run
                    // that has not escalated, is delivered by
                    // durable persistence/broadcast below; it has no native
                    // provider side effect to acknowledge first.
                    messageDelivered = true;
                    webOnlyInput = true;
                  }
                }

                const projectionMessageId = `ipc_${crypto
                  .createHash('sha256')
                  .update(
                    [
                      effectiveChatJid,
                      typeof data.inputTurnId === 'string'
                        ? data.inputTurnId
                        : '',
                      data.text,
                    ].join('\0'),
                  )
                  .digest('hex')
                  .slice(0, 32)}`;
                const isExplicitProactiveFinal =
                  ipcInteractionMode === 'proactive' &&
                  hostOutputRoute.deliveryRole === 'final' &&
                  typeof data.inputTurnId === 'string' &&
                  Boolean(data.inputTurnId);

                // An unacknowledged native final must keep the exact answer in
                // the canonical Web session without replaying the provider
                // mutation. A definitive rejection is a channel-only failure:
                // the canonical Web answer remains completed.
                if (!messageDelivered && isExplicitProactiveFinal) {
                  const preserved = await preserveUnacknowledgedProactiveFinal({
                    registry: activeTurnOutputs,
                    scopeKey: channelTurnScope(sourceGroup, ipcAgentId),
                    inputTurnId: data.inputTurnId,
                    text: webText,
                    nativeFailure: messageDeliveryRejected
                      ? 'rejected'
                      : messageDeliveryUncertain
                        ? 'uncertain'
                        : 'unavailable',
                    project: async (text, finalizationReason) => {
                      const outcome = await sendMessageWithOutcome(
                        effectiveChatJid,
                        text,
                        {
                          sendToIM: false,
                          messageId: projectionMessageId,
                          messageMeta: {
                            turnId: data.inputTurnId,
                            sourceKind: 'sdk_send_message',
                            finalizationReason,
                          },
                        },
                      );
                      return outcome.targetDelivered;
                    },
                  });
                  logger[preserved.projected ? 'warn' : 'error'](
                    {
                      chatJid: effectiveChatJid,
                      sourceGroup,
                      agentId: ipcAgentId,
                      inputTurnId: data.inputTurnId,
                      finalizationReason: preserved.finalizationReason,
                    },
                    preserved.projected
                      ? 'Preserved unacknowledged Proactive final in canonical Web session'
                      : 'Failed to preserve unacknowledged Proactive final in canonical Web session',
                  );
                  webFallbackProjected = preserved.webCompleted;
                  if (
                    webFallbackProjected &&
                    nativeFailureNotice?.scope.chatId
                  ) {
                    const noticeScope = nativeFailureNotice.scope;
                    const notified =
                      await deliverIndependentChannelSystemNotice({
                        logicalChatJid: effectiveChatJid,
                        scopeKey: nativeFailureNotice.scopeKey,
                        targetJid: nativeFailureNotice.targetJid,
                        originalInputTurnId: nativeFailureNotice.inputTurnId,
                        originalRunId: noticeScope.turnRunId,
                        noticeKey: 'native-delivery-rejected',
                        text: withChannelFailureReason(
                          CHANNEL_DEFINITIVE_REJECTION_NOTICE,
                          nativeFailureNotice.reason,
                        ),
                        agentId: ipcAgentId,
                        presentation: usesNativeMessagePresentation(
                          ipcInteractionMode,
                        )
                          ? 'native'
                          : undefined,
                        projectToWeb: false,
                        route: {
                          provider: noticeScope.provider,
                          accountId: noticeScope.accountId,
                          sourceJid: noticeScope.sourceJid,
                          chatId: noticeScope.chatId!,
                          rootId: noticeScope.rootId,
                          threadId: noticeScope.threadId,
                        },
                      });
                    logger[notified ? 'info' : 'warn'](
                      {
                        chatJid: effectiveChatJid,
                        sourceGroup,
                        agentId: ipcAgentId,
                        inputTurnId: data.inputTurnId,
                      },
                      notified
                        ? 'Native rejection notice delivered without Web projection'
                        : 'Native rejection notice could not be delivered',
                    );
                  }
                }
                if (messageDelivered) {
                  // A Proactive session answers with a final send_message;
                  // that is the reply a Web-typed input waits for.
                  let finalPush: WebTurnNotice | null = null;
                  if (
                    webOnlyInput &&
                    ipcInteractionMode === 'proactive' &&
                    hostOutputRoute.deliveryRole === 'final' &&
                    typeof data.inputTurnId === 'string' &&
                    data.inputTurnId
                  ) {
                    const finalInput = getAgentBuilderInputMessage(
                      effectiveChatJid,
                      data.inputTurnId,
                    );
                    finalPush = webTurnPushNotice({
                      agentId: ipcAgentId,
                      kind: 'reply',
                      text: webText,
                      imSourceJid: null,
                      automationRunId: finalInput
                        ? automationRunIdOf(finalInput)
                        : null,
                    });
                  }
                  const sendOutcome = await sendMessageWithOutcome(
                    effectiveChatJid,
                    webText,
                    {
                      // Native delivery above owns the physical ACK. Only
                      // confirmed sends are projected into the canonical Web
                      // session, using a replay-stable id.
                      sendToIM: false,
                      messageId: projectionMessageId,
                      webPush: finalPush !== null,
                      messageMeta: {
                        turnId:
                          typeof data.inputTurnId === 'string'
                            ? data.inputTurnId
                            : undefined,
                        sourceKind: 'sdk_send_message',
                        finalizationReason:
                          hostOutputRoute.deliveryRole === 'final'
                            ? 'completed'
                            : undefined,
                      },
                    },
                  );
                  messageDelivered = sendOutcome.targetDelivered;
                  if (messageDelivered && finalPush) {
                    void notifyWebTurn(finalPush);
                  }
                  if (!messageDelivered && nativeDeliveryAcknowledged) {
                    // The provider side effect already ACKed. Reporting a tool
                    // failure would invite a duplicate retry; preserve the ACK
                    // while leaving the canonical projection failure visible
                    // in logs for operator repair.
                    messageDelivered = true;
                    logger.error(
                      {
                        chatJid: effectiveChatJid,
                        sourceGroup,
                        agentId: ipcAgentId,
                        inputTurnId: data.inputTurnId,
                      },
                      'Native IPC message ACKed but canonical Web projection failed',
                    );
                  }
                }
                // What a quiet run said in the Web only still has to reach its
                // chat when a retry of the run escalates before repeating it.
                if (messageDelivered && !(webOnlyInput && heldImRoute)) {
                  recordSuccessfulIpcSend(sourceGroup, data.chatJid, data.text);
                }
                logger.info(
                  {
                    chatJid: effectiveChatJid,
                    sourceGroup,
                    agentId: ipcAgentId,
                    nativeDelivered: messageDelivered,
                    webFallbackProjected,
                  },
                  messageDelivered
                    ? 'IPC message delivered and projected'
                    : webFallbackProjected
                      ? 'IPC final completed in Web after native rejection'
                      : 'IPC message was not delivered',
                );
              } else {
                logger.warn(
                  { chatJid: data.chatJid, sourceGroup },
                  'Unauthorized IPC message attempt blocked',
                );
              }
              if (
                messageDelivered &&
                !messageStaged &&
                typeof data.inputTurnId === 'string' &&
                data.inputTurnId
              ) {
                activeTurnOutputs.recordDeliveredUtterance({
                  scopeKey: channelTurnScope(sourceGroup, ipcAgentId),
                  inputTurnId: data.inputTurnId,
                  role: hostOutputRoute.deliveryRole ?? undefined,
                  text: webText,
                  routeJid: ipcImRoute,
                });
              }
              if (
                messageDelivered &&
                !messageStaged &&
                hostOutputRoute.deliveryRole === 'final' &&
                typeof data.inputTurnId === 'string' &&
                data.inputTurnId
              ) {
                const activeTracker = activeIpcReplyTurnTrackers.get(
                  channelTurnScope(sourceGroup, ipcAgentId),
                );
                if (activeTracker) {
                  acknowledgeIpcReplyTurn(activeTracker, data.inputTurnId);
                }
              }
              messageResultWritten = writeIpcMessageResult(
                messageResultsDir,
                messageRequestId,
                messageDelivered || webFallbackProjected
                  ? {
                      success: true,
                      disposition: stagedDisposition ?? 'delivered_separately',
                    }
                  : {
                      success: false,
                      error:
                        messageDeliveryError ??
                        'Message could not be delivered to its target.',
                    },
              );
            } else if (
              data.type === 'image' &&
              data.chatJid &&
              data.imageBase64
            ) {
              // Handle image IPC messages from send_image MCP tool
              const targetGroup = getIpcDeliveryTargetGroup(data.chatJid);
              if (
                canSendCrossGroupMessage(
                  isAdminHome,
                  isHome,
                  sourceGroup,
                  sourceGroupEntry,
                  targetGroup,
                )
              ) {
                try {
                  const imageBuffer = Buffer.from(data.imageBase64, 'base64');
                  const mimeType = data.mimeType || 'image/png';
                  const caption = data.caption || undefined;
                  const fileName = data.fileName || undefined;

                  // Sessions store in their runtime JIDs.
                  // Shares the text path's resolver so images are attributed to
                  // the bound workspace instead of the raw IM row.
                  const imgChatJid = resolveHostIpcLogicalChatJid({
                    sourceChatJid: data.chatJid,
                    agentId: ipcAgentId,
                    agentChatJid: getAgent(ipcAgentId)?.chat_jid,
                    resolveWorkspaceJid: resolveIpcOutputWorkspaceJid,
                  });
                  const imageTarget = resolveMediaTarget({
                    sourceGroup,
                    ipcAgentId,
                    logicalChatJid: imgChatJid,
                    inputTurnId: data.inputTurnId,
                  });

                  // Runaway-loop fuse, sharing send_message's budget. An image
                  // is an irreversible side effect in a real chat, so it must
                  // be gated too: otherwise images drain the budget silently
                  // and the turn's actual answer is the delivery that gets
                  // refused.
                  const imageRefusal = canDeliverTurnUtterance(
                    sourceGroup,
                    ipcAgentId,
                    data.inputTurnId,
                  )
                    ? imageTarget.error
                    : REPLY_LIMIT_REACHED_ERROR;
                  if (imageRefusal) {
                    logger.warn(
                      {
                        sourceGroup,
                        agentId: ipcAgentId,
                        inputTurnId: data.inputTurnId,
                        reason: imageRefusal,
                      },
                      'Suppressed IPC send_image',
                    );
                    messageResultWritten = writeIpcMessageResult(
                      messageResultsDir,
                      messageRequestId,
                      { success: false, error: imageRefusal },
                    );
                    if (
                      !canDeleteAcknowledgedIpcSource(
                        messageRequestId,
                        messageResultWritten,
                      )
                    ) {
                      throw new Error(
                        'Failed to acknowledge refused image request',
                      );
                    }
                    await fsp.unlink(filePath);
                    continue;
                  }
                  const imgImRoute = imageTarget.imRoute;
                  let regularImageDelivered: boolean | null = null;
                  let durableScopedImage = false;
                  if (imgImRoute) {
                    // A held route has no channel Turn, hence no Outbox; the
                    // escalated run's answer goes out the same way.
                    const imageOutboxRef = imageTarget.held
                      ? undefined
                      : channelOutboxRefForInput(
                          channelTurnScope(sourceGroup, ipcAgentId),
                          imgImRoute,
                          data.inputTurnId,
                          `ipc-image:${messageRequestId ?? file}`,
                        );
                    durableScopedImage = Boolean(imageOutboxRef);
                    regularImageDelivered = await sendTaskImageWithRetry(
                      imgImRoute,
                      imageBuffer,
                      mimeType,
                      caption,
                      fileName,
                      imageOutboxRef,
                    );
                    if (!regularImageDelivered) {
                      const failMsg = durableScopedImage
                        ? `⚠️ 图片 "${fileName || caption || 'image'}" 的投递结果待确认，系统不会自动重发，以免产生重复图片。`
                        : `⚠️ 图片 "${fileName || caption || 'image'}" 发送失败（IM 通道发送失败），请稍后重试。`;
                      broadcastToWebClients(sourceGroup, failMsg);
                    }
                  } else {
                    logger.debug(
                      { chatJid: data.chatJid, sourceGroup },
                      'No IM route for send_image, skipped IM delivery',
                    );
                  }
                  if (regularImageDelivered) {
                    recordTurnUtterance(
                      sourceGroup,
                      ipcAgentId,
                      data.inputTurnId,
                    );
                  }

                  // Persist image message to DB and broadcast to WebSocket (same as sendMessage flow)
                  const displayText = caption
                    ? `[图片: ${fileName || 'image'}]\n${caption}`
                    : `[图片: ${fileName || 'image'}]`;
                  try {
                    // The picture itself, not only the "[图片: name]"
                    // placeholder; same shape as IM inbound images.
                    storeAgentAttachmentMessage(
                      imgChatJid,
                      displayText,
                      {
                        type: 'image',
                        data: data.imageBase64,
                        mimeType,
                      },
                      data.inputTurnId,
                    );
                    broadcastToWebClients(imgChatJid, displayText);
                  } catch (err) {
                    // Already in the IM chat: a failure here would have the
                    // model send it there again.
                    if (!regularImageDelivered) throw err;
                    logger.error(
                      { err, chatJid: imgChatJid, sourceGroup },
                      'Image reached IM but its Web message was not stored',
                    );
                  }
                  // Without an IM route the Web conversation is the target.
                  if (!imgImRoute) {
                    recordTurnUtterance(
                      sourceGroup,
                      ipcAgentId,
                      data.inputTurnId,
                    );
                  } else if (!regularImageDelivered && data.inputTurnId) {
                    // The picture is in the Web conversation: the turn said
                    // something, though its chat has not acknowledged it.
                    activeTurnOutputs.recordProjectedUtterance({
                      scopeKey: channelTurnScope(sourceGroup, ipcAgentId),
                      inputTurnId: data.inputTurnId,
                    });
                  }

                  messageResultWritten = writeIpcMessageResult(
                    messageResultsDir,
                    messageRequestId,
                    regularImageDelivered || !imgImRoute
                      ? { success: true }
                      : {
                          success: false,
                          error: durableScopedImage
                            ? 'The image is already shown in the Web conversation, but whether it reached the IM chat is uncertain. Do not send it again.'
                            : 'The image is already shown in the Web conversation, but sending it to the IM chat failed. Do not send it again for the Web; tell the user the IM copy is missing.',
                        },
                  );

                  logger.info(
                    {
                      chatJid: imgChatJid,
                      sourceGroup,
                      mimeType,
                      size: imageBuffer.length,
                      agentId: ipcAgentId,
                    },
                    'IPC image sent',
                  );
                } catch (err) {
                  logger.error(
                    { chatJid: data.chatJid, sourceGroup, err },
                    'Failed to process IPC image',
                  );
                  throw err;
                }
              } else {
                logger.warn(
                  { chatJid: data.chatJid, sourceGroup },
                  'Unauthorized IPC image attempt blocked',
                );
                messageResultWritten = writeIpcMessageResult(
                  messageResultsDir,
                  messageRequestId,
                  { success: false, error: 'Unauthorized image target.' },
                );
              }
            }
            if (
              !canDeleteAcknowledgedIpcSource(
                messageRequestId,
                messageResultWritten,
              )
            ) {
              throw new Error('Failed to acknowledge IPC delivery result');
            }
            await fsp.unlink(filePath);
          } catch (err) {
            if (!messageResultWritten) {
              writeIpcMessageResult(messageResultsDir, messageRequestId, {
                success: false,
                error: 'Internal error while delivering message.',
              });
            }
            logger.error(
              { file, sourceGroup, err },
              'Error processing IPC message',
            );
            const errorDir = path.join(ipcBaseDir, 'errors');
            await fsp.mkdir(errorDir, { recursive: true });
            try {
              await fsp.rename(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            } catch (renameErr) {
              logger.error(
                { file, sourceGroup, renameErr },
                'Failed to move IPC message to error directory; retaining source for retry',
              );
            }
          }
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          logger.error(
            { err, sourceGroup },
            'Error reading IPC messages directory',
          );
        }
      }

      // Process tasks from this group's IPC directory
      try {
        const allEntries = await fsp.readdir(tasksDir, {
          withFileTypes: true,
        });

        // 清理孤儿结果文件（容器崩溃或超时后残留，超过 10 分钟自动删除）
        for (const entry of allEntries) {
          if (entry.isFile() && isIpcTaskResultFile(entry.name)) {
            try {
              const filePath = path.join(tasksDir, entry.name);
              const stat = await fsp.stat(filePath);
              if (Date.now() - stat.mtimeMs > 10 * 60 * 1000) {
                await fsp.unlink(filePath);
                logger.debug(
                  { sourceGroup, file: entry.name },
                  'Cleaned up stale result file',
                );
              }
            } catch {
              /* ignore */
            }
          }
        }

        const taskFiles = allEntries
          .filter(
            (entry) =>
              entry.isFile() &&
              entry.name.endsWith('.json') &&
              !isIpcTaskResultFile(entry.name),
          )
          .map((entry) => entry.name);
        for (const file of taskFiles) {
          const filePath = path.join(tasksDir, file);
          let parsedData: { type?: string; requestId?: string } | undefined;
          try {
            const raw = await fsp.readFile(filePath, 'utf-8');
            const data = JSON.parse(raw);
            parsedData = data;
            // Pass source group identity to processTaskIpc for authorization.
            // tasksDir 是请求文件被读出的那个 ipcRoot/tasks，回执必须写回同一目录。
            await processTaskIpc(
              data,
              sourceGroup,
              isAdminHome,
              isHome,
              sourceGroupEntry,
              tasksDir,
              ipcAgentId,
            );
            await fsp.unlink(filePath);
          } catch (err) {
            logger.error(
              { file, sourceGroup, err },
              'Error processing IPC task',
            );
            // 兜底：带 requestId 的任务请求若在处理中抛异常（如 DB 锁/损坏），也写一条
            // 失败回执，避免容器侧 pollIpcResult 空等满 30s 超时。
            if (
              parsedData?.requestId &&
              (isAutomationIpcType(parsedData.type) ||
                isLegacyTaskIpcType(parsedData.type) ||
                isWorkIpcType(parsedData.type) ||
                isSessionInspectIpcType(parsedData.type))
            ) {
              const error = 'Internal error while processing task request.';
              writeTaskResult(
                tasksDir,
                parsedData.type ?? '',
                parsedData.requestId,
                // Team tools answer in the `{ ok, error }` shape.
                isWorkIpcType(parsedData.type) ||
                  isSessionInspectIpcType(parsedData.type)
                  ? { ok: false, error }
                  : { success: false, error },
              );
            }
            const errorDir = path.join(ipcBaseDir, 'errors');
            await fsp.mkdir(errorDir, { recursive: true });
            try {
              await fsp.rename(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            } catch (renameErr) {
              logger.error(
                { file, sourceGroup, renameErr },
                'Failed to move IPC task to error directory, deleting',
              );
              try {
                await fsp.unlink(filePath);
              } catch {
                /* ignore */
              }
            }
          }
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          logger.error(
            { err, sourceGroup },
            'Error reading IPC tasks directory',
          );
        }
      }
    } // end for (const ipcRoot of ipcRoots)
  };

  const processIpcFilesFull = async () => {
    if (shuttingDown) return;
    let groupFolders: string[];
    try {
      const entries = await fsp.readdir(ipcBaseDir, { withFileTypes: true });
      groupFolders = entries
        .filter((e) => e.isDirectory() && e.name !== 'errors')
        .map((e) => e.name);
    } catch (err) {
      logger.error({ err }, 'Error reading IPC base directory');
      return;
    }

    for (const sourceGroup of groupFolders) {
      // Route through the concurrency guard to prevent racing with event-driven triggers
      ipcWatcherManager!.triggerProcess(sourceGroup);
    }
  };

  // Keep the recovery poll below the bounded Runner context-IPC deadline.
  // Pass the value explicitly so runtime behavior and startup telemetry cannot
  // silently diverge from the manager default.
  const fallbackMs = DEFAULT_IPC_WATCHER_FALLBACK_MS;

  // Initialize the event-driven IPC watcher manager
  ipcWatcherManager = new IpcWatcherManager({
    ipcBaseDir,
    fallbackMs,
    isShuttingDown: () => shuttingDown,
    onError: (err, context) => {
      if (context.phase === 'process_group') {
        logger.error(
          { err, folder: context.folder },
          'Error processing IPC for group',
        );
      } else {
        logger.error({ err }, 'Error in IPC fallback scan');
      }
    },
  });
  ipcWatcherManager.bind(processGroupIpc, processIpcFilesFull);

  // Initial full scan
  processIpcFilesFull().catch((err) => {
    logger.error({ err }, 'Error in initial IPC scan');
  });

  // Start bounded fallback polling alongside event-driven watchers.
  ipcWatcherManager.startFallback();
  // Retire namespaces left behind by deleted or archived sessions soon after
  // boot; the periodic agent cleanup repeats this every ten minutes.
  setTimeout(() => void pruneRetiredIpcNamespaces(), 60_000).unref();

  logger.info(
    { fallbackMs },
    'IPC watcher started (event-driven + bounded fallback)',
  );
}

let ipcNamespacePruneRunning = false;
async function pruneRetiredIpcNamespaces(): Promise<void> {
  const manager = ipcWatcherManager;
  if (!manager || shuttingDown || ipcNamespacePruneRunning) return;
  ipcNamespacePruneRunning = true;
  try {
    const result = await pruneIdleIpcNamespaces({
      ipcBaseDir: path.join(DATA_DIR, 'ipc'),
      isWatched: (folder, namespace) => manager.isWatched(folder, namespace),
      agentStatuses: getAgentStatusMap,
      currentStatus: (agentId) => getAgent(agentId)?.status,
    });
    if (result.removed > 0) {
      logger.info(result, 'Removed IPC namespaces of retired sessions');
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to prune retired IPC namespaces');
  } finally {
    ipcNamespacePruneRunning = false;
  }
}

/** Atomically acknowledge send_message only after the host has completed its
 * real delivery side effects. Results live outside messages/ so the host
 * watcher cannot consume its own acknowledgement before the runner sees it. */
function writeIpcMessageResult(
  resultsDir: string,
  requestId: string | undefined,
  payload: Record<string, unknown>,
): boolean {
  if (!requestId) return false; // backwards compatibility with older runners
  if (!SAFE_REQUEST_ID_RE.test(requestId)) {
    logger.warn(
      { resultsDir, requestId },
      'Rejected message result with invalid requestId',
    );
    return false;
  }
  const dirResolved = path.resolve(resultsDir);
  const resultFilePath = path.resolve(
    resultsDir,
    `send_message_result_${requestId}.json`,
  );
  if (!resultFilePath.startsWith(`${dirResolved}${path.sep}`)) return false;
  try {
    fs.mkdirSync(resultsDir, { recursive: true });
    const tmpPath = `${resultFilePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload));
    fs.renameSync(tmpPath, resultFilePath);
    return true;
  } catch (err) {
    logger.error(
      { resultsDir, requestId, err },
      'Failed to write message IPC result',
    );
    return false;
  }
}

async function cleanupStaleIpcMessageResults(
  resultsDir: string,
): Promise<void> {
  try {
    const entries = await fs.promises.readdir(resultsDir, {
      withFileTypes: true,
    });
    const cutoff = Date.now() - 10 * 60 * 1000;
    await Promise.all(
      entries
        .filter(
          (entry) =>
            entry.isFile() &&
            entry.name.startsWith('send_message_result_') &&
            entry.name.endsWith('.json'),
        )
        .map(async (entry) => {
          const resultPath = path.join(resultsDir, entry.name);
          try {
            const stat = await fs.promises.stat(resultPath);
            if (stat.mtimeMs < cutoff) {
              await fs.promises.unlink(resultPath);
            }
          } catch {
            // Concurrent runner consumption or cleanup is harmless.
          }
        }),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn({ resultsDir, err }, 'Failed to clean message IPC results');
    }
  }
}

/**
 * 把 tasks 目录下 IPC 工具（自动化、Skill、记忆等）的处理结果原子写回到
 * 「请求文件被读出的那个 tasksDir」/{type}_result_{requestId}.json，供容器侧 pollIpcResult
 * 读取。必须用请求所在的 tasksDir 而非按 folder 重算主 root——会话子 agent
 * （ipc/{folder}/agents/{id}/tasks）有自己的嵌套 IPC root，写到主 root 会让它永远读不到
 * 回执而空等超时。
 * 带 requestId 合法性 + 路径穿越校验；写失败仅记日志不抛。requestId 缺失时直接跳过
 * （兼容旧的 fire-and-forget 客户端，旧镜像不带 requestId 时退回原静默语义）。
 */
function writeTaskResult(
  tasksDir: string,
  type: string,
  requestId: string | undefined,
  payload: Record<string, unknown>,
): void {
  if (!requestId) return;
  if (!SAFE_REQUEST_ID_RE.test(requestId)) {
    logger.warn(
      { tasksDir, type, requestId },
      'Rejected task result with invalid requestId',
    );
    return;
  }
  const dirResolved = path.resolve(tasksDir);
  const resultFilePath = path.resolve(
    tasksDir,
    `${type}_result_${requestId}.json`,
  );
  if (!resultFilePath.startsWith(`${dirResolved}${path.sep}`)) {
    logger.warn(
      { tasksDir, type, requestId, resultFilePath },
      'Rejected task result with unsafe path',
    );
    return;
  }
  try {
    fs.mkdirSync(path.dirname(resultFilePath), { recursive: true });
    writeExclusiveIpcResult(tasksDir, resultFilePath, JSON.stringify(payload));
  } catch (err) {
    logger.error(
      { tasksDir, type, requestId, err },
      'Failed to write task IPC result',
    );
  }
}

/** The inputs an output's IPC receipts cover (its warm-runner batches). */
function ipcReceiptMessageIds(
  output: Pick<ContainerOutput, 'ipcReceipts'>,
): string[] {
  return (output.ipcReceipts ?? []).flatMap((receipt) =>
    (receipt.coveredCursors ?? [receipt.cursor]).map((cursor) => cursor.id),
  );
}

/**
 * A delegated worker's turn finished and committed. When nothing else waits
 * for its lane (queued, or stored past the committed cursor, such as a batch
 * already piped to the runner), the worker is done with this item: one still
 * open and not waiting on a question failed to hand back a result. The
 * inputs this turn answered through IPC (a follow-up piped to a warm runner)
 * are acknowledged only after this runs, so they count as answered here.
 */
function settleDelegatedWorkerTurn(
  laneJid: string,
  agentId: string,
  output: Pick<ContainerOutput, 'ipcReceipts' | 'proactiveFinalCandidate'>,
): void {
  const answered = new Set(ipcReceiptMessageIds(output));
  if (
    listQueuedFollowUps(laneJid).length > 0 ||
    getMessagesSince(
      laneJid,
      lastCommittedCursor[laneJid] || EMPTY_CURSOR,
    ).some((message) => !answered.has(message.id))
  ) {
    return;
  }
  failDelegatedWorkerRun(agentId, null, {
    finalText: output.proactiveFinalCandidate ?? null,
  });
}

/**
 * Why the turn a runner holds is not the workspace owner's own (the
 * install_skill rule), or null when it is.
 */
function ownerTurnRejection(
  sourceGroup: string,
  turnScope: string,
  ownerUserId: string,
): string | null {
  return skillMutationTurnRejection({
    registry: activeAgentBuilderTurns,
    sourceFolder: sourceGroup,
    turnScope,
    ownerUserId,
    loadPersistedInput: getAgentBuilderInputMessage,
    getGroup: (jid) => registeredGroups[jid] ?? getRegisteredGroup(jid),
    getGroupsByOwner,
    getUserHomeGroup,
  });
}

/**
 * Refuse a Skill install/uninstall from a turn the workspace owner did not
 * start, writing the reason as the tool result. Returns true when refused.
 */
function refuseSkillMutationFromNonOwnerTurn(request: {
  type: 'install_skill' | 'uninstall_skill';
  sourceGroup: string;
  ipcAgentId: string;
  ownerUserId: string;
  tasksDir: string;
  resultFilePath: string;
}): boolean {
  const rejection = ownerTurnRejection(
    request.sourceGroup,
    agentBuilderTurnScope(request.sourceGroup, request.ipcAgentId),
    request.ownerUserId,
  );
  if (!rejection) return false;
  logger.warn(
    {
      type: request.type,
      sourceGroup: request.sourceGroup,
      ipcAgentId: request.ipcAgentId,
    },
    'Rejected a Skill change from a turn the workspace owner did not start',
  );
  fs.mkdirSync(path.dirname(request.resultFilePath), { recursive: true });
  writeExclusiveIpcResult(
    request.tasksDir,
    request.resultFilePath,
    JSON.stringify({ success: false, error: rejection }),
  );
  return true;
}

/**
 * Apply a Skill change that a runner's own tool call asked for. That runner
 * finishes and delivers its turn on the old capability set instead of being
 * stopped mid-turn; it closes afterwards, its SDK session is reset with the
 * history hand-off, and input left queued behind it starts on a fresh runner.
 */
function runSelfCapabilityMutation<T>(
  sourceGroup: string,
  ipcAgentId: string,
  mutate: () => Promise<T>,
): Promise<T> {
  const workspaceJid = findWebJidForFolder(sourceGroup);
  if (!workspaceJid) return mutate();
  return queue.deferStopsToQueryEnd(
    `${workspaceJid}#agent:${ipcAgentId}`,
    (runnerJid) => {
      invalidateSessionAfterRunnerExit(sourceGroup, ipcAgentId);
      // After the exited runner's own teardown has finished.
      queueMicrotask(() => {
        releaseQueuedFollowUpsToColdReader(runnerJid);
      });
    },
    mutate,
  );
}

/**
 * An automation input still waits or executes: queued (or being promoted),
 * or stored and not yet behind the lane's committed cursor. One row read.
 */
function isAutomationLaneInputPending(
  laneJid: string,
  messageId: string,
): boolean {
  const message = getAgentBuilderInputMessage(laneJid, messageId);
  const status = message?.delivery_status;
  if (!message || status === 'cancelled' || status === 'subsumed') {
    return false;
  }
  if (status === 'queued' || status === 'promoting') return true;
  const cursor = getMessageCursor(laneJid, messageId);
  return (
    !!cursor &&
    isCursorAfter(cursor, lastCommittedCursor[laneJid] ?? EMPTY_CURSOR)
  );
}

/**
 * Withdraw an automation input or stop the turn running it. Never a turn
 * that is not the run's own.
 * - Queued or being promoted: withdrawn; the injection checks the queue row
 *   right before writing IPC, so the runner never receives it.
 * - In the batch being prepared or executed (the run's own turn): steered
 *   away (a query still booting stops as soon as it registers). A cold batch
 *   also checks the run's liveness right before its runner starts.
 * - Piped behind another turn: nothing now; when its batch becomes active,
 *   {@link promoteNextDeliveredBatch} steers it away.
 * - Not read yet: the next read drops it, its run being no longer live.
 */
async function cancelAutomationLaneInput(
  laneJid: string,
  messageId: string,
): Promise<void> {
  if (getQueuedFollowUp(laneJid, messageId)) {
    withdrawQueuedInput(laneJid, messageId);
    return;
  }
  const agentId = agentIdOfJid(laneJid);
  const folder = agentId ? getAgent(agentId)?.group_folder : undefined;
  const executing =
    !!agentId &&
    !!folder &&
    activeAgentBuilderTurns
      .activeBatch(agentBuilderTurnScope(folder, agentId))
      .some((turn) => turn.messageId === messageId);
  if (
    executing ||
    queue.activeQueryExclusivelyCoversMessage(laneJid, messageId)
  ) {
    queue.interruptQuery(laneJid);
  }
}

/**
 * The runner settled `completed`; its next delivered batch is now the one it
 * runs. A piped automation input whose run ended while it waited is that
 * turn's own: steer it away now, never the turn before it.
 *
 * Only the query that input was piped into is interrupted: the lane may
 * already run, or reserve its query for, the next message.
 */
function promoteNextDeliveredBatch(
  scope: string,
  laneJid: string,
  completed: Array<{ chatJid: string; messageId: string }>,
): void {
  const ended = activeAgentBuilderTurns
    .clearCompleted(scope, completed)
    .find(
      (turn) =>
        !!turn.automationRunId && !isAutomationRunLive(turn.automationRunId),
    );
  if (!ended) return;
  const queryId = queue.getPublishedIpcQueryId(laneJid, ended.runtimeTurnId);
  if (queryId) queue.interruptQuery(laneJid, queryId);
}

const STALE_AUTOMATION_TURN_ERROR = '这个请求来自已经结束的一轮，请重新发起';

/**
 * Who is calling an automation tool, from the turn executing in the calling
 * runtime (never from the request): the run of an automation input, the
 * workspace owner's own turn (the install_skill rule, bound to this session
 * and the input's source route, e.g. a Feishu topic), or anyone else.
 */
function resolveIpcAutomationActor(
  sourceGroup: string,
  sourceGroupEntry: RegisteredGroup | undefined,
  ipcAgentId: string,
  inputTurnId: string | null | undefined,
): AutomationActor {
  const workspaceJid = findWebJidForFolder(sourceGroup) ?? '';
  const agent = getAgent(ipcAgentId);
  if (agent?.kind !== 'conversation' || !agent.chat_jid) {
    return { kind: 'other_turn', workspaceJid, sessionJid: workspaceJid };
  }
  const sessionJid = `${agent.chat_jid}#agent:${agent.id}`;
  const turnScope = agentBuilderTurnScope(sourceGroup, ipcAgentId);
  // Judged against the turns the runner holds up to the one it names: the
  // active batch, or a batch already piped to it (a cold start merges those,
  // a running query syncs to them). A request that outlived its turn
  // (timeout, steer) names no delivered batch and must not borrow the next.
  const deliveredTurns = activeAgentBuilderTurns.deliveredTurnsThrough(
    turnScope,
    inputTurnId,
  );
  if (deliveredTurns.length === 0) {
    throw new AutomationError(409, STALE_AUTOMATION_TURN_ERROR);
  }
  const ownerUserId = sourceGroupEntry?.created_by;
  return deriveAutomationActor({
    workspaceJid: agent.chat_jid,
    sessionJid,
    owner: ownerUserId ? getUserById(ownerUserId) : undefined,
    turns: deliveredTurns,
    loadInput: getAgentBuilderInputMessage,
    isOwnerTurn: () =>
      !!ownerUserId && !ownerTurnRejection(sourceGroup, turnScope, ownerUserId),
  });
}

/**
 * Delegation tools (multi-task mode): the calling turn when the workspace
 * owner started it, else null. The owner rule is install_skill's (every turn
 * the runner holds is the owner's own human input). `inputTurnId` names which
 * delivered batch the turn is, and that batch's last input is the one a
 * delegation answers; without it there is no such input (`input: null`),
 * never the batch running now. A request that outlived its turn names no
 * delivered batch and is refused, as for the automation tools.
 */
function ownerTurnOf(
  sourceGroup: string,
  sourceGroupEntry: RegisteredGroup | undefined,
  ipcAgentId: string,
  inputTurnId: string | null,
): { input: { chatJid: string; messageId: string } | null } | null {
  const ownerUserId = sourceGroupEntry?.created_by;
  if (!ownerUserId) return null;
  const turnScope = agentBuilderTurnScope(sourceGroup, ipcAgentId);
  if (ownerTurnRejection(sourceGroup, turnScope, ownerUserId)) return null;
  if (!inputTurnId) return { input: null };
  const answered = activeAgentBuilderTurns
    .deliveredTurnsThrough(turnScope, inputTurnId)
    .at(-1);
  return answered
    ? { input: { chatJid: answered.chatJid, messageId: answered.messageId } }
    : null;
}

/**
 * work_delegate only: who the calling turn speaks for when Worker reports are
 * among the inputs the runner holds, which ownerTurnOf refuses (see
 * AgentBuilderTurnRegistry.delegationTurn).
 */
function reportedDelegationTurnOf(
  sourceGroup: string,
  sourceGroupEntry: RegisteredGroup | undefined,
  ipcAgentId: string,
  inputTurnId: string | null,
): DelegationTurn | null {
  const ownerUserId = sourceGroupEntry?.created_by;
  if (!ownerUserId) return null;
  const ownerIdentity = buildWorkspaceOwnerIdentityLookup(
    ownerUserId,
    sourceGroup,
  );
  return activeAgentBuilderTurns.delegationTurn(
    agentBuilderTurnScope(sourceGroup, ipcAgentId),
    inputTurnId,
    getAgentBuilderInputMessage,
    (input) => isWorkspaceOwnerInput(input, ownerIdentity),
    (input) => {
      const header = readTeamInput(input.attachments);
      const itemId = header?.tag === 'work_report' && header.facts?.workItemId;
      return itemId
        ? {
            itemId,
            ready: header.attrs.some(
              ([name, value]) => name === 'state' && value === 'ready',
            ),
          }
        : null;
    },
  );
}

async function processTaskIpc(
  data: {
    type: string;
    expectedRevision?: number;
    idempotencyKey?: string;
    groupFolder?: string;
    chatJid?: string;
    targetJid?: string;
    // For register_group
    jid?: string;
    name?: string;
    folder?: string;
    containerConfig?: RegisteredGroup['containerConfig'];
    executionMode?: string;
    // For install_skill / uninstall_skill
    package?: string;
    requestId?: string;
    skillId?: string;
    // For send_file
    filePath?: string;
    fileName?: string;
    // For discord_get_history
    limit?: number;
    before?: string;
    // Host-side Feishu capability broker
    inputTurnId?: string;
    queryRunId?: string;
    activationSequence?: number;
    operation?: string;
    params?: Record<string, unknown>;
    // Workspace Memory v2. Workspace/actor/sourceType are never accepted from
    // IPC; processTaskIpc derives them from the verified namespace.
    query?: string;
    kind?: string;
    maxChars?: number;
    /** Snapshot: also report items changed after this store revision. */
    changedSince?: number;
    /** Snapshot: the items the conversation holds, checked for expiry. */
    heldIds?: string[];
    itemId?: string;
    title?: string;
    content?: string;
    canonicalKey?: string | null;
    importance?: number;
    confidence?: number;
    validFrom?: string | null;
    validUntil?: string | null;
    expiresAt?: string | null;
    patch?: Record<string, unknown>;
    sessionId?: string;
    timestamp?: string;
    runnerInstanceId?: string;
    mutationSignature?: string;
    // Dedicated built-in HappyClaw Owner Profile facade.
    preferredAddress?: string;
    expectedOnboardingRevision?: number;
    leaseToken?: number;
    // For the main HappyClaw's conversational Agent Builder
    profileId?: string;
    draftId?: string;
    expectedDraftRevision?: number;
    targetAgentProfileId?: string;
    expectedAgentVersion?: number;
    definition?: unknown;
    assumptions?: string[];
    // Zero-summary fresh window switch
    notes?: string;
    next_focus?: string;
    handoff?: string;
  },
  sourceGroup: string, // Verified identity from IPC directory
  isAdminHome: boolean, // Whether source is admin home container
  isHome: boolean, // Whether source is a home container
  sourceGroupEntry: RegisteredGroup | undefined, // Source group's registered entry
  tasksDir: string, // The exact ipcRoot/tasks dir the request was read from (for result write-back)
  ipcAgentId: string,
): Promise<void> {
  /**
   * The batch executing in the calling runtime is an automation run's. A
   * fresh_window request names no turn, so a run stopped before that batch
   * may have sent it; an Owner Profile request is signed for its exact turn.
   */
  const activeTurnIsAutomationRun = (): boolean => {
    const scope = agentBuilderTurnScope(sourceGroup, ipcAgentId);
    return [
      ...(data.type === 'fresh_window'
        ? activeAgentBuilderTurns.stoppedTurns(scope)
        : []),
      ...activeAgentBuilderTurns.activeBatch(scope),
    ].some((turn) => {
      const input = getAgentBuilderInputMessage(turn.chatJid, turn.messageId);
      return !!input && isAutomationTurnInput(turn, input);
    });
  };

  const requireAgentBuilderActor = (): AgentBuilderActor => {
    const ownerId = sourceGroupEntry?.created_by;
    const user = ownerId ? getUserById(ownerId) : undefined;
    if (!user || user.status !== 'active') {
      throw new Error('No active user owns this workspace');
    }
    const sourceProfile = getAgentProfileForWorkspace(sourceGroup, user.id);
    const runtimeAgent = getAgent(ipcAgentId);
    const runtimeRejection = getAgentBuilderRuntimeRejection({
      runtimeAgentKind: runtimeAgent?.kind ?? null,
      runtimeAgentFolder: runtimeAgent?.group_folder ?? null,
      sourceFolder: sourceGroup,
      sourceProfileIsDefault: sourceProfile?.is_default === true,
    });
    if (runtimeRejection) throw new Error(runtimeRejection);

    const activeTurn = activeAgentBuilderTurns.requireOwnerHumanTurn(
      agentBuilderTurnScope(sourceGroup, ipcAgentId),
      getAgentBuilderInputMessage,
      (input) =>
        isAgentBuilderOwnerInput(
          input,
          user.id,
          (jid) => registeredGroups[jid] ?? getRegisteredGroup(jid),
        ),
    );
    return {
      user,
      sourceGroup,
      sourceChatJid: activeTurn.chatJid,
      sourceTurnId: activeTurn.messageId,
      sourceMessageContent: activeTurn.content,
    };
  };

  const requireOwnerProfileActor = () => {
    const ownerId = sourceGroupEntry?.created_by;
    const user = ownerId ? getUserById(ownerId) : undefined;
    const runtimeAgent = getAgent(ipcAgentId);
    const sourceProfile = ownerId
      ? getAgentProfileForWorkspace(sourceGroup, ownerId)
      : undefined;
    if (
      isHome !== true ||
      !sourceGroupEntry?.is_home ||
      !user ||
      user.status !== 'active' ||
      sourceProfile?.is_default !== true ||
      runtimeAgent?.kind !== 'conversation' ||
      runtimeAgent.group_folder !== sourceGroup
    ) {
      throw new OwnerProfileStoreError(
        'not_home_workspace',
        'Owner Profile is unavailable in this runtime',
      );
    }
    const resolveOwnerTurn =
      data.operation === 'get'
        ? activeAgentBuilderTurns.requireExactOwnerHumanTurn.bind(
            activeAgentBuilderTurns,
          )
        : activeAgentBuilderTurns.requireExactActiveOwnerHumanTurn.bind(
            activeAgentBuilderTurns,
          );
    // The owner's IM identity is anchored across the owner's Home
    // registrations, not the single source row: chats registered before
    // owner capture (legacy topic groups with a NULL owner_im_id) still
    // authorize the owner.
    const ownerIdentity = buildWorkspaceOwnerIdentityLookup(
      user.id,
      sourceGroup,
    );
    let activeTurn: ReturnType<typeof resolveOwnerTurn>;
    try {
      activeTurn = resolveOwnerTurn(
        agentBuilderTurnScope(sourceGroup, ipcAgentId),
        data.inputTurnId,
        getAgentBuilderInputMessage,
        (persistedInput) =>
          isWorkspaceOwnerInput(persistedInput, ownerIdentity),
      );
    } catch (error) {
      // Turn-authorization misses are expected policy outcomes (queued
      // non-owner turns, stale turn ids), not host faults.
      throw new OwnerProfileStoreError(
        'not_owner_turn',
        error instanceof Error
          ? error.message
          : 'Owner Profile requires an owner conversation turn',
      );
    }
    const workspaceJid = getJidsByFolder(sourceGroup).find((jid) =>
      jid.startsWith('web:'),
    );
    if (!workspaceJid) {
      throw new OwnerProfileStoreError(
        'not_home_workspace',
        'Owner Home Workspace is unavailable',
      );
    }
    const scope = { groupFolder: sourceGroup, agentId: ipcAgentId };
    const isMutation = data.operation !== 'get';
    if (
      !verifyWorkspaceMemoryCapability(
        scope,
        data as Record<string, unknown>,
        data.mutationSignature,
        isMutation,
      )
    ) {
      throw new OwnerProfileStoreError(
        'lease_conflict',
        'Owner Profile runner capability is missing or invalid',
      );
    }
    const context: WorkspaceMemoryMutationContext = {
      actorId: user.id,
      sourceType: 'agent_runtime',
      sourceId: activeTurn.messageId,
      sessionId: getSession(sourceGroup, ipcAgentId) ?? null,
      observedAt: new Date().toISOString(),
    };
    return { user, workspaceJid, activeTurn, context };
  };

  // A team session reaches people and the workspace only through its work
  // tools: every other tool it must not use is refused here, in one place.
  const teamRefusal = resolveTeamRole(ipcAgentId)
    ? teamIpcRefusal(data.type, data.operation)
    : null;
  if (teamRefusal) {
    logger.warn(
      { sourceGroup, agentId: ipcAgentId, type: data.type },
      'Rejected a tool a team-mode session may not use',
    );
    writeTaskResult(tasksDir, data.type, data.requestId, {
      requestId: data.requestId,
      success: false,
      error: teamRefusal,
    });
    return;
  }
  if (isWorkIpcType(data.type)) {
    // The caller is the IPC namespace the request was read from, never the
    // body; the service refuses a router tool from a non-router lane and a
    // worker tool from a non-worker lane. Not awaited: an accept that
    // creates a worktree must not hold up the other requests of this sweep.
    const type = data.type;
    void handleWorkIpc(
      {
        folder: sourceGroup,
        agentId: ipcAgentId,
        ownerTurn: (inputTurnId) =>
          ownerTurnOf(sourceGroup, sourceGroupEntry, ipcAgentId, inputTurnId),
        reportedTurn: (inputTurnId) =>
          reportedDelegationTurnOf(
            sourceGroup,
            sourceGroupEntry,
            ipcAgentId,
            inputTurnId,
          ),
      },
      data as unknown as { type: string } & Record<string, unknown>,
    ).then((result) =>
      writeTaskResult(tasksDir, type, data.requestId, { ...result }),
    );
    return;
  }
  if (isSessionInspectIpcType(data.type)) {
    // Read-only. The caller is the IPC namespace the request was read from,
    // never the body; whether the turn is the owner's own is judged by the
    // input it names, as for work_delegate.
    writeTaskResult(tasksDir, data.type, data.requestId, {
      ...handleSessionInspectIpc(
        sessionInspectDeps,
        {
          folder: sourceGroup,
          agentId: ipcAgentId,
          ownerTurn: (inputTurnId) =>
            !!ownerTurnOf(
              sourceGroup,
              sourceGroupEntry,
              ipcAgentId,
              inputTurnId,
            ),
        },
        data as unknown as { type: string } & Record<string, unknown>,
      ),
    });
    return;
  }
  if (isLegacyTaskIpcType(data.type)) {
    writeTaskResult(tasksDir, data.type, data.requestId, {
      success: false,
      error: LEGACY_TASK_IPC_ERROR,
    });
    return;
  }
  if (isAutomationIpcType(data.type)) {
    const request = data as unknown as AutomationIpcRequest;
    const result = await handleAutomationIpc(request, () =>
      resolveIpcAutomationActor(
        sourceGroup,
        sourceGroupEntry,
        ipcAgentId,
        request.inputTurnId,
      ),
    );
    writeTaskResult(tasksDir, data.type, data.requestId, { ...result });
    return;
  }
  if (
    (data.type === 'fresh_window' || data.type === 'happyclaw_owner_profile') &&
    activeTurnIsAutomationRun()
  ) {
    writeTaskResult(tasksDir, data.type, data.requestId, {
      success: false,
      error:
        data.type === 'fresh_window'
          ? '自动化运行中不能切换新窗口。'
          : '自动化运行中不能使用主人资料。',
    });
    return;
  }

  switch (data.type) {
    case 'happyclaw_owner_profile': {
      const finish = (payload: Record<string, unknown>): void =>
        writeTaskResult(
          tasksDir,
          'happyclaw_owner_profile',
          data.requestId,
          payload,
        );
      try {
        if (!data.requestId || !SAFE_REQUEST_ID_RE.test(data.requestId)) {
          throw new Error('Invalid Owner Profile request ID');
        }
        const principal = requireOwnerProfileActor();
        if (
          (data.operation === 'get' || data.operation === 'skip') &&
          data.idempotencyKey !== undefined
        ) {
          throw new OwnerProfileStoreError(
            'idempotency_conflict',
            'Owner Profile get and skip do not accept idempotency keys',
          );
        }
        let result: Record<string, unknown>;
        switch (data.operation) {
          case 'get': {
            if (!data.runnerInstanceId) {
              throw new OwnerProfileStoreError(
                'lease_conflict',
                'Owner Profile runner identity is required',
              );
            }
            const claim = claimHappyClawOwnerIntroduction({
              workspaceJid: principal.workspaceJid,
              leaseOwner: data.runnerInstanceId,
            });
            const projection = claim.projection;
            const onboardingStatus = projection.preferredAddress
              ? 'known'
              : projection.onboarding.state === 'skipped'
                ? 'skipped'
                : projection.onboarding.state === 'completed'
                  ? 'cleared'
                  : claim.claimed
                    ? 'awaiting'
                    : 'unavailable';
            result = {
              projection,
              onboardingStatus,
              firstWake: claim.firstWake,
              leaseAcquired: claim.leaseAcquired,
            };
            break;
          }
          case 'ack_first_wake': {
            if (!data.runnerInstanceId) {
              throw new OwnerProfileStoreError(
                'lease_conflict',
                'Owner Profile runner identity is required',
              );
            }
            if (!Number.isInteger(data.leaseToken) || data.leaseToken! < 1) {
              throw new OwnerProfileStoreError(
                'lease_conflict',
                'Owner Profile lease token is required',
              );
            }
            result = acknowledgeHappyClawOwnerIntroduction({
              workspaceJid: principal.workspaceJid,
              leaseOwner: data.runnerInstanceId,
              leaseToken: data.leaseToken!,
            });
            break;
          }
          case 'set':
            result = setHappyClawOwnerPreferredAddress({
              workspaceJid: principal.workspaceJid,
              preferredAddress: data.preferredAddress ?? '',
              expectedRevision: data.expectedRevision,
              idempotencyKey: data.idempotencyKey,
              context: principal.context,
            });
            break;
          case 'clear':
            if (!Number.isInteger(data.expectedRevision)) {
              throw new OwnerProfileStoreError(
                'revision_conflict',
                'expectedRevision is required to clear the Owner Profile',
              );
            }
            result = clearHappyClawOwnerPreferredAddress({
              workspaceJid: principal.workspaceJid,
              expectedRevision: data.expectedRevision!,
              idempotencyKey: data.idempotencyKey,
              context: principal.context,
            });
            break;
          case 'skip':
            result = skipHappyClawOwnerIntroduction({
              workspaceJid: principal.workspaceJid,
              expectedOnboardingRevision: data.expectedOnboardingRevision,
              context: principal.context,
            });
            break;
          default:
            throw new Error('Unknown Owner Profile operation');
        }
        finish({ success: true, ...result });
      } catch (error) {
        const code =
          error instanceof OwnerProfileStoreError
            ? error.code
            : 'internal_error';
        finish({
          success: false,
          code,
          error:
            error instanceof OwnerProfileStoreError
              ? error.message
              : 'Internal error while processing Owner Profile request.',
          ...(error instanceof OwnerProfileStoreError && error.details
            ? { details: error.details }
            : {}),
        });
        logger.warn(
          {
            sourceGroup,
            operation: data.operation,
            code,
            error: error instanceof Error ? error.message : String(error),
          },
          'HappyClaw Owner Profile IPC request failed',
        );
      }
      break;
    }

    case 'workspace_memory': {
      const finish = (payload: Record<string, unknown>): void =>
        writeTaskResult(tasksDir, 'workspace_memory', data.requestId, payload);
      try {
        if (!data.requestId || !SAFE_REQUEST_ID_RE.test(data.requestId)) {
          throw new Error('Invalid Workspace Memory request ID');
        }
        const ownerId = sourceGroupEntry?.created_by;
        const actor = ownerId ? getUserById(ownerId) : undefined;
        if (!actor || actor.status !== 'active') {
          throw new WorkspaceMemoryServiceError(
            'not_found',
            'Workspace memory not found',
          );
        }
        // Folder IPC is shared by Web and bound IM sessions. Resolve the
        // canonical registered Web workspace; never trust a model-supplied JID.
        const siblingJids = getJidsByFolder(sourceGroup);
        const workspaceJid =
          siblingJids.find((jid) => jid.startsWith('web:')) ?? siblingJids[0];
        if (!workspaceJid) {
          throw new WorkspaceMemoryServiceError(
            'not_found',
            'Workspace memory not found',
          );
        }
        const base = {
          actor: { id: actor.id, role: actor.role },
          workspaceJid,
        };
        const hostTurnKind = activeAgentBuilderTurns.classifyActiveTurn(
          agentBuilderTurnScope(sourceGroup, ipcAgentId),
          data.inputTurnId,
          getAgentBuilderInputMessage,
        );
        const runtimeAgentKind = getAgent(ipcAgentId)?.kind ?? null;
        // Automation turns keep the historical source type (no CHECK rebuild).
        const sourceType =
          hostTurnKind === 'automation'
            ? ('scheduled_task' as const)
            : ('agent_runtime' as const);
        const mutation = {
          sourceType,
          provenance: {
            // Correlation fields are non-authoritative provenance only. Actor,
            // workspace, and source type are host-derived above.
            sourceId: data.inputTurnId ?? null,
            sessionId: data.sessionId ?? null,
            observedAt: new Date().toISOString(),
          },
        };
        const mutationOperation = isWorkspaceMemoryMutation(data.operation);
        // Only the owner's own interactive turns write directly; a group
        // member's turn or an automation run only proposes.
        const proposal = !(
          mutationOperation &&
          hostTurnKind === 'interactive' &&
          isWorkspaceMemoryOwnerTurn({
            ...buildWorkspaceOwnerIdentityLookup(actor.id, sourceGroup),
            requireActiveOwnerTurn: (isOwnerInput) =>
              activeAgentBuilderTurns.requireExactActiveOwnerHumanTurn(
                agentBuilderTurnScope(sourceGroup, ipcAgentId),
                data.inputTurnId,
                getAgentBuilderInputMessage,
                isOwnerInput,
              ),
          })
        );
        const capabilityValid =
          mutationOperation &&
          runtimeAgentKind === 'conversation' &&
          (hostTurnKind === 'interactive' || hostTurnKind === 'automation') &&
          verifyAndConsumeWorkspaceMemoryMutation(
            { groupFolder: sourceGroup, agentId: ipcAgentId },
            data as Record<string, unknown>,
            data.mutationSignature,
          );
        const writeRejection = workspaceMemoryWriteRejection({
          operation: data.operation,
          hostTurnKind,
          runtimeAgentId: ipcAgentId,
          runtimeAgentKind,
          capabilityValid,
        });
        if (writeRejection) {
          finish({
            success: false,
            ...writeRejection,
          });
          break;
        }

        let result: Record<string, unknown>;
        switch (data.operation) {
          case 'snapshot': {
            const snapshot = getWorkspaceMemorySnapshot({
              ...base,
              query: data.query,
              kind: data.kind as
                | 'fact'
                | 'decision'
                | 'lesson'
                | 'open_loop'
                | undefined,
              limit: data.limit,
              maxChars: data.maxChars,
              changedSince: data.changedSince,
              heldIds: data.heldIds,
            });
            result = { snapshot };
            logger.info(
              {
                sourceGroup,
                workspaceJid,
                ...summarizeMemorySnapshotForLog(snapshot),
              },
              'Workspace Memory snapshot retrieved for runtime turn',
            );
            break;
          }
          case 'search':
            result = searchWorkspaceMemory({
              ...base,
              query: data.query ?? '',
              kind: data.kind as
                | 'fact'
                | 'decision'
                | 'lesson'
                | 'open_loop'
                | undefined,
              limit: data.limit,
              ranking: 'relevance',
            });
            break;
          case 'get':
            result = getWorkspaceMemory({
              ...base,
              itemId: data.itemId ?? '',
            });
            break;
          case 'create':
            result = createWorkspaceMemory({
              ...base,
              ...mutation,
              kind: data.kind as 'fact' | 'decision' | 'lesson' | 'open_loop',
              title: data.title,
              content: data.content ?? '',
              canonicalKey: data.canonicalKey,
              importance: data.importance,
              confidence: data.confidence,
              validFrom: data.validFrom,
              validUntil: data.validUntil,
              expiresAt: data.expiresAt,
              idempotencyKey: data.idempotencyKey,
              proposal,
            });
            break;
          case 'update': {
            result = updateWorkspaceMemory(
              buildWorkspaceMemoryUpdateInput(data, {
                ...base,
                ...mutation,
                proposal,
              }) as unknown as Parameters<typeof updateWorkspaceMemory>[0],
            );
            break;
          }
          case 'delete':
            result = forgetWorkspaceMemory({
              ...base,
              ...mutation,
              itemId: data.itemId ?? '',
              expectedRevision: data.expectedRevision ?? 0,
              idempotencyKey: data.idempotencyKey,
              proposal,
            });
            break;
          default:
            throw new WorkspaceMemoryServiceError(
              'invalid_request',
              'Unknown Workspace Memory operation',
            );
        }
        finish({ success: true, ...result });
      } catch (error) {
        const code =
          error instanceof WorkspaceMemoryServiceError
            ? error.code
            : 'internal_error';
        finish({
          success: false,
          code,
          error:
            error instanceof WorkspaceMemoryServiceError
              ? error.message
              : 'Internal error while processing Workspace Memory request.',
          ...(error instanceof WorkspaceMemoryServiceError && error.details
            ? { details: error.details }
            : {}),
        });
        logger.warn(
          {
            sourceGroup,
            operation: data.operation,
            code,
            error: error instanceof Error ? error.message : String(error),
          },
          'Workspace Memory IPC request failed',
        );
      }
      break;
    }

    case 'agent_profile_list': {
      try {
        const actor = requireAgentBuilderActor();
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: true,
          ...listAgentProfilesForBuilder(actor.user.id),
        });
      } catch (error) {
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }

    case 'agent_profile_get': {
      try {
        const actor = requireAgentBuilderActor();
        if (!data.profileId) throw new Error('profileId is required');
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: true,
          ...getAgentProfileForBuilder(actor.user.id, data.profileId),
        });
      } catch (error) {
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }

    case 'agent_profile_draft_get': {
      try {
        const actor = requireAgentBuilderActor();
        if (!data.draftId) throw new Error('draftId is required');
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: true,
          draft: getAgentBuilderDraftForBuilder(actor.user.id, data.draftId),
        });
      } catch (error) {
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }

    case 'agent_capability_catalog': {
      try {
        const actor = requireAgentBuilderActor();
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: true,
          catalog: getAgentCapabilityCatalogForBuilder(actor),
        });
      } catch (error) {
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }

    case 'agent_profile_prepare': {
      try {
        const actor = requireAgentBuilderActor();
        const result = prepareAgentBuilderDraft(actor, {
          draftId: data.draftId,
          expectedDraftRevision: data.expectedDraftRevision,
          targetAgentProfileId: data.targetAgentProfileId,
          expectedAgentVersion: data.expectedAgentVersion,
          definition: data.definition,
          assumptions: data.assumptions,
        });
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: true,
          ...result,
        });
      } catch (error) {
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }

    case 'agent_profile_publish': {
      try {
        const actor = requireAgentBuilderActor();
        if (!data.draftId || data.expectedDraftRevision === undefined) {
          throw new Error('draftId and expectedDraftRevision are required');
        }
        const result = await publishAgentBuilderDraft(
          actor,
          data.draftId,
          data.expectedDraftRevision,
        );
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: true,
          ...result,
        });
      } catch (error) {
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }

    case 'agent_profile_discard': {
      try {
        const actor = requireAgentBuilderActor();
        if (!data.draftId || data.expectedDraftRevision === undefined) {
          throw new Error('draftId and expectedDraftRevision are required');
        }
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: true,
          draft: discardPreparedAgentDraft(
            actor.user.id,
            data.draftId,
            data.expectedDraftRevision,
          ),
        });
      } catch (error) {
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }

    case 'discord_get_history':
    case 'discord_get_channel_info':
    case 'discord_get_server_info':
      await handleDiscordIpcRequest(
        data,
        sourceGroup,
        sourceGroupEntry,
        isAdminHome,
        tasksDir,
      );
      break;

    case 'activate_channel_turn': {
      try {
        activateRequestedChannelTurn(data, sourceGroup, ipcAgentId);
        writeTaskResult(tasksDir, data.type, data.requestId, { success: true });
      } catch (error) {
        writeTaskResult(tasksDir, data.type, data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      break;
    }

    case 'feishu_capability': {
      const startedAt = Date.now();
      try {
        if (!data.requestId || !SAFE_REQUEST_ID_RE.test(data.requestId)) {
          throw new Error('Invalid Feishu capability requestId');
        }
        if (!data.inputTurnId) {
          throw new Error('Feishu capability inputTurnId is required');
        }
        const allowedOperations = new Set<FeishuCapabilityOperation>([
          'get_chat',
          'list_members',
          'get_user',
          'get_history',
          'send_card',
          'add_reaction',
          'remove_reaction',
          'edit_message',
          'recall_message',
          'api_request',
        ]);
        if (
          !data.operation ||
          !allowedOperations.has(data.operation as FeishuCapabilityOperation)
        ) {
          throw new Error('Unknown Feishu capability operation');
        }
        const scope = channelTurnScope(sourceGroup, ipcAgentId);
        const activeTurn = activeChannelTurns.require(scope, data.inputTurnId);
        const request: FeishuCapabilityRequest = {
          operation: data.operation as FeishuCapabilityOperation,
          params: data.params,
        };
        // Runaway-loop fuse, sharing send_message's budget. `send_card` is the
        // only capability that emits new user-visible content, and it is the
        // only one recorded against the turn — so it is the only one gated.
        // Reactions, edits and recalls act on existing messages.
        if (
          request.operation === 'send_card' &&
          !canDeliverTurnUtterance(sourceGroup, ipcAgentId, data.inputTurnId)
        ) {
          logger.warn(
            {
              sourceGroup,
              agentId: ipcAgentId,
              inputTurnId: data.inputTurnId,
            },
            'Suppressed IPC feishu send_card: per-turn reply limit reached',
          );
          throw new Error(REPLY_LIMIT_REACHED_ERROR);
        }
        let result;
        if (isFeishuCapabilityMutation(request)) {
          const outboxScope = activeChannelOutboxScopes.resolveInput(
            scope,
            data.inputTurnId,
            activeTurn.sourceJid,
          );
          if (!outboxScope) {
            throw new Error(
              'Exact durable scope for this Feishu mutation is unavailable; operation suppressed.',
            );
          }
          const chatProjection = feishuCardProjectionTarget(
            request,
            outboxScope,
            sourceGroup,
            ipcAgentId,
            data.inputTurnId,
          );
          const mutation = await deliverFeishuCapabilityMutation({
            ...outboxScope,
            chatProjection,
            requestId: data.requestId,
            request,
            owner: `happyclaw-feishu-capability:${process.pid}:${outboxScope.turnRunId}`,
            execute: () =>
              imManager.executeFeishuCapability(
                activeTurn.sourceJid,
                activeTurn.context,
                request,
              ),
          });
          if (mutation.delivery.status !== 'delivered') {
            // Feishu validation errors can echo private callback values.
            throw new Error(
              mutation.delivery.status === 'uncertain'
                ? 'Feishu mutation delivery is uncertain; do not retry automatically. An operator must confirm the provider result.'
                : (!chatProjection && mutation.delivery.error) ||
                    `Feishu mutation did not complete (${mutation.delivery.status}).`,
            );
          }
          const messageId = mutation.delivery.receipt?.providerMessageId;
          if (chatProjection && messageId) {
            flushFeishuCardProjections(broadcastNewMessage, {
              accountId: outboxScope.accountId,
              messageId,
            });
          }
          result =
            mutation.result ??
            ({
              operation: request.operation,
              data: {
                deliveryStatus: 'already_delivered',
                providerReceipt:
                  mutation.delivery.receipt?.providerMessageId ?? null,
              },
            } satisfies Awaited<
              ReturnType<typeof imManager.executeFeishuCapability>
            >);
        } else {
          result = await imManager.executeFeishuCapability(
            activeTurn.sourceJid,
            activeTurn.context,
            request,
          );
        }
        // `send_card` is the only capability that emits new user-visible
        // content, so it is the only one that counts as speech for turn
        // settlement. Reactions, edits and recalls act on existing messages.
        if (request.operation === 'send_card') {
          recordTurnUtterance(sourceGroup, ipcAgentId, data.inputTurnId);
        }
        writeTaskResult(tasksDir, 'feishu_capability', data.requestId, {
          success: true,
          ...result,
        });
        logger.info(
          {
            sourceGroup,
            agentId: ipcAgentId,
            operation: request.operation,
            channelAccountId: activeTurn.context.channelAccountId,
            chatId: activeTurn.context.chat.id,
            inputTurnId: data.inputTurnId,
            durationMs: Date.now() - startedAt,
          },
          'Feishu capability executed through bound Bot',
        );
      } catch (error) {
        writeTaskResult(tasksDir, 'feishu_capability', data.requestId, {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
        logger.warn(
          {
            sourceGroup,
            agentId: ipcAgentId,
            operation: data.operation,
            inputTurnId: data.inputTurnId,
            durationMs: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          },
          'Feishu capability request rejected or failed',
        );
      }
      break;
    }

    case 'refresh_groups':
      // Only admin home group can request a refresh
      if (isAdminHome) {
        logger.info(
          { sourceGroup },
          'Group metadata refresh requested via IPC',
        );
        await syncGroupMetadata(true);
        // Write updated snapshot immediately
        writeGroupsSnapshot(
          sourceGroup,
          ipcAgentId,
          true,
          getAvailableGroups(),
        );
      } else {
        logger.warn(
          { sourceGroup },
          'Unauthorized refresh_groups attempt blocked',
        );
      }
      break;

    case 'register_group':
      // Only admin home group can register new groups
      if (!isAdminHome) {
        logger.warn(
          { sourceGroup },
          'Unauthorized register_group attempt blocked',
        );
        break;
      }
      if (data.jid && data.name && data.folder) {
        // Inherit created_by from the source group so onNewChat won't re-route
        const sourceEntry = Object.values(registeredGroups).find(
          (g) => g.folder === sourceGroup,
        );
        const execMode = isAdminHostOnlyOwner(sourceEntry?.created_by)
          ? 'host'
          : data.executionMode === 'host' || data.executionMode === 'container'
            ? data.executionMode
            : undefined;
        try {
          registerGroup(data.jid, {
            name: data.name,
            folder: data.folder,
            added_at: new Date().toISOString(),
            containerConfig: data.containerConfig,
            created_by: sourceEntry?.created_by,
            executionMode: execMode,
          });
        } catch (err) {
          // registerGroup 校验 folder 名时会抛错。IPC 来源不可信（agent 进程
          // 可能被 prompt 注入），不要把异常冒泡到主消息循环。
          logger.warn(
            { jid: data.jid, folder: data.folder, err },
            'register_group rejected by validation',
          );
        }
      } else {
        logger.warn(
          { data },
          'Invalid register_group request - missing required fields',
        );
      }
      break;

    case 'install_skill':
      if (data.package && data.requestId) {
        const pkg = data.package;
        const requestId = data.requestId;
        if (!SAFE_REQUEST_ID_RE.test(requestId)) {
          logger.warn(
            { sourceGroup, requestId },
            'Rejected install_skill request with invalid requestId',
          );
          break;
        }
        const tasksDirResolved = path.resolve(tasksDir);
        const resultFileName = `install_skill_result_${requestId}.json`;
        const resultFilePath = path.resolve(tasksDir, resultFileName);
        if (!resultFilePath.startsWith(`${tasksDirResolved}${path.sep}`)) {
          logger.warn(
            { sourceGroup, requestId, resultFilePath },
            'Rejected install_skill request with unsafe result file path',
          );
          break;
        }

        // Find the user who owns this group
        const sourceGroupForSkill = Object.values(registeredGroups).find(
          (g) => g.folder === sourceGroup,
        );
        const userId = sourceGroupForSkill?.created_by;

        if (!userId) {
          logger.warn(
            { sourceGroup },
            'Cannot install skill: no user associated with group',
          );
          const errorResult = JSON.stringify({
            success: false,
            error: 'No user associated with this group',
          });
          fs.mkdirSync(path.dirname(resultFilePath), { recursive: true });
          writeExclusiveIpcResult(tasksDir, resultFilePath, errorResult);
          break;
        }

        if (
          refuseSkillMutationFromNonOwnerTurn({
            type: 'install_skill',
            sourceGroup,
            ipcAgentId,
            ownerUserId: userId,
            tasksDir,
            resultFilePath,
          })
        ) {
          break;
        }

        try {
          const result = await runSelfCapabilityMutation(
            sourceGroup,
            ipcAgentId,
            () => installSkillForUser(userId, pkg),
          );
          fs.mkdirSync(path.dirname(resultFilePath), { recursive: true });
          writeExclusiveIpcResult(
            tasksDir,
            resultFilePath,
            JSON.stringify(result),
          );
          logger.info(
            { sourceGroup, userId, pkg, success: result.success },
            'Skill installation via IPC completed',
          );
        } catch (err) {
          const errorResult = JSON.stringify({
            success: false,
            error: err instanceof Error ? err.message : String(err),
          });
          fs.mkdirSync(path.dirname(resultFilePath), { recursive: true });
          writeExclusiveIpcResult(tasksDir, resultFilePath, errorResult);
          logger.error(
            { sourceGroup, userId, pkg, err },
            'Skill installation via IPC failed',
          );
        }
      } else {
        logger.warn(
          { data },
          'Invalid install_skill request - missing required fields',
        );
      }
      break;

    case 'uninstall_skill':
      if (data.skillId && data.requestId) {
        const skillId = data.skillId;
        const requestId = data.requestId;
        if (!SAFE_REQUEST_ID_RE.test(requestId)) {
          logger.warn(
            { sourceGroup, requestId },
            'Rejected uninstall_skill request with invalid requestId',
          );
          break;
        }
        const tasksDirResolved = path.resolve(tasksDir);
        const resultFileName = `uninstall_skill_result_${requestId}.json`;
        const resultFilePath = path.resolve(tasksDir, resultFileName);
        if (!resultFilePath.startsWith(`${tasksDirResolved}${path.sep}`)) {
          logger.warn(
            { sourceGroup, requestId, resultFilePath },
            'Rejected uninstall_skill request with unsafe result file path',
          );
          break;
        }

        const sourceGroupForUninstall = Object.values(registeredGroups).find(
          (g) => g.folder === sourceGroup,
        );
        const userId = sourceGroupForUninstall?.created_by;

        if (!userId) {
          logger.warn(
            { sourceGroup },
            'Cannot uninstall skill: no user associated with group',
          );
          const errorResult = JSON.stringify({
            success: false,
            error: 'No user associated with this group',
          });
          fs.mkdirSync(path.dirname(resultFilePath), { recursive: true });
          writeExclusiveIpcResult(tasksDir, resultFilePath, errorResult);
          break;
        }

        if (
          refuseSkillMutationFromNonOwnerTurn({
            type: 'uninstall_skill',
            sourceGroup,
            ipcAgentId,
            ownerUserId: userId,
            tasksDir,
            resultFilePath,
          })
        ) {
          break;
        }

        const result = await runSelfCapabilityMutation(
          sourceGroup,
          ipcAgentId,
          () => deleteSkillForUser(userId, skillId),
        );
        fs.mkdirSync(path.dirname(resultFilePath), { recursive: true });
        writeExclusiveIpcResult(
          tasksDir,
          resultFilePath,
          JSON.stringify(result),
        );
        logger.info(
          { sourceGroup, userId, skillId, success: result.success },
          'Skill uninstall via IPC completed',
        );
      } else {
        logger.warn(
          { data },
          'Invalid uninstall_skill request - missing required fields',
        );
      }
      break;

    case 'send_file':
      const finishSendFile = (success: boolean, error?: string): void => {
        writeTaskResult(tasksDir, 'send_file', data.requestId, {
          success,
          ...(error ? { error } : {}),
        });
      };
      logger.debug(
        { data, sourceGroup, isAdminHome, isHome },
        'processTaskIpc send_file reached',
      );
      if (data.chatJid && data.filePath && data.fileName) {
        // Cross-group authorization check (same as send_message)
        const targetGroup = getIpcDeliveryTargetGroup(data.chatJid);
        if (
          !canSendCrossGroupMessage(
            isAdminHome,
            isHome,
            sourceGroup,
            sourceGroupEntry,
            targetGroup,
          )
        ) {
          logger.warn(
            { chatJid: data.chatJid, sourceGroup },
            'Unauthorized IPC send_file attempt blocked',
          );
          finishSendFile(false, 'Unauthorized file delivery target.');
          break;
        }

        try {
          // The runner sends paths relative to its cwd: the session's worktree,
          // a Host custom directory, or data/groups/{folder}.
          const sendRoot = path.resolve(
            agentWorkingRoot(sourceGroup, ipcAgentId),
          );
          const fullPath = path.join(sendRoot, data.filePath);

          // Path traversal protection: ensure resolved path stays within workspace
          let resolvedPath = path.resolve(fullPath);
          const safeRoot = sendRoot + path.sep;
          if (!resolvedPath.startsWith(safeRoot)) {
            logger.warn(
              { sourceGroup, filePath: data.filePath, resolvedPath },
              'Path traversal attempt blocked in send_file IPC',
            );
            finishSendFile(false, 'Invalid file path.');
            break;
          }

          if (!fs.existsSync(resolvedPath)) {
            // Fallback: search in downloads subdirs (DingTalk/Telegram files land here)
            const downloadsDir = path.join(sendRoot, 'downloads');
            const fileName = data.fileName || path.basename(data.filePath);
            const foundPath = fs.existsSync(downloadsDir)
              ? findFileInSubdirs(downloadsDir, fileName)
              : null;
            if (foundPath) {
              logger.info(
                { originalPath: resolvedPath, foundPath },
                'send_file: fell back to downloads subdirectory',
              );
              resolvedPath = foundPath;
            } else {
              const warnMsg = `⚠️ 文件 "${data.fileName}" 未找到（路径 "${data.filePath}" 不存在）。请引导用户确认正确的文件路径，或使用 'send_file' 时提供正确的相对路径。`;
              broadcastToWebClients(sourceGroup, warnMsg);
              // Also notify via DingTalk for conversation agents bound to IM
              const imRoute = resolveImRoute({
                inputTurnId: data.inputTurnId,
                ipcAgentId,
                sourceGroup,
              });
              if (imRoute) {
                try {
                  const ref = channelOutboxRefForInput(
                    channelTurnScope(sourceGroup, ipcAgentId),
                    imRoute,
                    data.inputTurnId,
                    `ipc-file-not-found:${data.requestId ?? data.filePath}`,
                  );
                  if (ref) {
                    await sendImWithRetry(imRoute, warnMsg, [], ref);
                  } else {
                    logger.error(
                      { sourceGroup, agentId: ipcAgentId, imRoute },
                      'Suppressed file-not-found warning without exact channel Turn scope',
                    );
                  }
                } catch {
                  // ignore
                }
              }
              logger.warn(
                { filePath: data.filePath, resolvedPath },
                'send_file: file not found',
              );
              finishSendFile(false, 'File not found.');
              break;
            }
          }

          // Symlink-escape protection: the lexical startsWith check above does
          // not stop a symlink (inside the workspace) pointing at host/other-user
          // files. Re-verify the final path (original OR downloads fallback)
          // resolves inside the workspace before delivering or exposing it.
          if (!isRealpathInside(resolvedPath, sendRoot)) {
            logger.warn(
              { sourceGroup, filePath: data.filePath, resolvedPath },
              'Symlink traversal attempt blocked in send_file IPC',
            );
            finishSendFile(false, 'Invalid file path.');
            break;
          }

          const fileStat = fs.statSync(resolvedPath);
          if (!fileStat.isFile()) {
            logger.warn(
              { sourceGroup, filePath: data.filePath, resolvedPath },
              'send_file target is not a regular file',
            );
            finishSendFile(false, 'Target path is not a regular file.');
            break;
          }

          const fileChatJid = resolveHostIpcLogicalChatJid({
            sourceChatJid: data.chatJid,
            agentId: ipcAgentId,
            agentChatJid: getAgent(ipcAgentId)?.chat_jid,
            resolveWorkspaceJid: resolveIpcOutputWorkspaceJid,
          });
          const fileTarget = resolveMediaTarget({
            sourceGroup,
            ipcAgentId,
            logicalChatJid: fileChatJid,
            inputTurnId: data.inputTurnId,
          });
          // Runaway-loop fuse, sharing send_message's budget. A delivered
          // file is user-visible speech and is recorded against the turn,
          // so it must be gated by the same bound.
          const fileRefusal = canDeliverTurnUtterance(
            sourceGroup,
            ipcAgentId,
            data.inputTurnId,
          )
            ? fileTarget.error
            : REPLY_LIMIT_REACHED_ERROR;
          if (fileRefusal) {
            logger.warn(
              {
                sourceGroup,
                agentId: ipcAgentId,
                inputTurnId: data.inputTurnId,
                reason: fileRefusal,
              },
              'Suppressed IPC send_file',
            );
            finishSendFile(false, fileRefusal);
            break;
          }

          const imFileName = data.fileName || path.basename(resolvedPath);
          const relativeFilePath = path
            .relative(sendRoot, resolvedPath)
            .split(path.sep)
            .join('/');
          const isWorktreeFile =
            Boolean(ipcAgentId) &&
            sendRoot !== path.resolve(agentWorkingRoot(sourceGroup, null));

          const persistSentFileMessage = (): void => {
            storeAgentAttachmentMessage(
              fileChatJid,
              `[文件: ${imFileName}]`,
              {
                type: 'file',
                path: relativeFilePath,
                name: imFileName,
                size: fileStat.size,
                ...(isWorktreeFile && ipcAgentId
                  ? { agentId: ipcAgentId }
                  : {}),
              },
              data.inputTurnId,
            );
          };

          const regularFileImRoute = fileTarget.imRoute;
          if (regularFileImRoute) {
            // A held route has no channel Turn, hence no Outbox.
            const regularFileOutboxRef = fileTarget.held
              ? undefined
              : channelOutboxRefForInput(
                  channelTurnScope(sourceGroup, ipcAgentId),
                  regularFileImRoute,
                  data.inputTurnId,
                  `ipc-file:${data.requestId ?? data.filePath}`,
                );
            const durableScopedFile = Boolean(regularFileOutboxRef);
            const sent = await sendTaskFileWithRetry(
              regularFileImRoute,
              resolvedPath,
              imFileName,
              regularFileOutboxRef,
            );
            if (!sent) {
              const failMsg = durableScopedFile
                ? `⚠️ 文件 "${data.fileName}" 的投递结果待确认，系统不会自动重发，以免产生重复文件。`
                : `⚠️ 文件 "${data.fileName}" 发送失败，请稍后重试。`;
              broadcastToWebClients(sourceGroup, failMsg);
              if (!durableScopedFile) {
                try {
                  await imManager.sendMessage(regularFileImRoute, failMsg);
                } catch {
                  // ignore — failure notification itself failing should not crash
                }
              }
            }
            if (sent) {
              recordTurnUtterance(sourceGroup, ipcAgentId, data.inputTurnId);
              try {
                persistSentFileMessage();
              } catch (err) {
                // Already in the IM chat: a failure here would have the
                // model send it there again.
                logger.error(
                  { err, sourceGroup, fileName: imFileName },
                  'File reached IM but its Web message was not stored',
                );
              }
            }
            finishSendFile(
              sent,
              sent
                ? undefined
                : durableScopedFile
                  ? 'File delivery outcome is uncertain; do not retry automatically.'
                  : 'File delivery failed.',
            );
          } else {
            logger.debug(
              { chatJid: data.chatJid, sourceGroup },
              'No IM route for send_file, skipped IM delivery',
            );
            persistSentFileMessage();
            recordTurnUtterance(sourceGroup, ipcAgentId, data.inputTurnId);
            finishSendFile(true);
          }
          logger.info(
            {
              sourceGroup,
              chatJid: data.chatJid,
              fileName: data.fileName,
              imRoute: regularFileImRoute,
            },
            'File sent via IPC',
          );
        } catch (err) {
          logger.error({ err, data }, 'Failed to send file via IPC');
          finishSendFile(
            false,
            err instanceof Error ? err.message : String(err),
          );
        }
      } else {
        logger.warn(
          { data },
          'Invalid send_file request - missing required fields',
        );
        finishSendFile(false, 'Invalid send_file request.');
      }
      break;

    case 'fresh_window': {
      const failFresh = (error: string): void => {
        logger.warn({ sourceGroup, error }, 'fresh_window rejected');
        writeTaskResult(tasksDir, 'fresh_window', data.requestId, {
          success: false,
          error,
        });
      };
      try {
        const handoff =
          typeof data.handoff === 'string' ? data.handoff.trim() : '';
        if (!handoff) {
          failFresh('fresh_window requires a handoff payload');
          break;
        }

        // The window switches for the session that called the tool, never
        // another one the payload names.
        const agentId = ipcAgentId;
        const baseChatJid = getAgent(agentId)?.chat_jid ?? '';
        const targetGroup = baseChatJid
          ? (registeredGroups[baseChatJid] ?? getRegisteredGroup(baseChatJid))
          : undefined;
        if (!targetGroup) {
          failFresh('Unable to resolve the session for fresh_window');
          break;
        }
        if (targetGroup.folder !== sourceGroup) {
          failFresh('fresh_window target is outside this workspace');
          break;
        }

        // Acknowledge before stopGroup so the runner can finish the MCP tool.
        // Validation already passed; do not write a second terminal result.
        writeTaskResult(tasksDir, 'fresh_window', data.requestId, {
          success: true,
          accepted: true,
        });
        try {
          await executeFreshWindowReset(
            baseChatJid,
            sourceGroup,
            {
              queue,
              broadcast: broadcastNewMessage,
              setLastAgentTimestamp: setCursors,
            },
            { agentId, handoff },
          );
        } catch (resetErr) {
          logger.error(
            { sourceGroup, baseChatJid, agentId, err: resetErr },
            'fresh_window accepted but reset failed',
          );
        }
      } catch (err) {
        failFresh(err instanceof Error ? err.message : String(err));
      }
      break;
    }

    default:
      logger.warn({ type: data.type }, 'Unknown IPC task type');
  }
}

/**
 * Handle Discord-specific IPC requests (history, channel info, server info).
 * Writes a result file `{type}_result_{requestId}.json` back to the source group's tasks dir.
 * Authorization: target chatJid must be owned by sourceGroup's user (or admin home for cross-group).
 */
async function handleDiscordIpcRequest(
  data: {
    type: string;
    chatJid?: string;
    requestId?: string;
    limit?: number;
    before?: string;
  },
  sourceGroup: string,
  sourceGroupEntry: RegisteredGroup | undefined,
  isAdminHome: boolean,
  tasksDir: string,
): Promise<void> {
  const requestId = data.requestId;
  if (!requestId || !SAFE_REQUEST_ID_RE.test(requestId)) {
    logger.warn(
      { sourceGroup, type: data.type, requestId },
      'Rejected Discord IPC request with invalid requestId',
    );
    return;
  }

  const tasksDirResolved = path.resolve(tasksDir);
  const resultFileName = `${data.type}_result_${requestId}.json`;
  const resultFilePath = path.resolve(tasksDir, resultFileName);
  if (!resultFilePath.startsWith(`${tasksDirResolved}${path.sep}`)) {
    logger.warn(
      { sourceGroup, type: data.type, resultFilePath },
      'Rejected Discord IPC request with unsafe result file path',
    );
    return;
  }
  fs.mkdirSync(path.dirname(resultFilePath), { recursive: true });

  const writeResult = (payload: object): void => {
    writeExclusiveIpcResult(tasksDir, resultFilePath, JSON.stringify(payload));
  };

  try {
    const chatJid = data.chatJid;
    if (!chatJid || !chatJid.startsWith('discord:')) {
      writeResult({
        success: false,
        error: 'chatJid must be a Discord JID (discord:*)',
      });
      return;
    }

    // Authorization: read-only Discord queries — admin home, same folder, or
    // same owner is enough. We don't require sourceGroup to be `is_home` like
    // cross-group sends do, because querying channel/history info doesn't
    // write into another workspace.
    const targetGroup = registeredGroups[chatJid];
    const ownerOk =
      isAdminHome ||
      (targetGroup && targetGroup.folder === sourceGroup) ||
      (targetGroup &&
        sourceGroupEntry?.created_by != null &&
        targetGroup.created_by === sourceGroupEntry.created_by);
    if (!targetGroup || !ownerOk) {
      writeResult({
        success: false,
        error: `Not authorized to access Discord chat ${chatJid}`,
      });
      return;
    }

    if (data.type === 'discord_get_history') {
      const messages = await imManager.getDiscordHistory(chatJid, {
        limit: data.limit,
        before: data.before,
      });
      // Strip authorId (Discord user Snowflake) before sending to agent.
      // authorId + authorName uniquely identifies a user even after rename;
      // letting it reach the agent risks cross-channel forwarding into 3rd-
      // party LLM logs. Formatted output already only shows authorName.
      const sanitized = messages.map(({ authorId: _id, ...rest }) => rest);
      writeResult({ success: true, messages: sanitized });
    } else if (data.type === 'discord_get_channel_info') {
      const channel = await imManager.getDiscordChannelInfo(chatJid);
      writeResult({ success: true, channel });
    } else if (data.type === 'discord_get_server_info') {
      const guild = await imManager.getDiscordGuildInfo(chatJid);
      writeResult({ success: true, guild });
    } else {
      writeResult({ success: false, error: `Unknown type: ${data.type}` });
    }
  } catch (err) {
    logger.error(
      { sourceGroup, type: data.type, err },
      'Discord IPC request failed',
    );
    writeResult({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Process the pending input of one session (a conversation or a spawned
 * task), addressed `<workspaceJid>#agent:<agentId>`. Called by GroupQueue
 * when it is this session's turn. The runner stays alive for idleTimeout,
 * cycling idle→running as later input is piped in.
 */
async function processAgentConversation(
  chatJid: string,
  agentId: string,
): Promise<void | boolean> {
  const agent = getAgent(agentId);
  const virtualJid = `${chatJid}#agent:${agentId}`;
  // A session an automation opened for its runs does not keep a warm runner
  // after a run, whatever its outcome: the next run comes hours later.
  const automationTurns = new AutomationTurnTracker(() => {
    if (agent?.source_kind === 'automation') queue.closeStdin(virtualJid);
  });
  if (!agent || (agent.kind !== 'conversation' && agent.kind !== 'spawn')) {
    logger.warn(
      { chatJid, agentId },
      'processAgentConversation: agent not found or not a conversation/spawn',
    );
    return;
  }

  let group = registeredGroups[chatJid];
  if (!group) {
    registeredGroups = getAllRegisteredGroups();
    group = registeredGroups[chatJid];
  }
  if (!group) return;

  const { effectiveGroup } = resolveEffectiveGroup(group);

  const virtualChatJid = virtualJid;
  const agentBuilderScope = agentBuilderTurnScope(
    effectiveGroup.folder,
    agentId,
  );

  // Get the oldest pending messages; a longer backlog is consumed by the
  // agent-channel-next task enqueued below.
  const sinceCursor = lastAgentTimestamp[virtualChatJid] || EMPTY_CURSOR;
  let pendingWindow = getMessagesSinceBounded(virtualChatJid, sinceCursor);
  // New input ends a usage-limit wait: the parked inputs rejoin this batch.
  // Automation inputs join an active wait instead of waking the lane.
  if (
    pendingWindow.messages.some((m) => !isUnattendedInput(m)) &&
    releaseUsageLimitWaitForNewInput(virtualChatJid)
  ) {
    pendingWindow = getMessagesSinceBounded(virtualChatJid, sinceCursor);
  } else if (pendingWindow.messages.length > 0) {
    const activeWait = getUsageLimitWait(virtualChatJid);
    if (
      activeWait?.state === 'waiting' &&
      pendingWindow.messages.every((m) => isUnattendedInput(m))
    ) {
      for (const msg of pendingWindow.messages) {
        setMessageFollowUp(virtualChatJid, msg.id, {
          mode: 'queue',
          status: 'queued',
          runId: `usage-limit:${activeWait.inputKey}`,
        });
      }
      broadcastFollowUpUpdate(virtualChatJid);
      if (pendingWindow.truncated) {
        queue.enqueueTask(virtualChatJid, `agent-channel-next:${agentId}`, () =>
          processAgentConversation(chatJid, agentId),
        );
      }
      return true;
    }
  }
  let missedMessages = dropNonReplayableInputs(
    virtualChatJid,
    pendingWindow.messages,
  );

  // Owner gate for every cold start of a session (warm input passes the same
  // gate in admitWarmSessionInputs). When the owner is disabled/deleted,
  // advance the cursor past the pending messages so they aren't replayed,
  // then drop. See `src/owner-gate.ts` for rationale.
  if (effectiveGroup.created_by) {
    const ownerGate = checkOwnerActive(getUserById(effectiveGroup.created_by));
    if (!ownerGate.allowed) {
      // Dropping is linear, so drop the whole backlog in one pass.
      const droppedMessages = pendingWindow.truncated
        ? getMessagesSince(virtualChatJid, sinceCursor)
        : missedMessages;
      completeOutOfBandMessages(virtualChatJid, droppedMessages);
      await clearStandaloneProcessingIndicatorsForMessages(
        virtualChatJid,
        droppedMessages,
      );
      logger.info(
        {
          chatJid,
          agentId,
          userId: effectiveGroup.created_by,
          ownerStatus: ownerGate.status,
        },
        'Dropping agent conversation: owner is not active',
      );
      return;
    }
  }
  if (missedMessages.length === 0) {
    // Spawn agents are fire-and-forget: if no messages are found (race condition
    // or cursor already advanced), mark as error so they don't stay idle forever.
    if (agent.kind === 'spawn' && agent.status === 'idle') {
      updateAgentStatus(agentId, 'error', '未找到待处理消息');
      broadcastAgentStatus(
        chatJid,
        agentId,
        'error',
        agent.name,
        agent.prompt,
        '未找到待处理消息',
      );
      logger.warn(
        { chatJid, agentId },
        'Spawn agent had no pending messages, marked as error',
      );
    }
    return;
  }
  const teamRole = teamLaneOf(agent);
  if (!admitWorkerBatch(virtualChatJid, teamRole, missedMessages)) return;
  const interactionBatch = selectRuntimeInteractionBatch(
    missedMessages,
    effectiveGroup,
    chatJid,
    agent.kind,
    teamRole,
  );
  const interactionMode = interactionBatch.interactionMode;
  const replyBatch = selectChannelReplyBatch(interactionBatch.messages);
  if (
    pendingWindow.truncated ||
    interactionBatch.hasDeferredMessages ||
    replyBatch.length < interactionBatch.messages.length
  ) {
    queue.enqueueTask(virtualChatJid, `agent-channel-next:${agentId}`, () =>
      processAgentConversation(chatJid, agentId),
    );
  }
  missedMessages = replyBatch;
  const agentAdmissionSnapshot = createIpcDeliveryTarget(
    virtualChatJid,
    missedMessages,
  );
  if (agentAdmissionSnapshot) {
    queue.setMessageRetrySnapshot(virtualChatJid, agentAdmissionSnapshot);
    const admissionQueryId = queue.getActiveQueryId(virtualChatJid);
    if (admissionQueryId) {
      queue.setCurrentQueryCoverage(
        virtualChatJid,
        admissionQueryId,
        agentAdmissionSnapshot,
      );
    }
  }

  const isHome = !!effectiveGroup.is_home;
  const effectiveOwner = effectiveGroup.created_by
    ? getUserById(effectiveGroup.created_by)
    : undefined;
  const isAdminHome = isHome && effectiveOwner?.role === 'admin';

  // Plugin command expander (DMI commands) — agent conversation cold start.
  // Replies go to virtualChatJid so the agent UI tab routes them correctly;
  // cursor advancement also uses the virtual JID since that's the read key.
  const deferredReplyCursors: MessageCursor[] = [];
  const flushDeferredReplyCursors = (): void => {
    if (deferredReplyCursors.length === 0) return;
    completeOutOfBandCursors(virtualChatJid, deferredReplyCursors.splice(0));
  };
  {
    const fallbackExpandCtx = buildExpandContext(
      virtualChatJid,
      effectiveGroup,
      agentId,
    );
    if (fallbackExpandCtx) {
      const { toSend, replies } = await expandMessagesIfNeeded(
        missedMessages,
        fallbackExpandCtx,
        undefined,
        persistPluginExpansion,
      );
      // Crash-safe split (#18 P2-bug-2): while toSend still has work pending,
      // never advance next_pull past earlier undelivered toSend messages.
      // Defer later reply cursors until toSend commits so a failed turn never
      // skips earlier undelivered user messages on retry.
      const advanceReplyCursor = (cursor: MessageCursor) => {
        const resolvedCursor = resolveMessageCursorSequence(
          cursor,
          virtualChatJid,
        );
        if (toSend.length === 0) {
          completeOutOfBandMessage(virtualChatJid, resolvedCursor);
          return;
        }
        if (hasEarlierCursorMessage(toSend, resolvedCursor)) {
          deferredReplyCursors.push(resolvedCursor);
          return;
        }
        advanceNextPullCursorOnly(virtualChatJid, resolvedCursor);
      };
      // A Web plugin command must not inherit a prior IM recipient.
      let agentPluginRepliesAcknowledged = true;
      for (const r of replies) {
        const perMsgImJid =
          r.originalMsg.source_jid && getChannelType(r.originalMsg.source_jid)
            ? r.originalMsg.source_jid
            : null;
        const delivery = await sendPluginExpanderReply(virtualChatJid, r.text, {
          originalMessageId: r.originalMsg.id,
          groupFolder: effectiveGroup.folder,
          imRouteJid: perMsgImJid,
          agentId,
        });
        if (!delivery.acknowledged) {
          agentPluginRepliesAcknowledged = false;
          break;
        }
        if (perMsgImJid) {
          await clearStandaloneProcessingIndicator(
            virtualChatJid,
            perMsgImJid,
            r.originalMsg.id,
          );
        }
        advanceReplyCursor({
          timestamp: r.originalMsg.timestamp,
          id: r.originalMsg.id,
          sequence: r.originalMsg.ingest_sequence,
        });
      }
      if (!agentPluginRepliesAcknowledged) return false;
      if (toSend.length === 0) {
        // Spawn agents are fire-and-forget: if expansion consumed all
        // messages with replies, mark as completed so the agent slot is freed.
        if (agent.kind === 'spawn' && agent.status === 'idle') {
          updateAgentStatus(agentId, 'completed');
          broadcastAgentStatus(
            chatJid,
            agentId,
            'completed',
            agent.name,
            agent.prompt,
          );
        }
        return;
      }
      missedMessages = toSend;
    }
  }

  if (effectiveGroup.created_by) {
    learnDirectMessageOwners(effectiveGroup.created_by, missedMessages);
  }
  const billingNotice = billingDeniedNoticeOf(effectiveGroup.created_by);
  if (billingNotice) {
    const batchInputId = missedMessages[missedMessages.length - 1].id;
    const answered = await answerSessionBatchWithBillingNotice({
      laneJid: virtualChatJid,
      folder: effectiveGroup.folder,
      agentId,
      text: billingNotice,
      messages: missedMessages,
      replySourceImJid: teamRole
        ? null
        : automationTurns.holdReplyRoute(
            batchInputId,
            missedMessages,
            resolveBatchChannelReplySource(missedMessages),
          ),
    });
    if (!answered) return false;
    flushDeferredReplyCursors();
    automationTurns.remember(batchInputId, missedMessages);
    automationTurns.settleAll(UNSETTLED_RUN_OUTCOME);
    if (agent.kind === 'spawn') {
      updateAgentStatus(agentId, 'error', billingNotice);
      broadcastAgentStatus(
        chatJid,
        agentId,
        'error',
        agent.name,
        agent.prompt,
        billingNotice,
      );
    }
    return true;
  }

  // The batch runtime id is needed before the rest of the conversation setup.
  // Keep this declaration above startBatch so startup recovery cannot hit the
  // temporal dead zone while rebuilding an agent turn.
  const lastProcessed = missedMessages[missedMessages.length - 1];
  activeAgentBuilderTurns.startBatch(
    agentBuilderScope,
    missedMessages.map((message) => ({
      chatJid: virtualChatJid,
      messageId: message.id,
      runtimeTurnId: lastProcessed.id,
      automationRunId: automationRunIdOf(message),
    })),
  );
  automationTurns.remember(lastProcessed.id, missedMessages);

  // Update agent status → running
  updateAgentStatus(agentId, 'running');
  broadcastAgentStatus(chatJid, agentId, 'running', agent.name, agent.prompt);

  const agentProfile = resolveEffectiveAgentProfile(
    getAgentProfileForWorkspace(
      effectiveGroup.folder,
      effectiveGroup.created_by,
    ),
  );
  const resetForInteractionMode = resetSessionForInteractionModeMismatch(
    effectiveGroup,
    interactionMode,
    agentId,
    agent.kind,
  );
  const resetForAgentProfile = resetConversationSessionForAgentProfileMismatch(
    effectiveGroup,
    agentId,
    agentProfile,
  );

  // Get or use agent-specific session before building the prompt. If the
  // session was cleared by provider/model switching, inject persisted HappyClaw
  // chat history so the new model does not mistake the fresh SDK session for
  // an empty conversation.
  const sessionId = getSession(effectiveGroup.folder, agentId) || undefined;
  let currentAgentSessionId = sessionId;
  const capabilityReset = takeSessionHistoryReinjection(
    effectiveGroup.folder,
    agentId,
    !!sessionId,
  );
  // Inject history when the SDK session is fresh, or when a proactive provider
  // switch (sticky binding unhealthy/disabled) will clear the existing session
  // inside the runner — otherwise the new provider's first turn loses context.
  const startsFreshSession =
    !sessionId ||
    resetForAgentProfile ||
    resetForInteractionMode ||
    capabilityReset ||
    willClearSessionOnProviderSwitch(
      effectiveGroup.folder,
      agentId,
      agentProfile?.model_config_id,
      agentProfile?.model,
    );
  let historyContext: ReturnType<typeof buildRecentConversationHistoryContext> =
    null;
  if (startsFreshSession) {
    historyContext = buildRecentConversationHistoryContext(
      virtualChatJid,
      new Set(missedMessages.map((m) => m.id)),
      {
        limit: 30,
        maxMessageLength: 700,
        intro: resetForAgentProfile
          ? '检测到当前 workspace 切换或更新了顶层 AgentProfile 身份提示词，当前 agent 的底层模型 session 已重置。以下是 HappyClaw 保存的最近对话记录，供你在新身份下延续上下文。'
          : capabilityReset
            ? CAPABILITY_CHANGE_HISTORY_INTRO
            : '检测到当前 agent 的底层模型 session 是新的（可能因为切换 provider/model 或恢复失败）。以下是 HappyClaw 保存的最近对话记录，供你延续上下文。',
      },
    );
    if (historyContext) {
      logger.info(
        { chatJid, agentId, historyCount: historyContext.count },
        'Agent fresh session: injected recent conversation history into prompt',
      );
    }
  }
  const activeSessionReferencedMessageIds = startsFreshSession
    ? new Set<string>()
    : collectPersistedReferencedMessageIds(virtualChatJid, missedMessages);
  const knownReferencedMessageIds = historyContext
    ? new Set(historyContext.messageIds)
    : activeSessionReferencedMessageIds;
  // A replayed input may already have launched sub-agents in an earlier,
  // uncommitted attempt. Hand their checkpoints back so finished work is
  // summarized rather than redone (and side effects are verified first).
  const subagentCheckpoint = buildSubagentCheckpointContext(
    listSubagentCheckpointsForInputs(
      effectiveGroup.folder,
      virtualChatJid,
      missedMessages.map((message) => message.id),
    ),
  );
  if (subagentCheckpoint) {
    logger.info(
      {
        chatJid,
        agentId,
        completed: subagentCheckpoint.completed,
        unfinished: subagentCheckpoint.unfinished,
      },
      'Replay: injected sub-agent checkpoints into prompt',
    );
  }
  const promptPreamble =
    (historyContext?.context ?? '') + (subagentCheckpoint?.context ?? '');
  let prompt =
    promptPreamble +
    formatMessages(missedMessages, {
      knownMessageIds: knownReferencedMessageIds,
    });
  const images = collectMessageImages(virtualChatJid, missedMessages, {
    knownMessageIds: activeSessionReferencedMessageIds,
  });
  const imagesForAgent = images.length > 0 ? images : undefined;
  // Session bindings share context; each input retains its own reply route.
  // A quiet automation run keeps its IM route aside.
  // A team-mode lane has none at all: it speaks only through the team tools,
  // and every framework notice of its turns (usage-limit waits, failures)
  // stays in the Web.
  let replySourceImJid = teamRole
    ? null
    : automationTurns.holdReplyRoute(
        lastProcessed.id,
        missedMessages,
        resolveBatchChannelReplySource(missedMessages),
      );
  const initialAgentReplySourceImJid = replySourceImJid;
  if (replySourceImJid) {
    // Publish to activeImReplyRoutes so send_file/send_image IPC can route to IM.
    // Only use virtualChatJid key (per-agent) — folder-level key would collide
    // when multiple auto_im agents share the same workspace folder.
  }

  updateAgentContextInfo(agentId, {
    last_active_at:
      missedMessages[missedMessages.length - 1]?.timestamp ||
      new Date().toISOString(),
  });

  // ── Feishu Streaming Card ──
  // A session streams only when the message originates from an IM channel
  // (replySourceImJid); Web-only interactions need no Feishu streaming card.
  // The key is session-scoped so sessions bound to one chat never collide (#242).
  // A warm runner first spawned for a Web input may later admit an IM input,
  // so the key follows the IM route of the card currently being projected.
  const streamingSessionJidFor = (imJid: string): string =>
    `${imJid}#agent:${agentId}`;
  let streamingSessionJid = replySourceImJid
    ? streamingSessionJidFor(replySourceImJid)
    : undefined;
  const healthyAgentCompletedInputTurns = new Set<string>();
  const agentInputUsageProjection = new InputUsageProjection(lastProcessed.id);
  const agentProcessingIndicatorJidsByInput = new Map<string, string>();
  const initialAgentProcessingIndicatorOwners =
    await activateBatchProcessingIndicators(
      virtualChatJid,
      missedMessages.map((message) => ({
        id: message.id,
        sourceJid: message.source_jid,
      })),
      null,
    );
  const agentProcessingIndicatorInputsByCompletion = new Map<string, string[]>([
    [
      lastProcessed.id,
      initialAgentProcessingIndicatorOwners.map((owner) => owner.inputTurnId),
    ],
  ]);
  const agentProcessingTypingLeaseIdsByCompletion = new Map<string, string>([
    [lastProcessed.id, lastProcessed.id],
  ]);
  for (const owner of initialAgentProcessingIndicatorOwners) {
    agentProcessingIndicatorJidsByInput.set(
      owner.inputTurnId,
      owner.transportJid,
    );
  }
  const clearAgentProcessingIndicatorForInput = async (
    inputTurnId: string,
  ): Promise<void> => {
    const exactInputIds = agentProcessingIndicatorInputsByCompletion.get(
      inputTurnId,
    ) ?? [inputTurnId];
    const typingLeaseId =
      agentProcessingTypingLeaseIdsByCompletion.get(inputTurnId) ?? inputTurnId;
    let typingCleared = false;
    await clearTrackedTypingIndicator(
      virtualChatJid,
      typingLeaseId,
      agentProcessingIndicatorJidsByInput.get(exactInputIds[0]) ??
        virtualChatJid,
    ).then(
      () => {
        typingCleared = true;
      },
      (err) => {
        logger.debug(
          { err, chatJid, agentId, inputTurnId, typingLeaseId },
          'Failed to clear exact agent processing typing lease',
        );
      },
    );
    if (typingCleared) {
      agentProcessingTypingLeaseIdsByCompletion.delete(inputTurnId);
    }
    const failedExactInputIds: string[] = [];
    for (const exactInputId of new Set(exactInputIds)) {
      const indicatorJid =
        agentProcessingIndicatorJidsByInput.get(exactInputId);
      if (!indicatorJid) continue;
      let ackCleared = false;
      await runAckIndicatorOp(virtualChatJid, () =>
        imManager.clearAckReaction(indicatorJid, exactInputId),
      ).then(
        () => {
          ackCleared = true;
        },
        (err) => {
          logger.debug(
            {
              err,
              chatJid,
              agentId,
              inputTurnId: exactInputId,
              indicatorJid,
            },
            'Failed to clear exact agent processing indicator',
          );
        },
      );
      if (ackCleared) {
        agentProcessingIndicatorJidsByInput.delete(exactInputId);
        untrackProcessingIndicator(virtualChatJid, exactInputId);
      } else {
        failedExactInputIds.push(exactInputId);
      }
    }
    if (failedExactInputIds.length > 0) {
      agentProcessingIndicatorInputsByCompletion.set(
        inputTurnId,
        failedExactInputIds,
      );
    } else {
      agentProcessingIndicatorInputsByCompletion.delete(inputTurnId);
    }
  };
  const initialAgentTypingTransportJid = replySourceImJid ?? virtualChatJid;
  const initialAgentTypingReady = setTyping(
    virtualChatJid,
    true,
    lastProcessed.id,
    initialAgentTypingTransportJid,
  );
  trackTypingIndicator(
    virtualChatJid,
    lastProcessed.id,
    initialAgentTypingTransportJid,
    initialAgentTypingReady,
  );
  await initialAgentTypingReady;
  await releaseSupersededTypingIndicators(virtualChatJid, lastProcessed.id);
  let activeAgentInputTurnId = lastProcessed.id;
  const agentStreamingAddress = replySourceImJid
    ? parseChannelAddress(replySourceImJid)
    : null;
  const agentStreamingGroup = replySourceImJid
    ? getRegisteredGroup(channelConversationJid(replySourceImJid))
    : undefined;
  const agentStreamingAccountId =
    agentStreamingAddress?.channelAccountId ??
    agentStreamingGroup?.channel_account_id;
  let agentChannelTurnRuntime =
    replySourceImJid && agentStreamingAddress && agentStreamingAccountId
      ? ChannelTurnRuntime.start({
          provider: agentStreamingAddress.provider,
          accountId: agentStreamingAccountId,
          sourceJid: replySourceImJid,
          chatId: agentStreamingAddress.externalChatId,
          rootId: agentStreamingAddress.rootMessageId,
          threadId: agentStreamingAddress.threadId,
          externalMessageId: lastProcessed.id,
          agentId,
          sessionId,
        })
      : undefined;
  const agentChannelTurnRuntimes = new Map<string, ChannelTurnRuntime>();
  let agentDefinitiveFailureSettled = false;
  if (agentChannelTurnRuntime) {
    agentChannelTurnRuntimes.set(lastProcessed.id, agentChannelTurnRuntime);
    // Earlier inputs of this batch are covered by the last input's Turn.
    for (const covered of missedMessages.slice(0, -1)) {
      closeRetryWaitTurnsForWithdrawnInputs(
        channelTurnScopeForInput(virtualChatJid, covered.source_jid),
        [covered.id],
        'Input covered by a later batch turn',
      );
    }
  }
  const markAgentOutputSettled = (result: ContainerOutput): void => {
    const completedInputTurnIds = result.ipcReceipts?.length
      ? result.ipcReceipts.map((receipt) => receipt.deliveryId)
      : [result.inputTurnId ?? lastProcessed.id];
    const completedInputs = result.ipcReceipts?.length
      ? result.ipcReceipts.flatMap((receipt) =>
          (receipt.coveredCursors ?? [receipt.cursor]).map((cursor) => ({
            chatJid: receipt.chatJid,
            messageId: cursor.id,
          })),
        )
      : [{ chatJid: virtualChatJid, messageId: lastProcessed.id }];
    promoteNextDeliveredBatch(
      agentBuilderScope,
      virtualChatJid,
      completedInputs,
    );
    for (const inputTurnId of completedInputTurnIds) {
      healthyAgentCompletedInputTurns.add(inputTurnId);
      agentInputUsageProjection.complete(inputTurnId);
      automationTurns.settleSuccess(inputTurnId);
    }
  };
  const completeAgentChannelRuntimesForOutput = async (
    result: ContainerOutput,
    /** The turn deliberately ends without an answer: no delivery is owed. */
    { silent = false } = {},
  ): Promise<boolean> => {
    if (!result.inputTurnCompleted) return false;
    let allCompleted = true;
    const inputIds = result.ipcReceipts?.length
      ? result.ipcReceipts.map((receipt) => receipt.deliveryId)
      : [result.inputTurnId ?? lastProcessed.id];
    for (const inputId of inputIds) {
      const runtime = agentChannelTurnRuntimes.get(inputId);
      const unfinishedProactiveOutput = hasUnfinishedProactiveOutput({
        interactionMode,
        nonTerminalDelivered:
          agentNonTerminalDeliveryAckByInput.get(inputId) === true,
        finalDelivered: agentPhysicalDeliveryAckByInput.get(inputId) === true,
      });
      if (!runtime) {
        if (unfinishedProactiveOutput) {
          allCompleted = false;
          logger.error(
            { chatJid, agentId, inputTurnId: inputId },
            'Refusing to settle Proactive agent input after progress/separate output without final',
          );
          // The turn ended without its final: its progress stays with it.
          keepProactiveProgress(inputId, 'failed');
          continue;
        }
        await clearAgentProcessingIndicatorForInput(inputId);
        continue;
      }
      const uncertainDelivery = getUncertainChannelOutboxForTurn(runtime.runId);
      if (uncertainDelivery) {
        agentDeliveryNeedsManualReconciliation = true;
        const interrupted = runtime.interrupt(
          `Channel delivery ${uncertainDelivery.id} is uncertain; manual reconciliation required`,
        );
        const exactScope = agentChannelOutboxScopesByInput.get(inputId);
        const notified = exactScope?.chatId
          ? await deliverChannelManualReconciliationNotice({
              logicalChatJid: virtualChatJid,
              scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
              targetJid: exactScope.sourceJid,
              runtime,
              agentId,
              presentation:
                interactionMode === 'proactive' ? 'native' : 'default',
              route: { ...exactScope, chatId: exactScope.chatId },
            })
          : false;
        if (interrupted && notified) {
          await clearAgentProcessingIndicatorForInput(inputId);
          runtime.dispose();
          agentChannelTurnRuntimes.delete(inputId);
        } else {
          allCompleted = false;
        }
        continue;
      }
      const failedDelivery = getFailedChannelOutboxForTurn(runtime.runId);
      if (failedDelivery) {
        const exactScope = agentChannelOutboxScopesByInput.get(inputId);
        const { settled: failed, notified } =
          await settleChannelTurnDefinitiveFailure({
            runtime,
            failedDelivery,
            notice: exactScope?.chatId
              ? {
                  logicalChatJid: virtualChatJid,
                  scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
                  targetJid: exactScope.sourceJid,
                  agentId,
                  presentation:
                    interactionMode === 'proactive' ? 'native' : 'default',
                  route: { ...exactScope, chatId: exactScope.chatId },
                }
              : undefined,
          });
        if (failed && notified) {
          agentDefinitiveFailureSettled = true;
          await clearAgentProcessingIndicatorForInput(inputId);
          runtime.dispose();
          agentChannelTurnRuntimes.delete(inputId);
        } else {
          allCompleted = false;
        }
        continue;
      }
      if (unfinishedProactiveOutput) {
        allCompleted = false;
        logger.error(
          { chatJid, agentId, inputTurnId: inputId, runId: runtime.runId },
          'Refusing to complete Proactive agent input without final delivery ACK',
        );
        continue;
      }
      const utteranceDelivered =
        agentPhysicalDeliveryAckByInput.get(inputId) === true;
      if (
        publishesFrameworkAnswer(interactionMode) &&
        !utteranceDelivered &&
        !silent
      ) {
        allCompleted = false;
        logger.error(
          { chatJid, agentId, inputTurnId: inputId, runId: runtime.runId },
          'Refusing to complete agent input without exact physical delivery ACK',
        );
        continue;
      }
      const completed =
        runtime.markFinalizing() &&
        runtime.complete({
          cursorCommitted: true,
          replyDelivered: utteranceDelivered,
          silent: !utteranceDelivered,
          inputTurnId: inputId,
        });
      if (completed) {
        // Retain exact scope until runner finally; see main-path comment.
        await clearAgentProcessingIndicatorForInput(inputId);
        runtime.dispose();
        agentChannelTurnRuntimes.delete(inputId);
      } else {
        allCompleted = false;
        logger.error(
          {
            chatJid,
            agentId,
            inputTurnId: inputId,
            runId: runtime.runId,
            durabilityFailure: runtime.hasDurabilityFailure,
            lostFence: runtime.hasLostFence,
          },
          'Completed agent input could not terminalize its channel turn ledger',
        );
      }
    }
    if (allCompleted) markAgentOutputSettled(result);
    return allCompleted;
  };
  const agentScopeForOutput = (
    result: ContainerOutput,
  ): {
    inputId: string;
    scope?: ActiveChannelOutboxScope;
    rejected: boolean;
  } => {
    const inputIds = result.ipcReceipts?.length
      ? result.ipcReceipts.map((receipt) => receipt.deliveryId)
      : [];
    const inputId = resolveContainerOutputInputTurnId(result, lastProcessed.id);
    return {
      inputId,
      scope: agentChannelOutboxScopesByInput.get(inputId),
      rejected:
        rejectedAgentInputTurns.has(inputId) ||
        inputIds.some((id) => rejectedAgentInputTurns.has(id)),
    };
  };
  if (
    agentChannelTurnRuntime &&
    agentChannelTurnRuntime.executionDisposition !== 'execute'
  ) {
    const disposition = agentChannelTurnRuntime.executionDisposition;
    if (
      disposition === 'manual_reconciliation' &&
      agentStreamingAddress &&
      agentStreamingAccountId &&
      replySourceImJid
    ) {
      const notified = await deliverChannelManualReconciliationNotice({
        logicalChatJid: virtualChatJid,
        scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
        targetJid: replySourceImJid,
        runtime: agentChannelTurnRuntime,
        agentId,
        presentation: interactionMode === 'proactive' ? 'native' : 'default',
        route: {
          provider: agentStreamingAddress.provider,
          accountId: agentStreamingAccountId,
          sourceJid: replySourceImJid,
          chatId: agentStreamingAddress.externalChatId,
          rootId: agentStreamingAddress.rootMessageId,
          threadId: agentStreamingAddress.threadId,
        },
      });
      agentChannelTurnRuntime.dispose();
      updateAgentStatus(agentId, 'idle');
      await clearAgentProcessingIndicatorForInput(lastProcessed.id);
      if (!notified) return false;
      automationTurns.settle(lastProcessed.id, UNSETTLED_RUN_OUTCOME);
      advanceCursors(virtualChatJid, {
        timestamp: lastProcessed.timestamp,
        id: lastProcessed.id,
        sequence: lastProcessed.ingest_sequence,
      });
      flushDeferredReplyCursors();
      return true;
    }
    agentChannelTurnRuntime.dispose();
    updateAgentStatus(
      agentId,
      agent.kind === 'spawn' && disposition === 'skip_terminal'
        ? 'completed'
        : 'idle',
    );
    if (disposition === 'skip_terminal') {
      // The turn already reached its terminal before this attempt.
      automationTurns.settleFinishedTurn(
        lastProcessed.id,
        agentChannelTurnRuntime.openedStatus,
      );
      await clearAgentProcessingIndicatorForInput(lastProcessed.id);
      advanceCursors(virtualChatJid, {
        timestamp: lastProcessed.timestamp,
        id: lastProcessed.id,
        sequence: lastProcessed.ingest_sequence,
      });
      flushDeferredReplyCursors();
      return true;
    }
    logger.info(
      { chatJid, agentId, turnRunId: agentChannelTurnRuntime.runId },
      'Agent channel turn is already leased; deferring duplicate execution',
    );
    return false;
  }
  const agentRetryAttempt = queue.getRetryCount(virtualChatJid);
  let activeAgentDurableCardLifecycle =
    publishesFrameworkAnswer(interactionMode) &&
    agentRetryAttempt === 0 &&
    agentStreamingAddress?.provider === 'feishu'
      ? agentChannelTurnRuntime?.reserveStreamingCard()
      : undefined;
  if (
    publishesFrameworkAnswer(interactionMode) &&
    agentChannelTurnRuntime &&
    agentStreamingAddress?.provider === 'feishu' &&
    agentRetryAttempt === 0 &&
    !activeAgentDurableCardLifecycle
  ) {
    agentChannelTurnRuntime.retry('Duplicate streaming card reservation');
    agentChannelTurnRuntime.dispose();
    updateAgentStatus(agentId, 'idle');
    return false;
  }
  let agentChannelOutboxScope: ActiveChannelOutboxScope | undefined;
  const agentChannelOutboxScopesByInput = new Map<
    string,
    ActiveChannelOutboxScope
  >();
  const rejectedAgentInputTurns = new Set<string>();
  const initialStreamingSessionJid = streamingSessionJid;
  let agentStreamingSession =
    publishesFrameworkAnswer(interactionMode) &&
    replySourceImJid &&
    initialStreamingSessionJid
      ? await createReplyStreamingSession(
          replySourceImJid,
          (messageId) =>
            registerMessageIdMapping(messageId, initialStreamingSessionJid),
          activeAgentDurableCardLifecycle,
          lastProcessed.id,
        )
      : undefined;
  if (!agentStreamingSession && activeAgentDurableCardLifecycle) {
    // No controller exists to publish the reserved card; undo the
    // reservation instead of leaving a `creating` row for recovery.
    if (
      agentChannelTurnRuntime?.rollbackUnpublishedStreamingCardReservation()
    ) {
      activeAgentDurableCardLifecycle = undefined;
    }
  }
  const agentStreamingSessionsByInput = new Map<
    string,
    { session: NonNullable<typeof agentStreamingSession>; jid: string }
  >();
  const attemptedAgentProjectionInputs = new Set<string>();
  if (agentStreamingSession && initialStreamingSessionJid) {
    agentStreamingSessionsByInput.set(lastProcessed.id, {
      session: agentStreamingSession,
      jid: initialStreamingSessionJid,
    });
  }
  let agentStreamingAccText = '';
  /** The input whose answer that text is. */
  let agentStreamingAccInputId: string | null = null;
  // Process visibility is read live (PATCH /api/groups/:jid changes it
  // without a restart) and every turn's thinking summary and trace is stored
  // when the turn settles.
  const resolveProcessVisibility = (): ProcessVisibility =>
    interactionMode === 'proactive'
      ? getWorkspaceProcessVisibility(effectiveGroup.folder)
      : 'full';
  const turnTraces = new TurnTraceTracker({
    mode: interactionMode,
    getVisibility: resolveProcessVisibility,
  });
  // What earlier attempts of these inputs sent before they failed and were
  // retried: this attempt's reply, or closing note, carries it too.
  const takeCarriedProgress = (): void =>
    turnTraces.seedProgress(
      lastProcessed.id,
      proactiveProgressCarry.take(
        virtualChatJid,
        missedMessages.map((message) => message.id),
      ),
    );
  takeCarriedProgress();
  const commentaryRelay = new ProactiveCommentaryRelay();
  const persistProactiveTurnTrace = (inputId: string): void => {
    const lastMessageId = getLastAgentMessageIdForTurn(virtualChatJid, inputId);
    if (
      lastMessageId &&
      turnTraces.persist({ chatJid: virtualChatJid, inputId })
    ) {
      announceTurnTrace(virtualChatJid, lastMessageId, inputId);
    }
    turnTraces.discard(inputId);
  };
  // A proactive turn that sent progress but ends without a reply gets a
  // closing note to hang its process on.
  const keepProactiveProgress = (
    inputId: string,
    ending: ProactiveTurnEnding,
  ): void => {
    if (!turnTraces.holdsProgress(inputId)) return;
    try {
      closeProactiveTurn(inputId, ending);
    } catch (err) {
      logger.warn(
        { err, chatJid, agentId, inputId },
        'Failed to keep the progress of a proactive turn without a reply',
      );
    }
  };
  const closeProactiveTurn = (
    inputId: string,
    ending: ProactiveTurnEnding,
  ): void => {
    if (getLastAgentMessageIdForTurn(virtualChatJid, inputId)) {
      persistProactiveTurnTrace(inputId);
      return;
    }
    // A failed attempt that will run again: its progress waits for the last.
    if (ending === 'failed' && queue.willRetryAfterFailure(virtualChatJid)) {
      proactiveProgressCarry.hold(
        virtualChatJid,
        admittedWarmAgentInputs.get(inputId)?.inputMessageId ?? inputId,
        turnTraces.progressOf(inputId),
      );
      turnTraces.discard(inputId);
      return;
    }
    const content = proactiveClosingNote(ending);
    const finalizationReason = ending === 'failed' ? 'error' : 'interrupted';
    const timestamp = new Date().toISOString();
    ensureChatExists(virtualChatJid);
    const id = storeMessageDirect(
      crypto.randomUUID(),
      virtualChatJid,
      'happyclaw-agent',
      ASSISTANT_NAME,
      content,
      timestamp,
      true,
      {
        meta: {
          turnId: inputId,
          sessionId: currentAgentSessionId,
          sourceKind: 'interrupt_partial',
          finalizationReason,
        },
      },
    );
    // The note is written for the reader: it is no history to replay.
    excludeMessageFromHistoryRecovery(virtualChatJid, id);
    broadcastNewMessage(
      virtualChatJid,
      {
        id,
        chat_jid: virtualChatJid,
        sender: 'happyclaw-agent',
        sender_name: ASSISTANT_NAME,
        content,
        timestamp,
        is_from_me: true,
        has_trace:
          turnTraces.persist({ chatJid: virtualChatJid, inputId }) || undefined,
        turn_id: inputId,
        session_id: currentAgentSessionId ?? null,
        sdk_message_uuid: null,
        source_kind: 'interrupt_partial',
        finalization_reason: finalizationReason,
      },
      agentId,
    );
    turnTraces.discard(inputId);
  };
  let agentStreamInterrupted = false;
  let agentStreamSteered = false;
  let agentInterruptFinalized = false;
  // The turn those three describe. A warm runner goes on to later turns, and
  // the first output of one clears them.
  let agentInterruptedInputId: string | null = null;
  // Set when the container drained mid-query so the finally block finalizes
  // the card as "reconnecting" instead of leaving a zombie 生成中 card.
  let agentClosed = false;
  let runnerClosedBySteer = false;
  // ── 卡片挂起完成机制 ──
  // 首条回复后本就不再向 IM 发消息（isFirstReply 门控），挂起机制同时修复了
  // "后台任务汇总只入库、飞书永远看不到"的消息丢失。
  let heldAgentParts: string[] = [];
  // Keep the running Workflow projection across the held acknowledgement
  // turn. Otherwise sdk_final clears the browser's live task card while the
  // actual SDK Workflow continues in the background.
  let activeAgentWorkflowRuns: NonNullable<StreamEvent['workflowRun']>[] = [];
  let completedAgentWorkflowRuns: NonNullable<StreamEvent['workflowRun']>[] =
    [];
  // 挂起序列的 DB 合并锚点（全渠道一条回复）：序列内所有 turn 复用同一
  // 消息 id / turnId，INSERT OR REPLACE 覆盖同一行。与卡片存在性无关。
  let heldAgentDbMsgId: string | null = null;
  let heldAgentDbTurnId: string | null = null;
  const heldAgentBaseText = (): string =>
    heldAgentParts.length > 0
      ? heldAgentParts.join(HELD_TURN_DIVIDER) + HELD_TURN_DIVIDER
      : '';
  // 挂起序列异常收口：给合并行追加说明注记并广播
  const finalizeHeldAgentDbMessage = (
    note: string | null,
    reason: 'interrupted' | 'truncated',
    warning = true,
  ): void => {
    if (!heldAgentDbMsgId || heldAgentParts.length === 0) return;
    const suffix = note ? `\n\n> ${warning ? '⚠️ ' : ''}${note}` : '';
    const joined = heldAgentParts.join(HELD_TURN_DIVIDER) + suffix;
    const msgId = heldAgentDbMsgId;
    const tid = heldAgentDbTurnId;
    heldAgentDbMsgId = null;
    heldAgentDbTurnId = null;
    try {
      const timestamp = new Date().toISOString();
      const tokenUsage = agentInputUsageProjection.snapshot(tid ?? undefined);
      storeMessageDirect(
        msgId,
        virtualChatJid,
        'happyclaw-agent',
        ASSISTANT_NAME,
        joined,
        timestamp,
        true,
        {
          tokenUsage: tokenUsage ? JSON.stringify(tokenUsage) : undefined,
          meta: {
            turnId: tid ?? undefined,
            sessionId: currentAgentSessionId,
            sourceKind: 'sdk_final',
            finalizationReason: reason,
          },
          resequenceReplacedReply: true,
        },
      );
      if (tokenUsage)
        updateLatestMessageTokenUsage(
          virtualChatJid,
          JSON.stringify(tokenUsage),
          msgId,
          tokenUsage.costUSD,
        );
      broadcastNewMessage(
        virtualChatJid,
        {
          id: msgId,
          chat_jid: virtualChatJid,
          sender: 'happyclaw-agent',
          sender_name: ASSISTANT_NAME,
          content: joined,
          timestamp,
          is_from_me: true,
          token_usage: tokenUsage ? JSON.stringify(tokenUsage) : undefined,
          has_trace:
            (tid &&
              turnTraces.persist({
                chatJid: virtualChatJid,
                inputId: tid,
              })) ||
            undefined,
          turn_id: tid,
          session_id: currentAgentSessionId,
          sdk_message_uuid: null,
          source_kind: 'sdk_final',
          finalization_reason: reason,
        },
        agentId,
      );
    } catch (err) {
      logger.warn(
        { err, chatJid, agentId },
        'Failed to finalize held agent DB message',
      );
    }
  };
  if (agentStreamingSession && streamingSessionJid) {
    registerStreamingSession(streamingSessionJid, agentStreamingSession);
    agentStreamingSessionsByInput.set(lastProcessed.id, {
      session: agentStreamingSession,
      jid: streamingSessionJid,
    });
    logger.debug(
      { chatJid, agentId },
      'Streaming card session created for conversation agent',
    );
  }
  const rollbackIdleAgentCardReservation = (inputTurnId: string): boolean => {
    const projection =
      agentStreamingSessionsByInput.get(inputTurnId) ??
      (inputTurnId === lastProcessed.id &&
      agentStreamingSession &&
      streamingSessionJid
        ? { session: agentStreamingSession, jid: streamingSessionJid }
        : undefined);
    const runtime = agentChannelTurnRuntimes.get(inputTurnId);
    if (projection?.session.isActive()) return false;
    if (!runtime?.rollbackUnpublishedStreamingCardReservation()) {
      projection?.session.setThinking();
      return false;
    }
    projection?.session.dispose();
    if (projection)
      unregisterStreamingSession(projection.jid, projection.session);
    agentStreamingSessionsByInput.delete(inputTurnId);
    if (projection?.session === agentStreamingSession) {
      agentStreamingSession = undefined;
      activeAgentDurableCardLifecycle = undefined;
    }
    logger.info(
      { chatJid, agentId, inputTurnId },
      'Rolled back unpublished agent streaming card after provider failure',
    );
    return true;
  };
  interface AdmittedWarmAgentInput {
    sourceJid: string | null;
    imJid: string | null;
    runtime?: ChannelTurnRuntime;
    scope?: ActiveChannelOutboxScope;
    lifecycle?: typeof activeAgentDurableCardLifecycle;
    inputMessageId: string;
  }
  const admittedWarmAgentInputs = new Map<string, AdmittedWarmAgentInput>();
  // Sub-agent Tasks are checkpointed against the DB input whose turn launched
  // them, so a replay of that input can reuse their finished answers.
  const batchMessageIds = new Set(missedMessages.map((message) => message.id));
  const nonSubagentTaskIds = new Set<string>();
  const subagentTaskInputMessageId = (
    output: Pick<ContainerOutput, 'inputTurnId' | 'ipcReceipts'>,
  ): string => {
    const inputTurnId = resolveContainerOutputInputTurnId(
      output,
      lastProcessed.id,
    );
    if (batchMessageIds.has(inputTurnId)) return inputTurnId;
    return (
      admittedWarmAgentInputs.get(inputTurnId)?.inputMessageId ??
      queue.getPendingIpcDeliveryMessageId(virtualJid, inputTurnId) ??
      lastProcessed.id
    );
  };
  const agentAdmissionKey = channelTurnScope(effectiveGroup.folder, agentId);
  const oomKey = `${effectiveGroup.folder}#${agentId}`;
  // A send_message final the host acknowledged for the active input: after
  // it, a late runner error must not replay the input into a second answer.
  const agentIpcReplyTracker: IpcReplyTurnTracker = {
    inputTurnId: lastProcessed.id,
    delivered: false,
  };
  activeIpcReplyTurnTrackers.set(agentAdmissionKey, agentIpcReplyTracker);
  const agentTurnOutputCoordinators = new Map<string, TurnOutputCoordinator>();
  const bindAgentTurnOutputCoordinator = (
    inputTurnId: string,
  ): TurnOutputCoordinator => {
    const existing = agentTurnOutputCoordinators.get(inputTurnId);
    if (existing) return existing;
    const heldRouteJid = automationTurns.heldRouteOf(inputTurnId);
    const replyImJid = resolveOutputChannelReplySource({
      inputTurnId,
      initialInputTurnId: lastProcessed.id,
      initialSourceJid: initialAgentReplySourceImJid,
      admittedInput: admittedWarmAgentInputs.get(inputTurnId),
    });
    const coordinator = activeTurnOutputs.bind(agentAdmissionKey, inputTurnId, {
      ...(heldRouteJid
        ? {
            heldImRoute: {
              routeJid: heldRouteJid,
              isOpen: () => automationTurns.runSpeaks(inputTurnId),
            },
          }
        : {}),
      // Where this input came from: a Web admission owns a null source.
      source: replyImJid ? 'im' : 'web',
      onProgress: (text) => {
        const projection = agentStreamingSessionsByInput.get(inputTurnId);
        if (projection?.session.isActive()) {
          projection.session.setThinking();
          projection.session.setSystemStatus(text.slice(0, 160));
          projection.session.pushRecentEvent(
            `🔄 ${text.replace(/\s+/g, ' ').slice(0, 80)}`,
          );
        }
        const progress = projectProgressForWeb(interactionMode, text, {
          inputTurnId,
          turnId: turnTraces.runnerTurnIdOf(inputTurnId),
          sessionId: currentAgentSessionId,
        });
        turnTraces.observeProgress(inputTurnId, progress.step);
        for (const event of progress.web) {
          broadcastStreamEvent(chatJid, event, agentId);
        }
        return true;
      },
      onFinalCandidate: (text) => {
        agentStreamingAccText = text;
        agentStreamingAccInputId = inputTurnId;
        const projection = agentStreamingSessionsByInput.get(inputTurnId);
        if (projection?.session.isActive()) {
          projection.session.append(heldAgentBaseText() + text);
          projection.session.setSystemStatus('正在完成最终回复…');
        }
        return true;
      },
      onUtteranceDelivered: (delivery) => {
        if (interactionMode !== 'proactive') return;
        agentPhysicalDeliveryAckByInput.set(inputTurnId, true);
        agentReplySentByInput.set(inputTurnId, true);
        if (!automationTurns.runOf(inputTurnId)) return;
        // A failed native attempt preserved in Web never reaches this hook.
        // Only an explicit final supplies text, never an artifact or progress.
        const routeJid =
          delivery.routeJid === undefined
            ? (replyImJid ?? heldRouteJid)
            : delivery.routeJid;
        if (delivery.role === 'final' && delivery.text) {
          automationTurns.recordDelivery(inputTurnId, {
            routeJid,
            proactiveFinal: stripAgentInternalTags(delivery.text),
          });
        } else if (routeJid) {
          automationTurns.recordDelivery(inputTurnId, { routeJid });
        }
      },
      onNonTerminalDelivered: () => {
        if (interactionMode !== 'proactive') return;
        agentNonTerminalDeliveryAckByInput.set(inputTurnId, true);
      },
    });
    agentTurnOutputCoordinators.set(inputTurnId, coordinator);
    return coordinator;
  };
  const finalizeProactiveAgentOutputCoordinators = (
    output: ContainerOutput,
  ): void => {
    const inputIds = output.ipcReceipts?.length
      ? output.ipcReceipts.map((receipt) => receipt.deliveryId)
      : [output.inputTurnId ?? lastProcessed.id];
    for (const inputId of inputIds) {
      const coordinator = agentTurnOutputCoordinators.get(inputId);
      if (!coordinator) continue;
      coordinator.markFinalized();
      activeTurnOutputs.unbind(agentAdmissionKey, inputId, coordinator);
      agentTurnOutputCoordinators.delete(inputId);
    }
    // Proactive output has no framework-owned answer/held lane. Reset any
    // legacy warm-process residue at the durable input completion boundary.
    agentStreamingAccText = '';
    heldAgentParts = [];
    heldAgentDbMsgId = null;
    heldAgentDbTurnId = null;
    activeAgentWorkflowRuns = [];
    completedAgentWorkflowRuns = [];
  };
  bindAgentTurnOutputCoordinator(lastProcessed.id);
  activeRouteAdmissions.set(
    agentAdmissionKey,
    (newSourceJid, inputTurnId, inputCursor, coveredInputs) => {
      if (admittedWarmAgentInputs.has(inputTurnId)) return false;
      const admittedMessages = (coveredInputs ?? [])
        .map((input) => getAgentBuilderInputMessage(virtualChatJid, input.id))
        .filter((message) => message !== null);
      const targetSourceJid = teamRole
        ? null
        : automationTurns.holdReplyRoute(
            inputTurnId,
            admittedMessages,
            resolveInputChannelReplySource(newSourceJid),
          );
      let nextRuntime: ChannelTurnRuntime | undefined;
      let nextScope: ActiveChannelOutboxScope | undefined;
      let nextLifecycle: typeof activeAgentDurableCardLifecycle;
      if (targetSourceJid) {
        const nextAddress = parseChannelAddress(targetSourceJid);
        const nextGroup = nextAddress
          ? getRegisteredGroup(channelConversationJid(targetSourceJid))
          : undefined;
        const nextAccountId =
          nextAddress?.channelAccountId ?? nextGroup?.channel_account_id;
        if (!nextAddress || !nextAccountId) return false;
        nextRuntime = ChannelTurnRuntime.start({
          provider: nextAddress.provider,
          accountId: nextAccountId,
          sourceJid: targetSourceJid,
          chatId: nextAddress.externalChatId,
          rootId: nextAddress.rootMessageId,
          threadId: nextAddress.threadId,
          externalMessageId: inputCursor?.id ?? inputTurnId,
          agentId,
          sessionId: currentAgentSessionId,
        });
        if (nextRuntime.executionDisposition !== 'execute') {
          nextRuntime.dispose();
          return false;
        }
        nextLifecycle =
          publishesFrameworkAnswer(interactionMode) &&
          nextAddress.provider === 'feishu'
            ? nextRuntime.reserveStreamingCard()
            : undefined;
        if (
          publishesFrameworkAnswer(interactionMode) &&
          nextAddress.provider === 'feishu' &&
          !nextLifecycle
        ) {
          nextRuntime.retry('Unable to reserve warm agent card');
          nextRuntime.dispose();
          return false;
        }
        nextScope = bindChannelOutboxScope(
          agentAdmissionKey,
          nextRuntime,
          {
            provider: nextAddress.provider,
            accountId: nextAccountId,
            sourceJid: targetSourceJid,
            chatId: nextAddress.externalChatId,
            rootId: nextAddress.rootMessageId,
            threadId: nextAddress.threadId,
          },
          // Same warm-path correlation split as the main workspace admission.
          inputTurnId,
        );
        agentChannelTurnRuntimes.set(inputTurnId, nextRuntime);
        agentChannelOutboxScopesByInput.set(inputTurnId, nextScope);
      }
      admittedWarmAgentInputs.set(inputTurnId, {
        sourceJid: newSourceJid,
        imJid: targetSourceJid,
        runtime: nextRuntime,
        scope: nextScope,
        lifecycle: nextLifecycle,
        inputMessageId: inputCursor?.id ?? inputTurnId,
      });
      agentInputUsageProjection.admit(inputTurnId);
      agentAnyReplyProjectedByInput.set(inputTurnId, false);
      agentGenuineReplyDeliveredByInput.set(inputTurnId, false);
      const exactInputs =
        coveredInputs && coveredInputs.length > 0
          ? coveredInputs
          : [{ id: inputTurnId, sourceJid: newSourceJid ?? undefined }];
      const fallbackProcessingIndicatorJid =
        newSourceJid && getChannelType(newSourceJid)
          ? newSourceJid
          : targetSourceJid;
      const selectedIndicatorOwners = selectBatchProcessingIndicatorOwners(
        exactInputs.map((input) => ({
          id: input.id,
          sourceJid: input.sourceJid,
        })),
        fallbackProcessingIndicatorJid,
      );
      agentProcessingIndicatorInputsByCompletion.set(
        inputTurnId,
        selectedIndicatorOwners.map((owner) => owner.inputTurnId),
      );
      agentProcessingTypingLeaseIdsByCompletion.set(inputTurnId, inputTurnId);
      for (const owner of selectedIndicatorOwners) {
        agentProcessingIndicatorJidsByInput.set(
          owner.inputTurnId,
          owner.transportJid,
        );
        trackProcessingIndicator(
          virtualChatJid,
          owner.inputTurnId,
          owner.transportJid,
        );
      }
      automationTurns.remember(inputTurnId, admittedMessages);
      return {
        rollback: () => {
          const admitted = admittedWarmAgentInputs.get(inputTurnId);
          if (!admitted) return;
          automationTurns.forget(inputTurnId);
          admittedWarmAgentInputs.delete(inputTurnId);
          agentInputUsageProjection.rollback(inputTurnId);
          agentChannelTurnRuntimes.delete(inputTurnId);
          agentChannelOutboxScopesByInput.delete(inputTurnId);
          agentAnyReplyProjectedByInput.delete(inputTurnId);
          agentGenuineReplyDeliveredByInput.delete(inputTurnId);
          activeChannelOutboxScopes.unbind(agentAdmissionKey, admitted.scope);
          if (admitted.runtime) {
            const cardRolledBack = admitted.lifecycle
              ? admitted.runtime.rollbackUnpublishedStreamingCardReservation()
              : true;
            if (cardRolledBack) {
              admitted.runtime.retry(
                'IPC publish failed after warm agent admission',
              );
            } else {
              admitted.runtime.interrupt(
                'Warm agent admission could not safely roll back its unpublished card',
              );
            }
            admitted.runtime.dispose();
          }
        },
      };
    },
  );
  // 用户在挂起期间发来新消息 → 先定稿旧卡、开新卡（注入点在 web.ts /
  // 消息循环，经 activeHeldCardFinalizers 以 virtualChatJid 为键触达）。
  activeHeldCardFinalizers.set(virtualChatJid, (newSourceJid, inputTurnId) => {
    const admittedInput = inputTurnId
      ? admittedWarmAgentInputs.get(inputTurnId)
      : undefined;
    if (inputTurnId && !admittedInput) return;
    const agentInputAdmitted = !!admittedInput;
    const targetSourceJid = teamRole
      ? null
      : admittedInput
        ? admittedInput.imJid
        : resolveInputChannelReplySource(newSourceJid);
    if (inputTurnId) {
      activeAgentInputTurnId = inputTurnId;
      setIpcReplyInputTurn(agentIpcReplyTracker, inputTurnId);
      bindAgentTurnOutputCoordinator(inputTurnId);
      lastAgentReplyText = undefined;
      agentReplySentByInput.set(inputTurnId, false);
      agentAnyReplyProjectedByInput.set(inputTurnId, false);
      agentPhysicalDeliveryAckByInput.set(inputTurnId, false);
      agentNonTerminalDeliveryAckByInput.set(inputTurnId, false);
      const typingTransportJid = targetSourceJid ?? virtualChatJid;
      const typingReady = setTyping(
        virtualChatJid,
        true,
        inputTurnId,
        typingTransportJid,
      );
      trackTypingIndicator(
        virtualChatJid,
        inputTurnId,
        typingTransportJid,
        typingReady,
      );
    }
    if (inputTurnId && admittedInput) {
      agentChannelTurnRuntime = admittedInput?.runtime;
      agentChannelOutboxScope = admittedInput?.scope;
      activeAgentDurableCardLifecycle = admittedInput?.lifecycle;
      replySourceImJid = targetSourceJid;
    }
    // Reservation is durable, but projection activation belongs to the first
    // runner output carrying this inputTurnId. Keep A's card untouched while
    // B is merely queued/published.
    if (agentInputAdmitted) return;
    const previousAgentSession = agentStreamingSession;
    agentStreamingSession = undefined;
    if (streamingSessionJid) {
      unregisterStreamingSession(streamingSessionJid, previousAgentSession);
    }
    void (async () => {
      if (heldAgentParts.length > 0) {
        const txt = heldAgentParts.join(HELD_TURN_DIVIDER);
        heldAgentParts = [];
        heldAgentDbMsgId = null;
        heldAgentDbTurnId = null;
        if (
          previousAgentSession &&
          !isStreamingSessionSettled(previousAgentSession)
        ) {
          try {
            await previousAgentSession.complete(txt);
            if (!isStreamingSessionSettled(previousAgentSession)) {
              await previousAgentSession.abort('').catch(() => {});
            }
          } catch {
            await previousAgentSession.abort('').catch(() => {});
          }
        }
      } else if (
        previousAgentSession &&
        !isStreamingSessionSettled(previousAgentSession)
      ) {
        await previousAgentSession.abort('新消息已开始').catch(() => {});
      }
      previousAgentSession?.dispose();
      agentStreamingAccText = '';
    })().catch((err) => {
      logger.warn(
        { err, chatJid, agentId, inputTurnId },
        'Failed to rotate agent streaming card on new message',
      );
    });
  });

  const activateAgentProjectionForInput = async (
    inputTurnId: string | undefined,
  ): Promise<void> => {
    if (!inputTurnId) return;
    const existing = agentStreamingSessionsByInput.get(inputTurnId);
    if (existing) {
      agentStreamingSession = existing.session;
      streamingSessionJid = existing.jid;
      return;
    }
    const admitted = admittedWarmAgentInputs.get(inputTurnId);
    if (!publishesFrameworkAnswer(interactionMode) || !admitted?.imJid) {
      // A warm Web (or non-projecting) input must never stream into a lingering
      // IM card left over from an earlier input on the same warm runner.
      if (inputTurnId !== lastProcessed.id && agentStreamingSession) {
        agentStreamingSession = undefined;
        streamingSessionJid = undefined;
        agentStreamingAccText = '';
      }
      return;
    }
    if (attemptedAgentProjectionInputs.has(inputTurnId)) return;
    attemptedAgentProjectionInputs.add(inputTurnId);
    const projectionJid = streamingSessionJidFor(admitted.imJid);
    const session = await createReplyStreamingSession(
      admitted.imJid,
      (messageId) => registerMessageIdMapping(messageId, projectionJid),
      admitted.lifecycle,
      admitted.inputMessageId,
    ).catch((error) => {
      logger.error(
        { error, chatJid, agentId, inputTurnId },
        'Failed to activate pre-admitted agent streaming projection',
      );
      return undefined;
    });
    if (!session) {
      if (
        admitted.lifecycle &&
        admitted.runtime?.rollbackUnpublishedStreamingCardReservation()
      ) {
        admitted.lifecycle = undefined;
      }
      if (agentStreamingSession) {
        agentStreamingSession = undefined;
        streamingSessionJid = undefined;
        agentStreamingAccText = '';
      }
      return;
    }
    agentStreamingSessionsByInput.set(inputTurnId, {
      session,
      jid: projectionJid,
    });
    registerStreamingSession(projectionJid, session);
    streamingSessionJid = projectionJid;
    agentStreamingSession = session;
    agentStreamingAccText = '';
  };

  // Track idle timer
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  // The idle close the Runner is told, which paces its keepalive while a
  // result is held for background work: same function, same group.
  const agentRunnerIdleCloseMs = runnerLivenessFor(effectiveGroup).idleCloseMs;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.debug(
        { agentId, chatJid },
        'Agent conversation idle timeout, closing stdin',
      );
      queue.closeStdin(virtualJid);
    }, agentRunnerIdleCloseMs);
  };

  const cursorCommittedInputTurns = new Set<string>();
  let retryUnfinishedTurn = false;
  let agentProviderFailoverPending = false;
  /** Card note while the input waits for a usage-limit reset. */
  let agentUsageLimitWaitNote: string | null = null;
  let parkedForUsageLimitWait = false;
  let agentDeliveryNeedsManualReconciliation = false;
  let agentDeterministicTerminalError: string | null = null;
  let cleanShutdownExit = false;
  let hadError = false;
  let lastError = '';
  let lastAgentReplyText: string | undefined;
  const agentReplySentByInput = new Map<string, boolean>([
    [lastProcessed.id, false],
  ]);
  const agentAnyReplyProjectedByInput = new Map<string, boolean>([
    [lastProcessed.id, false],
  ]);
  const agentGenuineReplyDeliveredByInput = new Map<string, boolean>([
    [lastProcessed.id, false],
  ]);
  const agentPhysicalDeliveryAckByInput = new Map<string, boolean>([
    [lastProcessed.id, false],
  ]);
  const agentNonTerminalDeliveryAckByInput = new Map<string, boolean>([
    [lastProcessed.id, false],
  ]);
  const proactiveAgentTailNoticesDelivered = new Set<string>();
  const notifyProactiveAgentTailInterruption = async (
    inputTurnId: string,
  ): Promise<boolean> => {
    if (
      proactiveAgentTailNoticesDelivered.has(inputTurnId) ||
      !shouldSendProactiveTailInterruptionNotice({
        mode: interactionMode,
        utteranceDelivered:
          agentPhysicalDeliveryAckByInput.get(inputTurnId) === true,
        runnerFailed: true,
        healthyInputTurnCompleted:
          healthyAgentCompletedInputTurns.has(inputTurnId),
      })
    ) {
      return false;
    }
    proactiveAgentTailNoticesDelivered.add(inputTurnId);
    const scope = agentChannelOutboxScopesByInput.get(inputTurnId);
    return deliverProactiveTailInterruptionNotice({
      logicalChatJid: virtualChatJid,
      scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
      inputTurnId,
      agentId,
      targetJid: scope?.sourceJid ?? null,
      scope,
    });
  };
  const currentAgentSourceJid = lastProcessed.source_jid || chatJid;
  const currentAgentChannelContext = resolveBatchChannelContext(
    missedMessages,
    chatJid,
    agentId,
  );
  bindActiveChannelTurn(
    channelTurnScope(effectiveGroup.folder, agentId),
    lastProcessed.id,
    currentAgentChannelContext,
  );
  const activateAgentChannelTurn = createChannelTurnActivator({
    scope: agentAdmissionKey,
    queueJid: virtualJid,
    initialInputId: lastProcessed.id,
    initialQueryRunId: queue.getActiveQueryId(virtualJid),
    isCompleted: (inputTurnId) =>
      healthyAgentCompletedInputTurns.has(inputTurnId),
    resolveContext: (inputTurnId) => {
      if (inputTurnId === lastProcessed.id) return currentAgentChannelContext;
      const admitted = admittedWarmAgentInputs.get(inputTurnId);
      if (!admitted) throw new Error('Channel input was not admitted.');
      const context = getMessageChannelTurnContext(
        virtualChatJid,
        admitted.inputMessageId,
      );
      if (context && context.sourceJid !== admitted.sourceJid) {
        throw new Error(
          'Admitted channel input context does not match its source.',
        );
      }
      return context
        ? {
            ...context,
            targetJid: virtualChatJid,
            workspaceJid: chatJid,
            sessionAgentId: agentId,
          }
        : undefined;
    },
  });
  activeChannelTurnActivators.set(agentAdmissionKey, activateAgentChannelTurn);
  const isCursorCommitted = (inputTurnId = activeAgentInputTurnId): boolean =>
    cursorCommittedInputTurns.has(inputTurnId);
  const commitCursor = (inputTurnId = activeAgentInputTurnId): void => {
    if (isCursorCommitted(inputTurnId)) return;
    advanceCursors(virtualChatJid, {
      timestamp: lastProcessed.timestamp,
      id: lastProcessed.id,
      sequence: lastProcessed.ingest_sequence,
    });
    flushAcknowledgedIpcForJid(virtualChatJid);
    flushDeferredReplyCursors();
    cursorCommittedInputTurns.add(inputTurnId);
  };
  // A deterministic failure (one a replay cannot fix): the input fails its
  // Turn durably and commits whether or not the channel notice lands. When a proactive utterance already reached the channel, the
  // tail notice sent from the finally block owns the channel notification.
  const settleAgentDeterministicFailure = async (
    noticeKey: string,
    webType: string,
    text: string,
    terminalError: string,
  ): Promise<void> => {
    const inputTurnId = activeAgentInputTurnId;
    sendSystemMessage(virtualChatJid, webType, text);
    pushWebTurnOutcome({
      agentId,
      kind: 'error',
      text,
      imSourceJid: replySourceImJid,
      automationRunId: automationTurns.runOf(inputTurnId),
    });
    failDelegatedWorkerRun(agentId, text);
    agentDeterministicTerminalError = terminalError;
    automationTurns.settle(inputTurnId, {
      status: 'failed',
      error: terminalError,
    });
    commitCursor(inputTurnId);
    const tailNoticeOwnsChannel = shouldSendProactiveTailInterruptionNotice({
      mode: interactionMode,
      utteranceDelivered:
        agentPhysicalDeliveryAckByInput.get(inputTurnId) === true,
      runnerFailed: true,
      healthyInputTurnCompleted:
        healthyAgentCompletedInputTurns.has(inputTurnId),
    });
    if (!tailNoticeOwnsChannel) {
      await deliverTerminalFailureNotice({
        logicalChatJid: virtualChatJid,
        scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
        targetJid: replySourceImJid,
        originalInputTurnId: inputTurnId,
        noticeKey,
        text,
        agentId,
        presentation: interactionMode === 'proactive' ? 'native' : 'default',
      });
    }
    await clearAgentProcessingIndicatorForInput(inputTurnId);
  };

  // AgentProfile 引用的能力或模型连接不可用：确定性配置错误，
  // 提交游标、不重试，并把原因告诉用户。
  let agentConfigFailureSettled = false;
  const settleAgentConfigFailure = async (error: string): Promise<boolean> => {
    if (agentConfigFailureSettled) return true;
    if (!error.startsWith('agent_profile_unavailable:')) return false;
    agentConfigFailureSettled = true;
    const message = error.replace(/^agent_profile_unavailable:\s*/, '');
    logger.warn(
      { chatJid, agentId, error: message },
      'AgentProfile references an unavailable capability or model connection, skipping retry',
    );
    retryUnfinishedTurn = false;
    await settleAgentDeterministicFailure(
      'agent-profile-unavailable',
      'system_error',
      message,
      message,
    );
    return true;
  };

  // An Assistant turn that failed before its input completed. Returns whether
  // the queue replays the input after its backoff.
  const settleAgentErrorExit = async (
    errorDetail: string,
  ): Promise<boolean> => {
    const inputTurnId = activeAgentInputTurnId;
    if (automationTurns.wasSettled(inputTurnId)) {
      commitCursor(inputTurnId);
      await clearAgentProcessingIndicatorForInput(inputTurnId);
      return false;
    }
    // A replay after a delivered answer (the SDK final, or an acknowledged
    // send_message final) would answer the same request twice. A DB-only
    // interrupt partial is no delivery.
    if (
      shouldSkipRetryAfterLateError({
        genuineReplyDelivered: wasGenuineReplyDeliveredForInput(
          agentGenuineReplyDeliveredByInput,
          inputTurnId,
        ),
        ipcReplyDeliveredForInputTurn:
          agentIpcReplyTracker.inputTurnId === inputTurnId &&
          agentIpcReplyTracker.delivered,
      })
    ) {
      automationTurns.settle(inputTurnId, {
        status: 'failed',
        error: errorDetail || 'Agent 发送消息后异常退出',
      });
      commitCursor(inputTurnId);
      await clearAgentProcessingIndicatorForInput(inputTurnId);
      return false;
    }
    // The prompt/context budget of this turn's immutable snapshot, and an
    // overflowing context, cannot change on replay.
    const budgetError = /^(?:context_budget_exceeded|prompt_plan_invalid):\s*/;
    if (budgetError.test(errorDetail)) {
      const message = errorDetail.replace(budgetError, '');
      logger.warn(
        { chatJid, agentId, error: message },
        'Static prompt/context budget is invalid; skipping retry',
      );
      await settleAgentDeterministicFailure(
        'context-budget',
        'context_overflow',
        message,
        message,
      );
      return false;
    }
    if (errorDetail.startsWith('context_overflow:')) {
      const message = errorDetail.replace(/^context_overflow:\s*/, '');
      logger.warn(
        { chatJid, agentId, error: message },
        'Context overflow detected, skipping retry',
      );
      await settleAgentDeterministicFailure(
        'context-overflow',
        'context_overflow',
        PROVIDER_CONTEXT_OVERFLOW_USER_NOTICE,
        PROVIDER_CONTEXT_OVERFLOW_USER_NOTICE,
      );
      return false;
    }
    // Consecutive Docker OOM kills (exit 137) of one session stop the death
    // loop: by resetting the session, or under an admin memory cap by telling
    // the user about the cap. A user stop also ends a container with 137.
    if (!queue.isRecentlyStopped(virtualJid) && OOM_EXIT_RE.test(errorDetail)) {
      if (recordSessionOomExit(oomKey) >= OOM_AUTO_RESET_THRESHOLD) {
        const oomAction = resolveOomLoopAction(
          effectiveGroup.executionMode || 'container',
          CONTAINER_MEMORY_LIMIT,
        );
        logger.warn(
          {
            chatJid,
            agentId,
            memoryLimit: CONTAINER_MEMORY_LIMIT?.dockerValue ?? null,
          },
          oomAction.resetContext
            ? 'Consecutive OOM threshold reached, auto-resetting session to break death loop'
            : 'Consecutive OOM threshold reached under the container memory cap, stopping retries',
        );
        clearSessionOomExits(oomKey);
        if (oomAction.resetContext) {
          await clearSessionRuntimeFiles(effectiveGroup.folder, agentId);
          deleteSession(effectiveGroup.folder, agentId);
        }
        await settleAgentDeterministicFailure(
          oomAction.noticeKey,
          oomAction.webType,
          oomAction.text,
          oomAction.terminalError,
        );
        return false;
      }
    } else {
      clearSessionOomExits(oomKey);
    }
    // Retry rounds stay quiet: the final failure is announced once by the
    // max-retries notice. The idle status ends the Web's waiting state.
    if (queue.willRetryAfterFailure(virtualJid)) {
      logger.warn(
        {
          chatJid,
          agentId,
          error: errorDetail,
          retry: queue.getRetryCount(virtualJid),
        },
        'Agent error (no reply sent), will retry silently with backoff',
      );
      broadcastStreamEvent(
        chatJid,
        {
          eventType: 'status',
          statusText: 'idle',
          turnId: inputTurnId,
          inputTurnId,
          sessionId: currentAgentSessionId,
        },
        agentId,
      );
    } else {
      sendSystemMessage(virtualChatJid, 'agent_error', errorDetail);
      pushWebTurnOutcome({
        agentId,
        kind: 'error',
        text: errorDetail,
        imSourceJid: replySourceImJid,
        automationRunId: automationTurns.runOf(inputTurnId),
      });
      failDelegatedWorkerRun(agentId, errorDetail);
    }
    return true;
  };

  /**
   * A deliberate stop/steer owns the superseded input: it must not be
   * rediscovered from DB history after the warm runner settles, and its Turn
   * closes now, not when that runner eventually exits.
   */
  const settleInterruptedAgentInput = async (
    inputTurnId: string,
    steered: boolean,
  ): Promise<void> => {
    commitCursor(inputTurnId);
    if (
      settleInterruptedChannelTurn(
        agentChannelTurnRuntimes,
        inputTurnId,
        steered
          ? 'Input superseded by explicit steer'
          : 'Input interrupted by explicit stop',
      )
    ) {
      await clearAgentProcessingIndicatorForInput(inputTurnId);
    }
  };

  // Recall stop: suppress the interrupted query's trailing stream output.
  let agentRecallSuppression = false;
  // Inputs settled as recalled: their late terminal outputs are bookkeeping
  // only and are never projected or delivered.
  const agentRecalledInputIds = new Set<string>();
  const settleAgentRecalledInput = async (messageId: string): Promise<void> => {
    let inputId = lastProcessed.id;
    for (const [key, runtime] of agentChannelTurnRuntimes) {
      if (runtime.inputTurnId === messageId) inputId = key;
    }
    agentRecalledInputIds.add(inputId);
    agentRecalledInputIds.add(messageId);
    // Late side effects of the withdrawn input must fail closed.
    const recalledScope = agentChannelOutboxScopesByInput.get(inputId);
    if (recalledScope) {
      activeChannelOutboxScopes.unbind(agentAdmissionKey, recalledScope);
      agentChannelOutboxScopesByInput.delete(inputId);
    }
    // Never touch a settled card: it may be an earlier input's answer.
    const projection =
      agentStreamingSessionsByInput.get(inputId) ??
      (agentStreamingSession &&
      streamingSessionJid &&
      !isStreamingSessionSettled(agentStreamingSession)
        ? { session: agentStreamingSession, jid: streamingSessionJid }
        : undefined);
    if (projection) {
      await discardRecalledStreamingCard({
        session: projection.session,
        // The agent registry key carries `#agent:`; delete through the
        // transport route of the recalled input.
        transportJid: replySourceImJid,
        logicalJid: virtualChatJid,
        recalledMessageId: messageId,
      });
      unregisterStreamingSession(projection.jid, projection.session);
      agentStreamingSessionsByInput.delete(inputId);
      if (projection.session === agentStreamingSession) {
        agentStreamingSession = undefined;
        activeAgentDurableCardLifecycle = undefined;
      }
    }
    agentStreamingAccText = '';
    clearStreamingSnapshot(virtualChatJid);
    agentInterruptFinalized = true;
    agentInterruptedInputId = inputId;
    commitCursor(inputId);
    settleInterruptedChannelTurn(
      agentChannelTurnRuntimes,
      inputId,
      'Input recalled by sender',
    );
    await clearAgentProcessingIndicatorForInput(inputId);
    logger.info(
      { chatJid, agentId, inputTurnId: inputId, messageId },
      'Settled a recalled input: card removed, turn cancelled, cursor committed',
    );
  };

  const handleAgentOutput = async (output: ContainerOutput) => {
    // A Runner holding its result for background work says it is alive. Only
    // the idle close starts over (the frame already reset the process
    // watchdog): it is no output, so stuck recovery's activity clock, the
    // turn trace, cards and Web never see it.
    if (output.backgroundHoldKeepalive) {
      resetIdleTimer();
      return;
    }
    if (output.backgroundTasksClosed) {
      finalizeSessionBackgroundTasksOnRunnerExit(virtualChatJid);
      return;
    }
    if (
      output.backgroundTaskEvent &&
      !output.streamEvent &&
      output.status === 'stream'
    ) {
      observeSessionBackgroundTaskStreamEvent(
        virtualChatJid,
        output.backgroundTaskEvent,
        effectiveGroup.executionMode,
        interactionMode,
      );
      return;
    }
    // #547: warm-lifecycle bookkeeping — mark activity, and flag query-idle on
    // a substantive result / interruption so the runner can be kept warm.
    queue.markRunnerActivity(virtualJid);
    if (isProviderQuotaControlOutput(output)) return;
    // Model output stamped with the query's id shows the CLI at work on the
    // input that opened it over IPC: that input's debt stops aging toward
    // the stuck-recovery ceiling.
    if (queue.markRunnerServingQuery(virtualJid, output.streamEvent)) {
      releaseHeldSteer(virtualJid);
    }
    const isInterruptStatus =
      output.status === 'stream' &&
      output.streamEvent?.eventType === 'status' &&
      output.streamEvent.statusText === 'interrupted';
    // Stuck recovery defers while the Runner holds its result for unsettled
    // background work. Only a result says so: publishResultCandidate always
    // sets a numeric pendingBgTasks (0 once settled); notices such as
    // compact_partial or an image rejection carry none and keep the hold. An
    // output that ends the SDK query releases it, since that work stops with
    // the query; a retried or next query reports its own. (A model-fallback
    // retry's own control frame never reaches here; its notice does.)
    if (
      output.status === 'success' &&
      typeof output.pendingBgTasks === 'number'
    ) {
      queue.markRunnerBackgroundHold(virtualJid, output.pendingBgTasks > 0);
    } else if (
      isInterruptStatus ||
      output.providerFailure ||
      output.sourceKind === 'provider_fallback_notice' ||
      output.sourceKind === 'overflow_partial'
    ) {
      queue.markRunnerBackgroundHold(virtualJid, false);
    }
    bindRunnerActiveIpcCoverage(virtualJid, output.activeIpcReceipts);
    const isUsageEvent =
      output.status === 'stream' && output.streamEvent?.eventType === 'usage';
    const outputTurnId = output.turnId || output.streamEvent?.turnId;
    let suppressSupersededOutput =
      !isInterruptStatus &&
      !isUsageEvent &&
      steeringTransitions.shouldSuppressOutput(virtualChatJid, outputTurnId);
    if (suppressSupersededOutput && output.queryIdle === true) {
      resolveSteeringInterrupt(virtualChatJid, outputTurnId);
      suppressSupersededOutput = steeringTransitions.shouldSuppressOutput(
        virtualChatJid,
        outputTurnId,
      );
    }
    if (suppressSupersededOutput && output.queryIdle !== true) {
      if (output.inputTurnCompleted) {
        automationTurns.settleInterrupted(output, lastProcessed.id, 'steer');
      }
      logger.info(
        {
          chatJid,
          agentId,
          virtualChatJid,
          turnId: outputTurnId,
          status: output.status,
          eventType: output.streamEvent?.eventType,
        },
        'Superseded agent turn output suppressed during steer transition',
      );
      return;
    }
    // An earlier turn was stopped, not this one: if the runner dies here, the
    // cleanup must save what this turn wrote and must not call it stopped.
    if (
      agentInterruptedInputId !== null &&
      output.inputTurnId &&
      output.inputTurnId !== agentInterruptedInputId
    ) {
      agentInterruptedInputId = null;
      agentStreamInterrupted = false;
      agentStreamSteered = false;
      agentInterruptFinalized = false;
    }
    // The only input of this run was recalled: settle it first, then drop
    // the interrupted query's trailing stream output until it ends so no
    // card is created after the stop.
    const recallStop = takeRecallStop(
      virtualChatJid,
      (messageId) =>
        messageId === lastProcessed.id ||
        missedMessages.some((message) => message.id === messageId) ||
        [...agentChannelTurnRuntimes.values()].some(
          (runtime) => runtime.inputTurnId === messageId,
        ),
    );
    if (recallStop) {
      agentRecallSuppression = true;
      await settleAgentRecalledInput(recallStop.messageId);
    }
    const recallQueryEnding =
      agentRecallSuppression &&
      (isInterruptStatus ||
        output.queryIdle === true ||
        output.status !== 'stream');
    const recallSuppressed = agentRecallSuppression && !recallQueryEnding;
    // Usage is the API cost the interrupted query already spent: always
    // billed, never projected onto a card.
    if (recallSuppressed && !isUsageEvent) return;
    if (recallQueryEnding) agentRecallSuppression = false;
    if (
      !suppressSupersededOutput &&
      !recallSuppressed &&
      !recallQueryEnding &&
      !output.providerFailure &&
      output.status !== 'closed'
    ) {
      await activateAgentProjectionForInput(output.inputTurnId);
    }
    if (
      output.queryIdle === true ||
      (output.status === 'stream' &&
        output.streamEvent?.eventType === 'status' &&
        output.streamEvent.statusText === 'interrupted' &&
        output.queryIdle !== false)
    ) {
      const preserveIpcDebt =
        output.sourceKind === 'truncation_continue' ||
        output.sourceKind === 'auto_continue';
      queue.markRunnerQueryIdle(virtualJid, { preserveIpcDebt });
    }

    // #549: a provider switch surfaced as a failure clears the agent session so
    // the next turn starts fresh on the newly-selected provider.
    //
    // Only when a switch can actually happen. Transient and config failures
    // judged no account at all, and a single-provider pool has nothing to switch
    // to — clearing the session there just destroys the conversation for nothing.
    if (
      output.providerFailure &&
      resolveProviderFailureClass(output) === 'account' &&
      willClearSessionOnProviderSwitch(
        effectiveGroup.folder,
        agentId,
        agentProfile?.model_config_id,
        agentProfile?.model,
      )
    ) {
      try {
        deleteSession(effectiveGroup.folder, agentId);
        currentAgentSessionId = undefined;
      } catch (err) {
        logger.warn(
          { err, chatJid, agentId, folder: effectiveGroup.folder },
          'Failed to clear agent session after provider failure',
        );
      }
    }

    // Container drained/_closed the in-flight query — remember it so the finally
    // block finalizes the card (the message will be retried) instead of leaving
    // a zombie 生成中 card.
    if (output.status === 'closed') agentClosed = true;

    // Track session
    if (
      output.newSessionId &&
      output.status !== 'error' &&
      !output.providerFailure
    ) {
      setSession(effectiveGroup.folder, output.newSessionId, agentId, {
        agentProfileId: agentProfile?.id,
        agentProfileVersion: agentProfile?.version,
        identityHash: agentProfile?.identity_hash,
      });
      setSessionInteractionMode(
        effectiveGroup.folder,
        agentId,
        interactionMode,
      );
      currentAgentSessionId = output.newSessionId;
    }
    if (output.inputTurnCompleted === true) {
      void broadcastContextUsage(effectiveGroup.folder, agentId);
    }

    if (
      output.status !== 'stream' &&
      agentRecalledInputIds.has(output.inputTurnId ?? activeAgentInputTurnId)
    ) {
      // The SDK finished before the recall interrupt landed: settle the
      // lifecycle, but the withdrawn input's answer is never delivered.
      if (output.inputTurnCompleted) markAgentOutputSettled(output);
      logger.info(
        { chatJid, agentId, turnId: outputTurnId, status: output.status },
        'Dropped the terminal output of a recalled input',
      );
      return;
    }

    if (suppressSupersededOutput) {
      automationTurns.settleInterrupted(output, lastProcessed.id, 'steer');
      if (output.inputTurnCompleted) markAgentOutputSettled(output);
      commitCursor(output.inputTurnId ?? activeAgentInputTurnId);
      logger.info(
        {
          chatJid,
          agentId,
          virtualChatJid,
          turnId: outputTurnId,
          status: output.status,
        },
        'Superseded agent terminal projection suppressed after lifecycle settlement',
      );
      return;
    }

    // Stream events
    if (output.status === 'stream' && output.streamEvent) {
      if (output.streamEvent.workflowRun) {
        const run = output.streamEvent.workflowRun;
        activeAgentWorkflowRuns = [
          ...activeAgentWorkflowRuns.filter(
            (item) => item.taskId !== run.taskId,
          ),
          run,
        ];
        if (run.status !== 'running') {
          completedAgentWorkflowRuns = [
            ...completedAgentWorkflowRuns.filter(
              (item) => item.taskId !== run.taskId,
            ),
            run,
          ];
        }
      }
      // ── 截断续写触顶信号（机器标记，不广播不展示）──
      if (
        output.streamEvent.eventType === 'status' &&
        output.streamEvent.statusText === TRUNCATION_EXHAUSTED_STATUS
      ) {
        if (heldAgentParts.length > 0) {
          finalizeHeldAgentDbMessage(
            '自动续写未能完成（上游连续断流），以上为已生成内容',
            'truncated',
          );
          heldAgentParts = [];
          if (agentStreamingSession?.isActive()) {
            await agentStreamingSession
              .abort('自动续写未能完成（上游连续断流），以上为已生成内容')
              .catch(() => {});
          }
        }
        return;
      }
      let usageProjectionEvent: StreamEvent | undefined;
      // Keep live Web/Feishu cost on the same Kaboo ledger authority as the
      // persisted usage page. Only raw events enter the accounting ledger.
      if (
        output.streamEvent.eventType === 'usage' &&
        output.streamEvent.usage
      ) {
        try {
          const accounting = writeUsageRecords({
            userId:
              effectiveGroup.created_by ||
              registeredGroups[chatJid]?.created_by ||
              'system',
            groupFolder: effectiveGroup.folder,
            agentId,
            messageId: agentInputUsageProjection.messageId(output.inputTurnId),
            source: chatJid.split(':', 1)[0] || 'unknown',
            usage: output.streamEvent.usage,
          });
          output.streamEvent.usage.costUSD =
            accounting.providerEstimatedCostUSD;
          agentInputUsageProjection.record(
            output.inputTurnId,
            output.streamEvent.usage,
            accounting,
          );
          usageProjectionEvent = agentInputUsageProjection.event(
            output.inputTurnId,
            output.streamEvent,
          );
        } catch (err) {
          logger.warn(
            { err, chatJid, agentId },
            'Failed to normalize agent usage cost before stream delivery',
          );
        }
        const ledgerUsage = output.streamEvent.usage;
        const batchIndex = Math.max(0, ledgerUsage.batchIndex || 0);
        const batchCount = Math.max(1, ledgerUsage.batchCount || 1);
        if (batchIndex < batchCount - 1) return;
      }
      const agentStreamInputTurnId = output.inputTurnId ?? lastProcessed.id;
      // Native-message mode has no framework-owned Assistant answer lane.
      // Keeping hidden deltas out of the reducer also prevents a later empty
      // success from resurrecting them into the virtual Web conversation.
      const agentAnswerProjection = publishesFrameworkAnswer(interactionMode)
        ? (
            agentTurnOutputCoordinators.get(agentStreamInputTurnId) ??
            bindAgentTurnOutputCoordinator(agentStreamInputTurnId)
          ).reduceStreamEvent(output.streamEvent)
        : null;
      if (agentAnswerProjection?.visibleAnswerChanged) {
        agentStreamingAccText = agentAnswerProjection.visibleAnswerText;
        agentStreamingAccInputId = agentStreamInputTurnId;
      }
      const outputInputTurnId = resolveContainerOutputInputTurnId(
        output,
        lastProcessed.id,
      );
      const processVisibility = resolveProcessVisibility();
      // Every Web frame names the input it answers, the `turn_id` of the
      // final row: a warm turn's presentation `turnId` is the Runner's own,
      // so it alone cannot pair the live card with its final.
      const inputStreamEvent: StreamEvent = {
        ...output.streamEvent,
        inputTurnId: outputInputTurnId,
      };
      // The narration before a tool call goes out ahead of the call.
      for (const note of commentaryRelay.take(
        interactionMode,
        processVisibility,
        inputStreamEvent,
        outputInputTurnId,
      )) {
        broadcastStreamEvent(chatJid, note, agentId);
      }
      turnTraces.observe(outputInputTurnId, output.streamEvent);
      if (output.backgroundTaskEvent || output.streamEvent.parentToolUseId) {
        observeSessionBackgroundTaskStreamEvent(
          virtualChatJid,
          output.backgroundTaskEvent ?? output.streamEvent,
          effectiveGroup.executionMode,
          interactionMode,
        );
      }
      const webStreamEvent = projectSdkStreamEventForWeb(
        interactionMode,
        processVisibility,
        inputStreamEvent,
      );
      if (webStreamEvent) {
        if (webStreamEvent.eventType !== 'usage' || usageProjectionEvent) {
          broadcastStreamEvent(
            chatJid,
            usageProjectionEvent ?? webStreamEvent,
            agentId,
          );
        }
      }

      // ── Feed stream events into Feishu streaming card ──
      // Only an Assistant conversation ever has a provider card; a proactive
      // turn's process must never reach an IM channel.
      if (agentStreamingSession && publishesFrameworkAnswer(interactionMode)) {
        const se = output.streamEvent;
        if (agentAnswerProjection?.visibleAnswerChanged) {
          appendStreamingSessionAnswer(
            agentStreamingSession,
            heldAgentBaseText() + agentAnswerProjection.visibleAnswerText,
          );
        }
        if (se.eventType === 'usage') {
          const exactCard = output.inputTurnId
            ? agentStreamingSessionsByInput.get(output.inputTurnId)?.session
            : undefined;
          if (exactCard && usageProjectionEvent?.usage)
            void exactCard.patchUsageNote(usageProjectionEvent.usage);
        } else if (!(se.eventType === 'text_delta' && !se.parentToolUseId)) {
          feedStreamEventToCard(
            agentStreamingSession,
            se,
            heldAgentBaseText() + agentStreamingAccText,
            buildWebTraceUrl(
              effectiveGroup.folder,
              se.turnId || lastProcessed.id,
            ),
          );
        }
      }

      // ── 中断时立即保存已输出内容 ──
      if (
        output.streamEvent.eventType === 'status' &&
        output.streamEvent.statusText === 'interrupted'
      ) {
        const steered = resolveSteeringInterrupt(
          virtualChatJid,
          output.streamEvent.turnId || output.turnId,
        );
        agentStreamInterrupted = true;
        agentStreamSteered ||= steered;
        agentInterruptedInputId = output.inputTurnId ?? lastProcessed.id;
        // No terminal output follows this event: the turn's run ends here.
        automationTurns.settleInterrupted(
          output,
          lastProcessed.id,
          steered ? 'steer' : 'stop',
        );
        // Nor does a completion: the next delivered batch runs from here on.
        // The cold batch has no receipt; still registered, it is part of this
        // turn, alone or merged with inputs piped while the runner booted.
        activeAgentBuilderTurns.stopBatch(agentBuilderScope, [
          lastProcessed.id,
          ...ipcReceiptMessageIds(output),
        ]);
        if (!steered) {
          // Structured stop marker on the card (startup repair trusts only
          // this, never the visible "已停止" text).
          agentChannelTurnRuntimes
            .get(output.inputTurnId ?? activeAgentInputTurnId)
            ?.markExplicitStopRequested();
        }
        // 引导是正常换向：干净收束已有内容；显式停止才显示中性停止状态。
        if (heldAgentParts.length > 0) {
          const heldText = heldAgentParts.join(HELD_TURN_DIVIDER);
          finalizeHeldAgentDbMessage(
            steered ? null : '已停止',
            'interrupted',
            false,
          );
          heldAgentParts = [];
          if (agentStreamingSession?.isActive()) {
            if (steered) {
              await agentStreamingSession.complete(heldText).catch(() => {});
            } else {
              await agentStreamingSession.abort('已停止').catch(() => {});
            }
          }
        }
        if (
          publishesFrameworkAnswer(interactionMode) &&
          !isCursorCommitted(output.inputTurnId ?? activeAgentInputTurnId)
        ) {
          const interruptedText = steered
            ? buildSteeredReply(agentStreamingAccText)
            : buildStoppedReply(agentStreamingAccText);
          try {
            if (agentStreamingSession?.isActive()) {
              if (steered) {
                await agentStreamingSession
                  .complete(agentStreamingAccText)
                  .catch(() => {});
              } else {
                await agentStreamingSession.abort('已停止').catch(() => {});
              }
            }
            if (interruptedText) {
              const msgId = crypto.randomUUID();
              const timestamp = new Date().toISOString();
              ensureChatExists(virtualChatJid);
              const tokenUsage = agentInputUsageProjection.snapshot(
                output.inputTurnId,
              );
              const persistedMsgId = storeMessageDirect(
                msgId,
                virtualChatJid,
                'happyclaw-agent',
                ASSISTANT_NAME,
                interruptedText,
                timestamp,
                true,
                {
                  tokenUsage: tokenUsage
                    ? JSON.stringify(tokenUsage)
                    : undefined,
                  meta: {
                    turnId: output.inputTurnId || lastProcessed.id,
                    sessionId:
                      output.streamEvent.sessionId || currentAgentSessionId,
                    sourceKind: 'interrupt_partial',
                    finalizationReason: 'interrupted',
                  },
                },
              );
              if (tokenUsage)
                updateLatestMessageTokenUsage(
                  virtualChatJid,
                  JSON.stringify(tokenUsage),
                  persistedMsgId,
                  tokenUsage.costUSD,
                );
              if (output.inputTurnId) {
                agentInputUsageProjection.bindMessage(
                  output.inputTurnId,
                  persistedMsgId,
                );
              }
              broadcastNewMessage(
                virtualChatJid,
                {
                  id: persistedMsgId,
                  chat_jid: virtualChatJid,
                  sender: 'happyclaw-agent',
                  sender_name: ASSISTANT_NAME,
                  content: interruptedText,
                  timestamp,
                  is_from_me: true,
                  token_usage: tokenUsage
                    ? JSON.stringify(tokenUsage)
                    : undefined,
                  has_trace:
                    turnTraces.persist({
                      chatJid: virtualChatJid,
                      inputId: resolveContainerOutputInputTurnId(
                        output,
                        lastProcessed.id,
                      ),
                      turnId: output.inputTurnId || lastProcessed.id,
                    }) || undefined,
                  turn_id: output.inputTurnId || lastProcessed.id,
                  session_id:
                    output.streamEvent.sessionId || currentAgentSessionId,
                  sdk_message_uuid: null,
                  source_kind: 'interrupt_partial',
                  finalization_reason: 'interrupted',
                },
                agentId,
              );
            }
            agentInterruptFinalized = true;
            clearStreamingSnapshot(virtualChatJid);
            agentStreamingAccText = '';
            await settleInterruptedAgentInput(
              output.inputTurnId ?? activeAgentInputTurnId,
              steered,
            );
          } catch (err) {
            logger.warn(
              { err, chatJid, agentId },
              'Failed to save interrupted agent text on status event',
            );
          }
        }
        if (!publishesFrameworkAnswer(interactionMode)) {
          keepProactiveProgress(
            resolveContainerOutputInputTurnId(output, lastProcessed.id),
            steered ? 'steered' : 'stopped',
          );
          const interruptedInputId =
            output.inputTurnId ?? activeAgentInputTurnId;
          // A turn of this run that failed waits for its retry, and one
          // stopped behind it runs again with it: the cursor must not pass.
          if (interruptedInputId === lastProcessed.id || !retryUnfinishedTurn) {
            // Inputs already waiting when the runner booted share its first
            // turn with the cold batch, and the turn is named after them.
            for (const inputId of new Set([
              lastProcessed.id,
              interruptedInputId,
            ])) {
              if (isCursorCommitted(inputId)) continue;
              // What it already sent stands; the user ended the turn, so the
              // runner's exit is no failure to report.
              proactiveAgentTailNoticesDelivered.add(inputId);
              await settleInterruptedAgentInput(inputId, steered);
            }
          }
        }
      }

      try {
        trackSubagentTaskEvent({
          laneJid: virtualChatJid,
          folder: effectiveGroup.folder,
          event: output.streamEvent,
          inputMessageId: () => subagentTaskInputMessageId(output),
          nonSubagentTaskIds,
        });
      } catch (err) {
        logger.warn(
          { err, chatJid, agentId, eventType: output.streamEvent.eventType },
          'Failed to checkpoint a sub-agent task event',
        );
      }

      // Persist token usage for agent conversations
      if (
        output.streamEvent.eventType === 'usage' &&
        output.streamEvent.usage
      ) {
        try {
          const messageId = agentInputUsageProjection.messageId(
            output.inputTurnId,
          );
          const total = agentInputUsageProjection.snapshot(output.inputTurnId);
          if (messageId && total)
            updateLatestMessageTokenUsage(
              virtualChatJid,
              JSON.stringify(total),
              messageId,
              total.costUSD,
            );
          // The usage event already updated quotas and balance; only the
          // realtime push to the owner's clients happens here.
          broadcastOwnerBillingUsage(effectiveGroup.created_by);
        } catch (err) {
          logger.warn(
            { err, chatJid, agentId },
            'Failed to persist agent conversation token usage',
          );
        }
      }

      // Reset idle timer on stream events so long-running tool calls
      // don't get killed while the agent is actively working.
      resetIdleTimer();
      return;
    }

    if (!publishesFrameworkAnswer(interactionMode) && !output.providerFailure) {
      const proactiveInputId = resolveContainerOutputInputTurnId(
        output,
        lastProcessed.id,
      );
      if (
        output.status === 'success' &&
        output.inputTurnCompleted === true &&
        automationTurns.runOf(proactiveInputId)
      ) {
        // Keep the SDK result for the run record and default summary. A
        // full-text notice can use the acknowledged send_message final even
        // when this SDK tail is empty or contains only <internal> blocks.
        const runFinalText = (
          output.proactiveFinalCandidate ??
          output.result ??
          ''
        ).trim();
        if (!isInternalOnlyAgentOutput(runFinalText)) {
          // Notices and run records show it as it is.
          automationTurns.recordResult(
            proactiveInputId,
            stripAgentInternalTags(runFinalText),
          );
        } else if (
          !agentTurnOutputCoordinators.get(proactiveInputId)
            ?.hasDeliveredUtterance
        ) {
          // It sent nothing either: nothing to report.
          automationTurns.markSilent(proactiveInputId);
        }
      } else if (output.proactiveFinalCandidate?.trim()) {
        // Strict delivery boundary: only send_message may create a
        // user-visible utterance.
        logSuppressedProactiveFinal(teamRole, {
          chatJid,
          agentId,
          inputTurnId: proactiveInputId,
          inputTurnCompleted: output.inputTurnCompleted === true,
        });
      }
      output.result = null;
      if (
        isProactiveControlPlaneSuccess({
          mode: interactionMode,
          status: output.status,
          providerFailure: output.providerFailure,
        })
      ) {
        if (output.inputTurnCompleted) {
          if (!(await completeAgentChannelRuntimesForOutput(output))) {
            throw new Error(
              'host_turn_settlement_failed: Proactive agent output did not reach a durable terminal state',
            );
          }
          const inputTurnId = resolveContainerOutputInputTurnId(
            output,
            lastProcessed.id,
          );
          commitCursor(inputTurnId);
          if (teamRole?.role === 'worker' && teamRole.origin === 'delegated') {
            settleDelegatedWorkerTurn(virtualChatJid, agentId, output);
          }
          finalizeProactiveAgentOutputCoordinators(output);
          persistProactiveTurnTrace(inputTurnId);
          broadcastStreamEvent(
            chatJid,
            {
              eventType: 'status',
              statusText: 'idle',
              turnId: output.inputTurnId ?? lastProcessed.id,
              inputTurnId,
              sessionId: currentAgentSessionId,
            },
            agentId,
          );
        }
        resetIdleTimer();
        // All successful Proactive outputs are lifecycle data. This covers
        // background-task interim results and SIGTERM session snapshots too.
        return;
      }
    }

    // Provider failures remain invisible while another healthy provider can
    // replay the durable input. Only pool exhaustion becomes a terminal reply.
    if (output.providerFailure) {
      const providerFailureInputId = resolveContainerOutputInputTurnId(
        output,
        lastProcessed.id,
      );
      rollbackIdleAgentCardReservation(providerFailureInputId);
      if (output.providerFailureTerminal !== true) {
        agentProviderFailoverPending = true;
        const parkedInputMessageId =
          admittedWarmAgentInputs.get(providerFailureInputId)?.inputMessageId ??
          output.ipcReceipts?.[output.ipcReceipts.length - 1]?.cursor?.id ??
          providerFailureInputId;
        retryUnfinishedTurn =
          output.providerUsageLimitResumeAt === undefined &&
          !healthyAgentCompletedInputTurns.has(providerFailureInputId);
        if (output.providerUsageLimitResumeAt !== undefined) {
          parkedForUsageLimitWait = true;
          // The input waits in the durable queue; its run is not over.
          automationTurns.forget(providerFailureInputId);
          await clearAgentProcessingIndicatorForInput(providerFailureInputId);
          agentUsageLimitWaitNote = parkInputForUsageLimitWait({
            laneJid: virtualChatJid,
            agentId,
            inputId: parkedInputMessageId,
            messageIds: usageLimitParkedMessageIds(
              virtualChatJid,
              output,
              missedMessages,
            ),
            replySourceImJid: replySourceImJid ?? null,
            turnScope: channelTurnScope(effectiveGroup.folder, agentId),
            presentation:
              interactionMode === 'proactive' ? 'native' : 'default',
          });
        }
        logger.warn(
          { chatJid, agentId, inputTurnId: providerFailureInputId },
          'Agent provider failure kept retryable for failover',
        );
        resetIdleTimer();
        return;
      }
      output.result = accountFailureNotice(output);
      automationTurns.settle(providerFailureInputId, {
        status: 'failed',
        error: output.result,
      });
      // No connection left (the usage-limit waits used up as well).
      failDelegatedWorkerRun(agentId, output.result);
      logger.warn(
        {
          chatJid,
          agentId,
        },
        'Provider failure surfaced to user',
      );
    }

    if (
      shouldResolveFrameworkPrimaryAnswer({
        mode: interactionMode,
        status: output.status,
        sourceKind: output.sourceKind,
        providerFailure: output.providerFailure,
      })
    ) {
      const resultInputTurnId = resolveContainerOutputInputTurnId(
        output,
        lastProcessed.id,
      );
      const projectionDecision = decideAssistantPrimaryProjection({
        canonicalInputTurnId: resultInputTurnId,
        status: output.status,
        result: output.result,
        sourceKind: output.sourceKind,
        inputTurnId: output.inputTurnId,
        ipcReceiptCount: output.ipcReceipts?.length,
        inputTurnCompleted: output.inputTurnCompleted,
        finalizationReason: output.finalizationReason,
        pendingBgTasks: output.pendingBgTasks,
        sdkMessageUuid: output.sdkMessageUuid,
        primaryAlreadyProjected:
          agentGenuineReplyDeliveredByInput.get(resultInputTurnId) === true,
        anyReplyProjected:
          agentAnyReplyProjectedByInput.get(resultInputTurnId) === true,
      });
      if (!projectionDecision.project) {
        output.result = null;
        if (output.inputTurnCompleted) {
          if (!(await completeAgentChannelRuntimesForOutput(output))) {
            throw new Error(
              'host_turn_settlement_failed: lifecycle-only agent output did not reach a durable terminal state',
            );
          }
          commitCursor(resultInputTurnId);
        }
        logger.info(
          {
            chatJid,
            agentId,
            inputTurnId: resultInputTurnId,
            reason: projectionDecision.reason,
          },
          'Conversation Assistant terminal output handled as lifecycle-only',
        );
        resetIdleTimer();
        return;
      }
      const coordinator =
        agentTurnOutputCoordinators.get(resultInputTurnId) ??
        bindAgentTurnOutputCoordinator(resultInputTurnId);
      output.result = coordinator.resolvePrimaryAnswer(output.result).text;
    }

    // Agent reply
    if (output.result) {
      const outputAgentScope = agentScopeForOutput(output);
      if (outputAgentScope.rejected) {
        hadError = true;
        logger.error(
          { chatJid, agentId, inputTurnId: outputAgentScope.inputId },
          'Suppressing agent output for a warm input that failed durable admission',
        );
        return;
      }
      const outputAgentCardProjection = agentStreamingSessionsByInput.get(
        outputAgentScope.inputId,
      );
      const outputAgentStreamingSession = outputAgentCardProjection?.session;
      const outputAgentReplySourceJid = resolveOutputChannelReplySource({
        inputTurnId: outputAgentScope.inputId,
        initialInputTurnId: lastProcessed.id,
        initialSourceJid: initialAgentReplySourceImJid,
        scopeSourceJid: outputAgentScope.scope?.sourceJid,
        admittedInput: admittedWarmAgentInputs.get(outputAgentScope.inputId),
      });
      if (outputAgentReplySourceJid && !outputAgentScope.scope) {
        hadError = true;
        logger.error(
          { chatJid, agentId, inputTurnId: outputAgentScope.inputId },
          'Suppressing agent IM output without an exact durable turn scope',
        );
        return;
      }
      const raw =
        typeof output.result === 'string'
          ? output.result
          : JSON.stringify(output.result);
      let text = stripAgentInternalTags(raw);
      if (
        output.sourceKind === 'overflow_partial' ||
        output.sourceKind === 'compact_partial'
      ) {
        // Spawn agents are fire-and-forget: context compression is an internal
        // detail. Don't append the "上下文压缩中" suffix — it confuses users
        // seeing the Feishu card suddenly change to a warning.
        if (agent.kind !== 'spawn') {
          text = buildOverflowPartialReply(text);
        }
      }
      // Suppress system-maintenance noise from auto_continue outputs (issue #275).
      // Short acknowledgements ("OK", "已更新 CLAUDE.md") that leak from the
      // compaction pipeline are dropped; substantive continuations pass through.
      if (
        output.sourceKind === 'auto_continue' &&
        isSystemMaintenanceNoise(text)
      ) {
        logger.info(
          { chatJid, agentId, textLen: text.length },
          'auto_continue output suppressed (system maintenance noise)',
        );
        return;
      }
      if (
        !text &&
        output.status === 'success' &&
        output.inputTurnCompleted === true &&
        (output.pendingBgTasks ?? 0) === 0 &&
        isGenuineReplyResult({
          holdReason: null,
          sourceKind: output.sourceKind,
          finalizationReason: output.finalizationReason,
        }) &&
        automationTurns.runOf(outputAgentScope.inputId) !== null &&
        // No earlier answer or held checkpoint of this input is on display.
        agentAnyReplyProjectedByInput.get(outputAgentScope.inputId) !== true &&
        heldAgentDbMsgId === null &&
        heldAgentParts.length === 0 &&
        isInternalOnlyAgentOutput(raw)
      ) {
        // An automation run whose final is nothing but <internal> blocks has
        // finished without an answer. There is no reply to deliver, so
        // nothing below would settle the turn: the runner would stay warm
        // until the idle timeout and the run would be recorded as
        // interrupted. Settle it now.
        //
        // A run that said nothing at all had nothing to report: a quiet
        // success. One that spoke through send_message on the way (a patrol
        // raising a single finding) is an ordinary success without a result
        // text, unread and announced like any other.
        if (
          !agentTurnOutputCoordinators.get(outputAgentScope.inputId)
            ?.hasDeliveredUtterance
        ) {
          automationTurns.markSilent(outputAgentScope.inputId);
        }
        if (outputAgentCardProjection) {
          // A run answering on an IM route may have a card or a progress
          // message up. There is no answer to lose, so a refused close is
          // only logged.
          const { session, jid } = outputAgentCardProjection;
          await closeStreamingSessionWithoutAnswer(
            session,
            getChannelType(outputAgentReplySourceJid ?? ''),
          ).catch((err) => {
            logger.warn(
              { err, chatJid, agentId, inputTurnId: outputAgentScope.inputId },
              'Could not close the card of a silent automation run',
            );
          });
          unregisterStreamingSession(jid, session);
          agentStreamingSessionsByInput.delete(outputAgentScope.inputId);
          if (session === agentStreamingSession) {
            agentStreamingSession = undefined;
            activeAgentDurableCardLifecycle = undefined;
          }
        }
        if (
          !(await completeAgentChannelRuntimesForOutput(output, {
            silent: true,
          }))
        ) {
          throw new Error(
            'host_turn_settlement_failed: silent automation final did not reach a durable terminal state',
          );
        }
        commitCursor(outputAgentScope.inputId);
        clearStreamingSnapshot(virtualChatJid);
        broadcastStreamEvent(
          chatJid,
          {
            eventType: 'status',
            statusText: 'idle',
            turnId: output.inputTurnId ?? lastProcessed.id,
            inputTurnId: outputAgentScope.inputId,
            sessionId: currentAgentSessionId,
          },
          agentId,
        );
        logger.info(
          { chatJid, agentId, inputTurnId: outputAgentScope.inputId },
          'Automation final was <internal>-only; run settled without a reply',
        );
        resetIdleTimer();
        return;
      }
      if (text) {
        // ── 挂起判定（消息级，与卡片存在性解耦）──
        const isPartialOutput =
          output.sourceKind === 'compact_partial' ||
          output.sourceKind === 'overflow_partial';
        const holdReason: 'bg_tasks' | 'truncated' | null =
          output.finalizationReason === 'truncated' || isPartialOutput
            ? 'truncated'
            : (output.pendingBgTasks ?? 0) > 0
              ? 'bg_tasks'
              : null;
        if (!holdReason) text = stripRedundantCompletionPreamble(text);
        // Retain only business content in the held accumulator. The visible
        // checkpoint may carry a progress notice, but the completed
        // truncation continuation must not include that obsolete notice.
        const heldPartText = text;
        // 状态提示追加进正文（DB / Web / 卡片转录一致可见）
        if (output.finalizationReason === 'truncated') {
          text += '\n\n> ⚠️ 回复在生成中被上游截断，正在自动续写…';
        } else if ((output.pendingBgTasks ?? 0) > 0) {
          text += `\n\n> ⏳ ${output.pendingBgTasks} 个后台任务运行中，完成后将继续汇总`;
        }
        const occupiesPrimarySlot = occupiesPrimaryReplyDeliverySlot(
          output.sourceKind,
        );
        const isFirstReply = !(
          agentReplySentByInput.get(outputAgentScope.inputId) ?? false
        );
        // ── 挂起序列 DB 合并：全渠道一条回复 ──
        // 序列内所有 turn 复用第一个 held turn 的消息 id 与 turnId，
        // INSERT OR REPLACE 覆盖同一行，正文为按时间序拼接的全量内容；
        // Web 端按消息 id 原地替换气泡。覆盖时该行移到序号末尾，
        // 漏收广播、按 afterSequence 补拉的页面也能读到新正文。
        const heldBaseForDb = heldAgentBaseText();
        const inHeldSeq = holdReason !== null || heldAgentDbMsgId !== null;
        const msgId = heldAgentDbMsgId ?? crypto.randomUUID();
        // Keep progress visible while held, then replace it with the final
        // answer so process narration never becomes part of the conclusion.
        const dbText = resolveHeldReplyDbText({
          heldBaseText: heldBaseForDb,
          text,
          sourceKind: output.sourceKind,
          holdReason,
          wasInHeldSequence: heldAgentDbTurnId !== null,
        });
        const dbTurnId = inHeldSeq
          ? heldAgentDbTurnId || outputAgentScope.inputId
          : outputAgentScope.inputId;
        lastAgentReplyText = dbText;
        if (
          output.status === 'success' &&
          isGenuineReplyResult({
            holdReason,
            sourceKind: output.sourceKind,
            finalizationReason: output.finalizationReason,
          })
        ) {
          automationTurns.recordResult(dbTurnId, dbText);
        }
        const timestamp = new Date().toISOString();
        ensureChatExists(virtualChatJid);
        const tokenUsage = agentInputUsageProjection.snapshot(
          outputAgentScope.inputId,
        );
        const persistedMsgId = storeMessageDirect(
          msgId,
          virtualChatJid,
          'happyclaw-agent',
          ASSISTANT_NAME,
          dbText,
          timestamp,
          true,
          {
            tokenUsage: tokenUsage ? JSON.stringify(tokenUsage) : undefined,
            meta: {
              turnId: dbTurnId,
              sessionId: output.sessionId || currentAgentSessionId,
              sdkMessageUuid: output.sdkMessageUuid,
              sourceKind: output.sourceKind || 'sdk_final',
              finalizationReason: output.finalizationReason || 'completed',
            },
            resequenceReplacedReply: true,
          },
        );
        if (tokenUsage)
          updateLatestMessageTokenUsage(
            virtualChatJid,
            JSON.stringify(tokenUsage),
            persistedMsgId,
            tokenUsage.costUSD,
          );
        agentInputUsageProjection.bindMessage(
          outputAgentScope.inputId,
          persistedMsgId,
        );
        if (holdReason) {
          heldAgentDbMsgId = persistedMsgId;
          heldAgentDbTurnId = dbTurnId;
        } else {
          heldAgentDbMsgId = null;
          heldAgentDbTurnId = null;
        }
        // Decided before the announcement, which says whether it is pushed.
        const replyPush = isGenuineReplyResult({
          holdReason,
          sourceKind: output.sourceKind,
          finalizationReason: output.finalizationReason,
        })
          ? webTurnPushNotice({
              agentId,
              kind: output.status === 'error' ? 'error' : 'reply',
              text: dbText,
              imSourceJid: outputAgentReplySourceJid ?? null,
              automationRunId: automationTurns.runOf(outputAgentScope.inputId),
            })
          : null;
        broadcastNewMessage(
          virtualChatJid,
          {
            id: persistedMsgId,
            chat_jid: virtualChatJid,
            sender: 'happyclaw-agent',
            sender_name: ASSISTANT_NAME,
            content: dbText,
            timestamp,
            is_from_me: true,
            token_usage: tokenUsage ? JSON.stringify(tokenUsage) : undefined,
            has_trace:
              turnTraces.persist({
                chatJid: virtualChatJid,
                inputId: outputAgentScope.inputId,
                turnId: dbTurnId,
                keep: !!holdReason,
              }) || undefined,
            turn_id: dbTurnId,
            session_id: output.sessionId || currentAgentSessionId,
            sdk_message_uuid: output.sdkMessageUuid ?? null,
            source_kind: output.sourceKind || 'sdk_final',
            finalization_reason: output.finalizationReason || 'completed',
            workflow_runs: holdReason
              ? activeAgentWorkflowRuns
              : completedAgentWorkflowRuns,
            ...(replyPush ? { web_push: true } : {}),
          },
          agentId,
        );
        // Persistence/Web projection is independent from physical IM ACK.
        // A held Feishu card deliberately has no final delivery ACK yet, but
        // its canonical DB/Web checkpoint must still block a trailing
        // session-only success from resurrecting the same SDK candidate.
        agentAnyReplyProjectedByInput.set(outputAgentScope.inputId, true);
        if (replyPush) void notifyWebTurn(replyPush);
        if (!holdReason) {
          activeAgentWorkflowRuns = [];
          completedAgentWorkflowRuns = [];
        }

        // Async LLM title upgrade after the first substantive reply.
        if (
          occupiesPrimarySlot &&
          isFirstReply &&
          agent.kind === 'conversation'
        ) {
          const fresh = getAgent(agentId);
          if (fresh?.title_source === 'auto_pending') {
            void generateAndApplyLLMTitle(agentId, chatJid, virtualChatJid);
          }
        }

        const localImagePaths = extractLocalImImagePaths(
          text,
          effectiveGroup.folder,
          agentId,
        );

        // ── Complete or hold Feishu streaming card, or fall back to static ──
        let streamingCardHandledIM = false;
        let agentCardAttachmentsDelivered = true;
        let agentStaticImDelivered = false;
        let agentStreamingCardDeliveryUncertain = false;
        // Static fallback text: the whole reply, or only what a refused
        // card never showed.
        let agentStaticFallbackText = text;
        let agentStaticReplacesRefusedCard = false;
        let agentRefusedCardUncertainCause: unknown;
        let pendingAgentCardCompletion:
          | NonNullable<typeof outputAgentStreamingSession>
          | undefined;
        if (holdReason) {
          // 挂起：不定稿，正文进 heldAgentParts，有卡片则状态行提示，后续
          // turn 的流式增量继续追加到同一张卡（Sub 路径 session 本就不轮换）。
          heldAgentParts.push(heldPartText);
          agentStreamingAccText = '';
          if (outputAgentStreamingSession?.isActive()) {
            streamingCardHandledIM = true;
            const holdNote =
              holdReason === 'truncated'
                ? '检测到上游断流，自动续写中…'
                : `${output.pendingBgTasks} 个后台任务运行中，完成后将继续汇总`;
            outputAgentStreamingSession.setSystemStatus(holdNote);
            if (
              outputAgentStreamingSession instanceof StreamingCardController
            ) {
              outputAgentStreamingSession.setHeldOpen(
                holdReason === 'bg_tasks' ? (output.pendingBgTasks ?? 0) : null,
              );
            }
          }
          logger.info(
            {
              chatJid,
              agentId,
              holdReason,
              pendingBgTasks: output.pendingBgTasks,
              heldParts: heldAgentParts.length,
              cardActive: streamingCardHandledIM,
            },
            'Agent reply held open (background tasks / truncation continue)',
          );
        } else if (
          occupiesPrimarySlot &&
          outputAgentStreamingSession?.isActive()
        ) {
          // Provisional only: DB/Web persistence above is durable, but the
          // provider card must remain active until every local attachment has
          // a physical, exact-turn Outbox ACK.
          pendingAgentCardCompletion = outputAgentStreamingSession;
          streamingCardHandledIM = true;
        }

        // Provider cards cannot embed local filesystem images. Deliver each
        // attachment through the same exact input Turn Outbox and require all
        // physical ACKs before the Turn/cursor may complete.
        if (
          streamingCardHandledIM &&
          localImagePaths.length > 0 &&
          outputAgentReplySourceJid
        ) {
          for (
            let imageIndex = 0;
            imageIndex < localImagePaths.length;
            imageIndex++
          ) {
            const imagePath = localImagePaths[imageIndex];
            try {
              if (!outputAgentScope.scope) {
                agentCardAttachmentsDelivered = false;
                logger.error(
                  { chatJid, agentId, imagePath },
                  'Suppressed agent card image without an exact durable turn scope',
                );
                continue;
              }
              const imageBuffer = await fs.promises.readFile(imagePath);
              if (
                imageAlreadyDeliveredInTurn(outputAgentScope.scope, imageBuffer)
              ) {
                continue;
              }
              const delivered = await sendTaskImageWithRetry(
                outputAgentReplySourceJid,
                imageBuffer,
                detectImageMimeType(imageBuffer),
                undefined,
                path.basename(imagePath),
                {
                  scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
                  scopeToken: outputAgentScope.scope.token,
                  operationKey: `agent-streaming-card-image:${outputAgentScope.inputId}:${imageIndex}`,
                  ordinalSlot: `agent-streaming-card-image:${imageIndex}`,
                },
              );
              if (!delivered) agentCardAttachmentsDelivered = false;
            } catch (error) {
              agentCardAttachmentsDelivered = false;
              logger.warn(
                { error, chatJid, agentId, imagePath },
                'Agent streaming-card image delivery failed',
              );
            }
          }
        }

        if (pendingAgentCardCompletion) {
          const cardFinalization = await finalizeChannelCardAfterDelivery(
            pendingAgentCardCompletion,
            dbText,
            agentCardAttachmentsDelivered,
            agentCardAttachmentsDelivered
              ? '回复投递未确认，已切换为消息发送'
              : '附件投递未确认，已切换为消息发送',
          );
          const cardCompleted = cardFinalization.acknowledged;
          const refusedAgentCardText = cardCompleted
            ? undefined
            : feishuCardStaticFallbackText(cardFinalization.error);
          if (refusedAgentCardText !== undefined) {
            agentStaticFallbackText = refusedAgentCardText;
            agentStaticReplacesRefusedCard = true;
            agentRefusedCardUncertainCause = feishuCardUncertainCause(
              cardFinalization.error,
            );
          }
          if (cardCompleted) {
            heldAgentParts = [];
          } else if (cardFinalization.error) {
            agentStreamingCardDeliveryUncertain =
              classifyImSendFailure(cardFinalization.error) === 'uncertain';
            const fenced = outputAgentScope.scope
              ? await persistUncertainStreamingDelivery({
                  scope: outputAgentScope.scope,
                  operationKey: `agent-streaming-card-final:${agentId}:${outputAgentScope.inputId}`,
                  payload: {
                    role: 'agent_primary_stream_final',
                    contentHash: crypto
                      .createHash('sha256')
                      .update(dbText)
                      .digest('hex'),
                  },
                  error: cardFinalization.error,
                })
              : null;
            logger.warn(
              {
                err: cardFinalization.error,
                chatJid,
                agentId,
                agentStreamingCardDeliveryUncertain,
                uncertaintyPersisted: fenced?.status === 'uncertain',
              },
              agentStreamingCardDeliveryUncertain
                ? 'Agent streaming card final ACK is uncertain; fenced for manual reconciliation'
                : 'Agent streaming card final ACK was rejected; falling back to exact static delivery',
            );
            heldAgentParts = [];
          } else {
            logger.error(
              { chatJid, agentId, inputTurnId: outputAgentScope.inputId },
              'Agent streaming card remains unfinished because an attachment was not physically ACKed',
            );
          }
          streamingCardHandledIM =
            cardCompleted || agentStreamingCardDeliveryUncertain;
          if (cardCompleted) {
            agentStreamingSessionsByInput.delete(outputAgentScope.inputId);
            if (outputAgentStreamingSession === agentStreamingSession) {
              if (outputAgentCardProjection) {
                unregisterStreamingSession(
                  outputAgentCardProjection.jid,
                  outputAgentCardProjection.session,
                );
              }
              agentStreamingSession = undefined;
              activeAgentDurableCardLifecycle = undefined;
            }
          }
        }

        // A quiet automation run that escalated mid-turn still owes its IM
        // route the final answer; the Web copy is the delivery.
        const escalatedImRoute =
          !outputAgentReplySourceJid && !holdReason && isFirstReply
            ? automationTurns.takeEscalatedRoute(outputAgentScope.inputId)
            : null;
        if (
          escalatedImRoute &&
          (await sendImWithRetry(escalatedImRoute, text, localImagePaths))
        ) {
          automationTurns.recordDelivery(outputAgentScope.inputId, {
            routeJid: escalatedImRoute,
          });
        }

        if (
          outputAgentReplySourceJid &&
          !streamingCardHandledIM &&
          isFirstReply
        ) {
          // Only send the FIRST substantive reply to IM. Subsequent results
          // (SDK Task completions) are stored in DB but not spammed to IM.
          // A pending provider card already delivered every local attachment
          // above. Its safe text fallback must not replay that ACKed prefix.
          if (agentStaticReplacesRefusedCard) {
            // Marked before the send: recovery must never rewrite the body.
            agentChannelTurnRuntimes
              .get(outputAgentScope.inputId)
              ?.markStreamingCardStaticFallbackDelivered();
          }
          const agentStaticTextDelivered = await sendImWithRetry(
            outputAgentReplySourceJid,
            agentStaticFallbackText,
            pendingAgentCardCompletion ? [] : localImagePaths,
            outputAgentScope.scope
              ? {
                  scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
                  scopeToken: outputAgentScope.scope.token,
                  operationKey: `agent:${agentId}:${lastProcessed.id}:${output.sdkMessageUuid || crypto.createHash('sha256').update(text).digest('hex').slice(0, 24)}`,
                }
              : undefined,
          );
          agentStaticImDelivered =
            agentStaticTextDelivered && agentCardAttachmentsDelivered;
          // Mixed card failure: refused pages went out above; another page's
          // final state is unknown, so flag the reply as unconfirmed.
          if (
            agentRefusedCardUncertainCause !== undefined &&
            outputAgentScope.scope
          ) {
            await persistUncertainStreamingDelivery({
              scope: outputAgentScope.scope,
              operationKey: `agent-streaming-card-final-mixed:${agentId}:${outputAgentScope.inputId}`,
              payload: {
                role: 'agent_primary_stream_final_mixed',
                contentHash: crypto
                  .createHash('sha256')
                  .update(dbText)
                  .digest('hex'),
              },
              error: agentRefusedCardUncertainCause,
            });
          }
          if (agentStaticImDelivered) {
            logger.info(
              {
                chatJid,
                agentId,
                replySourceImJid: outputAgentReplySourceJid,
                sourceKind: output.sourceKind,
                textLen: text.length,
              },
              'Agent conversation: static IM message sent',
            );
          } else {
            logger.error(
              {
                chatJid,
                agentId,
                replySourceImJid,
                sourceKind: output.sourceKind,
                agentStaticTextDelivered,
                agentCardAttachmentsDelivered,
              },
              'Agent conversation: IM send failed after all retries, message lost',
            );
          }
        } else if (!replySourceImJid) {
          logger.debug(
            { chatJid, agentId, sourceKind: output.sourceKind },
            'Agent conversation: no replySourceImJid, skip IM delivery',
          );
        }

        const agentReplyDeliveryAcknowledged =
          !outputAgentReplySourceJid ||
          agentPhysicalDeliveryAckByInput.get(outputAgentScope.inputId) ===
            true ||
          (streamingCardHandledIM &&
            !agentStreamingCardDeliveryUncertain &&
            !holdReason &&
            agentCardAttachmentsDelivered) ||
          agentStaticImDelivered;
        if (agentReplyDeliveryAcknowledged && occupiesPrimarySlot) {
          const acknowledgedInputIds = output.ipcReceipts?.length
            ? output.ipcReceipts.map((receipt) => receipt.deliveryId)
            : [output.inputTurnId ?? lastProcessed.id];
          for (const inputId of acknowledgedInputIds) {
            if (holdReason) {
              agentNonTerminalDeliveryAckByInput.set(inputId, true);
            } else {
              agentPhysicalDeliveryAckByInput.set(inputId, true);
              if (outputAgentReplySourceJid) {
                automationTurns.recordDelivery(inputId, {
                  routeJid: outputAgentReplySourceJid,
                });
              }
            }
            // 挂起中的进度消息（后台任务未完成）不占用首条回复名额；
            // 否则无流式卡片的渠道（Telegram/QQ 等）会丢掉后续最终汇总。
            if (!holdReason) agentReplySentByInput.set(inputId, true);
            if (
              !holdReason &&
              isGenuineReplyResult({
                holdReason,
                sourceKind: output.sourceKind,
                finalizationReason: output.finalizationReason,
              })
            ) {
              agentGenuineReplyDeliveredByInput.set(inputId, true);
              agentTurnOutputCoordinators.get(inputId)?.markFinalized();
            }
          }
        }

        if (output.inputTurnCompleted) {
          if (!agentReplyDeliveryAcknowledged) {
            retryUnfinishedTurn = true;
            hadError = true;
            throw new Error(
              'host_turn_settlement_failed: final agent reply was not physically acknowledged',
            );
          }
          if (!(await completeAgentChannelRuntimesForOutput(output))) {
            throw new Error(
              'host_turn_settlement_failed: primary agent output did not reach a durable terminal state',
            );
          }
          commitCursor(
            resolveContainerOutputInputTurnId(output, lastProcessed.id),
          );
        }
        resetIdleTimer();

        // Per-turn snapshot cleanup (clearStreamingSnapshot after each
        // substantive reply). Sessions stay warm for IDLE_TIMEOUT; without this, refreshing the page during the warm window
        // restores a zombie「生成中」spinner from the stale agent snapshot. Skip
        // partials (intermediate compression outputs, not the final reply).
        if (
          !holdReason &&
          output.sourceKind !== 'overflow_partial' &&
          output.sourceKind !== 'compact_partial'
        ) {
          clearStreamingSnapshot(virtualChatJid);
        }

        // Spawn agents are fire-and-forget: close after first reply to free process slot.
        // Conversation agents stay warm and are reclaimed by IDLE_TIMEOUT — closing them
        // after every reply would cold-start the runner each turn (seconds in container mode).
        // A post-reply tool call that hangs is handled runner-side by the post-result
        // interrupt fallback, not by tearing down a warm conversation runner here.
        // Skip for overflow_partial/compact_partial — those are intermediate context
        // compression outputs, not the final result; closing now would kill the agent
        // before it finishes the actual task.
        if (
          agent.kind === 'spawn' &&
          text &&
          output.sourceKind !== 'overflow_partial' &&
          output.sourceKind !== 'compact_partial' &&
          // 有未 settle 的后台任务 / 截断待续写时不能关流——关流会连坐杀掉
          // 还在跑的任务（runner 侧同理保持 query 存活）。等最终 result 再关。
          (output.pendingBgTasks ?? 0) === 0 &&
          output.finalizationReason !== 'truncated'
        ) {
          logger.info(
            { agentId, chatJid },
            'Spawn agent replied, sending close signal',
          );
          queue.closeStdin(virtualChatJid);
        }
      }
    }

    if (output.status === 'error') {
      hadError = true;
      if (output.error) lastError = output.error;
    }
  };

  const wrappedOnOutput = async (output: ContainerOutput): Promise<void> => {
    const outputQueryId = queue.getActiveQueryId(virtualJid);
    try {
      await handleAgentOutput(output);
    } catch (err) {
      hadError = true;
      lastError = err instanceof Error ? err.message : String(err);
      retryUnfinishedTurn = true;
      throw err;
    }
    // A completed turn's text is settled. The warm runner's next turn starts
    // without any: one that ends before writing text of its own must not save
    // the previous answer again as its partial.
    if (
      output.inputTurnCompleted === true &&
      agentStreamingAccInputId === (output.inputTurnId ?? lastProcessed.id)
    ) {
      agentStreamingAccText = '';
    }
    // Match the main-runtime contract: IPC consumption becomes durable only
    // after every Host-side persistence/projection callback above has
    // completed. A thrown callback leaves these receipts replayable.
    if (output.ipcReceipts?.length && settlesIpcReceipts(output)) {
      queue.acknowledgeIpcDeliveries(
        virtualJid,
        output.ipcReceipts,
        commitIpcDeliveryReceipts,
      );
      // A continue the Runner runs on its own (compaction or truncation)
      // reports its query idle before these receipts are acknowledged, and
      // the queue keeps a query with unacknowledged IPC in flight. Ask again:
      // the query ends unless other IPC still waits for it. Any other idle
      // report has already ended its query.
      if (output.queryIdle === true && outputQueryId) {
        queue.markRunnerQueryIdle(virtualJid, {
          preserveIpcDebt: true,
          queryId: outputQueryId,
        });
      }
    }
  };

  ipcWatcherManager?.watchRuntime(effectiveGroup.folder, { agentId });
  try {
    agentChannelOutboxScope =
      agentChannelTurnRuntime &&
      replySourceImJid &&
      agentStreamingAddress &&
      agentStreamingAccountId
        ? bindChannelOutboxScope(
            channelTurnScope(effectiveGroup.folder, agentId),
            agentChannelTurnRuntime,
            {
              provider: agentStreamingAddress.provider,
              accountId: agentStreamingAccountId,
              sourceJid: replySourceImJid,
              chatId: agentStreamingAddress.externalChatId,
              rootId: agentStreamingAddress.rootMessageId,
              threadId: agentStreamingAddress.threadId,
            },
          )
        : undefined;
    if (agentChannelOutboxScope) {
      agentChannelOutboxScopesByInput.set(
        lastProcessed.id,
        agentChannelOutboxScope,
      );
    }
    const executionMode = effectiveGroup.executionMode || 'container';
    const feishuCliAccountId =
      executionMode === 'container'
        ? resolveFeishuCliBoundAccountId({
            channelContext: currentAgentChannelContext,
            workspaceChannelAccountId: effectiveGroup.channel_account_id,
          })
        : null;
    const onProcessCb = (
      proc: ChildProcess,
      identifier: string,
      selectedProviderId: string | null,
    ) => {
      const containerName = executionMode === 'container' ? identifier : null;
      queue.registerProcess(virtualJid, proc, {
        containerName,
        groupFolder: effectiveGroup.folder,
        displayName: identifier,
        agentId,
        selectedProviderId,
        feishuCliAccountId,
        interactionMode,
        onDeferredInterruptFailure: () => {
          clearSteeringInterrupt(virtualJid);
          dispatchQueuedFollowUpFamily(virtualJid);
        },
      });
    };

    const happyClawOwnerProfile = resolveHappyClawOwnerProfileForTurn({
      group: effectiveGroup,
      profile: agentProfile,
      turnId: lastProcessed.id,
      runtimeAgentId: agentId,
      runtimeAgentKind: agent.kind,
    });
    const happyClawOwnerProfileEnabled = isHappyClawOwnerProfileRuntimeEligible(
      {
        group: effectiveGroup,
        profile: agentProfile,
        runtimeAgentKind: agent.kind,
      },
    );
    const workMode = runnerWorkMode(
      agent,
      effectiveGroup.folder,
      missedMessages,
    );
    const containerInput: ContainerInput = {
      prompt,
      sessionId,
      turnId: lastProcessed.id,
      currentBatchMessageIds: missedMessages.map((message) => message.id),
      queryRunId: queue.getActiveQueryId(virtualJid) ?? undefined,
      groupFolder: effectiveGroup.folder,
      chatJid,
      interactionMode,
      currentSourceJid: currentAgentSourceJid,
      channelContext: currentAgentChannelContext,
      isHome,
      isAdminHome,
      agentBuilderEnabled:
        agent.kind === 'conversation' && agentProfile?.is_default === true,
      happyClawBootstrapPending:
        happyClawOwnerProfile?.onboarding.state === 'pending' ||
        happyClawOwnerProfile?.onboarding.state === 'claimed',
      happyClawOwnerProfile,
      happyClawOwnerProfileEnabled,
      agentId,
      agentName: agent.name,
      images: imagesForAgent,
      agentProfile: toRunnerAgentProfile(agentProfile),
      ...(teamRole ? { teamRole } : {}),
      ...(workMode ? { workMode } : {}),
    };

    // Write the groups snapshot
    const availableGroups = isAdminHome ? getAvailableGroups() : [];
    writeGroupsSnapshot(
      effectiveGroup.folder,
      agentId,
      isAdminHome,
      availableGroups,
    );

    const ownerHomeFolder = resolveOwnerHomeFolder(effectiveGroup);

    // A run cancelled while this batch was being prepared is not started.
    // Past this point a cancel finds the batch delivered and stops the query.
    const runnableInputs = runnableBatchInputs(
      virtualChatJid,
      missedMessages,
      agentChannelTurnRuntimes,
      commitCursor,
    );
    if (!runnableInputs) {
      await clearAgentProcessingIndicatorForInput(lastProcessed.id);
      return true;
    }
    if (runnableInputs !== missedMessages) {
      prompt =
        promptPreamble +
        formatMessages(runnableInputs, {
          knownMessageIds: knownReferencedMessageIds,
        });
    }
    let output: ContainerOutput;
    if (executionMode === 'host') {
      const currentOwner = effectiveGroup.created_by
        ? getUserById(effectiveGroup.created_by)
        : undefined;
      if (!canExecuteOnHost(currentOwner)) {
        logger.warn(
          {
            chatJid,
            agentId,
            groupFolder: effectiveGroup.folder,
            ownerId: effectiveGroup.created_by,
          },
          'Blocked host conversation execution for non-admin owner',
        );
        throw new Error(HOST_EXECUTION_FORBIDDEN_ERROR);
      }
      output = await runAgentWithModelFallback(
        runHostAgent,
        effectiveGroup,
        containerInput,
        onProcessCb,
        wrappedOnOutput,
        ownerHomeFolder,
      );
    } else {
      output = await runAgentWithModelFallback(
        runContainerAgent,
        effectiveGroup,
        containerInput,
        onProcessCb,
        wrappedOnOutput,
        ownerHomeFolder,
      );
    }

    runnerClosedBySteer =
      output.status === 'closed' &&
      steeringTransitions.consumeRunnerClose(
        virtualChatJid,
        output.turnId || activeAgentInputTurnId,
      );
    if (runnerClosedBySteer) {
      agentClosed = false;
      agentStreamInterrupted = true;
      agentStreamSteered = true;
      automationTurns.settleInterrupted({}, activeAgentInputTurnId, 'steer');
      commitCursor(activeAgentInputTurnId);
      retryUnfinishedTurn = false;
      queue.markRunnerQueryIdle(virtualJid);
      logger.info(
        { chatJid, agentId, inputTurnId: activeAgentInputTurnId },
        'Conversation agent close resolved as a clean steer transition',
      );
    }

    // Finalize session
    if (
      output.newSessionId &&
      output.status !== 'error' &&
      !output.providerFailure
    ) {
      setSession(effectiveGroup.folder, output.newSessionId, agentId, {
        agentProfileId: agentProfile?.id,
        agentProfileVersion: agentProfile?.version,
        identityHash: agentProfile?.identity_hash,
      });
      setSessionInteractionMode(
        effectiveGroup.folder,
        agentId,
        interactionMode,
      );
    }

    // 不可恢复的转录错误（如超大图片/MIME 错配被固化在会话历史中）
    const errorForReset = [lastError, output.error].filter(Boolean).join(' ');
    if (
      (output.status === 'error' || hadError) &&
      errorForReset.includes('unrecoverable_transcript:')
    ) {
      const detail = (lastError || output.error || '').replace(
        /.*unrecoverable_transcript:\s*/,
        '',
      );
      logger.warn(
        { chatJid, agentId, folder: effectiveGroup.folder, error: detail },
        'Unrecoverable transcript error in conversation agent, auto-resetting session',
      );

      await clearSessionRuntimeFiles(effectiveGroup.folder, agentId);
      try {
        deleteSession(effectiveGroup.folder, agentId);
      } catch (err) {
        logger.error(
          { chatJid, agentId, folder: effectiveGroup.folder, err },
          'Failed to clear agent session state during auto-reset',
        );
      }

      await settleAgentDeterministicFailure(
        'unrecoverable-transcript',
        'context_reset',
        `会话已自动重置：${detail}`,
        `Unrecoverable transcript reset: ${detail}`,
      );
    }
    if (output.status === 'error' || hadError) {
      await settleAgentConfigFailure(lastError || output.error || '');
    }

    // Only commit cursor if a reply was actually sent.  Without a reply the
    // messages haven't been "processed" — leaving the cursor behind lets the
    // recovery logic pick them up after a restart.
    const activeAgentInputPhysicallyAcknowledged =
      agentPhysicalDeliveryAckByInput.get(activeAgentInputTurnId) === true;
    const activeAgentInputHealthy = healthyAgentCompletedInputTurns.has(
      activeAgentInputTurnId,
    );
    if (activeAgentInputPhysicallyAcknowledged && activeAgentInputHealthy) {
      commitCursor();
    }

    const stopDisposition = queue.getRecentStopDisposition(virtualChatJid);
    cleanShutdownExit =
      shuttingDown &&
      stopDisposition === 'none' &&
      output.status !== 'error' &&
      !output.providerFailure &&
      !runnerClosedBySteer;
    if (stopDisposition === 'discard') {
      automationTurns.settle(activeAgentInputTurnId, {
        status: 'cancelled',
        reason: 'break',
      });
      const turnOutcome = resolveTurnOutcome({
        status: output.status,
        healthyInputTurnCompleted: activeAgentInputHealthy,
        cursorCommitted: isCursorCommitted(),
        replyDelivered: activeAgentInputPhysicallyAcknowledged,
        stopRequested: true,
      });
      if (turnOutcome.cursor === 'commit') commitCursor();
      logger.info(
        { chatJid, agentId, turnOutcome },
        'Explicit stop discarded the interrupted agent input without replay',
      );
    } else if (output.status === 'closed' && !runnerClosedBySteer) {
      const turnOutcome = resolveTurnOutcome({
        status: output.status,
        healthyInputTurnCompleted: activeAgentInputHealthy,
        cursorCommitted: isCursorCommitted(),
        replyDelivered: activeAgentInputPhysicallyAcknowledged,
      });
      if (turnOutcome.cursor === 'commit') commitCursor();
      retryUnfinishedTurn = turnOutcome.kind === 'retryable';
      logger[retryUnfinishedTurn ? 'warn' : 'info'](
        { chatJid, agentId, turnOutcome },
        retryUnfinishedTurn
          ? 'Conversation agent closed during an unfinished turn; scheduling replay'
          : 'Conversation agent close resolved without replay',
      );
    }
    if (
      interactionMode === 'proactive' &&
      (output.status === 'error' || hadError) &&
      !agentConfigFailureSettled
    ) {
      const utteranceDelivered =
        agentPhysicalDeliveryAckByInput.get(activeAgentInputTurnId) === true;
      if (utteranceDelivered) {
        commitCursor();
        retryUnfinishedTurn = false;
      } else {
        retryUnfinishedTurn = true;
      }
    }
    const errorExit = output.status === 'error' || hadError;
    if (
      errorExit &&
      publishesFrameworkAnswer(interactionMode) &&
      output.status !== 'closed' &&
      stopDisposition !== 'discard' &&
      !agentDeterministicTerminalError &&
      !isCursorCommitted() &&
      !healthyAgentCompletedInputTurns.has(activeAgentInputTurnId)
    ) {
      retryUnfinishedTurn = await settleAgentErrorExit(
        output.error || lastError || '未知错误',
      );
    } else if (!errorExit) {
      clearSessionOomExits(oomKey);
    }
  } catch (err) {
    hadError = true;
    logger.error({ agentId, chatJid, err }, 'Agent conversation error');
    const thrown = err instanceof Error ? err.message : String(err);
    lastError ||= thrown;
    if (await settleAgentConfigFailure(thrown)) {
      // Settled as a configuration error: committed, no replay.
    } else if (queue.getRecentStopDisposition(virtualChatJid) === 'discard') {
      // stopGroup may terminate the child before runContainerAgent can return a
      // terminal ContainerOutput. Preserve ordinary Stop's discard contract even
      // on that throw path; mutation-preserve stops deliberately keep the cursor.
      automationTurns.settle(activeAgentInputTurnId, {
        status: 'cancelled',
        reason: 'break',
      });
      commitCursor();
    } else if (interactionMode === 'proactive') {
      const utteranceDelivered =
        agentPhysicalDeliveryAckByInput.get(activeAgentInputTurnId) === true;
      if (utteranceDelivered) commitCursor();
      retryUnfinishedTurn = !utteranceDelivered;
    } else if (!isCursorCommitted()) {
      // The runner threw before returning a terminal output. A delivered
      // answer completes the turn; anything else replays after the backoff.
      const delivered =
        wasGenuineReplyDeliveredForInput(
          agentGenuineReplyDeliveredByInput,
          activeAgentInputTurnId,
        ) ||
        (agentIpcReplyTracker.inputTurnId === activeAgentInputTurnId &&
          agentIpcReplyTracker.delivered);
      if (delivered) {
        commitCursor();
      } else {
        retryUnfinishedTurn = true;
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    // A recall stop this run never observed must not outlive it.
    recallStoppedSessions.delete(virtualChatJid);

    // Shutdown may close the runner between the final send_message ACK and
    // the SDK tail. A real error, a stop or an attachment alone never qualifies.
    if (
      cleanShutdownExit &&
      !hadError &&
      !agentStreamInterrupted &&
      automationTurns.hasConfirmedFinal(activeAgentInputTurnId)
    ) {
      const inputId = activeAgentInputTurnId;
      const runtime = agentChannelTurnRuntimes.get(inputId);
      if (
        !runtime ||
        (!getFailedChannelOutboxForTurn(runtime.runId) &&
          !getUncertainChannelOutboxForTurn(runtime.runId) &&
          runtime.markFinalizing() &&
          runtime.complete({
            cursorCommitted: true,
            replyDelivered: true,
            inputTurnId: inputId,
          }))
      ) {
        runtime?.dispose();
        agentChannelTurnRuntimes.delete(inputId);
        healthyAgentCompletedInputTurns.add(inputId);
        automationTurns.settleSuccess(inputId);
        commitCursor(inputId);
        const messageId = admittedWarmAgentInputs.get(inputId)?.inputMessageId;
        const cursor = messageId && getMessageCursor(virtualChatJid, messageId);
        if (cursor)
          queue.acknowledgeIpcDeliveries(
            virtualChatJid,
            [{ deliveryId: inputId, chatJid: virtualChatJid, cursor }],
            commitIpcDeliveryReceipts,
          );
        retryUnfinishedTurn = false;
      }
    }

    // A committed cursor means the input was already settled by a reply, a
    // stop or a terminal failure. The clean steer close is the exception: it
    // commits before the partial it superseded has been saved.
    const wasInterrupted =
      publishesFrameworkAnswer(interactionMode) &&
      agentStreamInterrupted &&
      !agentInterruptFinalized &&
      (runnerClosedBySteer || !isCursorCommitted());
    const wasSteered = wasInterrupted && agentStreamSteered;
    // A proactive turn that sent progress and never got to its reply.
    if (!publishesFrameworkAnswer(interactionMode)) {
      const ending: ProactiveTurnEnding = agentStreamInterrupted
        ? agentStreamSteered
          ? 'steered'
          : 'stopped'
        : 'failed';
      for (const inputId of turnTraces.inputsWithProgress()) {
        keepProactiveProgress(inputId, ending);
      }
    }

    // ── Streaming card cleanup ──
    activeHeldCardFinalizers.delete(virtualChatJid);
    activeRouteAdmissions.delete(agentAdmissionKey);
    if (
      activeChannelTurnActivators.get(agentAdmissionKey) ===
      activateAgentChannelTurn
    ) {
      activeChannelTurnActivators.delete(agentAdmissionKey);
    }
    for (const [inputTurnId, coordinator] of agentTurnOutputCoordinators) {
      activeTurnOutputs.unbind(agentAdmissionKey, inputTurnId, coordinator);
    }
    if (agentStreamingSession) {
      if (agentStreamingSession.isActive()) {
        // Every "card built but never completed" path must finalize so the
        // card can't get stuck at 生成中 (zombie card).
        if (heldAgentParts.length > 0) {
          // 挂起收口：后台任务未等到 settle 进程就结束了。DB 合并行补注记 +
          // 卡片定稿「已中断」+ 原因，不留僵尸「后台任务运行中」卡。
          const heldNote = hadError
            ? '处理出错，后台任务可能未完成'
            : '后台任务未全部完成，会话已结束';
          finalizeHeldAgentDbMessage(heldNote, 'interrupted');
          heldAgentParts = [];
          await agentStreamingSession.abort(heldNote).catch(() => {});
        } else if (agentProviderFailoverPending) {
          await agentStreamingSession
            .abort(agentUsageLimitWaitNote ?? '模型服务暂时异常，正在重试')
            .catch(() => {});
        } else if (hadError) {
          await agentStreamingSession.abort('处理出错').catch(() => {});
        } else if (wasInterrupted) {
          if (wasSteered) {
            await agentStreamingSession
              .complete(agentStreamingAccText)
              .catch(() => {});
          } else {
            agentChannelTurnRuntimes
              .get(activeAgentInputTurnId)
              ?.markExplicitStopRequested();
            await agentStreamingSession.abort('已停止').catch(() => {});
          }
        } else if (runnerClosedBySteer) {
          await agentStreamingSession
            .complete(agentStreamingAccText)
            .catch(() => {});
        } else if (agentClosed) {
          // Container drained/_closed the in-flight query; the message will be
          // retried, so just finalize the card (区别于"已中断"：系统侧打断重试).
          await agentStreamingSession
            .abort('连接已切换，正在重试')
            .catch(() => {});
        } else if (!isCursorCommitted()) {
          // Silent-success: the agent replied only via the send_message
          // side-channel or produced an empty result, so the card was never
          // completed. complete() 收口 (空正文由 buildStructuredFinalCard 兜底)
          // 而非裸 dispose 留下「生成中」僵尸卡。
          try {
            await agentStreamingSession.complete(agentStreamingAccText);
          } catch (err) {
            logger.warn(
              { err, chatJid, agentId },
              'Agent streaming card silent-success finalize failed, disposing',
            );
            agentStreamingSession.dispose();
          }
        } else {
          agentStreamingSession.dispose();
        }
      }
      if (streamingSessionJid) {
        unregisterStreamingSession(streamingSessionJid, agentStreamingSession);
      }
    }
    for (const entry of agentStreamingSessionsByInput.values()) {
      if (entry.session === agentStreamingSession) continue;
      if (entry.session.isActive()) {
        await entry.session.abort('会话已结束').catch(() => {});
      }
      entry.session.dispose();
      unregisterStreamingSession(entry.jid, entry.session);
    }
    agentStreamingSessionsByInput.clear();
    finalizeSessionBackgroundTasksOnRunnerExit(virtualChatJid);

    // ── 无卡片场景（纯 Web agent 会话）的挂起序列 DB 收口 ──
    // 上方卡片分支已处理的场景 parts 已清空，此处天然跳过。
    if (heldAgentParts.length > 0) {
      finalizeHeldAgentDbMessage(
        hadError
          ? '处理出错，后台任务可能未完成'
          : '后台任务未全部完成，会话已结束',
        'interrupted',
      );
      heldAgentParts = [];
    }

    if (agentChannelTurnRuntimes.size > 0) {
      let allAgentManualNoticesAcknowledged = true;
      const explicitDiscard =
        queue.getRecentStopDisposition(virtualChatJid) === 'discard';
      for (const [inputTurnId, runtime] of agentChannelTurnRuntimes) {
        const utteranceDelivered =
          agentPhysicalDeliveryAckByInput.get(inputTurnId) === true;
        const healthyInputCompleted =
          healthyAgentCompletedInputTurns.has(inputTurnId);
        const uncertainDelivery = getUncertainChannelOutboxForTurn(
          runtime.runId,
        );
        const failedDelivery = uncertainDelivery
          ? undefined
          : getFailedChannelOutboxForTurn(runtime.runId);
        let settled: boolean;
        let terminal = false;
        if (failedDelivery) {
          const exactScope = agentChannelOutboxScopesByInput.get(inputTurnId);
          ({ settled } = await settleChannelTurnDefinitiveFailure({
            runtime,
            failedDelivery,
            notice: exactScope?.chatId
              ? {
                  logicalChatJid: virtualChatJid,
                  scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
                  targetJid: exactScope.sourceJid,
                  agentId,
                  presentation:
                    interactionMode === 'proactive' ? 'native' : 'default',
                  route: { ...exactScope, chatId: exactScope.chatId },
                }
              : undefined,
          }));
          terminal = settled;
          agentDefinitiveFailureSettled ||= settled;
        } else if (uncertainDelivery) {
          agentDeliveryNeedsManualReconciliation = true;
          settled = runtime.interrupt(
            `Channel delivery ${uncertainDelivery.id} is uncertain; manual reconciliation required`,
          );
          const exactScope = agentChannelOutboxScopesByInput.get(inputTurnId);
          const notified = exactScope?.chatId
            ? await deliverChannelManualReconciliationNotice({
                logicalChatJid: virtualChatJid,
                scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
                targetJid: exactScope.sourceJid,
                runtime,
                agentId,
                presentation:
                  interactionMode === 'proactive' ? 'native' : 'default',
                route: { ...exactScope, chatId: exactScope.chatId },
              })
            : false;
          if (!notified) allAgentManualNoticesAcknowledged = false;
          terminal = settled;
        } else if (explicitDiscard || runnerClosedBySteer) {
          settled = runtime.cancel(
            runnerClosedBySteer
              ? 'Input superseded by explicit steer'
              : 'Input discarded by explicit stop',
          );
          terminal = settled;
        } else if (agentDeterministicTerminalError) {
          settled = runtime.fail(agentDeterministicTerminalError);
          terminal = settled;
        } else if (
          healthyInputCompleted &&
          (interactionMode === 'proactive' || utteranceDelivered)
        ) {
          settled =
            runtime.markFinalizing() &&
            runtime.complete({
              cursorCommitted: isCursorCommitted(inputTurnId),
              replyDelivered: utteranceDelivered,
              silent: interactionMode === 'proactive' && !utteranceDelivered,
              inputTurnId,
            });
          terminal = settled;
        } else if (interactionMode === 'proactive' && utteranceDelivered) {
          settled = runtime.fail(
            lastError ||
              (agentClosed
                ? 'Agent connection closed after native delivery'
                : 'Agent failed after native delivery'),
          );
          terminal = settled;
          if (settled) {
            commitCursor(inputTurnId);
            retryUnfinishedTurn = false;
            await notifyProactiveAgentTailInterruption(inputTurnId);
          }
        } else if (isCursorCommitted(inputTurnId)) {
          // Consumed input (interrupt/`/break` committed its cursor): a
          // `retry_wait` Turn would never be reclaimed.
          settled = runtime.cancel(
            wasInterrupted
              ? 'Input interrupted before completion; cursor committed'
              : 'Input cursor committed before the turn completed',
          );
          terminal = settled;
        } else {
          settled = runtime.retry(
            lastError ||
              (agentClosed
                ? 'Agent connection closed before completing input turn'
                : wasInterrupted
                  ? 'Agent interrupted before completing input turn'
                  : 'Agent execution ended before completing input turn'),
          );
        }
        if (!settled) {
          logger.error(
            {
              chatJid,
              agentId,
              inputTurnId,
              runId: runtime.runId,
              durabilityFailure: runtime.hasDurabilityFailure,
              lostFence: runtime.hasLostFence,
            },
            'Agent channel turn cleanup did not reach a durable state',
          );
        }
        if (terminal) {
          await clearAgentProcessingIndicatorForInput(inputTurnId);
        }
        runtime.dispose();
      }
      agentChannelTurnRuntimes.clear();
      if (agentDeliveryNeedsManualReconciliation) {
        if (allAgentManualNoticesAcknowledged) {
          commitCursor();
          retryUnfinishedTurn = false;
        } else {
          retryUnfinishedTurn = true;
        }
      }
      if (agentDefinitiveFailureSettled) {
        commitCursor();
        retryUnfinishedTurn = false;
      }
    }

    if (
      interactionMode === 'proactive' &&
      !agentDeliveryNeedsManualReconciliation &&
      agentPhysicalDeliveryAckByInput.get(activeAgentInputTurnId) === true
    ) {
      // A native utterance is an irreversible user-visible side effect. If the
      // runner faults afterwards, replaying the input would duplicate it.
      commitCursor();
      retryUnfinishedTurn = false;
      if (!healthyAgentCompletedInputTurns.has(activeAgentInputTurnId)) {
        await notifyProactiveAgentTailInterruption(activeAgentInputTurnId);
      }
      await clearAgentProcessingIndicatorForInput(activeAgentInputTurnId);
    }

    // ── 保存中断内容 ──
    // Text already delivered as this input's reply stays in the accumulator;
    // never save it again as a partial.
    if (
      wasInterrupted &&
      agentReplySentByInput.get(activeAgentInputTurnId) !== true
    ) {
      const interruptedText = wasSteered
        ? buildSteeredReply(agentStreamingAccText)
        : buildStoppedReply(agentStreamingAccText);
      try {
        if (interruptedText) {
          const msgId = crypto.randomUUID();
          const timestamp = new Date().toISOString();
          ensureChatExists(virtualChatJid);
          const tokenUsage = agentInputUsageProjection.snapshot(
            activeAgentInputTurnId,
          );
          const persistedMsgId = storeMessageDirect(
            msgId,
            virtualChatJid,
            'happyclaw-agent',
            ASSISTANT_NAME,
            interruptedText,
            timestamp,
            true,
            {
              tokenUsage: tokenUsage ? JSON.stringify(tokenUsage) : undefined,
              meta: {
                turnId: activeAgentInputTurnId,
                sessionId: currentAgentSessionId,
                sourceKind: 'interrupt_partial',
                finalizationReason: 'interrupted',
              },
            },
          );
          broadcastNewMessage(
            virtualChatJid,
            {
              id: persistedMsgId,
              chat_jid: virtualChatJid,
              sender: 'happyclaw-agent',
              sender_name: ASSISTANT_NAME,
              content: interruptedText,
              timestamp,
              is_from_me: true,
              token_usage: tokenUsage ? JSON.stringify(tokenUsage) : undefined,
              has_trace:
                turnTraces.persist({
                  chatJid: virtualChatJid,
                  inputId: activeAgentInputTurnId,
                }) || undefined,
              turn_id: activeAgentInputTurnId,
              session_id: currentAgentSessionId,
              sdk_message_uuid: null,
              source_kind: 'interrupt_partial',
              finalization_reason: 'interrupted',
            },
            agentId,
          );
        }
        agentInterruptFinalized = true;
      } catch (err) {
        logger.warn(
          { err, chatJid, agentId },
          'Failed to save interrupted agent text',
        );
      }
    }

    // ── 兜底：进程异常退出导致累积文本未持久化 ──
    // Skipped once the interrupt path above saved the same text.
    if (
      publishesFrameworkAnswer(interactionMode) &&
      !agentInterruptFinalized &&
      !isCursorCommitted() &&
      agentStreamingAccText.trim()
    ) {
      try {
        const partialInputId = activeAgentInputTurnId;
        const partialScope =
          agentChannelOutboxScopesByInput.get(partialInputId);
        const partialReplySourceJid = resolveOutputChannelReplySource({
          inputTurnId: partialInputId,
          initialInputTurnId: lastProcessed.id,
          initialSourceJid: initialAgentReplySourceImJid,
          scopeSourceJid: partialScope?.sourceJid,
          admittedInput: admittedWarmAgentInputs.get(partialInputId),
        });
        const partialReply = buildInterruptedReply(agentStreamingAccText);
        const msgId = crypto.randomUUID();
        const timestamp = new Date().toISOString();
        ensureChatExists(virtualChatJid);
        const tokenUsage = agentInputUsageProjection.snapshot(partialInputId);
        const persistedMsgId = storeMessageDirect(
          msgId,
          virtualChatJid,
          'happyclaw-agent',
          ASSISTANT_NAME,
          partialReply,
          timestamp,
          true,
          {
            tokenUsage: tokenUsage ? JSON.stringify(tokenUsage) : undefined,
            meta: {
              turnId: partialInputId,
              sessionId: currentAgentSessionId,
              sourceKind: 'interrupt_partial',
              finalizationReason: 'error',
            },
          },
        );
        broadcastNewMessage(
          virtualChatJid,
          {
            id: persistedMsgId,
            chat_jid: virtualChatJid,
            sender: 'happyclaw-agent',
            sender_name: ASSISTANT_NAME,
            content: partialReply,
            timestamp,
            is_from_me: true,
            token_usage: tokenUsage ? JSON.stringify(tokenUsage) : undefined,
            has_trace:
              turnTraces.persist({
                chatJid: virtualChatJid,
                inputId: partialInputId,
              }) || undefined,
            turn_id: partialInputId,
            session_id: currentAgentSessionId,
            sdk_message_uuid: null,
            source_kind: 'interrupt_partial',
            finalization_reason: 'error',
          },
          agentId,
        );
        // Fallback: send accumulated streaming text to IM when output.result is null
        // (agent-runner streams all text via text_delta, never sets result field)
        logger.info({
          chatJid,
          agentId,
          partialReplySourceJid,
          accLen: agentStreamingAccText.length,
          cursorCommitted: isCursorCommitted(),
        });
        if (partialReplySourceJid) {
          const localImagePaths = extractLocalImImagePaths(
            partialReply,
            effectiveGroup.folder,
            agentId,
          );
          logger.info(
            { partialReplySourceJid, textLen: partialReply.length },
            'agent partial reply ready',
          );
          const imSent = await sendImWithRetry(
            partialReplySourceJid,
            partialReply,
            localImagePaths,
            {
              scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
              scopeToken: partialScope?.token ?? `missing:${partialInputId}`,
              operationKey: `agent:${agentId}:${partialInputId}:partial-fallback`,
            },
          );
          logger.info({ partialReplySourceJid, imSent }, 'agent IM reply sent');
        } else {
          logger.warn(
            { chatJid, agentId },
            'Partial reply: no partialReplySourceJid found, skipping IM send',
          );
        }
      } catch (err) {
        logger.warn(
          { err, chatJid, agentId },
          'Failed to save interrupted partial agent text',
        );
      }
    }

    // ── Spawn result injection: write final output back to the source chat ──
    if (
      agent.kind === 'spawn' &&
      agent.spawned_from_jid &&
      lastAgentReplyText
    ) {
      try {
        const resultText = lastAgentReplyText;
        const injectId = crypto.randomUUID();
        const injectTs = new Date().toISOString();
        ensureChatExists(agent.spawned_from_jid);
        storeMessageDirect(
          injectId,
          agent.spawned_from_jid,
          'happyclaw-agent',
          ASSISTANT_NAME,
          resultText,
          injectTs,
          true,
        );
        broadcastNewMessage(agent.spawned_from_jid, {
          id: injectId,
          chat_jid: agent.spawned_from_jid,
          sender: 'happyclaw-agent',
          sender_name: ASSISTANT_NAME,
          content: resultText,
          timestamp: injectTs,
          is_from_me: true,
        });
        logger.info(
          {
            agentId,
            spawned_from_jid: agent.spawned_from_jid,
            textLen: lastAgentReplyText.length,
          },
          'Spawn result injected back to source chat',
        );
      } catch (err) {
        logger.error(
          { agentId, err },
          'Failed to inject spawn result back to source chat',
        );
      }
    }

    // Process ended → set status back to idle (conversation agents persist).
    // Spawn agents are fire-and-forget: mark as completed (or error) so they
    // don't accumulate in the active agent list.
    // MUST be inside finally so status is reset even on unhandled exceptions (#227).
    const endStatus =
      agent.kind === 'spawn' ? (hadError ? 'error' : 'completed') : 'idle';
    updateAgentStatus(agentId, endStatus, hadError ? lastError : undefined);
    broadcastAgentStatus(
      chatJid,
      agentId,
      endStatus,
      agent.name,
      agent.prompt,
      hadError ? lastError : undefined,
    );

    for (const scope of new Set(agentChannelOutboxScopesByInput.values())) {
      activeChannelOutboxScopes.unbind(
        channelTurnScope(effectiveGroup.folder, agentId),
        scope,
      );
    }
    if (
      shouldSendProactiveTailInterruptionNotice({
        mode: interactionMode,
        utteranceDelivered:
          agentPhysicalDeliveryAckByInput.get(activeAgentInputTurnId) === true,
        runnerFailed: hadError || agentClosed,
        healthyInputTurnCompleted: healthyAgentCompletedInputTurns.has(
          activeAgentInputTurnId,
        ),
      })
    ) {
      await notifyProactiveAgentTailInterruption(activeAgentInputTurnId);
    }
    activeAgentBuilderTurns.delete(agentBuilderScope);
    activeChannelTurns.delete(channelTurnScope(effectiveGroup.folder, agentId));
    runningSubagentTasksByLane.delete(virtualChatJid);
    if (
      activeIpcReplyTurnTrackers.get(agentAdmissionKey) === agentIpcReplyTracker
    ) {
      activeIpcReplyTurnTrackers.delete(agentAdmissionKey);
    }
    ipcWatcherManager?.unwatchRuntime(effectiveGroup.folder, { agentId });
  }

  if (parkedForUsageLimitWait) {
    retryUnfinishedTurn = false;
  }
  // A run whose input this round consumed without a terminal of its own is
  // over; its input is not replayed.
  if (!retryUnfinishedTurn) automationTurns.settleAll(UNSETTLED_RUN_OUTCOME);
  return !retryUnfinishedTurn;
}

/**
 * Runner supervision loop: at each check interval, restart a runner that owes
 * its lane work but shows no activity (see recoverStuckPendingGroups).
 */
async function startRunnerSupervisor(): Promise<void> {
  if (runnerSupervisorRunning) {
    logger.debug('Runner supervisor already running, skipping duplicate start');
    return;
  }
  runnerSupervisorRunning = true;

  logger.info('happyclaw running');

  while (!shuttingDown) {
    await new Promise((resolve) =>
      setTimeout(resolve, STUCK_RUNNER_CHECK_INTERVAL_MS),
    );
    if (shuttingDown) break;
    try {
      await recoverStuckPendingGroups();
    } catch (err) {
      logger.error({ err }, 'Stuck runner recovery failed');
    }
  }
}

/** Per lane, the held query whose background_tasks defer was logged at info. */
const loggedBackgroundHoldQueries = new Map<string, string>();

async function recoverStuckPendingGroups(): Promise<void> {
  for (const [jid, queryId] of loggedBackgroundHoldQueries) {
    if (queue.getActiveQueryId(jid) !== queryId) {
      loggedBackgroundHoldQueries.delete(jid);
    }
  }
  const stuckGroups = queue.getStuckPendingGroups(
    STUCK_RUNNER_IDLE_MS,
    STUCK_RUNNER_FORCE_RESTART_MS,
  );
  for (const candidate of stuckGroups) {
    const pid = candidate.runnerPid ?? undefined;
    // A held result defers whatever the CPU shows (decideStuckRunnerRecovery),
    // so skip the probe. The hold can last up to BACKGROUND_HOLD_MAX_MS: log
    // it at info once per query.
    if (candidate.backgroundTasksHeld) {
      const firstForQuery =
        loggedBackgroundHoldQueries.get(candidate.jid) !== candidate.queryId;
      if (candidate.queryId) {
        loggedBackgroundHoldQueries.set(candidate.jid, candidate.queryId);
      }
      logger[firstForQuery ? 'info' : 'debug'](
        {
          chatJid: candidate.jid,
          queryId: candidate.queryId,
          idleMs: candidate.idleMs,
          ipcOwedMs: candidate.ipcOwedMs,
          backgroundHoldMs: candidate.backgroundHoldMs,
          pid,
          reason: candidate.reason,
          runtime: candidate.runtime,
          deferReason: 'background_tasks',
        },
        'Runner recovery deferred while background work holds the result',
      );
      continue;
    }
    const cpuActivity = await resolveRunnerCpuActivity(candidate);
    const currentCandidate = queue.revalidateStuckRecoveryCandidate(
      candidate,
      STUCK_RUNNER_IDLE_MS,
      STUCK_RUNNER_FORCE_RESTART_MS,
    );
    if (!currentCandidate) {
      logger.info(
        {
          chatJid: candidate.jid,
          queryId: candidate.queryId,
          runnerGeneration: candidate.runnerGeneration,
          pid,
          reason: candidate.reason,
          runtime: candidate.runtime,
        },
        'Skipping stale stuck-runner candidate after CPU probe',
      );
      continue;
    }
    const { jid, idleMs, reason, runtime, ipcOwedMs, backgroundHoldMs } =
      currentCandidate;
    const decision = decideStuckRunnerRecovery(
      currentCandidate,
      cpuActivity,
      STUCK_RUNNER_FORCE_RESTART_MS,
    );
    if (decision.action === 'defer') {
      logger.info(
        {
          chatJid: jid,
          idleMs,
          ipcOwedMs,
          backgroundHoldMs,
          pid,
          reason,
          runtime,
          cpuActivity,
          deferReason: decision.reason,
        },
        'Runner recovery deferred while owed work remains within its grace policy',
      );
      continue;
    }

    logger.warn(
      {
        chatJid: jid,
        idleMs,
        ipcOwedMs,
        backgroundHoldMs,
        reason,
        runtime,
        cpuActivity,
        restartReason: decision.reason,
      },
      'Runner has owed user work but no activity; restarting',
    );
    queue.restartGroup(jid).catch((err) => {
      logger.error(
        { chatJid: jid, err },
        'Failed to restart stuck runner with pending messages',
      );
    });
  }
}

/** A proactive final was acknowledged just before a crash. Fence its input
 * before any reader starts, and close its exact channel Turn before generic
 * recovery treats delivered effects as uncertain. Notices wait for IM startup. */
function repairDeliveredAutomationInputs(): Set<string> {
  const replies = listAcknowledgedAutomationRuns();
  const recovered = new Set<string>();
  if (!replies.length) return recovered;
  const byInput = new Map(replies.map((reply) => [reply.inputId, reply]));
  for (const turn of listNonterminalChannelTurnRuns()) {
    const reply = turn.correlationId && byInput.get(turn.correlationId);
    if (
      !reply ||
      !reply.sessionJid ||
      reply.routeJid !== turn.sourceJid ||
      agentIdOfJid(reply.sessionJid) !== turn.agentId
    )
      continue;
    if (
      getFailedChannelOutboxForTurn(turn.id) ||
      getUncertainChannelOutboxForTurn(turn.id)
    ) {
      byInput.delete(reply.inputId);
      continue;
    }
    completeRecoveredChannelTurnRun(turn.id);
  }
  for (const reply of replies) {
    if (!byInput.has(reply.inputId)) continue;
    rememberRecoveredAutomationRun(reply.id);
    recovered.add(reply.id);
    if (!reply.sessionJid || !reply.inputId) continue;
    const cursor = getMessageCursor(reply.sessionJid, reply.inputId);
    // Earlier work must run first. Its normal reader will skip this input.
    if (cursor && !hasEarlierPendingMessage(reply.sessionJid, cursor)) {
      advanceCursors(reply.sessionJid, cursor);
    }
  }
  return recovered;
}

/**
 * Startup, before the Web server or anything else can start a run: put the
 * sessions the previous process left back to where their last finished turn
 * ended. Their Runners are dead, and what those had been handed over IPC
 * without committing it is read from the database again, by whichever run
 * comes first. Returns the lanes with input left from before this start.
 */
function resetInterruptedSessions(): Set<string> {
  recoverStartupTypedIpcDeliveries();
  // Archive long-inactive sessions first so restart recovery only walks the
  // genuinely live set; production grew this monotonically (51 → 73 in three
  // days) because conversation agents had no inactivity terminal state.
  const archived = archiveInactiveConversationAgents(
    new Date(
      Date.now() - CONVERSATION_AGENT_ARCHIVE_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString(),
  );
  if (archived > 0) {
    logger.info(
      { archived, retentionDays: CONVERSATION_AGENT_ARCHIVE_DAYS },
      'Recovery: archived inactive conversation agents',
    );
  }
  const interruptedLanes = new Set<string>();
  const agents = listActiveConversationAgents();
  if (agents.length === 0) return interruptedLanes;

  logger.info(
    { count: agents.length },
    'Recovery: found active conversation agents from previous session',
  );

  for (const agent of agents) {
    try {
      // Reset running → idle (process is dead)
      if (agent.status === 'running') updateAgentStatus(agent.id, 'idle');

      const virtualChatJid = `${agent.chat_jid}#agent:${agent.id}`;
      const committedCursor = lastCommittedCursor[virtualChatJid];
      const pullCursor = lastAgentTimestamp[virtualChatJid];
      const pullWasAhead =
        !!pullCursor &&
        (!committedCursor || isCursorAfter(pullCursor, committedCursor));
      if (pullWasAhead) {
        clearPersistedIpcDeliveriesForChats(new Set([virtualChatJid]));
        rewindNextPullCursorToCommitted(virtualChatJid);
        logger.warn(
          {
            virtualChatJid,
            pullCursor,
            committedCursor: committedCursor || EMPTY_CURSOR,
          },
          'Startup recovery rewound conversation-agent IPC delivery',
        );
      }
      const leftover = getMessagesSinceBounded(
        virtualChatJid,
        committedCursor || EMPTY_CURSOR,
        1,
      );
      if (leftover.messages.length > 0) interruptedLanes.add(virtualChatJid);
    } catch (err) {
      logger.error(
        { err, agentId: agent.id, groupFolder: agent.group_folder },
        'Recovery: failed to reset conversation agent, skipping',
      );
    }
  }
  return interruptedLanes;
}

/**
 * Startup recovery for conversation agents, once the channels are connected:
 * run the sessions that still have pending input. The Web has been open since
 * before that, so a lane may already be served by a run this process started.
 * That run reads everything pending from the committed cursor on
 * (resetInterruptedSessions), and a second one would find nothing left.
 */
function recoverConversationAgents(interruptedLanes: Set<string>): void {
  for (const agent of listActiveConversationAgents()) {
    try {
      const chatJid = agent.chat_jid;
      const agentId = agent.id;
      const virtualChatJid = `${chatJid}#agent:${agentId}`;
      const pending = getMessagesSince(
        virtualChatJid,
        lastCommittedCursor[virtualChatJid] || EMPTY_CURSOR,
      );
      if (pending.length === 0) continue;

      if (interruptedLanes.has(virtualChatJid)) {
        // Store a system notice so the user sees something in the chat
        const now = new Date().toISOString();
        const noticeId = `system-recover-${agentId}-${Date.now()}`;
        storeMessageDirect(
          noticeId,
          virtualChatJid,
          'system',
          ASSISTANT_NAME,
          '服务已重启，正在恢复上次未完成的任务...',
          now,
          true,
        );
        broadcastNewMessage(virtualChatJid, {
          id: noticeId,
          chat_jid: virtualChatJid,
          sender: 'system',
          sender_name: ASSISTANT_NAME,
          content: '服务已重启，正在恢复上次未完成的任务...',
          timestamp: now,
          is_from_me: true,
          source_jid: virtualChatJid,
        });
      }

      if (queue.laneHasInputTask(virtualChatJid)) continue;
      logger.info(
        { agentId, agentName: agent.name, pendingCount: pending.length },
        'Recovery: re-triggering conversation agent with pending messages',
      );
      const taskId = `agent-recover:${agentId}:${Date.now()}`;
      queue.enqueueTask(virtualChatJid, taskId, async () => {
        return processAgentConversation(chatJid, agentId);
      });
    } catch (err) {
      logger.error(
        { err, agentId: agent.id, groupFolder: agent.group_folder },
        'Recovery: failed to recover conversation agent, skipping',
      );
    }
  }
}

function recoverStartupTypedIpcDeliveries(): void {
  let chatJids = new Set<string>();
  const receipts = discardStartupTypedIpcDeliveries(
    path.join(DATA_DIR, 'ipc'),
    (claims) => {
      chatJids = new Set(claims.map((receipt) => receipt.chatJid));
      for (const chatJid of chatJids) {
        rewindNextPullCursorToCommitted(chatJid);
      }
    },
  );
  if (receipts.length > 0) {
    logger.warn(
      { deliveryCount: receipts.length, chatJids: [...chatJids] },
      'Startup removed typed IPC deliveries and rewound them for DB replay',
    );
  }
}

async function ensureDockerRunning(): Promise<void> {
  // Single-user host mode never uses Docker: no probe, no cleanup, whatever
  // execution mode a leftover row still has.
  if (isSingleUserHost()) {
    logger.info('Single-user host mode, skipping Docker checks');
    return;
  }
  // Skip all Docker checks when no groups use container mode
  if (!hasContainerModeGroups()) {
    logger.info('All groups use host execution mode, skipping Docker checks');
    return;
  }

  if (!(await isDockerAvailable())) {
    logger.warn(
      'Docker is not available — container-mode workspaces will fail at message time. ' +
        'Start Docker if you need container execution (macOS: Docker Desktop, Linux: sudo systemctl start docker).',
    );
    return;
  }
  logger.debug('Docker daemon is running');

  // Kill orphaned host agent-runner processes from previous runs
  const killOrphanedHostRunners = async () => {
    try {
      const { stdout: psOut } = await execFileAsync(
        'pgrep',
        ['-f', 'node.*container/agent-runner/dist/index\\.js'],
        { timeout: 5000 },
      );
      const pids = (typeof psOut === 'string' ? psOut : String(psOut))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(Number)
        .filter((pid) => pid !== process.pid && !isNaN(pid));
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already dead */
        }
      }
      if (pids.length > 0) {
        logger.info(
          { count: pids.length, pids },
          'Killed orphaned host agent-runner processes',
        );
      }
    } catch (err: any) {
      // pgrep exits 1 when no matches — that's fine
      if (err?.code !== 1) {
        logger.warn({ err }, 'Failed to clean up orphaned host processes');
      }
    }
  };

  // Kill and clean up orphaned happyclaw containers from previous runs
  const stopOrphanedContainers = async () => {
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['ps', '--filter', 'name=happyclaw-', '--format', '{{.Names}}'],
        { timeout: 10000 },
      );
      const output = typeof stdout === 'string' ? stdout : String(stdout);
      const orphans = output.trim().split('\n').filter(Boolean);
      await Promise.all(
        orphans.map((name) =>
          execFileAsync('docker', ['stop', name], { timeout: 10000 }).catch(
            () => {
              /* already stopped */
            },
          ),
        ),
      );
      if (orphans.length > 0) {
        logger.info(
          { count: orphans.length, names: orphans },
          'Stopped orphaned containers',
        );
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to clean up orphaned containers');
    }
  };

  await Promise.all([killOrphanedHostRunners(), stopOrphanedContainers()]);
}

/**
 * Build the onNewChat callback for IM connections.
 * Feishu/Telegram chats auto-register to the user's home group folder.
 *
 * When the same IM app is transferred between users (e.g., admin disables
 * their channel and a member enables the same credentials), existing chats
 * are re-routed to the new user's home folder on first message receipt.
 *
 * In multi-bot setups where the same human talks to multiple bots (each owned
 * by a different HappyClaw user), re-routing is skipped — the chat stays with
 * its original owner as long as that owner still has an active connection on
 * the **same channel type** (feishu/telegram/qq/wechat).
 */
function buildOnNewChat(
  userId: string,
  homeFolder: string,
  getOwnerOpenId?: () => string | undefined,
): (chatJid: string, chatName: string) => void {
  return (chatJid, chatName) => {
    const existing = registeredGroups[chatJid];
    if (existing) {
      // Already owned by this user — update name if changed (IM channel may now have real group name)
      if (existing.created_by === userId) {
        const trimmed = chatName.trim();
        if (trimmed && existing.name !== trimmed) {
          existing.name = trimmed;
          setRegisteredGroup(chatJid, existing);
          registeredGroups[chatJid] = existing;
          logger.debug(
            { chatJid, chatName: trimmed },
            'Updated IM group name (buildOnNewChat)',
          );
          if (existing.target_agent_id) {
            const agent = getAgent(existing.target_agent_id);
            if (agent?.source_kind === 'auto_im') {
              updateAgentContextInfo(existing.target_agent_id, {
                name: trimmed,
              });
              updateChatName(
                `${agent.chat_jid}#agent:${existing.target_agent_id}`,
                trimmed,
              );
            }
          }
        }
        return;
      }

      // Don't override groups with explicit IM routing configured.
      if (existing.target_agent_id || existing.target_main_jid) return;

      // Backfill missing created_by without changing folder binding.
      // Legacy IM groups may have NULL created_by after migration;
      // we should claim ownership but preserve the user's chosen folder.
      if (!existing.created_by) {
        existing.created_by = userId;
        if (isAdminHostOnlyOwner(userId)) {
          existing.executionMode = 'host';
        }
        setRegisteredGroup(chatJid, existing);
        registeredGroups[chatJid] = existing;
        logger.info(
          { chatJid, chatName, userId, folder: existing.folder },
          'Backfilled created_by for IM chat (preserved existing folder)',
        );
        return;
      }

      // Different user's connection now owns this IM app.
      // Two possible scenarios:
      //   1. Credential transfer: admin disables their Feishu channel, member
      //      enables the same appId → re-route chat to the new user.
      //   2. Multi-bot setup: same human talks to multiple bots, each owned by
      //      a different HappyClaw user → do NOT re-route.
      //
      // Distinguish by checking whether the previous owner still has an active
      // connection on the SAME channel type.  Checking all channel types would
      // produce false positives (e.g., admin's Telegram is still online while
      // their Feishu app was transferred → skip re-route incorrectly).
      if (!existing.is_home) {
        const previousOwner = existing.created_by;
        const channelType = getChannelType(chatJid);
        const previousOwnerStillConnected = channelType
          ? imManager
              .getConnectedChannelTypes(previousOwner)
              .includes(channelType)
          : false;

        if (previousOwnerStillConnected) {
          // Multi-bot: previous owner still has the same channel type active
          logger.debug(
            {
              chatJid,
              chatName,
              userId,
              channelType,
              existingOwner: previousOwner,
              existingFolder: existing.folder,
            },
            'Skipped IM chat re-route (previous owner still connected on same channel type)',
          );
        } else {
          // Credential transfer: previous owner no longer connected on this channel
          const previousFolder = existing.folder;
          Object.assign(existing, releaseOwner(existing), {
            folder: homeFolder,
            created_by: userId,
            executionMode: isAdminHostOnlyOwner(userId) ? 'host' : 'container',
            // Trust belongs to the previous HappyClaw user's channel binding,
            // not merely to the provider chat id. Never carry that trust into
            // the new user's Agent Builder authorization boundary.
            owner_claim_source: 'transfer_reset' as const,
            sender_allowlist: getOwnerOpenId ? [] : undefined,
            audience_mode: getOwnerOpenId ? 'owner_only' : 'everyone',
          });
          setRegisteredGroup(chatJid, existing);
          registeredGroups[chatJid] = existing;
          logger.info(
            {
              chatJid,
              chatName,
              userId,
              homeFolder,
              previousFolder,
              previousOwner,
              channelType,
            },
            'Re-routed IM chat to new user (IM credentials transferred)',
          );
        }
      }
      return;
    }
    const ownerOpenId = getOwnerOpenId?.();
    const ownerUser = getUserById(userId);
    const groupDefaults = resolveImGroupDefaults({
      ownerDefaultRequireMention: ownerUser?.default_require_mention,
    });
    registerGroup(chatJid, {
      name: chatName,
      folder: homeFolder,
      added_at: new Date().toISOString(),
      created_by: userId,
      owner_im_id: ownerOpenId,
      owner_claim_source: ownerOpenId ? 'auto_feishu' : undefined,
      // Only Feishu path (getOwnerOpenId provided) opts into the default
      // allowlist lock. Other channels leave allowlist unrestricted.
      sender_allowlist: getOwnerOpenId
        ? ownerOpenId
          ? [ownerOpenId]
          : []
        : undefined,
      audience_mode: getOwnerOpenId ? 'owner_only' : 'everyone',
      require_mention: groupDefaults.requireMention,
    });
    logger.info(
      {
        chatJid,
        chatName,
        userId,
        homeFolder,
        requireMention: groupDefaults.requireMention,
      },
      'Auto-registered IM chat',
    );
  };
}

function resolveAutoImWorkspace(
  folder: string,
): { jid: string; folder: string } | null {
  const jids = getJidsByFolder(folder);
  for (const jid of jids) {
    if (!jid.startsWith('web:')) continue;
    const group = registeredGroups[jid] ?? getRegisteredGroup(jid);
    if (group) return { jid, folder: group.folder };
  }
  return null;
}

function createAutoImConversationAgent(input: {
  userId: string;
  sourceJid: string;
  groupFolder: string;
  name: string;
}): { agentId: string; workspaceJid: string; workspaceFolder: string } | null {
  const workspace = resolveAutoImWorkspace(input.groupFolder);
  if (!workspace) {
    logger.warn(
      {
        userId: input.userId,
        sourceJid: input.sourceJid,
        groupFolder: input.groupFolder,
      },
      'Cannot create auto IM conversation agent: workspace not found',
    );
    return null;
  }

  const agentId = crypto.randomUUID();
  const now = new Date().toISOString();
  const agentName = input.name || input.sourceJid;
  createAgent({
    id: agentId,
    group_folder: workspace.folder,
    chat_jid: workspace.jid,
    name: agentName,
    prompt: '',
    status: 'idle',
    kind: 'conversation',
    created_by: input.userId,
    created_at: now,
    completed_at: null,
    result_summary: null,
    last_im_jid: input.sourceJid,
    spawned_from_jid: null,
    source_kind: 'auto_im',
    last_active_at: now,
  });
  ensureAgentDirectories(workspace.folder, agentId);
  const virtualChatJid = `${workspace.jid}#agent:${agentId}`;
  ensureChatExists(virtualChatJid);
  updateChatName(virtualChatJid, agentName);
  updateAgentLastImJid(agentId, input.sourceJid);
  broadcastAgentStatus(
    workspace.jid,
    agentId,
    'idle',
    agentName,
    '',
    undefined,
    'conversation',
  );

  logger.info(
    { sourceJid: input.sourceJid, agentId, userId: input.userId },
    'Auto-created isolated conversation agent for Feishu IM chat',
  );
  return {
    agentId,
    workspaceJid: workspace.jid,
    workspaceFolder: workspace.folder,
  };
}

/** Retained for older clients; discovery never creates channel bindings. */
function applyAutoIsolateContext(_userId: string, _enable: boolean): number {
  // Compatibility callback for older clients. Discovery never creates bindings.
  return 0;
}

/**
 * Build the onBotRemovedFromGroup callback.
 * When bot is removed from a Feishu group or the group is disbanded,
 * clear any IM binding (agent or main conversation).
 */
function buildOnBotRemovedFromGroup(): (chatJid: string) => void {
  return (chatJid: string) => {
    removeImGroupRecord(
      chatJid,
      'Auto-removed IM group: bot removed or group disbanded',
    );
  };
}

function buildIsChatAuthorized(
  userId: string,
  expectedAccountId?: string,
  allowLegacyUnscoped = false,
): (jid: string) => boolean {
  return (jid) => {
    const parsed = parseChannelAddress(jid);
    const scopedAccountId = parsed?.channelAccountId;
    const group = registeredGroups[jid] ?? getRegisteredGroup(jid);
    if (!group) return false;

    if (expectedAccountId) {
      const account = getChannelAccount(expectedAccountId);
      return matchesChannelAccountAuthorization({
        scopedAccountId,
        groupOwnerUserId: group.created_by,
        groupAccountId: group.channel_account_id,
        userId,
        expectedAccountId,
        expectedAccountOwnerUserId: account?.owner_user_id,
        expectedAccountIsLegacyDefault: account?.is_legacy_default,
        allowLegacyUnscoped,
      });
    }

    // Compatibility-only direct connectors never accept an account-scoped JID.
    // If a historical row already names an account, it must be this user's
    // projected legacy default rather than an arbitrary first-class bot.
    const account = group.channel_account_id
      ? getChannelAccount(group.channel_account_id)
      : undefined;
    return matchesChannelAccountAuthorization({
      scopedAccountId,
      groupOwnerUserId: group.created_by,
      groupAccountId: group.channel_account_id,
      userId,
      expectedAccountOwnerUserId: account?.owner_user_id,
      expectedAccountIsLegacyDefault: account?.is_legacy_default,
    });
  };
}

function resolveWorkspaceJid(targetMainJid: string): string | null {
  let effectiveJid = targetMainJid;
  if (
    !registeredGroups[effectiveJid] &&
    !getRegisteredGroup(effectiveJid) &&
    effectiveJid.startsWith('web:')
  ) {
    const folder = effectiveJid.slice(4);
    const jids = getJidsByFolder(folder);
    for (const j of jids) {
      if (j.startsWith('web:')) {
        effectiveJid = j;
        break;
      }
    }
  }
  return registeredGroups[effectiveJid] || getRegisteredGroup(effectiveJid)
    ? effectiveJid
    : null;
}

function buildOnPairAttempt(
  userId: string,
  accountId?: string,
  defaultWorkspaceJid?: string,
  allowLegacyUnscopedCode = false,
): (jid: string, chatName: string, code: string) => Promise<boolean> {
  return async (jid, chatName, code) => {
    const result = verifyPairingCode(code);
    if (!result) return false;
    if (result.userId !== userId) return false;
    if (result.accountId) {
      if (result.accountId !== accountId) return false;
    } else if (accountId && !allowLegacyUnscopedCode) {
      return false;
    }
    const parsed = parseChannelAddress(jid);
    if (accountId) {
      const account = getChannelAccount(accountId);
      if (!account || account.owner_user_id !== userId) return false;
    }
    const existingGroup = registeredGroups[jid] ?? getRegisteredGroup(jid);
    if (
      !matchesChannelPairTarget({
        scopedAccountId: parsed?.channelAccountId,
        existingGroupAccountId: existingGroup?.channel_account_id,
        expectedAccountId: accountId,
        allowLegacyUnscoped: allowLegacyUnscopedCode,
      })
    ) {
      return false;
    }
    const pairingUserHome = getUserHomeGroup(result.userId);
    if (!pairingUserHome) return false;
    const defaultWorkspace = defaultWorkspaceJid
      ? (registeredGroups[defaultWorkspaceJid] ??
        getRegisteredGroup(defaultWorkspaceJid))
      : undefined;
    const useDefaultWorkspace =
      !!defaultWorkspace && defaultWorkspace.created_by === result.userId;
    const registrationFolder = useDefaultWorkspace
      ? defaultWorkspace.folder
      : pairingUserHome.folder;
    const fallbackWorkspaceJid = useDefaultWorkspace
      ? defaultWorkspaceJid!
      : pairingUserHome.jid;
    buildOnNewChat(result.userId, registrationFolder)(jid, chatName);
    const group = registeredGroups[jid] ?? getRegisteredGroup(jid);
    if (group) {
      const updated = attachDefaultChannelAccountMount({
        sourceJid: jid,
        group,
        accountId,
        fallbackWorkspaceJid,
        userId: result.userId,
        onCreated: (agent, workspaceJid) => {
          broadcastAgentStatus(
            workspaceJid,
            agent.id,
            'idle',
            agent.name,
            '',
            undefined,
            'conversation',
          );
        },
      });
      const pairedOwnerImId = ownerImIdFromDirectConversationJid(jid);
      const paired = pairedOwnerImId
        ? claimOwner(
            updated,
            pairedOwnerImId,
            updated.owner_claim_source === 'configured'
              ? 'configured'
              : 'trusted_direct',
          )
        : updated;
      setRegisteredGroup(jid, paired);
      registeredGroups[jid] = paired;
    }
    return true;
  };
}

/**
 * Resolve or create a conversation session for a provider-native thread.
 * Creates the agent + binding on first message; updates activity on subsequent messages.
 * Side effects: DB writes, WS broadcasts, directory creation.
 */
function resolveOrCreateNativeThreadAgent(
  chatJid: string,
  workspaceJid: string,
  workspace: RegisteredGroup,
  group: RegisteredGroup,
  nativeContext: NativeThreadContext,
): { effectiveJid: string; agentId: string; sourceJid: string } {
  const now = new Date().toISOString();
  const threadId = nativeContext.contextId;
  const rootMessageId = nativeContext.rootMessageId;
  const routeJid = buildNativeThreadRouteJid(chatJid, threadId, rootMessageId);
  const nextTitle = nativeContext.title;
  let binding = getImContextBinding(chatJid, 'thread', threadId);
  let agent =
    binding?.agent_id != null ? getAgent(binding.agent_id) : undefined;

  if (!binding || !agent || agent.chat_jid !== workspaceJid) {
    const agentId = crypto.randomUUID();
    const agentName = binding?.title || nextTitle;
    const newAgent: SubAgent = {
      id: agentId,
      group_folder: workspace.folder,
      chat_jid: workspaceJid,
      name: agentName,
      prompt: '',
      status: 'idle',
      kind: 'conversation',
      created_by: workspace.created_by || group.created_by || null,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: routeJid,
      spawned_from_jid: null,
      source_kind: 'native_thread',
      thread_id: threadId,
      root_message_id: rootMessageId,
      title_source: 'native_root',
      last_active_at: now,
    };
    createAgent(newAgent);
    ensureAgentDirectories(workspace.folder, agentId);
    const virtualChatJid = `${workspaceJid}#agent:${agentId}`;
    ensureChatExists(virtualChatJid);
    updateChatName(virtualChatJid, agentName);
    updateAgentLastImJid(agentId, routeJid);
    broadcastAgentStatus(
      workspaceJid,
      agentId,
      'idle',
      agentName,
      '',
      undefined,
      'conversation',
    );
    binding = {
      source_jid: chatJid,
      context_type: 'thread',
      context_id: threadId,
      workspace_jid: workspaceJid,
      agent_id: agentId,
      root_message_id: rootMessageId,
      title: agentName,
      last_active_at: now,
      created_at: now,
      updated_at: now,
    };
    upsertImContextBinding(binding);
    agent = newAgent;
  }

  const resolvedTitle = binding.title || nextTitle;
  // Skip redundant writes for steady-state messages (only update timestamps)
  const titleChanged = resolvedTitle !== binding.title;
  const rootChanged = rootMessageId !== binding.root_message_id;
  if (titleChanged || rootChanged) {
    upsertImContextBinding({
      ...binding,
      root_message_id: rootMessageId,
      title: resolvedTitle,
      last_active_at: now,
      updated_at: now,
    });
    updateAgentContextInfo(binding.agent_id, {
      name: resolvedTitle,
      last_active_at: now,
      ...(rootChanged ? { root_message_id: rootMessageId } : {}),
    });
    updateChatName(`${workspaceJid}#agent:${binding.agent_id}`, resolvedTitle);
  } else {
    // Lightweight: only touch activity timestamps
    touchImContextBindingActivity(chatJid, 'thread', threadId, now);
    updateAgentContextInfo(binding.agent_id, { last_active_at: now });
  }
  updateAgentLastImJid(binding.agent_id, routeJid);
  return {
    effectiveJid: `${workspaceJid}#agent:${binding.agent_id}`,
    agentId: binding.agent_id,
    sourceJid: routeJid,
  };
}

function isUsableFeishuContextBinding(
  binding: ReturnType<typeof getImContextBinding>,
  expectedWorkspaceJid: string | null,
): binding is NonNullable<typeof binding> {
  if (!binding || !expectedWorkspaceJid) return false;
  const agent = getAgent(binding.agent_id);
  return (
    binding.workspace_jid === expectedWorkspaceJid &&
    agent?.chat_jid === expectedWorkspaceJid
  );
}

function findActiveFeishuContext(
  chatJid: string,
  group: RegisteredGroup,
  messageMeta: ChannelMessageMeta,
): ActiveFeishuContext | undefined {
  const expectedWorkspaceJid = group.target_main_jid
    ? resolveWorkspaceJid(group.target_main_jid)
    : null;
  if (!expectedWorkspaceJid) return undefined;

  const candidateIds = Array.from(
    new Set(
      [messageMeta.contextId, messageMeta.threadId, messageMeta.rootId].filter(
        (value): value is string => !!value,
      ),
    ),
  );
  for (const contextId of candidateIds) {
    const binding = getImContextBinding(chatJid, 'thread', contextId);
    if (isUsableFeishuContextBinding(binding, expectedWorkspaceJid)) {
      return {
        contextId: binding.context_id,
        rootMessageId:
          binding.root_message_id || messageMeta.rootId || contextId,
      };
    }
  }

  if (messageMeta.rootId) {
    const binding = getImContextBindingByRootMessageId(
      chatJid,
      'thread',
      messageMeta.rootId,
    );
    if (isUsableFeishuContextBinding(binding, expectedWorkspaceJid)) {
      return {
        contextId: binding.context_id,
        rootMessageId: binding.root_message_id || messageMeta.rootId,
      };
    }
  }
  return undefined;
}

/**
 * Context-aware Feishu activation plan used before mention gating. Reading an
 * existing binding is side-effect free (the only write is learning a missing
 * `p2p` chat mode); a new conversation agent is only created later, after the
 * gate has accepted the message.
 */
function resolveFeishuConversationPlanForMessage(
  chatJid: string,
  messageMeta: ChannelMessageMeta,
): FeishuConversationPlan {
  // Metadata learning only (not a binding): later owner/target rules can
  // recognise this private chat even when a command carries no chat type.
  learnFeishuDirectChat(chatJid, messageMeta.chatType);
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  const chatMode =
    group?.feishu_chat_mode === 'topic' ||
    group?.feishu_group_message_type === 'thread'
      ? 'topic'
      : (group?.feishu_chat_mode ??
        (messageMeta.chatType === 'p2p' ? 'p2p' : 'group'));
  const activationMode = group?.activation_mode ?? 'auto';
  const activeContext =
    group && chatMode === 'topic'
      ? findActiveFeishuContext(chatJid, group, messageMeta)
      : undefined;

  const plan = resolveFeishuConversationPlan({
    chatType: messageMeta.chatType,
    chatMode,
    activationMode,
    requireMention: group?.require_mention,
    mentionedBot: messageMeta.mentionedBot === true,
    messageId: messageMeta.messageId || '',
    threadId: messageMeta.threadId,
    rootId: messageMeta.rootId,
    activeContext,
  });
  if (plan.disabled) return plan;
  const team = resolveTeamPlan(chatJid, messageMeta);
  if (!team) return plan;
  // The team decision replaces the @ requirement: a subscribed thread needs
  // no @, a candidate passed the team's own table, anything else is out.
  return team.outcome === 'ignore'
    ? {
        ...plan,
        team,
        allowWithoutMention: false,
        rejectReason: 'not_admitted',
      }
    : { ...plan, team, allowWithoutMention: true };
}

// ── Team mode (团队模式): gate, route and post-store ──────────────────────

/**
 * Decide once where a message of a team-mode group goes (team-gate.ts):
 * the lane, or `reject` when none takes it. Null outside team mode (one
 * indexed lookup, nothing else, for every other chat), and for a lookup
 * without a sender (card callbacks), which no team rule can judge.
 */
function decideTeamMessage(
  chatJid: string,
  meta: ChannelMessageMeta,
): {
  context: TeamGroupContext;
  decision: TeamInboundDecision;
  route: { effectiveJid: string; agentId: string } | 'reject';
} | null {
  if (!mayRunTeamMode(chatJid)) return null;
  if (meta.chatType !== 'group' || !meta.messageId) return null;
  if (!meta.senderImId && !meta.senderIsBot) return null;
  const context = resolveTeamGroup(chatJid);
  if (!context) return null;
  let decision = decideTeamInbound(
    context,
    teamInboundMessage(meta),
    teamGateDeps(context),
  );
  if (decision.kind === 'candidate' && !decision.routerAgentId) {
    logger.warn(
      { chatJid, messageId: meta.messageId },
      'Team mode group has no router session; candidate ignored',
    );
    decision = { kind: 'ignore', channelJid: chatJid, reason: 'no_router' };
  }
  logger.debug(
    { chatJid, messageId: meta.messageId, team: decision.kind },
    'Team mode routed a group message',
  );
  const agentId =
    decision.kind === 'subscribed'
      ? decision.items[0].agentId
      : decision.kind === 'candidate'
        ? decision.routerAgentId
        : null;
  return {
    context,
    decision,
    route: agentId
      ? { effectiveJid: laneJidOf(context.workspaceJid, agentId), agentId }
      : 'reject',
  };
}

function teamInboundMessage(meta: ChannelMessageMeta) {
  return {
    messageId: meta.messageId ?? '',
    parentId: meta.parentId,
    rootId: meta.rootId,
    threadId: meta.threadId,
    senderImId: meta.senderImId,
    senderIsBot: meta.senderIsBot,
    mentionedBot: meta.mentionedBot === true,
  };
}

/**
 * The team part of a group message's conversation plan, decided once from
 * the message as it arrived: whether it passes the @ gate, the lane it goes
 * to (carried to the inbound router on the routed meta) and the header the
 * stored message carries.
 */
function resolveTeamPlan(
  chatJid: string,
  meta: ChannelMessageMeta,
): FeishuConversationPlan['team'] {
  const decided = decideTeamMessage(chatJid, meta);
  if (!decided) return undefined;
  const inputItem = teamInputItemFor(
    decided.decision,
    teamInboundMessage(meta),
    decided.context.settings,
  );
  return {
    outcome: decided.decision.kind,
    route: decided.route,
    ...(inputItem ? { inputItem } : {}),
  };
}

/**
 * The lane a team-mode group message goes to: the plan's decision, carried
 * on the routed meta. A lookup that comes without one (another path) is
 * decided now. In a team-mode group a message no lane takes is rejected: it
 * never falls back to another session. Null outside team mode.
 */
function resolveTeamRoute(
  chatJid: string,
  meta: ChannelMessageMeta | undefined,
): { effectiveJid: string; agentId: string } | 'reject' | null {
  // The plan was made before the connector's sender-name lookup: team mode,
  // the router or the first item may have changed since. Decide again then.
  if (meta?.teamRoute && teamRouteStillHolds(chatJid, meta.teamRoute)) {
    return meta.teamRoute;
  }
  if (!mayRunTeamMode(chatJid) || !resolveTeamGroup(chatJid)) return null;
  return (meta && decideTeamMessage(chatJid, meta)?.route) || 'reject';
}

/**
 * Every stored IM message is announced to the Web; a team-mode follow-up
 * also fans out to the further items it reaches (copies, resumes, delivery
 * records). Runs where the connector stores a message, including a forward
 * whose companion note subsumed it and a root held for its note.
 */
function onImMessagePersisted(
  ...[jid, message, agentId]: Parameters<typeof broadcastNewMessage>
): void {
  broadcastNewMessage(jid, message, agentId);
  if (!agentId || !readTeamInput(message.attachments)) return;
  try {
    onTeamMessageStored(jid, message.id);
  } catch (err) {
    logger.error(
      { err, laneJid: jid, messageId: message.id },
      'Team mode follow-up fan-out failed',
    );
  }
}

function ensureNativeContextChannelMount(
  chatJid: string,
  group: RegisteredGroup,
): RegisteredGroup | null {
  if (
    getChannelType(chatJid) === 'feishu' &&
    !isNativeContextContainer(chatJid, group)
  ) {
    return null;
  }
  const persistNativeCapability = true;
  const detectedGroup: RegisteredGroup = {
    ...group,
    native_context_type: 'thread',
  };
  const upgrade = upgradeNativeContextChannelMount(chatJid, detectedGroup);
  if (upgrade.status === 'conflict') {
    // Persist capability detection for diagnostics/UI while retaining the
    // prior binding. Returning null is the fail-closed routing signal.
    setRegisteredGroup(chatJid, detectedGroup);
    registeredGroups[chatJid] = detectedGroup;
    logger.error(
      {
        chatJid,
        reason: upgrade.reason,
        conflictingJid:
          'conflictingJid' in upgrade ? upgrade.conflictingJid : undefined,
      },
      'Native-context channel mount upgrade rejected; dropping message',
    );
    return null;
  }

  let updated = upgrade.updated;
  if (
    persistNativeCapability &&
    ((upgrade.status === 'unchanged' &&
      group.native_context_type !== 'thread') ||
      updated.native_context_type !== 'thread')
  ) {
    updated = { ...updated, native_context_type: 'thread' };
    setRegisteredGroup(chatJid, updated);
  }
  registeredGroups[chatJid] = updated;
  markThreadMapWorkspace(updated.target_main_jid);
  return updated;
}

function buildOnNativeContextDetected(): (
  chatJid: string,
  contextType: 'thread',
) => boolean {
  return (chatJid, contextType) => {
    if (contextType !== 'thread') return false;
    const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
    if (!group) return false;
    return ensureNativeContextChannelMount(chatJid, group) !== null;
  };
}

/**
 * Build callback that resolves an IM chatJid to a bound target JID.
 * Supports both conversation agent binding (target_agent_id) and
 * workspace main conversation binding (target_main_jid).
 * Returns null if the chatJid has no binding configured.
 */
function channelInboundRoutingDeps(): ChannelInboundRoutingDeps {
  return {
    getRegisteredGroup: (jid) =>
      registeredGroups[jid] ?? getRegisteredGroup(jid),
    getAgent,
    getChannelMount,
    resolveWorkspaceJid,
    ensureNativeContextChannelMount,
    resolveOrCreateNativeThreadAgent,
    resolveTeamRoute,
  };
}

function hasExplicitChannelBinding(chatJid: string): boolean {
  return hasExplicitChannelBindingForRoute(
    chatJid,
    channelInboundRoutingDeps(),
  );
}

function buildResolveEffectiveChatJid() {
  return createChannelInboundRouter(channelInboundRoutingDeps());
}

/**
 * The same routing, read-only: the target a chat or native topic already
 * has. A topic container not yet mapped to threads, or a topic without a
 * Session, has none, and nothing is created or upgraded to find out.
 * Runtime controls (/break, /steer) resolve their target with it.
 */
function buildLookupEffectiveChatJid() {
  return createChannelInboundRouter({
    ...channelInboundRoutingDeps(),
    ensureNativeContextChannelMount: (_chatJid, group) =>
      group.binding_mode === 'thread_map' ? group : null,
    resolveOrCreateNativeThreadAgent: findNativeThreadAgent,
  });
}

/**
 * The session an IM route delivers to right now: a native topic's own
 * session, otherwise the chat's bound session. Null when the route reaches no
 * session.
 */
function resolveRouteSession(routeJid: string): string | null {
  const conversationJid = channelConversationJid(routeJid);
  const lookup = (jid: string) =>
    registeredGroups[jid] ?? getRegisteredGroup(jid);
  const group = lookup(conversationJid);
  if (!group) return null;
  if (isNativeContextContainer(conversationJid, group)) {
    const address = parseChannelAddress(routeJid);
    for (const contextId of [address?.threadId, address?.rootMessageId]) {
      if (!contextId) continue;
      const binding =
        getImContextBinding(conversationJid, 'thread', contextId) ??
        getImContextBindingByRootMessageId(
          conversationJid,
          'thread',
          contextId,
        );
      const agent = binding?.agent_id ? getAgent(binding.agent_id) : undefined;
      // Like inbound routing: a binding into another workspace is stale.
      if (agent && agent.chat_jid === findWebJidForFolder(group.folder)) {
        return `${agent.chat_jid}#agent:${agent.id}`;
      }
    }
    return null;
  }
  return resolveBoundChatTarget(group, lookup, getAgent)?.targetChatJid ?? null;
}

/** The IM chats bound to a session as a whole (topic containers excluded). */
function listSessionImRoutes(sessionJid: string): string[] {
  return Object.entries(registeredGroups)
    .filter(
      ([jid, group]) =>
        !!getChannelType(jid) &&
        !isNativeContextContainer(jid, group) &&
        resolveRouteSession(jid) === sessionJid,
    )
    .map(([jid]) => jid);
}

/** The existing Session of a native topic, or null. */
function findNativeThreadAgent(
  chatJid: string,
  workspaceJid: string,
  _workspace: RegisteredGroup,
  _group: RegisteredGroup,
  nativeContext: NativeThreadContext,
): { effectiveJid: string; agentId: string; sourceJid: string } | null {
  const binding = getImContextBinding(
    chatJid,
    'thread',
    nativeContext.contextId,
  );
  const agent =
    binding?.agent_id != null ? getAgent(binding.agent_id) : undefined;
  if (!binding || !agent || agent.chat_jid !== workspaceJid) return null;
  return {
    effectiveJid: `${workspaceJid}#agent:${binding.agent_id}`,
    agentId: binding.agent_id,
    sourceJid: buildNativeThreadRouteJid(
      chatJid,
      nativeContext.contextId,
      nativeContext.rootMessageId,
    ),
  };
}

/**
 * Build callback that triggers processAgentConversation when an IM message is routed to an agent.
 */
/** The runtime JID `<workspaceJid>#agent:<id>` of an existing session. */
function runtimeJidOfSession(agentId: string): string | null {
  const workspaceJid = getAgent(agentId)?.chat_jid;
  return workspaceJid ? `${workspaceJid}#agent:${agentId}` : null;
}

/** Queue a cold run of a session lane's pending input, by its runtime JID. */
function enqueueSessionLane(laneJid: string, taskPrefix: string): boolean {
  const agentId = agentIdOfJid(laneJid);
  const workspaceJid = agentId ? getAgent(agentId)?.chat_jid : undefined;
  if (!agentId || !workspaceJid) return false;
  return queue.enqueueTask(
    `${workspaceJid}#agent:${agentId}`,
    `${taskPrefix}:${agentId}`,
    () => processAgentConversation(workspaceJid, agentId),
  );
}

/**
 * The owner and billing gates for IM inputs about to join a session's warm
 * runner (its cold start applies the same gates). Inputs a gate stops are
 * consumed here; a quota notice the channel did not acknowledge leaves them
 * for the lane's next run. Returns whether the inputs may be piped.
 */
function admitWarmSessionInputs(input: {
  workspaceJid: string;
  agentId: string;
  folder: string;
  ownerId: string | null | undefined;
  teamLane: boolean;
  messages: NewMessage[];
}): boolean {
  const { ownerId, messages, agentId, workspaceJid } = input;
  if (!ownerId) return true;
  const laneJid = `${workspaceJid}#agent:${agentId}`;
  if (!checkOwnerActive(getUserById(ownerId)).allowed) {
    completeOutOfBandMessages(laneJid, messages);
    void clearStandaloneProcessingIndicatorsForMessages(laneJid, messages);
    logger.info(
      { laneJid, userId: ownerId },
      'Dropping warm session input: owner is not active',
    );
    return false;
  }
  learnDirectMessageOwners(ownerId, messages);
  const notice = billingDeniedNoticeOf(ownerId);
  if (!notice) return true;
  void answerSessionBatchWithBillingNotice({
    laneJid,
    folder: input.folder,
    agentId,
    text: notice,
    messages,
    replySourceImJid: input.teamLane
      ? null
      : resolveBatchChannelReplySource(messages),
  })
    .then((answered) => {
      if (!answered) enqueueSessionLane(laneJid, 'agent-channel-next');
    })
    .catch((err) =>
      logger.warn({ err, laneJid }, 'Failed to answer warm input with quota'),
    );
  return false;
}

/**
 * Billing's per-user runner limit for a lane about to start: every active
 * runner of the owner's workspaces counts, one per session.
 */
function checkOwnerConcurrentLimit(groupJid: string): {
  allowed: boolean;
  userId: string | null;
} {
  const baseJid = stripVirtualJidSuffix(groupJid);
  const group = registeredGroups[baseJid] ?? getRegisteredGroup(baseJid);
  const userId = group?.created_by ?? null;
  if (!isBillingEnabled()) return { allowed: true, userId };
  if (!userId) return { allowed: true, userId: null };
  const owner = getUserById(userId);
  if (!owner || owner.role === 'admin') return { allowed: true, userId };
  const limit = getUserConcurrentContainerLimit(owner.id, owner.role);
  if (limit == null) return { allowed: true, userId: owner.id };
  let userActive = 0;
  for (const laneJid of queue.activeLaneJids()) {
    const laneBaseJid = stripVirtualJidSuffix(laneJid);
    const laneGroup =
      registeredGroups[laneBaseJid] ?? getRegisteredGroup(laneBaseJid);
    if (laneGroup?.created_by === owner.id) userActive++;
  }
  return { allowed: userActive < limit, userId: owner.id };
}

function buildOnAgentMessage(): (baseChatJid: string, agentId: string) => void {
  return (baseChatJid: string, agentId: string) => {
    // The IM sockets deliberately remain connected while graceful shutdown
    // drains/stops Agent loops and finalizes their cards. Reject new intake at
    // this boundary so the live connection cannot enqueue a fresh run during
    // that drain window.
    if (shuttingDown) return;
    const group =
      registeredGroups[baseChatJid] ?? getRegisteredGroup(baseChatJid);
    if (!group) {
      logger.warn({ baseChatJid, agentId });
      return;
    }

    // The session's lane hangs off its workspace's registered JID.
    const agent = getAgent(agentId);
    const homeChatJid = agent?.chat_jid || `web:${group.folder}`;
    const virtualChatJid = `${homeChatJid}#agent:${agentId}`;

    // Fetch pending messages
    const sinceCursor = lastAgentTimestamp[virtualChatJid] || EMPTY_CURSOR;
    const allPendingMessages = dropNonReplayableInputs(
      virtualChatJid,
      getMessagesSince(virtualChatJid, sinceCursor),
    );
    const { effectiveGroup } = resolveEffectiveGroup(group);
    const warmTeamRole = teamLaneOf(agent);
    if (!admitWorkerBatch(virtualChatJid, warmTeamRole, allPendingMessages))
      return;
    const interactionBatch = selectRuntimeInteractionBatch(
      allPendingMessages,
      effectiveGroup,
      homeChatJid,
      agent?.kind === 'spawn' ? 'spawn' : 'conversation',
      warmTeamRole,
    );
    const missedMessages = selectChannelReplyBatch(interactionBatch.messages);
    const requiredInteractionMode = interactionBatch.interactionMode;
    const warmChannelContext = resolveBatchChannelContext(
      missedMessages,
      homeChatJid,
      agentId,
    );
    const requiredFeishuCliAccountId =
      (effectiveGroup.executionMode || 'container') === 'container'
        ? resolveFeishuCliBoundAccountId({
            channelContext: warmChannelContext,
            workspaceChannelAccountId: effectiveGroup.channel_account_id,
          })
        : null;

    const logTriggered = () =>
      logger.info(
        {
          baseChatJid,
          homeChatJid,
          agentId,
          messageCount: missedMessages.length,
        },
        'IM message triggered agent conversation processing',
      );
    // No runner takes input now (sendMessage would answer no_active): the
    // cold start reads and formats the batch itself.
    if (
      missedMessages.length === 0 ||
      !queue.hasActiveRunnerForMessage(virtualChatJid)
    ) {
      queue.enqueueTask(
        virtualChatJid,
        `agent-conv:${agentId}:${Date.now()}`,
        () => processAgentConversation(homeChatJid, agentId),
      );
      logTriggered();
      return;
    }
    if (
      !admitWarmSessionInputs({
        workspaceJid: homeChatJid,
        agentId,
        folder: effectiveGroup.folder,
        ownerId: effectiveGroup.created_by,
        teamLane: !!warmTeamRole,
        messages: missedMessages,
      })
    ) {
      return;
    }

    // IM and Web share one pipe-first path: a warm runner admits the input
    // through activeRouteAdmissions, which rebinds the exact per-input IM
    // reply scope. Never closeStdin here:
    // a runner held open for background Tasks would be killed mid-flight and
    // their completion summary would never be delivered.
    logger.debug(
      {
        virtualChatJid,
        missedMessages: missedMessages.length,
        lastSourceJid: missedMessages[missedMessages.length - 1]?.source_jid,
      },
      'Agent conversation messages: attempting to pipe into running agent',
    );
    const knownReferencedMessageIds = collectPersistedReferencedMessageIds(
      virtualChatJid,
      missedMessages,
    );
    const formatted =
      missedMessages.length > 0
        ? formatMessages(missedMessages, {
            knownMessageIds: knownReferencedMessageIds,
          })
        : '';
    const images = collectMessageImages(virtualChatJid, missedMessages, {
      knownMessageIds: knownReferencedMessageIds,
    });
    const imagesForAgent = images.length > 0 ? images : undefined;

    const lastAgentSourceJid =
      missedMessages[missedMessages.length - 1]?.source_jid || virtualChatJid;
    const deliveryTarget = createIpcDeliveryTarget(
      virtualChatJid,
      missedMessages,
    );
    const sendResult = formatted
      ? queue.sendMessage(
          virtualChatJid,
          formatted,
          imagesForAgent,
          (receipt) => {
            // 用户消息注入成功 → 挂起中的 agent 卡先定稿轮换
            activeHeldCardFinalizers.get(virtualChatJid)?.(
              lastAgentSourceJid,
              receipt?.deliveryId,
            );
            if (receipt) {
              activeAgentBuilderTurns.enqueueBatch(
                agentBuilderTurnScope(
                  agent?.group_folder ?? group.folder,
                  agentId,
                ),
                (receipt.coveredCursors ?? [receipt.cursor]).map((cursor) => ({
                  chatJid: receipt.chatJid,
                  messageId: cursor.id,
                  runtimeTurnId: receipt.deliveryId,
                  automationRunId: automationRunIdForInput(
                    missedMessages,
                    cursor.id,
                  ),
                })),
              );
              grantWorkspaceMemoryTurnToCurrentRunner(
                {
                  groupFolder: agent?.group_folder ?? group.folder,
                  agentId,
                },
                receipt.deliveryId,
              );
            }
          },
          lastAgentSourceJid,
          deliveryTarget,
          warmChannelContext,
          (receipt) =>
            invokeActiveRouteAdmission(
              agent?.group_folder ?? group.folder,
              lastAgentSourceJid,
              receipt,
              agentId,
            ),
          {
            feishuCliAccountId: requiredFeishuCliAccountId,
            interactionMode: requiredInteractionMode,
          },
        )
      : 'no_active';
    if (sendResult === 'sent' && deliveryTarget) {
      advanceNextPullCursorOnly(virtualChatJid, deliveryTarget.cursor);
      // Admission tracks the owners for cleanup. Direct warm delivery skips
      // cold startup and queued promotion, so acknowledge after publication.
      void beginBatchAckReactions(
        virtualChatJid,
        selectBatchProcessingIndicatorOwners(
          deliveryTarget.coveredCursors,
          lastAgentSourceJid,
        ),
      );
      if (missedMessages.length < allPendingMessages.length) {
        queue.enqueueTask(virtualChatJid, `agent-channel-next:${agentId}`, () =>
          processAgentConversation(homeChatJid, agentId),
        );
      }
    }
    if (sendResult === 'no_active') {
      // The runner was started for another Bot identity or interaction
      // mode: the cold start runs once it exits.
      queue.enqueueTask(
        virtualChatJid,
        `agent-conv:${agentId}:${Date.now()}`,
        () => processAgentConversation(homeChatJid, agentId),
      );
    }
    logTriggered();
  };
}

/**
 * Mention gating callback: when bot is NOT @mentioned in a group chat,
 * return true to process the message anyway, false to drop it.
 */
function shouldProcessGroupMessage(chatJid: string): boolean {
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return false;

  // activation_mode 直接存在 IM 群组自身的 registered_groups 记录上（绑定时设置），
  // 无需追溯 target_main_jid
  const mode = group.activation_mode ?? 'auto';

  switch (mode) {
    case 'always':
      return true; // 群聊不需要 @bot
    case 'when_mentioned': // 必须 @bot
    case 'owner_mentioned': // 需要 @bot，且后续还需检查 sender 是否为 owner
    case 'disabled': // 忽略所有消息（在调用方处理 disabled 的 DM 忽略）
      return false;
    case 'auto':
    default:
      // 兼容旧行为：require_mention defaults to false; if true → only process @mentions
      return group.require_mention !== true;
  }
}

/**
 * 检查发送者是否为群组 owner（用于 owner_mentioned 模式）。
 * 当 activation_mode 为 'owner_mentioned' 且 bot 被 @mention 时调用。
 * owner_im_id 通过 /owner_mention 命令设置，确保身份准确。
 */
function isGroupOwnerMessage(chatJid: string, senderImId?: string): boolean {
  if (!senderImId) return false;
  const group = registeredGroups[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return false;
  if (group.activation_mode !== 'owner_mentioned') return true; // 非 owner_mentioned 模式不检查
  if (!group.owner_im_id) return false; // 未设置 owner，拒绝所有（需要先执行 /owner_mention）
  return group.owner_im_id === senderImId;
}

/**
 * 群聊发言者白名单检查。
 * sender_allowlist 为 null/undefined 时不限制（默认），为空数组时无人可触发，
 * 为字符串数组时仅列表中的 open_id 可触发。
 */
function isSenderAllowedInGroup(
  chatJid: string,
  senderImId?: string,
  getCurrentFeishuOwner?: () => string | undefined,
): boolean {
  const conversationJid = channelConversationJid(
    stripVirtualJidSuffix(chatJid),
  );
  const group =
    registeredGroups[conversationJid] ?? getRegisteredGroup(conversationJid);
  // The first Feishu DM is also the trusted owner-discovery event. Let an
  // unknown chat reach admission only if there is no known account owner yet,
  // or this sender already matches that owner.
  if (!group) {
    if (getChannelType(conversationJid) !== 'feishu') return false;
    const accountId = parseChannelAddress(conversationJid)?.channelAccountId;
    const account = accountId ? getChannelAccount(accountId) : undefined;
    // First-class and legacy connections pass the live account-local owner
    // resolver. Falling back to a user-level owner for every Bot lets one
    // account's identity leak into another account's first-DM admission.
    const knownOwner = getCurrentFeishuOwner
      ? getCurrentFeishuOwner()
      : account?.is_legacy_default
        ? getUserFeishuConfig(account.owner_user_id)?.ownerOpenId
        : undefined;
    return isUnknownFeishuSenderAllowed(knownOwner, senderImId);
  }

  // The explicit response audience is evaluated for p2p, ordinary groups and
  // every topic message. It is deliberately independent from mention policy.
  return isSenderAdmittedByGroupPolicy(
    group,
    senderImId,
    getChannelType(conversationJid),
  );
}

function handleIncomingFollowUp(input: {
  targetJid: string;
  sourceJid: string;
  messageId: string;
  senderImId: string;
  requestedMode?: FollowUpMode;
  coalesceBundleId?: string;
}): import('./types.js').FollowUpDisposition {
  const activeRunId = queue.getActiveQueryId(input.targetJid);
  if (!activeRunId) return { disposition: 'started' };
  // The worker may have reported blocked while this turn is still winding
  // down. Such inputs bypass the usual warm and cold started paths.
  if (
    !admitDelegatedWorkerInput(
      input.targetJid,
      [input.messageId],
      input.requestedMode,
    )
  ) {
    return { disposition: 'queued', runId: activeRunId };
  }
  const hasEarlierBundleComment = input.coalesceBundleId
    ? listQueuedFollowUps(input.targetJid).some((item) => {
        if (item.id === input.messageId) return false;
        const link = item.channel_context?.message.contentLink;
        return (
          (link?.kind === 'forward_bundle' ||
            link?.kind === 'rapid_topic_bundle') &&
          link.bundleId === input.coalesceBundleId &&
          link.role === 'forwarder_comment'
        );
      })
    : false;
  const coalesceActiveRoot =
    Boolean(input.coalesceBundleId) &&
    !hasEarlierBundleComment &&
    queue.activeQueryExclusivelyCoversMessage(
      input.targetJid,
      input.coalesceBundleId!,
    );
  const mode = resolveFollowUpMode(
    input.requestedMode ?? (coalesceActiveRoot ? 'steer' : undefined),
  );
  setMessageFollowUp(input.targetJid, input.messageId, {
    mode,
    status: 'queued',
    runId: activeRunId,
  });
  if (mode === 'steer') {
    const result = steerQueuedFollowUpBatch(input.targetJid, input.messageId);
    if (result.ok) {
      return { disposition: 'steered', runId: activeRunId };
    }
  }
  const position =
    listQueuedFollowUps(input.targetJid).findIndex(
      (item) => item.id === input.messageId,
    ) + 1;
  return {
    disposition: 'queued',
    runId: activeRunId,
    position: Math.max(position, 1),
  };
}

/** Serialization key of a queue JID: one per Session of a workspace folder. */
function queueSerializationKey(groupJid: string): string {
  // Agent virtual JIDs: {chatJid}#agent:{agentId} → separate serialization key
  const agentSep = groupJid.indexOf('#agent:');
  if (agentSep >= 0) {
    const baseJid = groupJid.slice(0, agentSep);
    const agentId = groupJid.slice(agentSep + 7);
    const group = registeredGroups[baseJid];
    const folder = group?.folder || baseJid;
    return `${folder}#${agentId}`;
  }
  const group = registeredGroups[groupJid];
  return group?.folder || groupJid;
}

/**
 * The queue JID of the Session a card answers for: its `#agent:` route names
 * it. Null for any other card, or when that Session is gone.
 */
function cardSessionJid(cardJid: string): string | null {
  const agentId = agentIdOfJid(cardJid);
  return agentId ? runtimeJidOfSession(agentId) : null;
}

/**
 * 飞书流式卡片按钮中断回调。
 * 仅由飞书卡片按钮触发，不涉及自动关键词检测。
 */
function handleCardInterrupt(
  chatJid: string,
  operatorImId: string,
): FollowUpActionResult {
  if (!operatorImId) {
    return { ok: false, message: '无法验证操作者身份，未执行中断。' };
  }
  const sourceChatJid = channelConversationJid(stripVirtualJidSuffix(chatJid));
  if (
    getChannelType(sourceChatJid) === 'feishu' &&
    !isSenderAllowedInGroup(sourceChatJid, operatorImId)
  ) {
    return { ok: false, message: '你没有中断这个会话的权限。' };
  }
  const sessionJid = cardSessionJid(chatJid);
  const interrupted = sessionJid
    ? queue.interruptQuery(sessionJid, undefined, 'stop')
    : false;
  if (!interrupted) {
    return { ok: false, message: '当前回复已经结束，无需中断。' };
  }
  logger.info({ chatJid, operatorImId }, 'Card interrupt: query interrupted');

  const session = getStreamingSession(chatJid);
  if (session?.isActive()) {
    // Let the callback acknowledge immediately; the session preserves the
    // generated answer and exclusively owns the asynchronous card finalization.
    void session.abort('已停止').catch((err) => {
      logger.debug({ err, chatJid }, 'Failed to abort streaming card');
    });
  }
  return { ok: true, state: 'interrupting', message: '已停止当前回复。' };
}

/**
 * Sessions whose active run was stopped because its only input was recalled
 * (prod P2-4). The run consumes the entry on its next output: it settles the
 * withdrawn input (Turn cancelled, cursor committed), removes any provider
 * card it created, and drops the interrupted query's trailing stream output
 * so no card is created after the stop.
 */
const recallStoppedSessions = new Map<
  string,
  { messageId: string; at: number }
>();
const RECALL_STOP_TTL_MS = 10 * 60 * 1000;

/**
 * Consume the recall stop of `logicalJid`. Only a stop for an input of the
 * calling run applies: a stale entry (its run ended without another output)
 * must never settle a later run's unrelated input.
 */
function takeRecallStop(
  logicalJid: string,
  ownsInput: (messageId: string) => boolean,
): { messageId: string; at: number } | undefined {
  const stop = recallStoppedSessions.get(logicalJid);
  if (!stop) return undefined;
  recallStoppedSessions.delete(logicalJid);
  if (Date.now() - stop.at > RECALL_STOP_TTL_MS) return undefined;
  return ownsInput(stop.messageId) ? stop : undefined;
}

/**
 * Close a Turn whose input an explicit interrupt (`/break`, stop button,
 * recall, steer) already consumed. Without this the Turn stayed `running`
 * with heartbeats for as long as the warm runner lived, and a restart could
 * fence or replay the consumed input. Uncertain/refused deliveries keep the
 * normal settlement path, which owns their notices.
 */
function settleInterruptedChannelTurn(
  runtimes: Map<string, ChannelTurnRuntime>,
  inputTurnId: string,
  reason: string,
): boolean {
  const runtime = runtimes.get(inputTurnId);
  if (!runtime) return false;
  if (
    getUncertainChannelOutboxForTurn(runtime.runId) ||
    getFailedChannelOutboxForTurn(runtime.runId)
  ) {
    return false;
  }
  const settled = runtime.cancel(reason);
  if (settled) {
    runtime.dispose();
    runtimes.delete(inputTurnId);
  } else {
    logger.warn(
      { runId: runtime.runId, inputTurnId, reason },
      'Interrupted channel turn could not be settled',
    );
  }
  return settled;
}

/**
 * A recall stop leaves no framework artifact: terminalize the card without
 * a "已停止" note (awaiting an in-flight creation, so a card created in the
 * race is included), then delete every card message it published through
 * the Bot's own Feishu `recall_message` capability.
 */
async function discardRecalledStreamingCard(input: {
  session: StreamingSession;
  transportJid: string | null | undefined;
  logicalJid: string;
  recalledMessageId: string;
}): Promise<void> {
  try {
    await input.session.abort();
  } catch (err) {
    logger.debug(
      { err, logicalJid: input.logicalJid },
      'Recalled-input streaming card abort failed',
    );
  }
  input.session.dispose();
  const messageIds =
    (
      input.session as { getAllMessageIds?: () => string[] }
    ).getAllMessageIds?.() ?? [];
  if (
    messageIds.length === 0 ||
    !input.transportJid ||
    getChannelType(input.transportJid) !== 'feishu'
  ) {
    return;
  }
  const context = getMessageChannelTurnContext(
    input.logicalJid,
    input.recalledMessageId,
  );
  if (!context) {
    logger.warn(
      { logicalJid: input.logicalJid, messageIds },
      'Recalled-input card left in place: no channel context to delete it',
    );
    return;
  }
  for (const messageId of messageIds) {
    try {
      await imManager.executeFeishuCapability(input.transportJid, context, {
        operation: 'recall_message',
        params: { messageId },
      });
    } catch (err) {
      logger.warn(
        { err, logicalJid: input.logicalJid, messageId },
        'Failed to delete the card of a recalled input',
      );
    }
  }
}

/**
 * Stop the exact active query of a Session the way `/break` does: interrupt
 * the runner, release its processing indicators and terminalize the live
 * card. The interrupted input is consumed (its cursor commits) and its Turn
 * closes as cancelled; nothing is replied by the framework here. A recall
 * stop terminalizes the card silently (no "已停止" note).
 */
function interruptActiveSessionRun(
  targetJid: string,
  label: string,
  options: { silentCard?: boolean } = {},
): { activeRunId: string | null; interrupted: boolean } {
  const activeRunId = queue.getActiveQueryId(targetJid) ?? null;
  const interrupted = activeRunId
    ? queue.interruptQuery(targetJid, activeRunId, 'stop')
    : false;
  if (interrupted) {
    void clearTrackedProcessingIndicators(targetJid);
    const session = getStreamingSession(targetJid);
    if (session?.isActive()) {
      void session
        .abort(options.silentCard ? undefined : '已停止')
        .catch((err) => {
          logger.debug(
            { err, targetJid, label },
            'Failed to abort streaming card after session interrupt',
          );
        });
    }
  }
  return { activeRunId, interrupted };
}

interface ChannelTurnIdentityScope {
  provider: string;
  accountId: string;
  agentId: string;
}

/**
 * Channel identity of the Turn an input of `logicalJid` (a session's runtime
 * JID) that arrived through `sourceJid` owns — derived exactly like
 * ChannelTurnRuntime.start: provider and Bot account from the transport
 * route, session from the logical JID.
 */
function channelTurnScopeForInput(
  logicalJid: string,
  sourceJid: string | null | undefined,
): ChannelTurnIdentityScope | null {
  const agentId = agentIdOfJid(logicalJid);
  if (!sourceJid || !agentId) return null;
  const address = parseChannelAddress(sourceJid);
  if (!address) return null;
  const conversationJid = channelConversationJid(sourceJid);
  const accountId =
    address.channelAccountId ??
    (registeredGroups[conversationJid] ?? getRegisteredGroup(conversationJid))
      ?.channel_account_id;
  if (!accountId) return null;
  return { provider: address.provider, accountId, agentId };
}

/**
 * Withdrawn inputs never run again; close any Turn they parked for a retry.
 * Scoped to the withdrawing Session's channel account and session: the same
 * native message id reaches every Bot of a chat.
 */
function closeRetryWaitTurnsForWithdrawnInputs(
  scope: ChannelTurnIdentityScope | null,
  inputIds: readonly string[],
  reason: string,
): void {
  if (!scope || inputIds.length === 0) return;
  try {
    cancelRetryWaitChannelTurnsForInputs({
      ...scope,
      correlationIds: inputIds,
      reason,
    });
  } catch (err) {
    logger.warn(
      { err, inputIds, ...scope },
      'Failed to close retry_wait turns for withdrawn inputs',
    );
  }
}

/**
 * The sender recalled a native message. Withdraw it from execution:
 *  - still durably queued → cancelled and removed from the visible queue;
 *  - held for a merged-forward companion, or persisted but not yet picked
 *    up (no active run) → cancelled;
 *  - the only input of the executing batch → stopped with `/break`
 *    semantics, without any framework reply;
 *  - one of several inputs of an executing batch → left alone (it is already
 *    part of the prompt); a reply to the gone anchor closes quietly.
 */
function handleChannelMessageRecalled(
  chatJid: string,
  messageId: string,
): void {
  if (!messageId) return;
  const conversationJid = channelConversationJid(chatJid);
  let rows: ReturnType<typeof listInboundMessagesById>;
  try {
    rows = listInboundMessagesById(messageId).filter(
      (row) =>
        !!row.source_jid &&
        channelConversationJid(row.source_jid) === conversationJid,
    );
  } catch (err) {
    logger.warn({ err, chatJid, messageId }, 'Recall lookup failed');
    return;
  }
  // Team mode: copies of the message given to further work items go with it.
  for (const row of rows) {
    const stored = getAgentBuilderInputMessage(row.chat_jid, messageId);
    for (const copyId of followupCopyIdsOf(
      conversationJid,
      messageId,
      stored?.attachments,
    )) {
      handleChannelMessageRecalled(chatJid, copyId);
    }
  }
  const withdrawBeforeExecution = (row: (typeof rows)[number]): void => {
    const logicalJid = row.chat_jid;
    if (!cancelPendingInboundMessage(logicalJid, messageId)) return;
    closeRetryWaitTurnsForWithdrawnInputs(
      channelTurnScopeForInput(logicalJid, row.source_jid),
      [messageId],
      'Input recalled',
    );
    broadcastFollowUpUpdate(logicalJid, {
      id: messageId,
      delivery_status: 'cancelled',
      delivery_run_id: null,
      delivery_updated_at: new Date().toISOString(),
    });
    const indicatorJid = getChannelType(row.source_jid ?? '')
      ? row.source_jid!
      : null;
    if (indicatorJid) {
      void clearStandaloneProcessingIndicator(
        logicalJid,
        indicatorJid,
        messageId,
      );
    }
    logger.info(
      { chatJid, logicalJid, messageId, status: row.delivery_status },
      'Recalled message withdrawn before execution',
    );
  };
  for (const row of rows) {
    const logicalJid = row.chat_jid;
    // Also when its turn is long over: a Worker it asked for may still run.
    endDelegatingRequests(logicalJid, [messageId]);
    if (row.delivery_status === 'awaiting_companion') {
      // A merged-forward root held for its companion note: it has not run.
      withdrawBeforeExecution(row);
      continue;
    }
    if (
      row.delivery_status === 'queued' ||
      row.delivery_status === 'promoting'
    ) {
      const result = cancelFollowUp(logicalJid, messageId);
      logger.info(
        { chatJid, logicalJid, messageId, cancelled: result.ok },
        'Recalled message withdrawn from the durable queue',
      );
      continue;
    }
    if (
      row.delivery_status === 'cancelled' ||
      row.delivery_status === 'subsumed'
    ) {
      continue;
    }
    const pending = getMessagesSince(
      logicalJid,
      lastAgentTimestamp[logicalJid] || EMPTY_CURSOR,
    );
    if (!pending.some((message) => message.id === messageId)) continue;
    const activeRunId = queue.getActiveQueryId(logicalJid);
    if (!activeRunId) {
      withdrawBeforeExecution(row);
      continue;
    }
    // The input is part of the executing prompt. Record the withdrawal
    // durably so no restart or recovery path ever re-runs it.
    cancelPendingInboundMessage(logicalJid, messageId);
    if (pending.length === 1) {
      recallStoppedSessions.set(logicalJid, { messageId, at: Date.now() });
      const { interrupted } = interruptActiveSessionRun(logicalJid, 'recall', {
        silentCard: true,
      });
      if (!interrupted) recallStoppedSessions.delete(logicalJid);
      logger.info(
        { chatJid, logicalJid, messageId, activeRunId, interrupted },
        'Recalled message was the only executing input; stopped its run',
      );
      continue;
    }
    logger.info(
      { chatJid, logicalJid, messageId, batchSize: pending.length },
      'Recalled message is part of a larger executing batch; left running',
    );
  }
}

/**
 * Target of a runtime control command. Group routes arrive pre-resolved
 * (they may carry a native topic); only a P2P route is resolved here from
 * the chat's explicit binding, identically for `/break`, `/clear`, `/fresh`.
 */
function resolveRuntimeControlTarget(
  sourceJid: string,
  targetJid: string | undefined,
  chatType?: string,
): string | 'unbound' | undefined {
  if (targetJid) return targetJid;
  const group = registeredGroups[sourceJid] ?? getRegisteredGroup(sourceJid);
  if (!group) return undefined;
  // Only a 1:1 chat names its target by binding alone. A group whose route
  // failed — above all a native topic container, bound to the workspace and
  // not to a session — must report "no target".
  if (isNativeContextContainer(sourceJid, group)) return undefined;
  if (!isDirectImConversation(sourceJid, group, chatType)) return undefined;
  const target = resolveBoundChatTarget(
    group,
    (jid) => registeredGroups[jid] ?? getRegisteredGroup(jid),
    getAgent,
  );
  if (target) return target.targetChatJid;
  // A binding whose session is gone is a missing target, not an unbound chat.
  return group.target_agent_id ? undefined : 'unbound';
}

/**
 * `/clear` and `/fresh` destroy Session context, so they share the
 * OWNER_REQUIRED_IM_COMMANDS boundary with their generic slash forms even
 * when the connector parses them as runtime controls. A 1:1 chat claims its
 * sender on first use, mirroring handleCommand; groups never auto-claim.
 */
function checkRuntimeControlOwner(
  cmd: 'clear' | 'fresh',
  sourceJid: string,
  senderImId: string | undefined,
  chatType?: string,
): string | null {
  let group = registeredGroups[sourceJid] ?? getRegisteredGroup(sourceJid);
  if (
    group &&
    !group.owner_im_id &&
    group.owner_claim_source !== 'transfer_reset' &&
    senderImId &&
    isDirectImConversation(sourceJid, group, chatType)
  ) {
    const claimSource = isDirectMessageJid(sourceJid)
      ? 'trusted_direct'
      : 'auto_feishu';
    const claimed = claimOwner(group, senderImId, claimSource);
    persistGroupUpdate(sourceJid, claimed, registeredGroups);
    group = claimed;
    logger.info(
      { sourceJid, senderImId, cmd },
      'Auto-claimed DM owner on first runtime control command',
    );
  }
  const ownerCheck = checkImOwnerCommand(
    cmd,
    group,
    senderImId,
    imOwnerCheckOptions(sourceJid, group, senderImId, chatType),
  );
  return ownerCheck.ok ? null : `⚠️ ${ownerCheck.reason}`;
}

interface WithdrawnTurnCardCleanup {
  cardId: string;
  logicalJid: string;
  inputId: string;
}

/**
 * Startup repair for Turns whose input was withdrawn while their run was
 * alive, before follow-up recovery, reconciliation or message replay can
 * fence, rewrite or re-run them:
 *  - the input was recalled (Inbox `ignored/recalled`) or withdrawn
 *    (message `cancelled`): the Turn is cancelled, the message stays
 *    excluded from replay, and a still-live card is handed back for silent
 *    removal once the channels are connected;
 *  - the run was explicitly stopped — its card carries the structured
 *    `stopReason` marker (never inferred from visible text) — and nothing was
 *    delivered or left uncertain: the stop consumed the batch, so the Turn
 *    is cancelled and the Session cursor advances past the input.
 * A Turn leased by a live run of this process is never touched. Idempotent.
 */
function repairWithdrawnChannelTurnsOnStartup(): WithdrawnTurnCardCleanup[] {
  const cleanups: WithdrawnTurnCardCleanup[] = [];
  const now = new Date().toISOString();
  const ownLeasePrefix = `happyclaw:${process.pid}:`;
  for (const turn of listNonterminalChannelTurnRuns()) {
    const inputId = turn.correlationId;
    if (!inputId) continue;
    if (
      turn.leaseOwner?.startsWith(ownLeasePrefix) &&
      turn.leaseExpiresAt !== null &&
      turn.leaseExpiresAt > now
    ) {
      continue;
    }
    try {
      const conversationJid = channelConversationJid(turn.sourceJid);
      const rows = listInboundMessagesById(inputId).filter(
        (row) =>
          !!row.source_jid &&
          channelConversationJid(row.source_jid) === conversationJid,
      );
      const inbox = getChannelInboxByExternalMessage({
        provider: turn.provider,
        accountId: turn.accountId,
        externalMessageId: inputId,
      });
      const recalled =
        inbox?.status === 'ignored' && inbox.error === 'recalled';
      const withdrawn = rows.some((row) => row.delivery_status === 'cancelled');
      if (getUncertainChannelOutboxForTurn(turn.id)) continue;
      const card = getPrimaryStreamingCardForTurn(turn.id);
      const cardSnapshot =
        card?.snapshot && typeof card.snapshot === 'object'
          ? (card.snapshot as { stopReason?: unknown })
          : undefined;
      const explicitlyStopped =
        card?.status === 'aborted' &&
        cardSnapshot?.stopReason === EXPLICIT_STOP_REASON &&
        !getDeliveredChannelOutboxForTurn(turn.id);
      if (!recalled && !withdrawn && !explicitlyStopped) continue;
      const reason =
        recalled || withdrawn
          ? 'Startup repair: input recalled by sender'
          : 'Startup repair: input consumed by an explicit stop';
      if (!cancelChannelTurnRunById(turn.id, reason)) continue;
      for (const row of rows) {
        if (recalled || withdrawn) {
          cancelPendingInboundMessage(row.chat_jid, inputId);
          continue;
        }
        const cursor = getMessageCursor(row.chat_jid, inputId);
        if (cursor) advanceCursors(row.chat_jid, cursor);
      }
      if (
        (recalled || withdrawn) &&
        card &&
        !(
          CHANNEL_RELIABILITY_TERMINAL_STATUSES.cards as readonly string[]
        ).includes(card.status) &&
        rows[0]
      ) {
        cleanups.push({
          cardId: card.id,
          logicalJid: rows[0].chat_jid,
          inputId,
        });
      }
      logger.info(
        {
          runId: turn.id,
          inputId,
          status: turn.status,
          recalled,
          withdrawn,
          explicitlyStopped,
          logicalJids: rows.map((row) => row.chat_jid),
        },
        'Repaired a channel turn whose input was withdrawn before restart',
      );
    } catch (err) {
      logger.warn(
        { err, runId: turn.id },
        'Startup repair of a withdrawn channel turn failed',
      );
    }
  }
  return cleanups;
}

/**
 * After the channels connect, silently remove the live card a recalled input
 * left behind (startup repair cancelled its Turn), then terminalize the card
 * record so reconciliation does not rewrite it into an "interrupted" card.
 * When removal is impossible the record stays non-terminal: reconciliation
 * then terminalizes it visibly rather than leaving a live skeleton.
 */
async function discardWithdrawnTurnCardsAfterConnect(
  cleanups: readonly WithdrawnTurnCardCleanup[],
): Promise<void> {
  for (const cleanup of cleanups) {
    try {
      const card = getStreamingCardRecord(cleanup.cardId);
      if (
        !card ||
        (
          CHANNEL_RELIABILITY_TERMINAL_STATUSES.cards as readonly string[]
        ).includes(card.status)
      ) {
        continue;
      }
      let removed = !card.messageId;
      if (card.messageId && getChannelType(card.sourceJid) === 'feishu') {
        const context = getMessageChannelTurnContext(
          cleanup.logicalJid,
          cleanup.inputId,
        );
        if (context) {
          try {
            await imManager.executeFeishuCapability(card.sourceJid, context, {
              operation: 'recall_message',
              params: { messageId: card.messageId },
            });
            removed = true;
          } catch (err) {
            logger.warn(
              { err, cardId: card.id },
              'Could not remove the card of a recalled input at startup',
            );
          }
        }
      }
      if (!removed) continue;
      finalizeStreamingCardRecord(card.id, card.revision, {
        status: 'aborted',
        error: 'Input recalled by sender; card removed',
      });
    } catch (err) {
      logger.warn(
        { err, cardId: cleanup.cardId },
        'Startup removal of a recalled input card failed',
      );
    }
  }
}

/**
 * `/break` (every IM channel) is a session cutoff, not a message for the Agent. Cancel
 * everything that was already durably queued, then interrupt the exact active
 * query. Messages admitted after this synchronous cutoff remain runnable.
 */
async function handleSessionBreak(input: {
  sourceJid: string;
  targetJid?: string;
  senderImId: string;
  /** Provider chat type of the command message, when the connector knows it. */
  chatType?: string;
}): Promise<string> {
  learnFeishuDirectChat(input.sourceJid, input.chatType);
  const targetJid = resolveRuntimeControlTarget(
    input.sourceJid,
    input.targetJid,
    input.chatType,
  );
  if (targetJid === 'unbound') return UNBOUND_CHAT_REPLY;
  if (!targetJid) return '当前绑定目标不存在，无法执行 /break。';

  const { activeRunId, interrupted, cancelled } = breakLane(
    targetJid,
    'Input cancelled by /break',
  );

  logger.info(
    {
      sourceJid: input.sourceJid,
      targetJid,
      senderImId: input.senderImId,
      activeRunId,
      interrupted,
      cancelledMessageIds: cancelled.map((item) => item.id),
    },
    'Session break processed',
  );
  return interrupted || cancelled.length > 0
    ? 'Current task stopped.'
    : 'No active task to stop.';
}

/**
 * `/break` on a lane: withdraw every input it has not run yet (cut off now)
 * and interrupt the turn it runs. Also how a stopped work item's worker
 * lane is stopped.
 */
function breakLane(
  targetJid: string,
  reason: string,
): {
  activeRunId: string | null;
  interrupted: boolean;
  cancelled: ReturnType<typeof cancelQueuedFollowUpsAtCutoff>;
} {
  const deliveryUpdatedAt = new Date().toISOString();
  // A delegated item's report stays queued: its item has ended, and the
  // report is the only news of it.
  const cancelled = cancelQueuedFollowUpsAtCutoff(
    targetJid,
    deliveryUpdatedAt,
    isDelegatedReportInput,
  );
  // Nor does it delegate the next stage of what was asked before the stop.
  endDelegatingRequests(
    targetJid,
    listQueuedFollowUps(targetJid)
      .filter(isDelegatedReportInput)
      .map((item) => item.id),
  );
  cancelAutomationInputs(cancelled, 'break');
  for (const item of cancelled) {
    broadcastFollowUpUpdate(targetJid, {
      id: item.id,
      delivery_status: 'cancelled',
      delivery_run_id: item.delivery_run_id,
      delivery_updated_at: deliveryUpdatedAt,
    });
    const indicatorJid =
      item.source_jid && getChannelType(item.source_jid)
        ? item.source_jid
        : getChannelType(targetJid)
          ? targetJid
          : null;
    if (indicatorJid) {
      void clearStandaloneProcessingIndicator(targetJid, indicatorJid, item.id);
    }
  }
  closeRetryWaitTurnsOfInputs(targetJid, cancelled, reason);
  // The cutoff took the inputs a usage-limit wait had parked.
  endUsageLimitWait(targetJid, 'cancelled');
  if (cancelled.length) restoreCancelledWorkerAnswer(targetJid);

  const run = interruptActiveSessionRun(targetJid, '/break');
  // Between failed attempts no query runs: the stop ends the armed retry.
  const interrupted = run.interrupted || queue.stopArmedRetry(targetJid);
  // A query the stop ends dispatches what the cutoff kept when it goes
  // idle; without one (a usage-limit wait, an armed retry) nothing would.
  if (!run.activeRunId) releaseKeptReports(targetJid);
  return { activeRunId: run.activeRunId, interrupted, cancelled };
}

/**
 * Hand the delegated reports a cutoff kept in a lane to the cold reader,
 * so they run now: no query is left in the lane to dispatch them when it
 * goes idle. Other queued inputs are left as they are.
 */
function releaseKeptReports(laneJid: string): void {
  const reports = listQueuedFollowUps(laneJid).filter(isDelegatedReportInput);
  if (reports.length === 0) return;
  const runId = `recovery:${crypto.randomUUID()}`;
  const deliveryUpdatedAt = new Date().toISOString();
  if (!releaseQueuedFollowUpBatch(reports, runId, deliveryUpdatedAt)) return;
  broadcastFollowUpBatchUpdate(laneJid, reports, runId, deliveryUpdatedAt);
  enqueueReleasedFollowUp(reports[reports.length - 1]);
}

/**
 * After /clear or /fresh: the reset's cursor passed the delegated reports
 * that waited in the queue. They move behind it and run now: their items
 * have ended, and the report is the only news of them.
 */
function requeueKeptReportsAfterReset(laneJid: string): void {
  const reports = listQueuedFollowUps(laneJid).filter(isDelegatedReportInput);
  if (reports.length === 0) return;
  moveMessagesToIngestTail(
    laneJid,
    reports.map((report) => report.id),
  );
  releaseKeptReports(laneJid);
}

/** Close the retry_wait turns of inputs withdrawn from a lane. */
function closeRetryWaitTurnsOfInputs(
  laneJid: string,
  inputs: ReadonlyArray<{ id: string; source_jid?: string | null }>,
  reason: string,
): void {
  for (const input of inputs) {
    closeRetryWaitTurnsForWithdrawnInputs(
      channelTurnScopeForInput(laneJid, input.source_jid),
      [input.id],
      reason,
    );
  }
}

/** The stored inputs of the batch a failed attempt read. */
function retrySnapshotInputs(laneJid: string, snapshot: MessageRetrySnapshot) {
  return snapshot.coveredCursors
    .map((cursor) => getAgentBuilderInputMessage(laneJid, cursor.id))
    .filter((message) => message !== null);
}

/**
 * An explicit stop interrupts a lane's query: what its inputs asked for ends.
 * Inputs piped while the runner booted share the turn of the batch it started
 * on, and the query then covers only them; the registry still has that batch.
 */
function endRequestsOfStoppedQuery(
  laneJid: string,
  inputIds: readonly string[],
): void {
  const agentId = agentIdOfJid(laneJid);
  const session = agentId ? getAgent(agentId) : undefined;
  if (!session) return;
  const running = activeAgentBuilderTurns.activeBatch(
    agentBuilderTurnScope(session.group_folder, session.id),
  );
  endDelegatingRequests(laneJid, [
    ...new Set([...inputIds, ...running.map((turn) => turn.messageId)]),
  ]);
}

/**
 * An explicit stop ended a lane's armed retry: the batch the failed attempt
 * read is settled as stopped, like a stopped turn, and never runs again.
 */
function settleStoppedRetryBatch(
  laneJid: string,
  snapshot: MessageRetrySnapshot | null,
): void {
  if (!snapshot) return;
  const inputs = retrySnapshotInputs(laneJid, snapshot);
  endDelegatingRequests(
    laneJid,
    inputs.map((input) => input.id),
  );
  cancelAutomationInputs(inputs, 'break');
  advanceCursors(laneJid, snapshot.cursor);
  closeRetryWaitTurnsOfInputs(laneJid, inputs, 'Input stopped between retries');
  void clearTrackedProcessingIndicators(laneJid);
}

async function handleFeishuSessionClear(input: {
  sourceJid: string;
  targetJid?: string;
  senderImId: string;
  chatType?: string;
}): Promise<string> {
  learnFeishuDirectChat(input.sourceJid, input.chatType);
  const ownerRejection = checkRuntimeControlOwner(
    'clear',
    input.sourceJid,
    input.senderImId,
    input.chatType,
  );
  if (ownerRejection) return ownerRejection;
  const targetJid = resolveRuntimeControlTarget(
    input.sourceJid,
    input.targetJid,
    input.chatType,
  );
  if (targetJid === 'unbound') return UNBOUND_CHAT_REPLY;
  const runtime = targetJid ? resolveFollowUpRuntime(targetJid) : null;
  if (!targetJid || !runtime) {
    return '当前绑定目标不存在，无法执行 /clear。';
  }
  try {
    await executeSessionReset(
      runtime.baseChatJid,
      runtime.effectiveGroup.folder,
      {
        queue,
        broadcast: broadcastNewMessage,
        setLastAgentTimestamp: setCursors,
      },
      runtime.agentId,
    );
    logger.info(
      {
        sourceJid: input.sourceJid,
        targetJid,
        senderImId: input.senderImId,
      },
      'Feishu session clear processed',
    );
    return 'Session context cleared.';
  } catch (err) {
    logger.error(
      { err, sourceJid: input.sourceJid, targetJid },
      'Feishu session clear failed',
    );
    return 'Failed to clear the session context. Please try again.';
  }
}

async function handleFeishuSessionFresh(input: {
  sourceJid: string;
  targetJid?: string;
  senderImId: string;
  notes: string;
  chatType?: string;
}): Promise<string> {
  learnFeishuDirectChat(input.sourceJid, input.chatType);
  const ownerRejection = checkRuntimeControlOwner(
    'fresh',
    input.sourceJid,
    input.senderImId,
    input.chatType,
  );
  if (ownerRejection) return ownerRejection;
  const targetJid = resolveRuntimeControlTarget(
    input.sourceJid,
    input.targetJid,
    input.chatType,
  );
  if (targetJid === 'unbound') return UNBOUND_CHAT_REPLY;
  const runtime = targetJid ? resolveFollowUpRuntime(targetJid) : null;
  if (!targetJid || !runtime) {
    return '当前绑定目标不存在，无法执行 /fresh。';
  }
  try {
    const snapshotCwd = resolveWorkspaceProjectRoot(runtime.effectiveGroup, {
      agentId: runtime.agentId,
    });
    const snapshot = await captureWorkspaceSnapshot(snapshotCwd);
    const handoff = formatFreshWindowHandoff({
      notes: input.notes,
      snapshot,
    });
    await executeFreshWindowReset(
      runtime.baseChatJid,
      runtime.effectiveGroup.folder,
      {
        queue,
        broadcast: broadcastNewMessage,
        setLastAgentTimestamp: setCursors,
      },
      { agentId: runtime.agentId, handoff },
    );
    logger.info(
      {
        sourceJid: input.sourceJid,
        targetJid,
        senderImId: input.senderImId,
      },
      'Feishu session fresh window processed',
    );
    return FRESH_WINDOW_SUCCESS_REPLY;
  } catch (err) {
    logger.error(
      { err, sourceJid: input.sourceJid, targetJid },
      'Feishu session fresh window failed',
    );
    return FRESH_WINDOW_FAILURE_REPLY;
  }
}

function resolveChannelAccountWorkspace(account: ChannelAccount): {
  jid: string;
  folder: string;
} | null {
  return resolveChannelAccountFallbackWorkspace(account, {
    getGroup: getRegisteredGroup,
    getHome: getUserHomeGroup,
  });
}

/**
 * Resolve a canonical WhatsApp transport identity onto an existing legacy key
 * without changing durable data. Authorization still runs after this lookup.
 */
function normalizeWhatsAppInboundConversationJid(jid: string): string | null {
  const canonicalJid = canonicalizeWhatsAppConversationJid(jid);
  const resolved = resolveWhatsAppConversationAliasFromGroups(
    canonicalJid,
    registeredGroups,
  );
  if (resolved.status === 'conflict') {
    logger.warn(
      { canonicalJid, aliases: resolved.aliases },
      'Rejected ambiguous legacy WhatsApp aliases; run offline repair',
    );
    return null;
  }
  return resolved.jid;
}

async function disconnectChannelAccountById(accountId: string): Promise<void> {
  const account = getChannelAccount(accountId);
  if (!account) return;
  await imManager.disconnectUserChannelAccount(
    account.owner_user_id,
    account.provider,
    account.id,
  );
  updateChannelAccountStatus(account.id, 'disconnected');
}

async function reloadChannelAccountById(accountId: string): Promise<boolean> {
  const account = getChannelAccount(accountId);
  if (!account) return false;
  await imManager.disconnectUserChannelAccount(
    account.owner_user_id,
    account.provider,
    account.id,
  );
  if (!account.enabled) {
    updateChannelAccountStatus(account.id, 'disconnected');
    return false;
  }
  const secret = loadChannelAccountSecret(account.secret_ref);
  const workspace = resolveChannelAccountWorkspace(account);
  if (!secret || !workspace) {
    updateChannelAccountStatus(
      account.id,
      'error',
      !secret ? 'Credentials are missing' : 'Default workspace is missing',
    );
    return false;
  }

  updateChannelAccountStatus(account.id, 'connecting');
  const baseOnNewChat = buildOnNewChat(
    account.owner_user_id,
    workspace.folder,
    account.provider === 'feishu'
      ? () => secret.ownerOpenId || undefined
      : undefined,
  );
  const onNewChat = (jid: string, name: string) => {
    baseOnNewChat(jid, name);
    const group = registeredGroups[jid] ?? getRegisteredGroup(jid);
    if (!group) return;
    const updated = attachDefaultChannelAccountMount({
      sourceJid: jid,
      group,
      accountId: account.id,
      fallbackWorkspaceJid: workspace.jid,
      userId: account.owner_user_id,
      onCreated: (agent, workspaceJid) => {
        broadcastAgentStatus(
          workspaceJid,
          agent.id,
          'idle',
          agent.name,
          '',
          undefined,
          'conversation',
        );
      },
    });
    // Steady-state inbound messages resolve to an already-attached group;
    // rewriting an identical row on every message was pure write amplification.
    if (updated === group) return;
    setRegisteredGroup(jid, updated);
    registeredGroups[jid] = updated;
  };
  const common = {
    accountId: account.id,
    scopeIncomingJids: !account.is_legacy_default,
    ignoreMessagesBefore: Date.now(),
    onMessagePersisted: onImMessagePersisted,
    // Every connector offers its inputs to the durable follow-up queue and
    // parses `/steer` and `/break` (CLAUDE.md §4, §6.4).
    onFollowUpMessage: handleIncomingFollowUp,
    onFollowUpsChanged: broadcastFollowUpUpdate,
    onSessionBreak: handleSessionBreak,
    // Group response audience; Feishu replaces the gate with its own owner
    // discovery, and 1:1-only WeChat never consults it.
    isSenderAllowedInGroup,
    resolveRegisteredGroup: getRegisteredGroup,
    onCommand: handleCommand,
    resolveGroupFolder: (jid: string) => resolveEffectiveFolder(jid),
    resolveEffectiveChatJid: buildResolveEffectiveChatJid(),
    lookupEffectiveChatJid: buildLookupEffectiveChatJid(),
    onAgentMessage: buildOnAgentMessage(),
    onNativeContextDetected: buildOnNativeContextDetected(),
    onBotRemovedFromGroup: buildOnBotRemovedFromGroup(),
  };

  try {
    let connected = false;
    if (account.provider === 'feishu') {
      connected = await imManager.connectUserFeishu(
        account.owner_user_id,
        {
          appId: secret.appId || '',
          appSecret: secret.appSecret || '',
          domain: normalizeFeishuBrand(secret.domain),
          enabled: true,
        },
        onNewChat,
        {
          ...common,
          onBotAddedToGroup: onNewChat,
          isChatBound: hasExplicitChannelBinding,
          shouldProcessGroupMessage,
          resolveFeishuConversationPlan:
            resolveFeishuConversationPlanForMessage,
          isGroupOwnerMessage,
          isSenderAllowedInGroup: (jid: string, sender?: string) =>
            isSenderAllowedInGroup(
              jid,
              sender,
              () => secret.ownerOpenId || undefined,
            ),
          onSessionClear: handleFeishuSessionClear,
          onSessionFresh: handleFeishuSessionFresh,
          onFeishuCardUpdate: (update) =>
            applyObservedFeishuCardUpdate(
              account.id,
              update,
              broadcastNewMessage,
            ),
          onMessageRecalled: handleChannelMessageRecalled,
          onCardInterrupt: handleCardInterrupt,
          // The same mutable secret onP2pSender fills on the first DM claim.
          getOwnerOpenId: () => secret.ownerOpenId || undefined,
          onTransportIssue: (issue) => {
            const latest = applyFeishuTransportIssue(account.id, issue);
            if (!latest) return;
            broadcastChannelAccountStatus(account.owner_user_id, account.id, {
              transportStatus: latest.transport_status,
              lastError: latest.last_error,
              connectedAt: latest.connected_at,
            });
          },
          onP2pSender: (senderOpenId: string) => {
            // First valid DM claims this bot. Never let a later arbitrary DM
            // replace the account owner.
            if (!senderOpenId) return;
            const ownerOpenId = secret.ownerOpenId ?? senderOpenId;
            if (!secret.ownerOpenId) {
              secret.ownerOpenId = senderOpenId;
              saveChannelAccountSecret(account.secret_ref, secret);
              if (account.is_legacy_default) {
                saveFeishuOwnerOpenId(account.owner_user_id, senderOpenId);
              }
            }
            for (const jid of backfillEmptyAllowlistsForChannelAccount(
              account.owner_user_id,
              account.id,
              ownerOpenId,
            )) {
              const fresh = getRegisteredGroup(jid);
              if (fresh) registeredGroups[jid] = fresh;
            }
          },
        },
      );
    } else if (account.provider === 'telegram') {
      connected = await imManager.connectUserTelegram(
        account.owner_user_id,
        {
          botToken: secret.botToken || '',
          proxyUrl: secret.proxyUrl,
          enabled: true,
          streamingMode: secret.streamingMode === 'off' ? 'off' : 'edit',
        },
        onNewChat,
        buildIsChatAuthorized(
          account.owner_user_id,
          account.id,
          account.is_legacy_default,
        ),
        buildOnPairAttempt(
          account.owner_user_id,
          account.id,
          workspace.jid,
          account.is_legacy_default,
        ),
        {
          ...common,
          onBotAddedToGroup: onNewChat,
        },
      );
    } else if (account.provider === 'qq') {
      connected = await imManager.connectUserQQ(
        account.owner_user_id,
        { appId: secret.appId || '', appSecret: secret.appSecret || '' },
        onNewChat,
        buildIsChatAuthorized(
          account.owner_user_id,
          account.id,
          account.is_legacy_default,
        ),
        buildOnPairAttempt(
          account.owner_user_id,
          account.id,
          workspace.jid,
          account.is_legacy_default,
        ),
        common,
      );
    } else if (account.provider === 'wechat') {
      const bypassProxy = secret.bypassProxy !== 'false';
      connected = await imManager.connectUserWeChat(
        account.owner_user_id,
        {
          botToken: secret.botToken || '',
          ilinkBotId: secret.ilinkBotId || '',
          baseUrl: secret.baseUrl,
          cdnBaseUrl: secret.cdnBaseUrl,
          getUpdatesBuf: secret.getUpdatesBuf,
          bypassProxy,
        },
        onNewChat,
        {
          ...common,
          // A durable cursor is a replay boundary. Do not discard replayed
          // messages after a crash merely because they predate this process.
          ignoreMessagesBefore: secret.getUpdatesBuf
            ? undefined
            : common.ignoreMessagesBefore,
          isChatAuthorized: buildIsChatAuthorized(
            account.owner_user_id,
            account.id,
            account.is_legacy_default,
          ),
          onPairAttempt: buildOnPairAttempt(
            account.owner_user_id,
            account.id,
            workspace.jid,
            account.is_legacy_default,
          ),
          onConnectionStateChange: (state) => {
            if (state.status === 'connected') {
              updateChannelAccountAuthStatus(account.id, 'authorized');
              updateChannelAccountStatus(account.id, 'connected');
            } else if (state.status === 'connecting') {
              updateChannelAccountStatus(account.id, 'connecting');
            } else if (state.status === 'reconnecting') {
              updateChannelAccountStatus(
                account.id,
                'reconnecting',
                state.error,
              );
            } else if (state.status === 'expired') {
              updateChannelAccountAuthStatus(
                account.id,
                'revoked',
                state.error,
              );
              updateChannelAccountStatus(
                account.id,
                'disconnected',
                state.error,
              );
            } else {
              // A normal transport stop preserves reusable authorization.
              updateChannelAccountStatus(
                account.id,
                'disconnected',
                state.error,
              );
            }
            const latest = getChannelAccount(account.id);
            if (latest) {
              broadcastChannelAccountStatus(account.owner_user_id, account.id, {
                transportStatus: latest.transport_status,
                lastError: latest.last_error,
                connectedAt: latest.connected_at,
                errorCode: state.errorCode,
                consecutiveFailures: state.consecutiveFailures,
                nextRetryMs: state.nextRetryMs,
              });
            }
          },
          onUpdatesBuf: (cursor: string) => {
            if (!cursor || secret.getUpdatesBuf === cursor) return;
            const latestSecret =
              loadChannelAccountSecret(account.secret_ref) ?? secret;
            if (latestSecret.getUpdatesBuf === cursor) {
              secret.getUpdatesBuf = cursor;
              return;
            }
            secret.getUpdatesBuf = cursor;
            saveChannelAccountSecret(account.secret_ref, {
              ...latestSecret,
              getUpdatesBuf: cursor,
            });
            if (account.is_legacy_default) {
              const legacy = getUserWeChatConfig(account.owner_user_id);
              if (legacy && legacy.getUpdatesBuf !== cursor) {
                saveUserWeChatConfig(account.owner_user_id, {
                  ...legacy,
                  getUpdatesBuf: cursor,
                });
              }
            }
          },
        },
      );
    } else if (account.provider === 'wecom') {
      connected = await imManager.connectUserWeCom(
        account.owner_user_id,
        {
          botId: secret.botId || '',
          secret: secret.secret || '',
          corpId: secret.corpId,
          enabled: true,
        },
        onNewChat,
        {
          ...common,
          isChatAuthorized: buildIsChatAuthorized(
            account.owner_user_id,
            account.id,
            account.is_legacy_default,
          ),
          onPairAttempt: buildOnPairAttempt(
            account.owner_user_id,
            account.id,
            workspace.jid,
            account.is_legacy_default,
          ),
          shouldProcessGroupMessage,
          isGroupOwnerMessage,
          onConnectionStateChange: (state) => {
            if (state.status === 'connected') {
              updateChannelAccountAuthStatus(account.id, 'authorized');
              updateChannelAccountStatus(account.id, 'connected');
            } else if (state.status === 'connecting') {
              updateChannelAccountStatus(account.id, 'connecting');
            } else if (state.status === 'reconnecting') {
              updateChannelAccountStatus(account.id, 'reconnecting');
            } else if (state.status === 'error') {
              updateChannelAccountStatus(account.id, 'error', state.error);
            } else {
              updateChannelAccountStatus(
                account.id,
                'disconnected',
                state.error,
              );
            }
            const latest = getChannelAccount(account.id);
            if (latest) {
              broadcastChannelAccountStatus(account.owner_user_id, account.id, {
                transportStatus: latest.transport_status,
                lastError: latest.last_error,
                connectedAt: latest.connected_at,
              });
            }
          },
        },
      );
    } else if (account.provider === 'dingtalk') {
      connected = await imManager.connectUserDingTalk(
        account.owner_user_id,
        {
          clientId: secret.clientId || '',
          clientSecret: secret.clientSecret || '',
          streamingMode: secret.streamingMode === 'text' ? 'text' : 'card',
        },
        onNewChat,
        {
          ...common,
          isChatAuthorized: buildIsChatAuthorized(
            account.owner_user_id,
            account.id,
            account.is_legacy_default,
          ),
          onPairAttempt: buildOnPairAttempt(
            account.owner_user_id,
            account.id,
            workspace.jid,
            account.is_legacy_default,
          ),
          onBotAddedToGroup: onNewChat,
          shouldProcessGroupMessage,
          isGroupOwnerMessage,
        },
      );
    } else if (account.provider === 'discord') {
      connected = await imManager.connectUserDiscord(
        account.owner_user_id,
        {
          botToken: secret.botToken || '',
          streamingMode: secret.streamingMode === 'edit' ? 'edit' : 'off',
        },
        onNewChat,
        {
          ...common,
          isChatAuthorized: buildIsChatAuthorized(
            account.owner_user_id,
            account.id,
            account.is_legacy_default,
          ),
          onPairAttempt: buildOnPairAttempt(
            account.owner_user_id,
            account.id,
            workspace.jid,
            account.is_legacy_default,
          ),
          onBotAddedToGroup: onNewChat,
          shouldProcessGroupMessage,
          isGroupOwnerMessage,
        },
      );
    } else if (account.provider === 'whatsapp') {
      if (account.is_legacy_default) {
        migrateLegacyWhatsAppAuthDir(
          DATA_DIR,
          account.owner_user_id,
          secret.accountId,
          account.id,
        );
      }
      connected = await imManager.connectUserWhatsApp(
        account.owner_user_id,
        {
          accountId: account.id,
          phoneNumber: secret.phoneNumber,
          enabled: true,
        },
        onNewChat,
        {
          ...common,
          normalizeIncomingJid: normalizeWhatsAppInboundConversationJid,
          isChatAuthorized: buildIsChatAuthorized(
            account.owner_user_id,
            account.id,
            account.is_legacy_default,
          ),
          onPairAttempt: buildOnPairAttempt(
            account.owner_user_id,
            account.id,
            workspace.jid,
            account.is_legacy_default,
          ),
          onBotAddedToGroup: onNewChat,
          shouldProcessGroupMessage,
          isGroupOwnerMessage,
          onConnectionUpdate: (uid, connectedAccountId, state) => {
            if (state.status === 'connected') {
              updateChannelAccountAuthStatus(account.id, 'authorized');
              updateChannelAccountStatus(account.id, 'connected');
            } else if (state.status === 'qr' || state.status === 'connecting') {
              updateChannelAccountAuthStatus(account.id, 'awaiting_scan');
              updateChannelAccountStatus(account.id, 'connecting');
            } else if (state.status === 'logged_out') {
              updateChannelAccountAuthStatus(
                account.id,
                'revoked',
                state.error,
              );
              updateChannelAccountStatus(
                account.id,
                'disconnected',
                state.error,
              );
            } else {
              updateChannelAccountStatus(
                account.id,
                'disconnected',
                state.error,
              );
            }
            broadcastWhatsAppStatus(uid, connectedAccountId, state);
          },
        },
      );
    } else {
      throw new Error(`Unsupported channel provider: ${account.provider}`);
    }
    if (account.provider === 'whatsapp') {
      // Baileys returns after the socket is created, before QR authorization
      // and before connection.update('open'). The callback above is the only
      // source allowed to publish transport=connected.
      if (!connected) {
        updateChannelAccountStatus(account.id, 'error', 'Connection failed');
      }
    } else if (account.provider === 'wechat') {
      // connectUserWeChat returns once the local poller is retained. Its
      // connection-state callback is the sole authority for connecting,
      // connected and reconnecting transport states.
      if (!connected) {
        updateChannelAccountStatus(account.id, 'error', '微信轮询启动失败');
      }
    } else {
      updateChannelAccountStatus(
        account.id,
        connected ? 'connected' : 'error',
        connected ? null : 'Connection failed',
      );
      if (connected && account.provider === 'feishu') {
        ensureFeishuSyncScheduler();
      }
    }
    return connected;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateChannelAccountStatus(account.id, 'error', message.slice(0, 1000));
    logger.warn(
      { error, accountId: account.id, provider: account.provider },
      'Channel account connection failed',
    );
    return false;
  }
}

function syncLegacyConfigToDefaultChannelAccount(
  userId: string,
  channel:
    | 'feishu'
    | 'telegram'
    | 'qq'
    | 'wechat'
    | 'dingtalk'
    | 'discord'
    | 'whatsapp',
): ChannelAccount | null {
  if (channel === 'feishu') {
    const value = getUserFeishuConfig(userId);
    return value
      ? syncDefaultChannelAccountCredentials({
          ownerUserId: userId,
          provider: channel,
          name: '默认飞书',
          enabled: value.enabled !== false,
          secret: {
            appId: value.appId,
            appSecret: value.appSecret,
            ownerOpenId: value.ownerOpenId,
            domain:
              value.domain === undefined
                ? undefined
                : normalizeFeishuBrand(value.domain),
          },
        })
      : null;
  }
  if (channel === 'telegram') {
    const value = getUserTelegramConfig(userId);
    return value
      ? syncDefaultChannelAccountCredentials({
          ownerUserId: userId,
          provider: channel,
          name: '默认 Telegram',
          enabled: value.enabled !== false,
          secret: {
            botToken: value.botToken,
            proxyUrl: value.proxyUrl || getTelegramProviderConfig().proxyUrl,
          },
        })
      : null;
  }
  if (channel === 'qq') {
    const value = getUserQQConfig(userId);
    return value
      ? syncDefaultChannelAccountCredentials({
          ownerUserId: userId,
          provider: channel,
          name: '默认 QQ',
          enabled: value.enabled !== false,
          secret: { appId: value.appId, appSecret: value.appSecret },
        })
      : null;
  }
  if (channel === 'wechat') {
    const value = getUserWeChatConfig(userId);
    return value
      ? syncDefaultChannelAccountCredentials({
          ownerUserId: userId,
          provider: channel,
          name: '默认微信',
          enabled: value.enabled !== false,
          secret: {
            botToken: value.botToken,
            ilinkBotId: value.ilinkBotId,
            baseUrl: value.baseUrl,
            cdnBaseUrl: value.cdnBaseUrl,
            getUpdatesBuf: value.getUpdatesBuf,
            bypassProxy: String(value.bypassProxy ?? true),
          },
        })
      : null;
  }
  if (channel === 'dingtalk') {
    const value = getUserDingTalkConfig(userId);
    return value
      ? syncDefaultChannelAccountCredentials({
          ownerUserId: userId,
          provider: channel,
          name: '默认钉钉',
          enabled: value.enabled !== false,
          secret: {
            clientId: value.clientId,
            clientSecret: value.clientSecret,
            streamingMode: value.streamingMode,
          },
        })
      : null;
  }
  if (channel === 'discord') {
    const value = getUserDiscordConfig(userId);
    return value
      ? syncDefaultChannelAccountCredentials({
          ownerUserId: userId,
          provider: channel,
          name: '默认 Discord',
          enabled: value.enabled !== false,
          secret: {
            botToken: value.botToken,
            streamingMode: value.streamingMode,
          },
        })
      : null;
  }
  const value = getUserWhatsAppConfig(userId);
  return value
    ? syncDefaultChannelAccountCredentials({
        ownerUserId: userId,
        provider: channel,
        name: '默认 WhatsApp',
        enabled: value.enabled !== false,
        secret: {
          accountId: value.accountId,
          phoneNumber: value.phoneNumber,
        },
      })
    : null;
}

function movePathWithFallback(src: string, dst: string): void {
  try {
    fs.renameSync(src, dst);
  } catch (err: unknown) {
    // Cross-device rename fallback.
    if ((err as NodeJS.ErrnoException).code === 'EXDEV') {
      fs.cpSync(src, dst, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
      return;
    }
    throw err;
  }
}

/**
 * One-shot migration: move legacy top-level directories into data/.
 * - store/messages.db* → data/db/messages.db*
 * - groups/            → data/groups/
 * Also supports partial migrations (old+new paths both exist).
 */
function migrateDataDirectories(): void {
  const projectRoot = process.cwd();
  // A non-default data directory may belong to a different instance. Never
  // mix in an old checkout's database, WAL, or workspace files.
  if (DATA_DIR !== path.join(projectRoot, 'data')) return;

  // 1. Migrate store/ → data/db/
  const oldStoreDir = path.join(projectRoot, 'store');
  if (fs.existsSync(oldStoreDir)) {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    // Move messages.db and WAL files
    for (const file of ['messages.db', 'messages.db-wal', 'messages.db-shm']) {
      const src = path.join(oldStoreDir, file);
      const dst = path.join(STORE_DIR, file);
      if (fs.existsSync(src) && !fs.existsSync(dst)) {
        movePathWithFallback(src, dst);
        logger.info({ src, dst }, 'Migrated database file');
      }
    }
    // Remove old store/ if empty
    try {
      fs.rmdirSync(oldStoreDir);
    } catch {
      // Not empty — leave it
    }
  }

  // 2. Migrate groups/ → data/groups/
  const oldGroupsDir = path.join(projectRoot, 'groups');
  if (fs.existsSync(oldGroupsDir)) {
    fs.mkdirSync(path.dirname(GROUPS_DIR), { recursive: true });
    if (!fs.existsSync(GROUPS_DIR)) {
      movePathWithFallback(oldGroupsDir, GROUPS_DIR);
      logger.info(
        { src: oldGroupsDir, dst: GROUPS_DIR },
        'Migrated groups directory',
      );
    } else {
      // Partial migration: move missing entries one-by-one.
      const entries = fs.readdirSync(oldGroupsDir, { withFileTypes: true });
      for (const entry of entries) {
        const src = path.join(oldGroupsDir, entry.name);
        const dst = path.join(GROUPS_DIR, entry.name);
        if (!fs.existsSync(dst)) {
          movePathWithFallback(src, dst);
          logger.info({ src, dst }, 'Migrated legacy group entry');
        }
      }
      try {
        fs.rmdirSync(oldGroupsDir);
      } catch {
        // Not empty — leave it
      }
    }
  }
}

async function main(): Promise<void> {
  migrateDataDirectories();
  // New Host workspaces (home workspaces included, created during loadState
  // and setup) get their directory in the workspace root.
  // The root must avoid what existing workspaces use, so a new
  // workspace's directory can never land inside another's.
  // A fallback that has a problem of its own is not used: the workspace
  // stays in data/groups rather than claim a doubtful directory.
  setWorkspaceRootResolver(() =>
    getRootForNewWorkspaces(getWorkspaceRootOccupancy()),
  );
  initDatabase();
  logger.info('Database initialized');
  installSystemMainModelConfigResolver();
  try {
    backfillSystemMainModelBinding();
  } catch (err) {
    logger.warn({ err }, 'Failed to move the default model onto HappyClaw');
  }

  const migratedAutoCompactProfiles = migrateAgentProfileAutoCompactWindow(
    getLegacySystemAutoCompactWindow(),
  );
  if (migratedAutoCompactProfiles > 0) {
    logger.info(
      { migrated: migratedAutoCompactProfiles },
      'Migrated system auto compact threshold to Agent profiles',
    );
  }

  // Clean up stale completed agents (task + spawn, older than 1 hour) to prevent DB bloat
  try {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const cleaned = deleteCompletedAgents(oneHourAgo);
    if (cleaned > 0) {
      logger.info({ cleaned }, 'Cleaned up stale completed agents');
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to clean up stale task agents');
  }

  // After process restart there cannot be truly running SDK tasks.
  // Mark all persisted running tasks as error to avoid stale "running" tabs.
  try {
    const marked = markAllRunningTaskAgentsAsError();
    if (marked > 0) {
      logger.warn(
        { marked },
        'Marked stale running task agents as error at startup',
      );
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to mark stale running tasks at startup');
  }

  // Spawn agents (from /sw) lose their in-memory task callbacks on restart.
  // Mark idle/running spawn agents as error so they don't render as "正在思考...".
  try {
    const marked = markStaleSpawnAgentsAsError();
    if (marked > 0) {
      logger.warn({ marked }, 'Marked stale spawn agents as error at startup');
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to mark stale spawn agents at startup');
  }

  // A turn's stored thinking/trace outlives the messages that carried it only
  // by accident (history cleared, rows removed outside the app).
  try {
    const pruned = pruneOrphanTurnTraces();
    if (pruned > 0) {
      logger.info({ pruned }, 'Pruned orphan turn traces at startup');
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to prune orphan turn traces at startup');
  }

  try {
    const pruned = pruneOrphanMessageIngestSequences();
    if (pruned > 0) {
      logger.info(
        { pruned },
        'Pruned orphan message ingest sequences at startup',
      );
    }
  } catch (err) {
    logger.warn(
      { err },
      'Failed to prune orphan message ingest sequences at startup',
    );
  }

  // A session whose worktree vanished while HappyClaw was down must fail
  // clearly on its next run instead of running in the main checkout.
  try {
    reconcileSessionWorktrees();
  } catch (err) {
    logger.warn({ err }, 'Failed to reconcile session worktrees at startup');
  }

  // Migrate system-level IM config → admin's per-user config (one-time)
  migrateSystemIMToPerUser();

  loadState();
  // Before follow-up recovery or any Runner can claim a Turn: withdrawn
  // inputs must be settled, never fenced, replayed or re-run.
  const withdrawnTurnCardCleanups = repairWithdrawnChannelTurnsOnStartup();
  const acknowledgedAtStartup = repairDeliveredAutomationInputs();
  const interruptedLanes = resetInterruptedSessions();

  // Plugin catalog scan: one shot 5s after startup + every 1h thereafter.
  // Disabled when SystemSettings.pluginAutoScan = false; admin can still
  // trigger via POST /api/plugins/catalog/scan. scanHostMarketplaces has
  // an in-flight Promise mutex, so UI button / startup / periodic timer
  // can overlap safely.
  // NOTE: this runs once at startup; runtime toggle requires restart.
  let startupPluginScanTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicPluginScanInterval: ReturnType<typeof setInterval> | null = null;
  let channelReliabilityRecoveryLoop: ReturnType<
    typeof startChannelReliabilityRecoveryLoop
  > | null = null;
  let unsubscribeChannelReadyRecovery: (() => void) | null = null;
  if (getSystemSettings().pluginAutoScan) {
    startupPluginScanTimer = setTimeout(() => {
      scanHostMarketplaces().catch((err) =>
        logger.warn({ err }, 'startup plugin catalog scan failed'),
      );
    }, 5000);

    periodicPluginScanInterval = setInterval(
      () => {
        scanHostMarketplaces().catch((err) =>
          logger.warn({ err }, 'periodic plugin catalog scan failed'),
        );
      },
      60 * 60 * 1000,
    );
  } else {
    logger.info(
      'Plugin catalog auto-scan disabled by SystemSettings.pluginAutoScan',
    );
  }

  // --- Channel reload helpers (hot-reload on config save) ---

  // Graceful shutdown handlers
  let shutdownInProgress = false;
  const shutdown = async (signal: string) => {
    if (shutdownInProgress) {
      logger.warn('Force exit (second signal)');
      process.exit(1);
    }
    shutdownInProgress = true;
    shuttingDown = true;
    // Stop every account-scoped inbound callback immediately while retaining
    // the live clients for card finalization and other shutdown-time outbound
    // acknowledgements. disconnectAll runs only after those are settled.
    imManager.pauseInbound();
    logger.info({ signal }, 'Shutdown signal received, cleaning up...');

    // Force exit after 30s if graceful shutdown hangs.
    // Must be longer than queue.shutdown() grace period (15s) plus container
    // force-stop time (~10s) to avoid killing the process while agents are
    // still shutting down gracefully.
    const forceExitTimer = setTimeout(() => {
      logger.warn('Graceful shutdown timed out, force exiting');
      process.exit(1);
    }, 30_000);
    forceExitTimer.unref();

    if (feishuSyncInterval) {
      clearInterval(feishuSyncInterval);
      feishuSyncInterval = null;
    }

    if (startupPluginScanTimer) clearTimeout(startupPluginScanTimer);
    if (periodicPluginScanInterval) clearInterval(periodicPluginScanInterval);
    channelReliabilityRecoveryLoop?.stop();
    channelReliabilityRecoveryLoop = null;
    unsubscribeChannelReadyRecovery?.();
    unsubscribeChannelReadyRecovery = null;

    // Phase 0: stop firing automations and drain their detached work
    // (scripts, pre-run checks, notices) that the group queue does not track.
    // Delivery stays available throughout so those can settle.
    await automationScheduler
      ?.stop()
      .catch((err: unknown) =>
        logger.warn({ err }, 'Error stopping automation scheduler'),
      );

    try {
      shutdownTerminals();
    } catch (err) {
      logger.warn({ err }, 'Error shutting down terminals');
    }

    // Phase 1: stop external/web intake and drain or stop every Agent loop.
    // Keep IM transports connected through this phase: active runs may still
    // need the authenticated Feishu client to finalize their current card.
    await Promise.allSettled([
      shutdownWebServer().catch((err) =>
        logger.warn({ err }, 'Error shutting down web server'),
      ),
      queue
        .shutdown(15_000)
        .catch((err) => logger.warn({ err }, 'Error shutting down queue')),
    ]);

    // IPC watchers are the *outbound* consumer, so they must outlive the drain
    // above. Closing them first left messages an agent wrote during its grace
    // period unconsumed on disk until the next boot, by which point their run
    // had already been marked failed.
    try {
      ipcWatcherManager?.closeAll();
    } catch (err) {
      logger.warn({ err }, 'Error closing IPC watchers');
    }

    // Agent output is now quiescent. Persist any partial text that did not
    // reach a normal result before touching the external card lifecycle.
    streamingBuffer.stop();
    saveInterruptedStreamingMessages();

    // Phase 2: terminalize every remaining card while the Feishu clients are
    // still connected. Do not race this with disconnectAll: that race was the
    // source of orphan 「生成中」cards after otherwise graceful restarts.
    await abortAllStreamingSessions('服务维护中').catch((err) =>
      logger.warn({ err }, 'Error aborting streaming sessions'),
    );

    // The queue drain can settle an acknowledged automation final after the
    // scheduler stopped. Keep the transports open through its notice.
    await automationScheduler?.idle();
    // Phase 3: only after card finalization has settled may transports release
    // their clients/tokens.
    await imManager
      .disconnectAll()
      .catch((err) =>
        logger.warn({ err }, 'Error disconnecting IM connections'),
      );

    clearTimeout(forceExitTimer);

    try {
      closeDatabase();
    } catch (err) {
      logger.warn({ err }, 'Error closing database');
    }

    logger.info('Shutdown complete');
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Reload Feishu connection for a specific user (hot-reload on config save)
  const reloadFeishuConnection = async (config: {
    appId: string;
    appSecret: string;
    enabled?: boolean;
  }): Promise<boolean> => {
    // Find admin user's home folder (legacy global config routes to admin)
    const adminUsers = listUsers({
      status: 'active',
      role: 'admin',
      page: 1,
      pageSize: 1,
    }).users;
    const adminUser = adminUsers[0];
    if (!adminUser) {
      logger.warn('No admin user found for Feishu reload');
      return false;
    }

    const defaultAccount = syncDefaultChannelAccountCredentials({
      ownerUserId: adminUser.id,
      provider: 'feishu',
      name: '默认飞书',
      enabled: config.enabled !== false,
      secret: { appId: config.appId, appSecret: config.appSecret },
    });
    if (!defaultAccount.enabled) {
      await disconnectChannelAccountById(defaultAccount.id);
      return false;
    }
    const connected = await reloadChannelAccountById(defaultAccount.id);
    if (connected && !feishuSyncInterval) {
      syncGroupMetadata().catch((err) =>
        logger.error({ err }, 'Group sync after Feishu reconnect failed'),
      );
      feishuSyncInterval = setInterval(() => {
        syncGroupMetadata().catch((err) =>
          logger.error({ err }, 'Periodic group sync failed'),
        );
      }, GROUP_SYNC_INTERVAL_MS);
    }
    return connected;
  };

  const reloadTelegramConnection = async (config: {
    botToken: string;
    proxyUrl?: string;
    enabled?: boolean;
  }): Promise<boolean> => {
    // Find admin user
    const adminUsers = listUsers({
      status: 'active',
      role: 'admin',
      page: 1,
      pageSize: 1,
    }).users;
    const adminUser = adminUsers[0];
    if (!adminUser) {
      logger.warn('No admin user found for Telegram reload');
      return false;
    }

    const defaultAccount = syncDefaultChannelAccountCredentials({
      ownerUserId: adminUser.id,
      provider: 'telegram',
      name: '默认 Telegram',
      enabled: config.enabled !== false,
      secret: { botToken: config.botToken, proxyUrl: config.proxyUrl },
    });
    if (!defaultAccount.enabled) {
      await disconnectChannelAccountById(defaultAccount.id);
      return false;
    }
    return reloadChannelAccountById(defaultAccount.id);
  };

  // Reload a per-user IM channel (hot-reload on user-im config save)
  const reloadUserIMConfig = async (
    userId: string,
    channel:
      | 'feishu'
      | 'telegram'
      | 'qq'
      | 'wechat'
      | 'dingtalk'
      | 'discord'
      | 'whatsapp',
  ): Promise<boolean> => {
    const homeGroup = getUserHomeGroup(userId);
    if (!homeGroup) {
      logger.warn(
        { userId, channel },
        'No home group found for user IM reload',
      );
      return false;
    }
    // Old per-provider config routes are a compatibility facade over the
    // default first-class account. Never start a second legacy connector.
    const projectedAccount = syncLegacyConfigToDefaultChannelAccount(
      userId,
      channel,
    );
    if (projectedAccount) {
      if (!projectedAccount.enabled) {
        await disconnectChannelAccountById(projectedAccount.id);
        return false;
      }
      return reloadChannelAccountById(projectedAccount.id);
    }

    logger.info(
      { userId, channel },
      'No legacy IM config to hot-reload; channel stays disconnected',
    );
    return false;
  };

  // Reconnect all of a user's IM channels from persisted config — symmetric
  // counterpart to disconnectAllUserChannels (called on admin re-enable/
  // restore). Reuses reloadUserIMConfig per channel: it reads each channel's
  // saved config and only connects the enabled ones, so disabled channels stay
  // down without extra branching here.
  const reconnectUserIMChannels = async (userId: string): Promise<void> => {
    // 解封：disconnectAllUserChannels 把 user 标 sealed 后，所有 connectChannel
    // 都被拒。re-enable / restore 用户时必须先解封否则 reload 全部失败。
    imManager.markUserReconnectable(userId);
    const channels: Array<
      | 'feishu'
      | 'telegram'
      | 'qq'
      | 'wechat'
      | 'dingtalk'
      | 'discord'
      | 'whatsapp'
    > = [
      'feishu',
      'telegram',
      'qq',
      'wechat',
      'dingtalk',
      'discord',
      'whatsapp',
    ];
    await Promise.allSettled(
      channels.map((channel) => reloadUserIMConfig(userId, channel)),
    );
    // reloadUserIMConfig projects and reconnects only the legacy-compatible
    // default for each provider. A user may own additional first-class Bot
    // accounts; reconnect those as well after the projection is complete.
    const additionalAccounts = listChannelAccountsForUser(userId).filter(
      (account) => account.enabled && !account.is_legacy_default,
    );
    const accountResults = await Promise.allSettled(
      additionalAccounts.map((account) => reloadChannelAccountById(account.id)),
    );
    const failedAccountIds = accountResults.flatMap((result, index) =>
      result.status === 'rejected' || result.value === false
        ? [additionalAccounts[index].id]
        : [],
    );
    if (failedAccountIds.length > 0) {
      logger.warn(
        { userId, failedAccountIds },
        'Some first-class IM channel accounts failed to reconnect after user re-enable',
      );
    }
    logger.info(
      { userId, additionalAccounts: additionalAccounts.length },
      'Reconnected user IM channels after re-enable',
    );
  };

  // Start Web server early so frontend auth/API isn't blocked by Feishu readiness.
  const webRuntimeDeps: WebDeps = {
    queue,
    getRegisteredGroups: () => registeredGroups,
    ensureTerminalContainerStarted,
    formatMessages,
    getLastAgentTimestamp: () => lastAgentTimestamp,
    setLastAgentTimestamp: setCursors,
    advanceCursors,
    advanceNextPullCursorOnly,
    completeOutOfBandMessage,
    hasEarlierPendingMessages: hasEarlierPendingMessage,
    reloadFeishuConnection,
    reloadTelegramConnection,
    reloadUserIMConfig,
    reconnectUserIMChannels,
    reloadChannelAccount: reloadChannelAccountById,
    disconnectChannelAccount: disconnectChannelAccountById,
    testChannelAccount: testChannelAccountCredentials,
    isChannelAccountConnected: (accountId: string) => {
      const account = getChannelAccount(accountId);
      return account
        ? imManager.isChannelAccountConnected(
            account.owner_user_id,
            account.provider,
            account.id,
          )
        : false;
    },
    isFeishuConnected: () => imManager.isAnyFeishuConnected(),
    isTelegramConnected: () => imManager.isAnyTelegramConnected(),
    isUserFeishuConnected: (userId: string) =>
      imManager.isFeishuConnected(userId),
    isUserTelegramConnected: (userId: string) =>
      imManager.isTelegramConnected(userId),
    isUserQQConnected: (userId: string) => imManager.isQQConnected(userId),
    isUserWeChatConnected: (userId: string) =>
      imManager.isWeChatConnected(userId),
    isUserDingTalkConnected: (userId: string) =>
      imManager.isDingTalkConnected(userId),
    isUserDiscordConnected: (userId: string) =>
      imManager.isDiscordConnected(userId),
    isUserWhatsAppConnected: (userId: string) =>
      imManager.isWhatsAppConnected(userId),
    getUserWhatsAppState: (userId: string, accountId?: string) =>
      imManager.getUserWhatsAppState(userId, accountId),
    logoutUserWhatsApp: (userId: string, accountId?: string) =>
      imManager.logoutUserWhatsApp(userId, accountId),
    processAgentConversation,
    getFeishuChatInfo: (userId: string, chatId: string) =>
      imManager.getFeishuChatInfo(userId, chatId),
    getChannelChatInfo: (jid: string) => imManager.getChatInfo(jid),
    syncUserImGroups: async (userId: string) => ({
      feishuAccounts: await imManager.syncAllFeishuGroups(userId),
    }),
    clearImFailCounts: (jid: string) => {
      imHealthCheckFailCounts.delete(jid);
    },
    removeImGroupRecord,
    preAdmitReplyRoute: (
      folder: string,
      runtimeAgentId: string,
      sourceJid: string | null,
      receipt: IpcDeliveryReceipt | undefined,
    ) => invokeActiveRouteAdmission(folder, sourceJid, receipt, runtimeAgentId),
    updateReplyRoute: (
      folder: string,
      runtimeAgentId: string,
      sourceJid: string | null,
      receipt?: IpcDeliveryReceipt,
    ) => {
      if (receipt) {
        activeAgentBuilderTurns.enqueueBatch(
          agentBuilderTurnScope(folder, runtimeAgentId),
          [
            {
              chatJid: receipt.chatJid,
              messageId: receipt.cursor.id,
              runtimeTurnId: receipt.deliveryId,
              automationRunId: null,
            },
          ],
        );
        grantWorkspaceMemoryTurnToCurrentRunner(
          { groupFolder: folder, agentId: runtimeAgentId },
          receipt.deliveryId,
        );
      }
      const sessionJid =
        receipt?.chatJid ?? runtimeJidOfSession(runtimeAgentId);
      if (sessionJid) {
        activeHeldCardFinalizers.get(sessionJid)?.(
          sourceJid,
          receipt?.deliveryId,
        );
      }
    },
    finalizeHeldCard: (key: string) => {
      activeHeldCardFinalizers.get(key)?.();
    },
    handleSpawnCommand,
    applyAutoIsolateContext: (userId: string, enable: boolean) =>
      applyAutoIsolateContext(userId, enable),
    resolveEffectiveGroup,
    promoteFollowUp,
    dispatchQueuedFollowUps: dispatchQueuedFollowUpFamily,
    cancelFollowUp,
    editFollowUp,
    reorderFollowUp,
    interruptAndRunFollowUp,
  };
  // Any binding change (Web, IM /bind, auto-unbind, repair) ends the work
  // items of a group that no longer runs team mode where it did.
  setChannelMountChangeListener(reconcileTeamGroup);
  injectChannelMountRuntimePort({
    getRegisteredGroups: webRuntimeDeps.getRegisteredGroups,
    clearImFailCounts: webRuntimeDeps.clearImFailCounts,
  });
  startWebServer(webRuntimeDeps);

  // Clean expired sessions every hour
  setInterval(
    () => {
      try {
        const expiredIds = getExpiredSessionIds();
        for (const id of expiredIds) invalidateSessionCache(id);
        const deleted = deleteExpiredSessions();
        if (deleted > 0) {
          logger.info({ deleted }, 'Cleaned expired user sessions');
        }
      } catch (err) {
        logger.error({ err }, 'Failed to clean expired sessions');
      }
    },
    60 * 60 * 1000,
  );

  // Periodically clean completed agents (task + spawn, every 10 minutes)
  setInterval(
    () => {
      try {
        const tenMinutesAgo = new Date(
          Date.now() - 10 * 60 * 1000,
        ).toISOString();
        const archived = archiveInactiveConversationAgents(
          new Date(
            Date.now() - CONVERSATION_AGENT_ARCHIVE_DAYS * 24 * 60 * 60 * 1000,
          ).toISOString(),
        );
        const cleaned = deleteCompletedAgents(tenMinutesAgo);
        pruneSubagentCheckpoints(
          new Date(Date.now() - SUBAGENT_CHECKPOINT_RETENTION_MS).toISOString(),
        );
        void pruneRetiredIpcNamespaces();
        const prunedCursors = pruneCursorState();
        if (cleaned > 0 || archived > 0 || prunedCursors > 0) {
          logger.info(
            { cleaned, archived, prunedCursors },
            'Periodic cleanup: removed completed agents',
          );
        }
      } catch (err) {
        logger.warn({ err }, 'Failed periodic task agent cleanup');
      }
    },
    10 * 60 * 1000,
  );

  // Billing: check expired subscriptions every hour (not in single-user
  // host mode).
  setInterval(
    () => {
      runScheduledSubscriptionExpiry();
    },
    60 * 60 * 1000,
  );

  // Billing: reconcile monthly usage every 6 hours
  setInterval(
    () => {
      if (!isBillingEnabled()) return;
      try {
        // monthly_usage/daily_usage are keyed by local calendar units. A UTC
        // month here would reconcile the previous month, and skip the current
        // one, during the first hours of a local month.
        const month = toLocalMonthString();
        // Reconcile all non-admin users with pagination
        let page = 1;
        const pageSize = 200;
        // eslint-disable-next-line no-constant-condition
        while (true) {
          const batch = listUsers({ status: 'active', pageSize, page });
          for (const u of batch.users) {
            // Admins are unmetered; guests cannot run anything to meter.
            if (u.role === 'admin' || u.role === 'guest') continue;
            reconcileMonthlyUsage(u.id, month);
          }
          if (batch.users.length < pageSize) break;
          page++;
        }
      } catch (err) {
        logger.error({ err }, 'Failed to run monthly usage reconciliation');
      }
    },
    6 * 60 * 60 * 1000,
  );

  // Billing: cleanup old daily_usage and billing_audit_log every 24 hours
  setInterval(
    () => {
      try {
        const deletedDaily = cleanupOldDailyUsage();
        const deletedAudit = cleanupOldBillingAuditLog();
        if (deletedDaily > 0 || deletedAudit > 0) {
          logger.info(
            { deletedDaily, deletedAudit },
            'Cleaned up old billing data',
          );
        }
      } catch (err) {
        logger.error({ err }, 'Failed to cleanup old billing data');
      }
    },
    24 * 60 * 60 * 1000,
  );

  // Channel reliability retention. Every Feishu message writes 8-12 rows
  // (inbox/turn/outbox/card) that carry full payload and snapshot JSON; the
  // store ships a two-stage cleanup (dehydrate payloads, then delete terminal
  // rows) that was never wired to a timer. Payloads clear after 7 days,
  // terminal rows after 30 (matching task_runs retention; both exceed every
  // provider replay window). The first pass runs shortly after startup so
  // frequently-restarted deployments are not exempt from retention.
  const runChannelReliabilityCleanup = (): void => {
    try {
      const result = cleanupChannelReliability({
        payloadsBefore: new Date(
          Date.now() - 7 * 24 * 60 * 60 * 1000,
        ).toISOString(),
        recordsBefore: new Date(
          Date.now() - 30 * 24 * 60 * 60 * 1000,
        ).toISOString(),
      });
      const total = Object.values(result).reduce((sum, n) => sum + n, 0);
      if (total > 0) {
        logger.info(result, 'Channel reliability retention pass completed');
      }
    } catch (err) {
      logger.error({ err }, 'Failed channel reliability retention pass');
    }
  };
  setTimeout(runChannelReliabilityCleanup, 5 * 60 * 1000);
  setInterval(runChannelReliabilityCleanup, 24 * 60 * 60 * 1000);

  // Old turn traces, directories of ended sessions, unreferenced images. The
  // first pass waits like the one above, so it never delays a startup.
  const runDailyStorageRetention = (): void => {
    void runStorageRetention({
      shouldStop: () => shuttingDown,
      hasRunnerOrQueuedWork: (laneJid) => queue.hasRunnerOrQueuedWork(laneJid),
      hasUnprocessedInput: (laneJid) =>
        getMessagesSince(laneJid, lastCommittedCursor[laneJid] || EMPTY_CURSOR)
          .length > 0,
    });
  };
  setTimeout(runDailyStorageRetention, 10 * 60 * 1000).unref?.();
  setInterval(runDailyStorageRetention, 24 * 60 * 60 * 1000).unref?.();

  // A Turn in `retry_wait` is only reclaimed when the same input runs again
  // (GroupQueue retries finish within minutes). Rows older than the bound
  // belong to inputs that were consumed, withdrawn or lost across a restart;
  // close them so they stop blocking retention and monitoring.
  const runStaleRetryWaitTurnSweep = (): void => {
    try {
      const cancelled = cancelStaleRetryWaitChannelTurns({
        updatedBefore: new Date(
          Date.now() - CHANNEL_RETRY_WAIT_TURN_MAX_AGE_MS,
        ).toISOString(),
        reason: 'retry_wait expired: no execution reclaimed this turn',
        // A usage-limit wait can outlast the bound; its input runs again.
        keepCorrelationIds: [
          ...new Set(
            listPendingUsageLimitWaits().flatMap((wait) => [
              wait.inputKey,
              ...listQueuedFollowUps(wait.scopeKey).map((item) => item.id),
              ...getMessagesSince(
                wait.scopeKey,
                lastCommittedCursor[wait.scopeKey] || EMPTY_CURSOR,
              ).map((message) => message.id),
            ]),
          ),
        ],
      });
      if (cancelled > 0) {
        logger.info({ cancelled }, 'Cancelled stale retry_wait channel turns');
      }
    } catch (err) {
      logger.error({ err }, 'Failed stale retry_wait channel turn sweep');
    }
  };
  setTimeout(runStaleRetryWaitTurnSweep, 5 * 60 * 1000).unref?.();
  setInterval(runStaleRetryWaitTurnSweep, 60 * 60 * 1000).unref?.();

  await ensureDockerRunning();

  // A lane the queue tore down (stuck-runner restart) or whose runner left
  // unread IPC input behind (issue #240) reads its pending input again.
  queue.setLaneStarter((laneJid, reason) =>
    enqueueSessionLane(
      laneJid,
      reason === 'restart' ? 'agent-restart' : 'agent-ipc-recovery',
    ),
  );
  queue.setOnRunnerQueryTeardown((chatJid) => {
    // A child that exits before acknowledging `_interrupt` can leave the
    // chat-level suppression transition pending. GroupQueue invokes this only
    // after queryInFlight is synchronously fenced off, so a companion arriving
    // during lengthy async finalizers cannot recreate an uncleared transition.
    clearSteeringInterrupt(chatJid);
    // A retiring worker may exit without an idle hand-off. Finish teardown
    // before starting another reader on the same lane.
    const role = resolveTeamRole(agentIdOfJid(chatJid));
    if (role?.role === 'worker' && role.origin === 'delegated') {
      queueMicrotask(() => {
        if (listQueuedFollowUps(chatJid).length > 0)
          resumeDelegatedWorkerQueue(chatJid);
      });
    }
  });
  queue.setOnQueryIdle((chatJid) => {
    dispatchQueuedFollowUpFamily(chatJid);
  });
  bindUsageLimitWaitHost({
    releaseLane: releaseQueuedFollowUpsToColdReader,
    hasQueuedInput: (jid) => listQueuedFollowUps(jid).length > 0,
    discardQueuedInput: cancelQueuedInputsOfLane,
    broadcast: broadcastUsageLimitWait,
  });
  queue.setOnLaneDiscarded((jid) => {
    endUsageLimitWait(jid, 'discarded');
  });
  setAfterSessionReset(requeueKeptReportsAfterReset);
  // An idle runner that still owes its lane queued input or a running
  // background agent keeps its container slot.
  queue.setIdleRunnerReclaimBlocker(
    (jid) =>
      (runningSubagentTasksByLane.get(jid)?.size ?? 0) > 0 ||
      // A parked answer is not runnable. The worker that can free its
      // delegation slot may itself be waiting for this container.
      (listQueuedFollowUps(jid).length > 0 && !isBlockedDelegatedWorker(jid)),
  );
  // IM attachments must land where the Agent's cwd resolves the relative
  // path it is given: a worktree session's worktree, a Host workspace's
  // customCwd, else data/groups/{folder} (same root as the Web file panel).
  setImDownloadRootResolver(imDownloadRoot);
  queue.setHostModeChecker((groupJid: string) => {
    const baseJid = stripVirtualJidSuffix(groupJid);

    let group = registeredGroups[baseJid];
    if (!group) {
      const dbGroup = getRegisteredGroup(baseJid);
      if (dbGroup) {
        registeredGroups[baseJid] = dbGroup;
        group = dbGroup;
      }
    }
    if (!group) return false;

    const { effectiveGroup } = resolveEffectiveGroup(group);
    return effectiveGroup.executionMode === 'host';
  });
  queue.setSerializationKeyResolver(queueSerializationKey);
  queue.setOnMaxRetriesExceeded(
    async (laneJid: string, snapshot: MessageRetrySnapshot | null) => {
      try {
        const agentId = agentIdOfJid(laneJid);
        const workspaceJid = stripVirtualJidSuffix(laneJid);
        const group =
          registeredGroups[workspaceJid] ?? getRegisteredGroup(workspaceJid);
        const session = agentId ? getAgent(agentId) : undefined;
        const name = session?.name || group?.name || laneJid;
        const error = `${name} 处理失败，已达最大重试次数`;
        if (agentId) failDelegatedWorkerRun(agentId, '重试多次后仍然失败');
        let notifyChannel: (() => Promise<void>) | undefined;
        // Use only the immutable batch read by the final failed attempt. A
        // prompt arriving while this callback runs belongs to a future
        // attempt and must not be marked failed or consumed here.
        const exactMessages = snapshot
          ? retrySnapshotInputs(laneJid, snapshot)
          : [];
        const automationRunIds = exactMessages
          .map(automationRunIdOf)
          .filter((runId): runId is string => !!runId);
        if (snapshot && automationRunIds.length > 0) {
          for (const runId of automationRunIds) {
            settleAutomationRun(runId, { status: 'failed', error });
          }
          // Retry exhaustion terminates this final-attempt batch. Commit the
          // bounded snapshot so crash recovery cannot replay the run's input;
          // later messages sort after this cursor and remain pending.
          advanceCursors(laneJid, snapshot.cursor);
        }
        if (group && snapshot?.coveredCursors.length) {
          const { effectiveGroup } = resolveEffectiveGroup(group);
          // A batch has one reply route, carried by its inputs.
          const lastMessage = exactMessages[exactMessages.length - 1];
          const targetJid = resolveInputChannelReplySource(
            lastMessage?.source_jid || lastMessage?.chat_jid,
          );
          const inputTurnId = snapshot.cursor.id;
          notifyChannel = () =>
            deliverTerminalFailureNotice({
              logicalChatJid: laneJid,
              scopeKey: channelTurnScope(effectiveGroup.folder, agentId),
              targetJid,
              originalInputTurnId: inputTurnId,
              // The same batch can exhaust its retries again after the next
              // message; each exhaustion is a new notice, not a replay.
              noticeKey: `agent-max-retries:${crypto.randomUUID()}`,
              text: error,
              agentId,
              presentation:
                targetJid &&
                resolveTrustedInteractionMode(effectiveGroup, targetJid) ===
                  'proactive'
                  ? 'native'
                  : 'default',
            });
        }
        sendSystemMessage(laneJid, 'agent_max_retries', error);
        await notifyChannel?.();
      } finally {
        await clearTrackedProcessingIndicators(laneJid);
      }
    },
  );
  queue.setOnQueryStopped(endRequestsOfStoppedQuery);
  queue.setOnRetryStopped(settleStoppedRetryBatch);
  // Billing: user-level concurrent container limit
  queue.setUserConcurrentLimitChecker(checkOwnerConcurrentLimit);
  queue.setOnUnacknowledgedIpcDeliveries(
    (runnerJid: string, receipts: IpcDeliveryReceipt[]) => {
      const chatJids = new Set(receipts.map((receipt) => receipt.chatJid));
      clearPersistedIpcDeliveriesForChats(chatJids);
      for (const deliveryJid of chatJids) {
        rewindNextPullCursorToCommitted(deliveryJid);
        if (getUsageLimitWait(deliveryJid)?.state === 'waiting') {
          continue;
        }
        enqueueSessionLane(deliveryJid, 'agent-delivery-recovery');
      }
      logger.warn(
        { runnerJid, deliveryCount: receipts.length, chatJids: [...chatJids] },
        'Rewound unacknowledged IPC deliveries for DB replay',
      );
    },
  );
  queue.setIpcDeliveryCommitEligibilityChecker(
    (receipt: IpcDeliveryReceipt) => !hasUncoveredPendingMessage(receipt),
  );
  queue.setOnAbandonedIpcDeliveries(
    (runnerJid: string, receipts: IpcDeliveryReceipt[]) => {
      // Explicit Stop/delete is a user-requested terminal action. Advance the
      // durable cursors for every accepted delivery so exit recovery cannot
      // resurrect cancelled work.
      commitIpcDeliveryReceipts(receipts);
      logger.info(
        { runnerJid, deliveryCount: receipts.length },
        'Abandoned IPC deliveries after explicit runner stop',
      );
    },
  );
  // A restart has no live query that can emit an idle transition. Release one
  // durable item per chat into the normal cold-start path; the remaining items
  // stay queued and are promoted one-by-one after each completed query.
  // Lanes still waiting for a usage-limit reset get their timers back first.
  recoverDurableFollowUps(new Set(rearmUsageLimitWaitsAfterRestart()));
  // Automations: the core owns their tables and schedule; this runtime runs
  // each fire as a real turn in a real session. The scheduler starts after
  // startup recovery (below).
  const automationCore = createAutomationCore(
    createAutomationRuntimeDeps({
      getGroup: (jid) => registeredGroups[jid] ?? getRegisteredGroup(jid),
      // Automation runs always queue, so never come back steered.
      admitInput: (input) =>
        admitComposedLaneInput(input) === 'started' ? 'started' : 'queued',
      wake: (session) =>
        buildOnAgentMessage()(session.workspaceJid, session.agentId),
      broadcastNewMessage: (laneJid, message) =>
        broadcastNewMessage(laneJid, message),
      routeSessionOf: resolveRouteSession,
      listSessionImRoutes,
      isInputPending: isAutomationLaneInputPending,
      cancelInput: cancelAutomationLaneInput,
      sendImText: (routeJid, text) => sendImWithRetry(routeJid, text, []),
      postSessionMessage: async (sessionJid, text) => {
        const outcome = await sendMessageWithOutcome(sessionJid, text, {
          sendToIM: false,
          source: 'automation',
        });
        if (!outcome.webProjected) {
          throw new Error('自动化消息没有写入会话');
        }
      },
      broadcastAutomationEvent,
    }),
    {
      acknowledgedAtStartup,
      isChannelAvailableForJid: (jid) =>
        imManager.isChannelAvailableForJid(jid),
      scriptIdleTimeoutMs: () => getSystemSettings().containerTimeout,
    },
  );
  setAutomationRuntimeService(automationCore.service);
  setAutomationService(automationCore.service);
  automationScheduler = automationCore.scheduler;
  // Team mode: composed inputs enter lanes like automation inputs; replies
  // go out through the durable Outbox, quoted in the group's main chat.
  setWorkItemRuntimeHooks({
    admitInput: admitComposedLaneInput,
    wake: (workspaceJid, agentId) =>
      buildOnAgentMessage()(workspaceJid, agentId),
    resumeWorker: resumeDelegatedWorkerQueue,
    workerAnswerCancelled: settleCancelledFollowUp,
    broadcastNewMessage: (laneJid, message) => {
      broadcastNewMessage(laneJid, message);
      if (message.delivery_status === 'queued')
        broadcastFollowUpUpdate(laneJid);
    },
    // An approved worker's warm runner still has the read-only tool set:
    // it takes no new turn, and the approval starts a fresh one.
    drainLane: (laneJid) => {
      queue.retireRunnerAfterQuery(laneJid);
    },
    cancelReleasedWorkerAnswers,
    stopLane: (laneJid) => {
      breakLane(laneJid, 'Input cancelled: work item stopped');
    },
    postReply: deliverTeamReply,
    postLaneMessage: async (laneJid, text, messageId) => {
      const outcome = await sendMessageWithOutcome(laneJid, text, {
        sendToIM: false,
        messageId,
      });
      if (!outcome.webProjected) {
        throw new Error('Team message was not stored in its lane');
      }
    },
    broadcastWorkItemEvent,
  });

  // --- IM Connection Pool: connect per-user IM channels ---
  // Load global IM config (backward compat: used for admin if no per-user config exists)
  const globalFeishuConfig = getFeishuProviderConfigWithSource();
  const globalTelegramConfig = getTelegramProviderConfigWithSource();

  // Paginate through all active users (listUsers caps at 200 per page)
  let allActiveUsers: typeof listUsers extends (...args: any) => {
    users: infer U;
  }
    ? U
    : never = [];
  {
    let page = 1;
    while (true) {
      const result = listUsers({ status: 'active', page, pageSize: 200 });
      allActiveUsers = allActiveUsers.concat(result.users);
      if (allActiveUsers.length >= result.total) break;
      page++;
    }
  }

  // Register admin users for fallback IM routing
  for (const user of allActiveUsers) {
    if (user.role === 'admin') imManager.registerAdminUser(user.id);
  }

  let anyFeishuConnected = false;

  // Project each user's legacy singleton configs concurrently. Connections are
  // opened exactly once by the first-class account pass below.
  await Promise.allSettled(
    allActiveUsers.map(async (user) => {
      const homeGroup = getUserHomeGroup(user.id);
      if (!homeGroup) return;

      // Per-user IM config takes precedence; fall back to global config for admin
      const userFeishu = getUserFeishuConfig(user.id);
      const userTelegram = getUserTelegramConfig(user.id);
      const userQQ = getUserQQConfig(user.id);
      const userWeChat = getUserWeChatConfig(user.id);
      const userDingTalk = getUserDingTalkConfig(user.id);
      const userDiscord = getUserDiscordConfig(user.id);
      const userWhatsApp = getUserWhatsAppConfig(user.id);

      // Determine effective Feishu config: per-user > global (admin only)
      let effectiveFeishu: FeishuConnectConfig | null = null;
      if (userFeishu && userFeishu.appId && userFeishu.appSecret) {
        effectiveFeishu = {
          appId: userFeishu.appId,
          appSecret: userFeishu.appSecret,
          enabled: userFeishu.enabled,
        };
      } else if (
        user.role === 'admin' &&
        globalFeishuConfig.source !== 'none'
      ) {
        const gc = globalFeishuConfig.config;
        effectiveFeishu = {
          appId: gc.appId,
          appSecret: gc.appSecret,
          enabled: gc.enabled,
        };
      }

      // Determine effective Telegram config: per-user > global (admin only)
      let effectiveTelegram: TelegramConnectConfig | null = null;
      if (userTelegram && userTelegram.botToken) {
        effectiveTelegram = {
          botToken: userTelegram.botToken,
          proxyUrl:
            userTelegram.proxyUrl || globalTelegramConfig.config.proxyUrl,
          enabled: userTelegram.enabled,
        };
      } else if (
        user.role === 'admin' &&
        globalTelegramConfig.source !== 'none'
      ) {
        const gc = globalTelegramConfig.config;
        effectiveTelegram = {
          botToken: gc.botToken,
          proxyUrl: gc.proxyUrl,
          enabled: gc.enabled,
        };
      }

      // Determine effective QQ config: per-user only (no global fallback)
      let effectiveQQ: QQConnectConfig | null = null;
      if (userQQ && userQQ.appId && userQQ.appSecret) {
        effectiveQQ = {
          appId: userQQ.appId,
          appSecret: userQQ.appSecret,
          enabled: userQQ.enabled,
        };
      }

      // Determine effective WeChat config: per-user only (no global fallback)
      let effectiveWeChat: WeChatConnectConfig | null = null;
      if (userWeChat && userWeChat.botToken && userWeChat.ilinkBotId) {
        effectiveWeChat = {
          botToken: userWeChat.botToken,
          ilinkBotId: userWeChat.ilinkBotId,
          baseUrl: userWeChat.baseUrl,
          cdnBaseUrl: userWeChat.cdnBaseUrl,
          getUpdatesBuf: userWeChat.getUpdatesBuf,
          bypassProxy: userWeChat.bypassProxy,
          enabled: userWeChat.enabled,
        };
      }

      // Determine effective DingTalk config: per-user only (no global fallback)
      let effectiveDingTalk: DingTalkConnectConfig | null = null;
      if (userDingTalk && userDingTalk.clientId && userDingTalk.clientSecret) {
        effectiveDingTalk = {
          clientId: userDingTalk.clientId,
          clientSecret: userDingTalk.clientSecret,
          enabled: userDingTalk.enabled,
        };
      }

      // Determine effective Discord config: per-user only (no global fallback)
      let effectiveDiscord: DiscordConnectConfig | null = null;
      if (userDiscord && userDiscord.botToken) {
        effectiveDiscord = {
          botToken: userDiscord.botToken,
          enabled: userDiscord.enabled,
          streamingMode: userDiscord.streamingMode,
        };
      }

      // Determine effective WhatsApp config: per-user only, skeleton always disabled by default
      let effectiveWhatsApp: WhatsAppConnectConfig | null = null;
      if (userWhatsApp && userWhatsApp.enabled) {
        effectiveWhatsApp = {
          accountId: userWhatsApp.accountId,
          phoneNumber: userWhatsApp.phoneNumber,
          enabled: userWhatsApp.enabled,
        };
      }

      try {
        if (effectiveFeishu) {
          ensureLegacyDefaultChannelAccount({
            ownerUserId: user.id,
            provider: 'feishu',
            name: '默认飞书',
            enabled: effectiveFeishu.enabled !== false,
            secret: {
              appId: effectiveFeishu.appId,
              appSecret: effectiveFeishu.appSecret,
              ownerOpenId: userFeishu?.ownerOpenId,
            },
          });
        }
        if (effectiveTelegram) {
          ensureLegacyDefaultChannelAccount({
            ownerUserId: user.id,
            provider: 'telegram',
            name: '默认 Telegram',
            enabled: effectiveTelegram.enabled !== false,
            secret: {
              botToken: effectiveTelegram.botToken,
              proxyUrl: effectiveTelegram.proxyUrl,
            },
          });
        }
        if (effectiveQQ) {
          ensureLegacyDefaultChannelAccount({
            ownerUserId: user.id,
            provider: 'qq',
            name: '默认 QQ',
            enabled: effectiveQQ.enabled !== false,
            secret: {
              appId: effectiveQQ.appId,
              appSecret: effectiveQQ.appSecret,
            },
          });
        }
        if (effectiveWeChat) {
          ensureLegacyDefaultChannelAccount({
            ownerUserId: user.id,
            provider: 'wechat',
            name: '默认微信',
            enabled: effectiveWeChat.enabled !== false,
            secret: {
              botToken: effectiveWeChat.botToken,
              ilinkBotId: effectiveWeChat.ilinkBotId,
              baseUrl: effectiveWeChat.baseUrl,
              cdnBaseUrl: effectiveWeChat.cdnBaseUrl,
              getUpdatesBuf: effectiveWeChat.getUpdatesBuf,
              bypassProxy: String(userWeChat?.bypassProxy ?? true),
            },
          });
        }
        if (effectiveDingTalk) {
          ensureLegacyDefaultChannelAccount({
            ownerUserId: user.id,
            provider: 'dingtalk',
            name: '默认钉钉',
            enabled: effectiveDingTalk.enabled !== false,
            secret: {
              clientId: effectiveDingTalk.clientId,
              clientSecret: effectiveDingTalk.clientSecret,
            },
          });
        }
        if (effectiveDiscord) {
          ensureLegacyDefaultChannelAccount({
            ownerUserId: user.id,
            provider: 'discord',
            name: '默认 Discord',
            enabled: effectiveDiscord.enabled !== false,
            secret: {
              botToken: effectiveDiscord.botToken,
              streamingMode: effectiveDiscord.streamingMode,
            },
          });
        }
        if (effectiveWhatsApp) {
          ensureLegacyDefaultChannelAccount({
            ownerUserId: user.id,
            provider: 'whatsapp',
            name: '默认 WhatsApp',
            enabled: effectiveWhatsApp.enabled !== false,
            secret: {
              accountId: effectiveWhatsApp.accountId,
              phoneNumber: effectiveWhatsApp.phoneNumber,
            },
          });
        }
      } catch (err) {
        logger.error(
          { userId: user.id, err },
          'Failed to migrate legacy IM config into channel accounts',
        );
      }
    }),
  );

  // Single startup path: after legacy singleton configs are projected, only
  // first-class accounts connect. This prevents the same credentials from
  // running once as `provider` and again as `provider\0accountId`.
  // Feishu records its durable Inbox before invoking these callbacks. Keep
  // execution paused while transports connect and old provider cards are
  // reconciled; messages arriving in this window remain queued for retry.
  imManager.deferInbound();
  await Promise.allSettled(
    listEnabledChannelAccounts().map((account) =>
      reloadChannelAccountById(account.id),
    ),
  );
  anyFeishuConnected = imManager.isAnyFeishuConnected();

  // Recovery order is intentional and forms a correctness boundary:
  // exact Bot account ready -> close cards left live by the old process ->
  // invalidate expired execution fences -> only then resume Agent work.
  // Starting the message loop earlier can create a second active card for the
  // same logical turn while the provider still shows the old one as running.
  await discardWithdrawnTurnCardsAfterConnect(withdrawnTurnCardCleanups);
  await reconcileChannelReliabilityOnStartup(imManager);
  const outboxRecovery = reconcileChannelOutboxDeliveries();
  const recoverCardMessages = () =>
    flushFeishuCardProjections(broadcastNewMessage);
  recoverCardMessages();
  setInterval(recoverCardMessages, 60_000).unref();
  if (outboxRecovery.uncertain > 0) {
    logger.warn(
      outboxRecovery,
      'Channel outbox contains uncertain sends; automatic replay is blocked',
    );
  } else if (outboxRecovery.retryable > 0) {
    logger.info(
      outboxRecovery,
      'Channel outbox recovered retryable pre-send work',
    );
  }
  channelReliabilityRecoveryLoop =
    startChannelReliabilityRecoveryLoop(imManager);
  unsubscribeChannelReadyRecovery = imManager.onChannelReady(() => {
    void channelReliabilityRecoveryLoop?.trigger();
  });
  imManager.resumeDeferredInbound();
  streamingBuffer.recover();
  // The watcher must exist before any recovery or automation path can spawn
  // a session Runner. Otherwise the first nested Memory or Profile
  // request is invisible until fallback polling and can lose the race with
  // the Runner-side deadline.
  startIpcWatcher();
  recoverConversationAgents(interruptedLanes);
  // Fire automations only after every persisted IPC receipt has been
  // rewound/discarded and conversation recovery has normalized its cursors.
  // Otherwise an overdue run can race startup recovery with a fresh Runner.
  automationScheduler?.start();
  // Team mode: replies owed to groups before the restart are sent now (a
  // channel not connected yet is retried with backoff).
  resumePendingTeamReplies();
  // Groups rebound while the service was down stop their work items now;
  // after this, binding changes reconcile their own group.
  reconcileAllTeamGroups();
  // Multi-task mode: delegated items whose worker or delegating session went
  // away while the service was down end now; after this, session deletion
  // settles them.
  reconcileDelegatedWorkItems();
  streamingBuffer.start();
  startRunnerSupervisor();

  // Start Feishu group sync if any connection is active
  if (anyFeishuConnected) {
    ensureFeishuSyncScheduler();
  } else if (
    globalFeishuConfig.config.enabled !== false &&
    globalFeishuConfig.source !== 'none'
  ) {
    logger.warn(
      'Feishu is not connected. Configure credentials in Settings to enable Feishu sync.',
    );
  }

  // Run health check once on startup to clean up orphaned bindings, then periodically
  void checkImBindingsHealth();
  const IM_BINDING_HEALTH_CHECK_INTERVAL = 30 * 60 * 1000; // 30 min
  setInterval(() => {
    void checkImBindingsHealth();
  }, IM_BINDING_HEALTH_CHECK_INTERVAL);
}

async function checkImBindingsHealth(): Promise<void> {
  const boundEntries: Array<{ jid: string; group: RegisteredGroup }> = [];
  for (const [jid, group] of Object.entries(registeredGroups)) {
    if (group.target_agent_id || group.target_main_jid) {
      boundEntries.push({ jid, group });
    }
  }

  if (boundEntries.length === 0) return;
  logger.debug(
    { count: boundEntries.length },
    'Running IM binding health check',
  );

  for (const { jid, group } of boundEntries) {
    // Check for orphaned target_main_jid — target workspace no longer exists
    if (group.target_main_jid) {
      const targetGroup =
        registeredGroups[group.target_main_jid] ??
        getRegisteredGroup(group.target_main_jid);
      if (!targetGroup) {
        const restored = unbindImGroup(
          jid,
          `Orphaned main conversation binding: target ${group.target_main_jid} no longer exists`,
        );
        if (!restored) {
          logger.warn(
            { jid, targetMainJid: group.target_main_jid },
            'Health check could not clear orphaned main binding',
          );
        }
        continue;
      }
    }

    // Check for orphaned target_agent_id — agent no longer exists
    if (group.target_agent_id) {
      const agent = getAgent(group.target_agent_id);
      if (!agent) {
        const restored = unbindImGroup(
          jid,
          `Orphaned agent binding: agent ${group.target_agent_id} no longer exists`,
        );
        if (!restored) {
          logger.warn(
            { jid, agentId: group.target_agent_id },
            'Health check could not clear orphaned session binding',
          );
        }
        continue;
      }
    }

    try {
      const reachability = await imManager.probeChat(jid);
      if (reachability === undefined) {
        // Channel cannot probe chats (e.g. Telegram, QQ) — skip reachability check
        continue;
      }
      if (reachability === 'gone') {
        // The platform says the bot can no longer see this chat (removed,
        // disbanded). Removal still waits for IM_HEALTH_CHECK_FAIL_THRESHOLD
        // such answers with no reachable check in between; inconclusive
        // checks neither add to the count nor reset it.
        const count = (imHealthCheckFailCounts.get(jid) ?? 0) + 1;
        imHealthCheckFailCounts.set(jid, count);
        if (count >= IM_HEALTH_CHECK_FAIL_THRESHOLD) {
          removeImGroupRecord(
            jid,
            'IM group not reachable after multiple checks, auto-removing',
          );
        } else {
          logger.debug(
            {
              jid,
              failCount: count,
              threshold: IM_HEALTH_CHECK_FAIL_THRESHOLD,
            },
            'IM health check failed, will retry before unbinding',
          );
        }
      } else if (reachability === 'reachable') {
        imHealthCheckFailCounts.delete(jid);
      } else {
        // Connection down, timeout, rate limit or missing permission: the
        // probe proved nothing, so neither count it nor reset the streak.
        logger.debug({ jid }, 'IM health check inconclusive, keeping binding');
      }
    } catch (err) {
      // API error — could be temporary, don't unbind on single failure
      logger.debug({ jid, err }, 'IM binding health check failed for group');
    }
  }
}

main().catch((err) => {
  logger.error({ err }, 'Failed to start happyclaw');
  process.exit(1);
});
