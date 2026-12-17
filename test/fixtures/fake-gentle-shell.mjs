#!/usr/bin/env node
/**
 * Deterministic fake Gentle Shell host for the end-to-end tests.
 *
 * This one executable answers `--version --json` with a compatible sanitized
 * version report and speaks the two protocol layers a managed child speaks when
 * launched as `--mode rpc`:
 *
 * - the outer Pi RPC layer: `prompt`, `steer`, `abort`, and `get_state`, plus
 *   scripted `agent_*` / `message_update` records and headless UI dialogs;
 * - the Desktop RPC layer: `/gentle:desktop {json}` prompts answered with a
 *   `setWidget` record and an outer prompt response.
 *
 * Scenario selection is per session through the prompt text `e2e:<scenario>
 * [tag]`; an ordinary prompt behaves like `progress`. All output is emitted
 * synchronously in response to input (the only write callback is the crash
 * scenario, which must not truncate the prompt response before exiting). There
 * are no sleeps or timers, so tests synchronize through protocol events only.
 */

const WIDGET = 'gentle-desktop-rpc';
const SCHEMA = 'gentle-shell.desktop-rpc/v1';
const VERSION_SCHEMA = 'gentle-shell.version/v1';
const PREFIX = '/gentle:desktop ';

const CAPABILITIES = {
  methods: [
    'capabilities',
    'get_snapshot',
    'list_jobs',
    'get_job_output',
    'list_subagents',
    'get_subagent_thread',
  ],
  events: ['session_snapshot'],
};

const argv = process.argv.slice(2);

if (argv.includes('--version') && argv.includes('--json') && !argv.includes('--')) {
  const report = {
    schema: VERSION_SCHEMA,
    gentleShell: '5.3.0',
    pi: '1.10.0',
    home: { mode: 'isolated', dir: '/tmp/gentle-shell-home' },
  };
  process.stdout.write(`${JSON.stringify(report)}\n`, () => {
    process.exit(0);
  });
} else {
  runRpc();
}

function runRpc() {
  let uiCounter = 0;
  let activityStatus = 'idle';
  let gapNextListJobs = false;
  let desktopHang = false;
  const uiAnswers = [];
  const pendingDialogs = new Map();

  /** Writes one protocol record as a single LF-terminated line. */
  function write(record) {
    process.stdout.write(`${JSON.stringify(record)}\n`);
  }

  /** Emits the Desktop widget record that carries one or more JSON lines. */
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

  function eventLine(seq, event, data = {}) {
    return JSON.stringify({ schema: SCHEMA, kind: 'event', seq, event, data });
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

  function snapshotData() {
    return {
      seq: 4,
      project: { root: process.cwd() },
      model: { provider: 'fake-provider', id: 'fake-model' },
      context: {},
      cost: {},
      usage: {},
      profiles: {},
      permission: {},
      todo: [],
      changes: { files: [] },
      agents: [],
      jobs: [],
      review: {},
      stats: {},
      activity: { status: activityStatus },
      pendingQuestion: null,
      commands: [],
    };
  }

  function desktopData(method, params) {
    switch (method) {
      case 'capabilities':
        return {
          schema: SCHEMA,
          command: 'gentle:desktop',
          widget: WIDGET,
          methods: [...CAPABILITIES.methods],
          events: [...CAPABILITIES.events],
        };
      case 'get_snapshot':
        return snapshotData();
      case 'list_jobs':
        return { jobs: [{ id: 'job-1', status: 'running' }] };
      case 'get_job_output':
        return {
          id: typeof params?.id === 'string' ? params.id : 'job-1',
          status: 'running',
          output: 'fake job output\n',
          truncated: false,
        };
      case 'list_subagents':
        return { subagents: [] };
      case 'get_subagent_thread':
        return { version: 0, items: [] };
      default:
        return null;
    }
  }

  function handleDesktopPrompt(command) {
    const message = typeof command.message === 'string' ? command.message : '';
    let request;
    try {
      request = JSON.parse(message.slice(PREFIX.length));
    } catch {
      outerResponse(command.id, { success: false, error: 'not a desktop request' });
      return;
    }
    const requestId = typeof request?.requestId === 'string' ? request.requestId : '';
    const method = typeof request?.method === 'string' ? request.method : '';
    const params = request?.params ?? {};

    if (method === 'get_snapshot' && desktopHang) {
      return;
    }

    const data = desktopData(method, params);
    if (data === null) {
      widget([
        failureLine(requestId, {
          code: 'unsupported_method',
          message: `Unsupported Desktop RPC method: ${method}`,
        }),
      ]);
      outerResponse(command.id);
      return;
    }

    const lines = [successLine(requestId, data)];
    if (method === 'list_jobs' && gapNextListJobs) {
      gapNextListJobs = false;
      lines.push(
        eventLine(1, 'session_snapshot', { source: 'list_jobs' }),
        eventLine(4, 'session_snapshot', { source: 'list_jobs' }),
      );
    }
    widget(lines);
    outerResponse(command.id);
  }

  function parseScenario(message) {
    if (!message.startsWith('e2e:')) {
      return { scenario: 'progress', tag: 'default' };
    }
    const parts = message.slice('e2e:'.length).trim().split(/\s+/);
    const scenario = parts[0] || 'progress';
    const tag = parts.length > 1 ? parts.slice(1).join(' ') : 'default';
    return { scenario, tag };
  }

  function progressRecords(tag) {
    write({ type: 'agent_start', tag });
    write({ type: 'agent_end', tag });
    activityStatus = 'completed';
  }

  function emitOverflow(tag) {
    activityStatus = 'running';
    for (let index = 0; index < 21; index += 1) {
      write({ type: 'message_update', index });
    }
    write({
      type: 'extension_ui_request',
      id: `dialog-overflow-${tag}`,
      method: 'confirm',
      title: `Overflow confirmation ${tag}`,
      message: `Human-only approval after event overflow for task ${tag}.`,
    });
    pendingDialogs.set(`dialog-overflow-${tag}`, { scenario: 'overflow', tag });
  }

  function scriptedPrompt(command, scenario, tag) {
    if (scenario === 'hang') {
      // Stalls silently: no prompt response and no scripted record, so the
      // caller's bounded command timeout yields an unknown outcome.
      activityStatus = 'running';
      return;
    }

    if (scenario === 'crash') {
      const line = `${JSON.stringify({
        id: command.id,
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      })}\n`;
      process.stdout.write(line, () => {
        process.stderr.write(`fake-gentle-shell: simulated crash for tag ${tag}\n`);
        process.exit(7);
      });
      return;
    }

    if (scenario === 'overflow') {
      emitOverflow(tag);
      // The prompt response is written after the whole burst and protected
      // dialog, so awaiting command acceptance synchronizes the overflow.
      write({
        id: command.id,
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      });
      return;
    }

    write({
      id: command.id,
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'started' },
    });

    switch (scenario) {
      case 'accepted':
        activityStatus = 'running';
        return;
      case 'lifecycle':
        activityStatus = 'running';
        write({ type: 'agent_start', tag });
        write({
          type: 'extension_ui_request',
          id: `dialog-${tag}`,
          method: 'select',
          title: `Continue task ${tag}?`,
          options: ['Continue', 'Stop'],
        });
        pendingDialogs.set(`dialog-${tag}`, { scenario, tag });
        return;
      case 'progress':
        activityStatus = 'running';
        progressRecords(tag);
        return;
      case 'confirm':
        activityStatus = 'running';
        write({
          type: 'extension_ui_request',
          id: `dialog-${tag}`,
          method: 'confirm',
          title: `Human-only approval required ${tag}`,
          message: `This confirm dialog requires human-only approval before continuing task ${tag}.`,
        });
        pendingDialogs.set(`dialog-${tag}`, { scenario, tag });
        return;
      case 'input':
        activityStatus = 'running';
        write({
          type: 'extension_ui_request',
          id: `dialog-${tag}`,
          method: 'input',
          title: `Missing credential ${tag}`,
          placeholder: 'Enter the secret credential',
        });
        pendingDialogs.set(`dialog-${tag}`, { scenario, tag });
        return;
      case 'malformed':
        activityStatus = 'running';
        process.stdout.write('this is not json\n');
        return;
      case 'gap':
        activityStatus = 'running';
        gapNextListJobs = true;
        return;
      case 'desktop-hang':
        activityStatus = 'running';
        desktopHang = true;
        return;
      default:
        activityStatus = 'running';
        progressRecords(tag);
    }
  }

  function handleUiResponse(frame) {
    uiAnswers.push(frame);
    write({ type: 'dialog_answer', answer: frame });
    const id = typeof frame?.id === 'string' ? frame.id : null;
    const pending = id === null ? undefined : pendingDialogs.get(id);
    if (pending === undefined) {
      return;
    }
    pendingDialogs.delete(id);
    if (frame?.cancelled === true) {
      write({ type: 'agent_cancelled', tag: pending.tag });
    }
    if (
      pending.scenario === 'lifecycle' ||
      pending.scenario === 'confirm' ||
      pending.scenario === 'input'
    ) {
      write({ type: 'agent_end', tag: pending.tag });
      activityStatus = 'completed';
    }
  }

  function stateData() {
    return {
      isStreaming: activityStatus === 'running',
      isCompacting: false,
      messageCount: 0,
      pendingMessageCount: 0,
      model: { provider: 'fake-provider', id: 'fake-model' },
      sessionFile: '/tmp/fake-session.jsonl',
    };
  }

  function handle(command) {
    switch (command.type) {
      case 'extension_ui_response':
        handleUiResponse(command);
        return;
      case 'prompt': {
        const message = typeof command.message === 'string' ? command.message : '';
        if (message.startsWith(PREFIX)) {
          handleDesktopPrompt(command);
          return;
        }
        const { scenario, tag } = parseScenario(message);
        scriptedPrompt(command, scenario, tag);
        return;
      }
      case 'steer':
        write({
          id: command.id,
          type: 'response',
          command: 'steer',
          success: true,
          data: { disposition: 'queued' },
        });
        return;
      case 'abort':
        write({ id: command.id, type: 'response', command: 'abort', success: true });
        return;
      case 'get_state':
        write({
          id: command.id,
          type: 'response',
          command: 'get_state',
          success: true,
          data: stateData(),
        });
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

  process.stdin.setEncoding('utf8');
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
      let command;
      try {
        command = JSON.parse(line);
      } catch {
        write({
          id: null,
          type: 'response',
          command: null,
          success: false,
          error: 'malformed line',
        });
        continue;
      }
      handle(command);
    }
  });
  process.stdin.on('end', () => {
    process.exit(0);
  });
}
