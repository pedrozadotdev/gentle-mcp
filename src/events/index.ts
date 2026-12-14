/**
 * The events plane (issue #6 slice).
 *
 * Today it exports the headless dialog support: Pi RPC `extension_ui_request`
 * parsing, the per-session pending-dialog table, the bounded dialog event queue
 * and the controller that answers exactly once. The general per-session stream,
 * retention, task waiters and status snapshots are #7 and compose these pieces;
 * `docs/architecture.md:113` keeps the module boundary here on purpose.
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
