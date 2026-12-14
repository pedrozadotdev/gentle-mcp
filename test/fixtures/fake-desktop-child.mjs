#!/usr/bin/env node
/**
 * Fake `gentle-shell --mode rpc` child for the Desktop RPC client tests.
 *
 * It speaks the two layers the real child speaks, from one stdin:
 *
 * - the outer Pi RPC layer: a `prompt` command gets one `response` frame on the
 *   same `id`, and that frame carries no domain data;
 * - the Desktop RPC layer: the prompt message `/gentle:desktop {json}` gets its
 *   domain answer asynchronously, as an `extension_ui_request` record with
 *   `method: "setWidget"`, `widgetKey: "gentle-desktop-rpc"` and one JSON string
 *   per `widgetLines` entry.
 *
 * Everything is scripted by control commands so a test can order the two layers,
 * inject malformed widgets, and break the event sequence on purpose.
 */

import { createInterface } from 'node:readline';

const WIDGET = 'gentle-desktop-rpc';
const SCHEMA = 'gentle-shell.desktop-rpc/v1';
const PREFIX = '/gentle:desktop ';

let uiCounter = 0;
let capabilities = {
  methods: ['capabilities', 'get_snapshot', 'set_config', 'list_jobs'],
  events: ['session_snapshot', 'config_changed'],
};
let omitMethods = false;
const plans = [];
let received = 0;

function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function widget(lines) {
  uiCounter += 1;
  write({
    type: 'extension_ui_request',
    id: `ui-${String(uiCounter)}`,
    method: 'setWidget',
    widgetKey: WIDGET,
    widgetLines: lines,
  });
}

function successLine(requestId, data) {
  return JSON.stringify({ schema: SCHEMA, kind: 'response', requestId, ok: true, data });
}

function failureLine(requestId, error) {
  return JSON.stringify({ schema: SCHEMA, kind: 'response', requestId, ok: false, error });
}

function outerResponse(piId, { success = true, error } = {}) {
  if (success) {
    write({
      id: piId,
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'handled' },
    });
    return;
  }
  write({
    id: piId,
    type: 'response',
    command: 'prompt',
    success: false,
    error: error ?? 'rejected',
  });
}

/** Takes the first plan matching the method (or the wildcard), consuming it. */
function takePlan(method) {
  const index = plans.findIndex((plan) => plan.method === method || plan.method === '*');
  if (index === -1) {
    return null;
  }
  return plans.splice(index, 1)[0];
}

function defaultData(requestId, method, params) {
  if (method === 'capabilities') {
    const payload = {
      schema: SCHEMA,
      command: 'gentle:desktop',
      widget: WIDGET,
      events: capabilities.events,
    };
    if (!omitMethods) {
      payload.methods = capabilities.methods;
    }
    return payload;
  }
  return { method, requestId, params: params ?? null, received: received };
}

function answerDesktop(piId, requestId, method, plan, params) {
  const chosen = plan ?? {};
  const delayMs = chosen.delayMs ?? 0;

  // A rejected prompt is the one scripted outcome that never produces a widget:
  // the child refused the command before the domain method ran.
  if (chosen.outer === 'reject') {
    setTimeout(() => {
      outerResponse(piId, { success: false, error: chosen.error?.message ?? 'rejected' });
    }, delayMs);
    return;
  }

  const lines =
    chosen.lines ??
    (chosen.ok === false
      ? [failureLine(requestId, chosen.error ?? { code: 'internal_error', message: 'failed' })]
      : [successLine(requestId, chosen.data ?? defaultData(requestId, method, params))]);

  const emitWidget = () => {
    if (chosen.omitWidget !== true) {
      widget(lines);
    }
  };
  const emitOuter = () => {
    if (chosen.outer !== 'never') {
      outerResponse(piId);
    }
  };

  setTimeout(() => {
    if (chosen.outer === 'before') {
      emitOuter();
      emitWidget();
      return;
    }
    emitWidget();
    emitOuter();
  }, delayMs);
}

function handleDesktopPrompt(command) {
  const message = command.message;
  received += 1;
  let request;
  try {
    request = JSON.parse(message.slice(message.indexOf(PREFIX) + PREFIX.length));
  } catch {
    outerResponse(command.id, { success: false, error: 'not a desktop request' });
    return;
  }
  answerDesktop(
    command.id,
    request.requestId,
    request.method,
    takePlan(request.method),
    request.params,
  );
}

function handle(command) {
  switch (command.type) {
    case 'prompt': {
      const message = typeof command.message === 'string' ? command.message : '';
      if (message.startsWith(PREFIX)) {
        handleDesktopPrompt(command);
        return;
      }
      setTimeout(() => {
        outerResponse(command.id);
      }, command.delayMs ?? 0);
      return;
    }

    case 'desktop_plan':
      plans.push(command);
      return;

    case 'desktop_capabilities':
      capabilities = {
        methods: command.methods ?? capabilities.methods,
        events: command.events ?? capabilities.events,
      };
      omitMethods = command.omitMethods === true;
      return;

    case 'desktop_raw':
      widget(command.lines);
      return;

    case 'desktop_event':
      widget([
        JSON.stringify({
          schema: SCHEMA,
          kind: 'event',
          seq: command.seq,
          event: command.event,
          data: command.data ?? {},
        }),
      ]);
      return;

    case 'exit':
      process.exit(command.code ?? 0);
      return;

    default:
      write({
        id: command.id ?? null,
        type: 'response',
        command: command.type ?? null,
        success: false,
        error: `unknown command ${String(command.type)}`,
      });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '') {
    return;
  }
  let command;
  try {
    command = JSON.parse(trimmed);
  } catch {
    write({ id: null, type: 'response', command: null, success: false, error: 'malformed line' });
    return;
  }
  handle(command);
});
