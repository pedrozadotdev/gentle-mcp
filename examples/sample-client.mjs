#!/usr/bin/env node
// fallow-ignore-file unused-file
/**
 * Minimal runnable MCP protocol verification client for gentle-mcp.
 *
 * Default mode is deterministic and makes no model calls or credential use: it
 * creates a scratch workspace under the OS temp directory, writes a strict JSON
 * config for the built server and the fake Gentle Shell fixture, then verifies
 * the tool surface and the full task/dialog/settlement lifecycle over MCP stdio.
 *
 * `--live` verifies the built server against a real Gentle Shell executable and
 * an operator-supplied absolute workspace without sending a prompt.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_PATH = resolve(SCRIPT_DIR, '../package.json');
const FIXTURE_PATH = resolve(SCRIPT_DIR, '../test/fixtures/fake-gentle-shell.mjs');
const DEFAULT_SERVER_ENTRY = resolve(SCRIPT_DIR, '../dist/index.js');
const MAX_SERVER_STDERR_CHARS = 4000;

const EXPECTED_TOOL_NAMES = [
  'gentle_create_session',
  'gentle_list_sessions',
  'gentle_get_session',
  'gentle_close_session',
  'gentle_start_task',
  'gentle_steer_task',
  'gentle_abort_task',
  'gentle_get_status',
  'gentle_wait_for_event',
  'gentle_get_events',
  'gentle_get_pending_dialogs',
  'gentle_get_dialog',
  'gentle_answer_dialog',
  'gentle_cancel_dialog',
  'gentle_list_agents',
  'gentle_get_agent_thread',
  'gentle_cancel_agent',
  'gentle_list_jobs',
  'gentle_get_job_output',
  'gentle_cancel_job',
  'gentle_list_child_sessions',
  'gentle_switch_child_session',
  'gentle_get_config',
  'gentle_get_permission_mode',
  'gentle_get_review_mode',
  'gentle_get_usage_stats',
  'gentle_get_subscription_usage',
  'gentle_get_profile_binding',
  'gentle_get_changes',
  'gentle_get_diff',
];

const USAGE = `Usage: node examples/sample-client.mjs [--live]

Default mode verifies the built server against the deterministic fake Gentle Shell
fixture in a scratch temp workspace (no credentials or model calls).
--live uses GENTLE_SHELL_BIN (or gentle-shell) and GENTLE_MCP_SAMPLE_WORKSPACE set
to an absolute directory, and verifies version/session create-list-status-close
without sending a prompt. Set GENTLE_MCP_SERVER_ENTRY to override dist/index.js.`;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function serverEntryPath() {
  const override = process.env.GENTLE_MCP_SERVER_ENTRY?.trim();
  return override ? resolve(override) : DEFAULT_SERVER_ENTRY;
}

async function assertServerEntry(serverEntry) {
  try {
    const info = await stat(serverEntry);
    if (!info.isFile()) {
      throw new Error('not a file');
    }
  } catch (error) {
    throw new Error(
      `server entry is not readable ${serverEntry}: ${errorMessage(error)}; run pnpm build or set GENTLE_MCP_SERVER_ENTRY`,
      { cause: error },
    );
  }
}

function payloadOf(result, toolName) {
  if (result.isError === true) {
    const envelope = result.structuredContent?.error;
    if (envelope !== undefined && envelope !== null && typeof envelope === 'object') {
      const code = typeof envelope.code === 'string' ? envelope.code : 'error';
      const message = typeof envelope.message === 'string' ? envelope.message : 'unknown error';
      throw new Error(`tool ${toolName} failed: ${code}: ${message}`);
    }
    throw new Error(`tool ${toolName} failed without a structured error envelope`);
  }
  if (result.structuredContent === undefined || result.structuredContent === null) {
    throw new Error(`tool ${toolName} returned no structuredContent`);
  }
  return result.structuredContent;
}

async function callTool(client, timeoutMs, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: timeoutMs,
  });
  return payloadOf(result, name);
}

async function runWithServer(options) {
  const stderr = { text: '' };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [options.serverEntry, '--config', options.configPath],
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk) => {
    if (stderr.text.length >= MAX_SERVER_STDERR_CHARS) {
      return;
    }
    const remaining = MAX_SERVER_STDERR_CHARS - stderr.text.length;
    stderr.text += String(chunk).slice(0, remaining);
  });

  const client = new Client({ name: 'gentle-mcp-sample-client', version: '1.0.0' });
  let failure;
  let value;
  try {
    await client.connect(transport, { timeout: options.connectTimeoutMs });
    value = await options.body(client);
  } catch (error) {
    failure = error;
  } finally {
    try {
      await client.close();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) {
    const message = errorMessage(failure);
    const detail = stderr.text.trim();
    if (detail === '' || message.includes(detail)) {
      throw new Error(message);
    }
    throw new Error(`${message} (server stderr: ${detail})`);
  }
  return value;
}

async function assertDeterministicFixture() {
  if (process.platform === 'win32') {
    throw new Error(
      'deterministic mode requires a POSIX executable fixture; use --live with a real gentle-shell binary on Windows',
    );
  }
  try {
    const info = await stat(FIXTURE_PATH);
    if (!info.isFile()) {
      throw new Error('not a file');
    }
  } catch (error) {
    throw new Error(
      `deterministic fixture is missing at ${FIXTURE_PATH}; run from a repository checkout or use --live`,
      { cause: error },
    );
  }
}

async function runWithScratchConfig(options) {
  let scratchDirectory;
  let failure;
  let summary;
  try {
    scratchDirectory = await mkdtemp(join(tmpdir(), options.prefix));
    const root = await realpath(scratchDirectory);
    const prepared = await options.prepare(root);
    const configPath = join(root, 'gentle-mcp.config.json');
    await writeFile(configPath, `${JSON.stringify(prepared.config, null, 2)}\n`, 'utf8');
    summary = await runWithServer({
      serverEntry: options.serverEntry,
      configPath,
      connectTimeoutMs: options.connectTimeoutMs,
      body: async (client) => options.body(client, prepared.context),
    });
  } catch (error) {
    failure = error;
  } finally {
    if (scratchDirectory !== undefined) {
      try {
        await rm(scratchDirectory, { recursive: true, force: true });
      } catch (error) {
        failure ??= error;
      }
    }
  }
  if (failure !== undefined) {
    throw failure;
  }
  return summary;
}

async function verifyToolSurface(client, requestTimeoutMs) {
  const listed = await client.listTools(undefined, { timeout: requestTimeoutMs });
  const names = listed.tools.map((tool) => tool.name).sort();
  assert.equal(
    names.length,
    EXPECTED_TOOL_NAMES.length,
    `expected 30 tools, received ${names.length}`,
  );
  const expected = [...EXPECTED_TOOL_NAMES].sort();
  const missing = expected.filter((name) => !names.includes(name));
  const unexpected = names.filter((name) => !expected.includes(name));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `tool surface mismatch: missing=[${missing.join(', ')}] unexpected=[${unexpected.join(', ')}]`,
    );
  }
}

async function createSampleSession(client, requestTimeoutMs, workspace) {
  const created = await callTool(client, requestTimeoutMs, 'gentle_create_session', { workspace });
  const session = created.session;
  assert.ok(
    typeof session?.id === 'string' && session.id.length > 0,
    'gentle_create_session returned no session id',
  );
  assert.ok(
    typeof session?.state === 'string' && session.state.length > 0,
    'gentle_create_session returned no session state',
  );
  const sessionId = session.id;
  const started = await callTool(client, requestTimeoutMs, 'gentle_start_task', {
    sessionId,
    prompt: 'e2e:lifecycle sample',
  });
  assert.equal(started.accepted, true, 'gentle_start_task was not accepted');
  assert.equal(started.state, 'accepted', `expected accepted state, received ${started.state}`);
  return sessionId;
}

async function waitForSampleEvent(client, sessionId, timeouts, eventTypes, afterSequence) {
  const args = { sessionId, eventTypes, timeoutMs: timeouts.waitTimeoutMs };
  if (afterSequence !== undefined) {
    args.afterSequence = afterSequence;
  }
  const wait = await callTool(client, timeouts.requestTimeoutMs, 'gentle_wait_for_event', args);
  assert.equal(
    wait.outcome,
    'matched',
    `wait for ${eventTypes.join(', ')} ended with ${wait.outcome}`,
  );
  assert.ok(Array.isArray(wait.events) && wait.events.length > 0, 'matched wait carried no events');
  return wait;
}

async function inspectPendingDialog(client, sessionId, timeouts, dialogEvent) {
  const pending = await callTool(client, timeouts.requestTimeoutMs, 'gentle_get_pending_dialogs', {
    sessionId,
  });
  assert.equal(
    pending.pendingCount,
    1,
    `expected 1 pending dialog, received ${pending.pendingCount}`,
  );
  assert.ok(Array.isArray(pending.dialogs), 'pending dialog list was not an array');
  const dialog = pending.dialogs.find((entry) => entry.id === dialogEvent.dialogId);
  assert.ok(dialog !== undefined, `pending dialog ${dialogEvent.dialogId} was not listed`);
  assert.equal(dialog.state, 'pending', `expected pending dialog, received ${dialog.state}`);
  assert.equal(dialog.method, 'select', `expected select dialog, received ${dialog.method}`);
  assert.ok(
    Array.isArray(dialog.options) && dialog.options.length > 0,
    'select dialog advertised no options',
  );
  const answerLabel = dialog.options[0];
  assert.ok(
    typeof answerLabel === 'string' && answerLabel.length > 0,
    'advertised option label was not a non-empty string',
  );
  assert.equal(
    typeof dialog.incarnation,
    'number',
    'pending dialog carried no numeric incarnation',
  );

  const readDialog = await callTool(client, timeouts.requestTimeoutMs, 'gentle_get_dialog', {
    sessionId,
    dialogId: dialog.id,
  });
  assert.equal(
    readDialog.dialog?.incarnation,
    dialog.incarnation,
    'gentle_get_dialog incarnation did not match the pending dialog',
  );
  return { dialog, answerLabel };
}

async function answerAndObserveSettlement(
  client,
  sessionId,
  timeouts,
  dialogEvent,
  dialog,
  answerLabel,
) {
  const answered = await callTool(client, timeouts.requestTimeoutMs, 'gentle_answer_dialog', {
    sessionId,
    dialogId: dialog.id,
    incarnation: dialog.incarnation,
    answer: { kind: 'value', value: answerLabel },
  });
  assert.equal(answered.outcome, 'sent', `dialog answer outcome was ${answered.outcome}`);
  assert.equal(answered.state, 'answered', `dialog state was ${answered.state}`);
  assert.equal(answered.frame?.type, 'extension_ui_response');
  assert.equal(answered.frame?.id, dialog.id);
  assert.equal(answered.frame?.value, answerLabel);

  const answerWait = await waitForSampleEvent(
    client,
    sessionId,
    timeouts,
    ['child_record'],
    dialogEvent.seq,
  );
  const [answerEvent] = answerWait.events;
  assert.equal(answerEvent.kind, 'child_record');
  assert.equal(answerEvent.record?.type, 'dialog_answer');
  assert.equal(answerEvent.record?.answer?.id, dialog.id);
  assert.equal(answerEvent.record?.answer?.value, answerLabel);

  const endWait = await waitForSampleEvent(
    client,
    sessionId,
    timeouts,
    ['child_record'],
    answerEvent.seq,
  );
  const [endEvent] = endWait.events;
  assert.equal(endEvent.kind, 'child_record');
  assert.equal(
    endEvent.record?.type,
    'agent_end',
    `expected agent_end settlement, received ${endEvent.record?.type}`,
  );
}

async function verifyStatusAndClose(client, sessionId, requestTimeoutMs) {
  const status = await callTool(client, requestTimeoutMs, 'gentle_get_status', {
    sessionId,
    sections: ['activity'],
  });
  assert.equal(status.session?.id, sessionId, 'status reported a different session id');
  assert.equal(status.desktop?.state, 'ready', `desktop state was ${status.desktop?.state}`);
  assert.equal(
    status.desktop?.snapshot?.sections?.activity?.status,
    'completed',
    'status did not report the settled activity',
  );
  assert.notEqual(
    status.events?.task?.state,
    'completed',
    'prompt acceptance must not be reported as task completion',
  );

  const closed = await callTool(client, requestTimeoutMs, 'gentle_close_session', { sessionId });
  assert.equal(
    closed.session?.state,
    'stopped',
    `closed session state was ${closed.session?.state}`,
  );
  assert.notEqual(closed.session?.exit, null, 'closed session carried no exit record');
  return closed.session.state;
}

async function verifyDeterministicSession(client, workspace) {
  const timeouts = { requestTimeoutMs: 15_000, waitTimeoutMs: 10_000 };
  await verifyToolSurface(client, timeouts.requestTimeoutMs);
  const sessionId = await createSampleSession(client, timeouts.requestTimeoutMs, workspace);
  const dialogWait = await waitForSampleEvent(client, sessionId, timeouts, ['dialog_requested'], 0);
  const [dialogEvent] = dialogWait.events;
  assert.equal(dialogEvent.kind, 'dialog_requested');
  assert.equal(typeof dialogEvent.dialogId, 'string', 'dialog_requested event carried no dialogId');
  const { dialog, answerLabel } = await inspectPendingDialog(
    client,
    sessionId,
    timeouts,
    dialogEvent,
  );
  await answerAndObserveSettlement(client, sessionId, timeouts, dialogEvent, dialog, answerLabel);
  const finalState = await verifyStatusAndClose(client, sessionId, timeouts.requestTimeoutMs);
  return `sample-client: deterministic ok (${EXPECTED_TOOL_NAMES.length} tools; session ${sessionId}; dialog ${dialog.id} answered "${answerLabel}"; activity completed; session ${finalState})`;
}

async function runDeterministic() {
  const serverEntry = serverEntryPath();
  await assertServerEntry(serverEntry);
  await assertDeterministicFixture();
  return runWithScratchConfig({
    serverEntry,
    prefix: 'gentle-mcp-sample-',
    connectTimeoutMs: 15_000,
    prepare: async (root) => {
      const workspacePath = join(root, 'workspace');
      await mkdir(workspacePath, { recursive: true });
      const workspace = await realpath(workspacePath);
      return {
        config: {
          gentleShellBin: FIXTURE_PATH,
          workspaceRoots: [workspace],
          logLevel: 'error',
        },
        context: workspace,
      };
    },
    body: async (client, workspace) => verifyDeterministicSession(client, workspace),
  });
}

async function readPackageVersion() {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(PACKAGE_PATH, 'utf8'));
  } catch (error) {
    throw new Error(`could not read package version from ${PACKAGE_PATH}: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  if (typeof parsed?.version !== 'string' || parsed.version.length === 0) {
    throw new Error(`package version is missing from ${PACKAGE_PATH}`);
  }
  return parsed.version;
}

async function runLive() {
  const serverEntry = serverEntryPath();
  await assertServerEntry(serverEntry);

  const requestedWorkspace = process.env.GENTLE_MCP_SAMPLE_WORKSPACE?.trim();
  if (requestedWorkspace === undefined || requestedWorkspace === '') {
    throw new Error('--live requires GENTLE_MCP_SAMPLE_WORKSPACE set to an absolute directory');
  }
  if (!isAbsolute(requestedWorkspace)) {
    throw new Error(
      `GENTLE_MCP_SAMPLE_WORKSPACE must be an absolute directory: ${requestedWorkspace}`,
    );
  }
  let workspace;
  try {
    const info = await stat(requestedWorkspace);
    if (!info.isDirectory()) {
      throw new Error('not a directory');
    }
    workspace = await realpath(requestedWorkspace);
  } catch (error) {
    throw new Error(
      `GENTLE_MCP_SAMPLE_WORKSPACE is not an accessible directory: ${requestedWorkspace} (${errorMessage(error)})`,
      { cause: error },
    );
  }

  const gentleShellBin = process.env.GENTLE_SHELL_BIN?.trim() || 'gentle-shell';
  const packageVersion = await readPackageVersion();
  return runWithScratchConfig({
    serverEntry,
    prefix: 'gentle-mcp-sample-live-',
    connectTimeoutMs: 30_000,
    prepare: async () => ({
      config: {
        gentleShellBin,
        workspaceRoots: [workspace],
        logLevel: 'error',
      },
      context: { workspace, packageVersion },
    }),
    body: async (client, context) => {
      const requestTimeoutMs = 60_000;
      const serverVersion = client.getServerVersion();
      assert.equal(
        serverVersion?.name,
        'gentle-mcp',
        `unexpected server name ${serverVersion?.name}`,
      );
      assert.equal(
        serverVersion?.version,
        context.packageVersion,
        `server version ${serverVersion?.version} did not match package version ${context.packageVersion}`,
      );

      const created = await callTool(client, requestTimeoutMs, 'gentle_create_session', {
        workspace: context.workspace,
      });
      const sessionId = created.session?.id;
      assert.ok(
        typeof sessionId === 'string' && sessionId.length > 0,
        'gentle_create_session returned no session id',
      );

      const listed = await callTool(client, requestTimeoutMs, 'gentle_list_sessions', {});
      assert.ok(
        Array.isArray(listed.sessions) && listed.sessions.some((entry) => entry.id === sessionId),
        `gentle_list_sessions did not list session ${sessionId}`,
      );

      const status = await callTool(client, requestTimeoutMs, 'gentle_get_status', { sessionId });
      assert.equal(status.session?.id, sessionId, 'gentle_get_status reported a different session');

      const closed = await callTool(client, requestTimeoutMs, 'gentle_close_session', {
        sessionId,
      });
      assert.equal(
        closed.session?.id,
        sessionId,
        'gentle_close_session reported a different session',
      );
      assert.ok(
        ['stopped', 'failed'].includes(closed.session?.state),
        `expected terminal session state, received ${closed.session?.state}`,
      );
      assert.notEqual(closed.session?.exit, null, 'closed session carried no exit record');

      return `sample-client: live ok (server ${context.packageVersion}; session ${sessionId}; closed ${closed.session.state})`;
    },
  });
}

async function main() {
  const args = process.argv.slice(2);
  let live = false;
  for (const arg of args) {
    if (arg === '--live') {
      if (live) {
        throw new Error('--live may be given only once');
      }
      live = true;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${USAGE}\n`);
      return;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}; ${USAGE.split('\n')[0]}`);
    }
  }
  const summary = live ? await runLive() : await runDeterministic();
  process.stdout.write(`${summary}\n`);
}

await main().catch((error) => {
  process.stderr.write(`sample-client: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});
