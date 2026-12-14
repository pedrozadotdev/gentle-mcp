/**
 * The events plane (issue #6 slice).
 *
 * It exports two composable halves of the same plane:
 *
 * - the headless dialog support of issue #6: Pi RPC `extension_ui_request`
 *   parsing, the per-session pending-dialog table, the bounded dialog event
 *   queue and the controller that answers exactly once;
 * - the per-session stream of issue #7: ordering and retention, loss accounting,
 *   task waiters, status snapshots, and Desktop RPC sequence recovery.
 *
 * They compose: the stream observes dialog arrivals and retirements as events,
 * the registry owns answering, and neither owns the other. The ring and the wait
 * matchers stay internal, and `docs/architecture.md` §3 keeps the module
 * boundary here on purpose.
 */

export {
  DIALOG_METHODS,
  FIRE_AND_FORGET_METHODS,
  UI_REQUEST_TYPE,
  UI_RESPONSE_TYPE,
  buildDialogResponseFrame,
  dialogContextOf,
  isUiRequestRecord,
  parseDialogRecord,
  type ConfirmDialogRequest,
  type DialogAnswer,
  type DialogContext,
  type DialogMethod,
  type DialogParseFailureCode,
  type DialogParseResult,
  type DialogRequest,
  type DialogRequestBase,
  type EditorDialogRequest,
  type FireAndForgetMethod,
  type InputDialogRequest,
  type SelectDialogRequest,
} from './dialog-frame.js';

export {
  DEFAULT_DIALOG_TIMEOUT_MS,
  DEFAULT_MAX_PENDING_DIALOGS,
  DEFAULT_MAX_SETTLED_DIALOGS,
  DialogRegistry,
  type DialogAdmission,
  type DialogAnswerOutcome,
  type DialogAnswerOptions,
  type DialogAnswerResult,
  type DialogRefusal,
  type DialogRefusalCode,
  type DialogRegistryOptions,
  type DialogRegistrySnapshot,
  type DialogSettlement,
  type DialogState,
  type DialogView,
} from './dialog-registry.js';

export {
  DEFAULT_DIALOG_WAIT_MS,
  DEFAULT_MAX_DIALOG_EVENTS,
  DialogEventQueue,
  type DialogEvent,
  type DialogEventInput,
  type DialogEventKind,
  type DialogEventPage,
  type DialogEventQueueOptions,
  type DialogLoss,
  type DialogWaitInput,
  type DialogWaitResult,
} from './dialog-queue.js';

export {
  DIALOG_RESPONSE_TYPE,
  SessionDialogs,
  type DialogTransport,
  type SessionDialogsOptions,
  type SessionDialogsSnapshot,
} from './dialogs.js';

export {
  DIALOG_ERROR_CODES,
  DialogError,
  type DialogDeliveryOutcome,
  type DialogErrorCode,
} from './errors.js';

export * from './attach.js';
export * from './desktop-sync.js';
export * from './errors.js';
export * from './lifecycle.js';
export * from './normalize.js';
export * from './stream.js';
export * from './types.js';
