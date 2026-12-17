#!/usr/bin/env node
/**
 * Test double for `gentle-shell --mode rpc`.
 *
 * It speaks the same newline-delimited JSON on stdin/stdout as the real launcher
 * and deliberately misbehaves on request, so the transport's framing,
 * correlation, and lifecycle paths are exercised without the real CLI:
 *
 * - `split` writes one response across two writes.
 * - `coalesce` writes an event and its response in a single write.
 * - `delayMs` answers late, which lets two requests resolve out of order.
 * - `malformed`, `oversize`, `crash`, `silent` cover the failure matrix.
 * - `--reject` answers prompt/steer/abort with `success: false`, the way a CLI
 *   that does not support the command would.
 * - `--hang` never answers prompt/steer/abort, which exercises a response
 *   timeout without a protocol violation.
 * - `--exit-on-command` dies while a prompt is in flight, so the correlation is
 *   lost to a process exit rather than to a missing answer.
 * - `--streaming` makes `get_state` report a running agent with queued input.
 * - `--delay=N` answers every command N milliseconds late, so a client timeout
 *   can be observed before its late response arrives.
 * - `--ignore-signals` ignores both stdin EOF and SIGTERM, which is the only way
 *   to reach the forced-termination branch.
 *
 * - `dialog` emits an `extension_ui_request` with the requested method, and
 *   `dialogs` emits several in one write, so multi-question sequences and
 *   out-of-order answers are observable.
 * - `ui_answers` reports every `extension_ui_response` the child received, and
 *   each one is echoed as a `dialog_answer` event, so a test can prove the exact
 *   frame that reached stdin.
 *
 * Diagnostics go to stderr only; stdout carries protocol records only.
 */

import { Buffer } from 'node:buffer';

const argv = process.argv.slice(2);
const ignoreSignals = argv.includes('--ignore-signals');
const rejectCommands = argv.includes('--reject');
const hangCommands = argv.includes('--hang');
const exitOnCommand = argv.includes('--exit-on-command');
const streaming = argv.includes('--streaming');

/** Reads `--name=value` from the fixture's own argv. */
function argValue(name) {
  const hit = argv.find((candidate) => candidate.startsWith(`${name}=`));
  return hit === undefined ? undefined : hit.slice(name.length + 1);
}

const globalDelayMs = Number(argValue('--delay') ?? 0);

/** Every `extension_ui_response` the fixture received, in arrival order. */
const uiAnswers = [];

process.stdin.setEncoding('utf8');

/** Writes one protocol record as a single LF-terminated line. */
function write(record) {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

/** Writes one record, optionally split across two writes. */
function emit(record, command) {
  const text = `${JSON.stringify(record)}\n`;
  if (command.split === true) {
    process.stdout.write(text.slice(0, 7));
    setTimeout(() => process.stdout.write(text.slice(7)), 10);
    return;
  }
  process.stdout.write(text);
}

/** Answers a command with the envelope shape the transport correlates on. */
function respond(command, data) {
  emit({ id: command.id, type: 'response', command: command.type, success: true, data }, command);
}

/** Builds the records for a `burst` command in one write. */
function burstLines(command) {
  const count = Number(command.count ?? 3);
  const lines = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(JSON.stringify({ type: 'event', name: `burst-${index}` }));
  }
  if (command.dialog === true) {
    lines.push(
      JSON.stringify({
        type: 'extension_ui_request',
        id: command.dialogId ?? 'dialog-1',
        method: 'confirm',
        title: 'Proceed?',
      }),
    );
  }
  return lines;
}

/** Writes child stderr, optionally split across two chunks for redaction tests. */
function writeStderr(command) {
  const text = command.text ?? 'diagnostic line\n';
  if (command.split === true) {
    const bytes = Buffer.from(text, 'utf8');
    const at = Math.min(Number(command.splitAt ?? Math.floor(bytes.length / 2)), bytes.length);
    process.stderr.write(bytes.subarray(0, at));
    setTimeout(() => process.stderr.write(bytes.subarray(at)), 10);
    return;
  }
  process.stderr.write(text);
}

/** Builds the `extension_ui_request` a `dialog` command asks for. */
function dialogRequest(command) {
  const method = command.method ?? 'confirm';
  const request = {
    type: 'extension_ui_request',
    id: command.dialogId ?? 'dialog-1',
    method,
    title: command.title ?? 'Proceed?',
  };
  if (method === 'select') request.options = command.options ?? ['Allow', 'Deny'];
  if (method === 'input' && command.placeholder !== undefined) {
    request.placeholder = command.placeholder;
  }
  if (method === 'editor' && command.prefill !== undefined) request.prefill = command.prefill;
  if (method === 'confirm' && command.message !== undefined) request.message = command.message;
  if (command.timeout !== undefined) request.timeout = command.timeout;
  if (command.extra !== undefined) Object.assign(request, command.extra);
  return request;
}

function handle(command) {
  const delayMs = Number(command.delayMs ?? globalDelayMs);

  // Answers to a dialog come back on stdin with no command envelope, exactly as a
  // real RPC host sends them. Echo the received frame so a test can prove what
  // reached the child, and keep the record for the `ui_answers` query.
  if (command.type === 'extension_ui_response') {
    uiAnswers.push(command);
    write({ type: 'event', name: 'dialog_answer', answer: command });
    return;
  }

  switch (command.type) {
    case 'probe':
      respond(command, {
        argv,
        cwd: process.cwd(),
        interactive: process.env.GENTLE_SHELL_INTERACTIVE_HOST ?? null,
        locale: process.env.LANG ?? null,
        secret: process.env.SECRET_TOKEN ?? null,
        nodeOptions: process.env.NODE_OPTIONS ?? null,
        openaiKey: process.env.OPENAI_API_KEY ?? null,
        openaiUnexpected: process.env.OPENAI_UNEXPECTED_SECRET ?? null,
        awsSkipAuth: process.env.AWS_BEDROCK_SKIP_AUTH ?? null,
      });
      return;

    case 'prompt':
    case 'steer':
    case 'abort': {
      if (exitOnCommand) {
        process.exit(3);
      }
      if (hangCommands) {
        return;
      }
      if (rejectCommands) {
        emit(
          {
            id: command.id,
            type: 'response',
            command: command.type,
            success: false,
            error: 'the command is not supported by this gentle-shell version',
          },
          command,
        );
        return;
      }

      const data = {
        disposition: command.type === 'abort' ? 'none' : 'started',
        echo: command.message ?? null,
      };

      if (command.coalesce === true) {
        process.stdout.write(
          `${JSON.stringify({ type: 'event', name: 'agent_start' })}\n${JSON.stringify({
            id: command.id,
            type: 'response',
            command: command.type,
            success: true,
            data,
          })}\n`,
        );
        return;
      }

      const response = {
        id: command.id,
        type: 'response',
        command: command.type,
        success: true,
        data,
      };
      if (delayMs > 0) {
        setTimeout(() => emit(response, command), delayMs);
        return;
      }
      emit(response, command);
      return;
    }

    case 'get_state':
      respond(command, {
        isStreaming: streaming,
        isCompacting: false,
        messageCount: streaming ? 5 : 0,
        pendingMessageCount: streaming ? 2 : 0,
        model: { provider: 'fake-provider', id: 'fake-model' },
        sessionFile: '/tmp/fake-session.jsonl',
      });
      return;

    case 'event':
      write({ type: 'event', name: command.name ?? 'agent_start' });
      return;

    case 'burst':
      // Several records in one write, which is how a handoff buffer overflows
      // for real: the reader emits them all in a single turn.
      process.stdout.write(`${burstLines(command).join('\n')}\n`);
      return;

    case 'dialog':
      write(dialogRequest(command));
      return;

    case 'dialogs': {
      // Several requests in one write: a multi-question batch, or two dialogs that
      // must be answerable out of order. `then` appends ordinary events after the
      // requests, so a test can prove a UI request survives an overflow that
      // starts after it.
      const requests = Array.isArray(command.requests) ? command.requests : [];
      const lines = requests.map((request) => JSON.stringify(request));
      const trailing = Number(command.then ?? 0);
      for (let index = 0; index < trailing; index += 1) {
        lines.push(JSON.stringify({ type: 'event', name: `after-dialog-${index}` }));
      }
      process.stdout.write(`${lines.join('\n')}\n`);
      return;
    }

    case 'emit':
      // Writes one record verbatim, including a deliberately malformed UI request.
      write(command.record);
      return;

    case 'ui_answers':
      respond(command, { count: uiAnswers.length, answers: [...uiAnswers] });
      return;

    case 'stderr':
      writeStderr(command);
      respond(command, null);
      return;

    case 'silent':
      return;

    case 'malformed':
      process.stdout.write('this is not json\n');
      return;

    case 'oversize':
      process.stdout.write(`{"pad":"${'x'.repeat(Number(command.bytes ?? 4096))}"}\n`);
      return;

    case 'crash':
      process.stdout.write(`{"id":${JSON.stringify(command.id ?? null)},"type":"resp`);
      process.stderr.write('fatal: dying mid-frame\n');
      process.exit(Number(command.code ?? 9));
      return;

    case 'exit':
      process.exit(Number(command.code ?? 0));
      return;

    default:
      write({
        id: command.id,
        type: 'response',
        command: command.type,
        success: false,
        error: `unknown command type ${String(command.type)}`,
      });
  }
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;

  for (;;) {
    const index = buffer.indexOf('\n');
    if (index === -1) {
      return;
    }

    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim() === '') {
      continue;
    }

    handle(JSON.parse(line));
  }
});

if (ignoreSignals) {
  process.on('SIGTERM', () => {
    process.stderr.write('ignoring SIGTERM\n');
  });
  // A child that dies on stdin EOF can never reach the forced-termination
  // branch, so this mode holds the event loop open instead of draining.
  const holdOpen = () => {
    setTimeout(holdOpen, 60_000);
  };
  holdOpen();
} else {
  process.stdin.on('end', () => {
    process.exit(0);
  });
}
