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
 * - `--ignore-signals` ignores both stdin EOF and SIGTERM, which is the only way
 *   to reach the forced-termination branch.
 *
 * Diagnostics go to stderr only; stdout carries protocol records only.
 */

const argv = process.argv.slice(2);
const ignoreSignals = argv.includes('--ignore-signals');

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

function handle(command) {
  const delayMs = Number(command.delayMs ?? 0);

  switch (command.type) {
    case 'probe':
      respond(command, {
        argv,
        cwd: process.cwd(),
        interactive: process.env.GENTLE_SHELL_INTERACTIVE_HOST ?? null,
        extra: process.env.FAKE_CHILD_EXTRA ?? null,
      });
      return;

    case 'prompt':
    case 'steer':
    case 'abort': {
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

    case 'event':
      write({ type: 'event', name: command.name ?? 'agent_start' });
      return;

    case 'burst': {
      // Several records in one write, which is how a handoff buffer overflows
      // for real: the reader emits them all in a single turn.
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
      process.stdout.write(`${lines.join('\n')}\n`);
      return;
    }

    case 'dialog':
      write({
        type: 'extension_ui_request',
        id: command.dialogId ?? 'dialog-1',
        method: 'confirm',
        title: 'Proceed?',
      });
      return;

    case 'stderr':
      process.stderr.write(command.text ?? 'diagnostic line\n');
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
