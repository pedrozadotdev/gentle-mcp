import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { describe, expect, it } from 'vitest';

const configuredTarball = process.env.GENTLE_MCP_RELEASE_TARBALL?.trim();
const enabled =
  configuredTarball !== undefined && configuredTarball !== '' && process.platform !== 'win32';
const itIfEnabled = enabled ? it : it.skip;

function resultPayload(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as Record<string, unknown>;
}

describe('release tarball installation (opt-in)', () => {
  itIfEnabled(
    'installs globally outside the checkout and verifies CLI, config, MCP stdio, stderr, and package docs',
    async () => {
      const tarball = resolve(configuredTarball ?? '');
      const manifest = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
        version: string;
      };
      const root = mkdtempSync(join(tmpdir(), 'gentle-mcp-install-'));
      try {
        const home = join(root, 'home');
        const prefix = join(root, 'prefix');
        const cache = join(root, 'npm-cache');
        mkdirSync(home, { recursive: true });
        mkdirSync(cache, { recursive: true });
        mkdirSync(prefix, { recursive: true });

        const install = spawnSync(
          'npm',
          [
            'install',
            '--global',
            '--prefix',
            prefix,
            '--cache',
            cache,
            '--no-audit',
            '--no-fund',
            tarball,
          ],
          {
            cwd: root,
            env: { ...process.env, HOME: home, npm_config_cache: cache },
            encoding: 'utf8',
            timeout: 120_000,
          },
        );
        expect(install.status, `npm install failed: ${install.stderr}`).toBe(0);

        const rootResult = spawnSync('npm', ['root', '--global', '--prefix', prefix], {
          encoding: 'utf8',
          env: { ...process.env, HOME: home },
        });
        expect(rootResult.status).toBe(0);
        const globalModules = rootResult.stdout.trim();
        expect(globalModules).toContain(prefix);
        const packageRoot = join(globalModules, 'gentle-mcp');

        const binPath = join(prefix, 'bin', 'gentle-mcp');
        expect(existsSync(binPath)).toBe(true);
        chmodSync(binPath, 0o755);

        const nodeBinDir = dirname(process.execPath);
        const cleanPath = [
          join(prefix, 'bin'),
          nodeBinDir,
          '/usr/local/bin',
          '/usr/bin',
          '/bin',
          process.env.PATH ?? '',
        ].join(':');
        const cleanEnv: NodeJS.ProcessEnv = {
          PATH: cleanPath,
          HOME: home,
          TMPDIR: root,
          GENTLE_SHELL_BIN: process.env.GENTLE_SHELL_BIN?.trim() || 'gentle-shell',
        };

        const version = spawnSync(binPath, ['--version'], {
          cwd: root,
          env: cleanEnv,
          encoding: 'utf8',
        });
        expect(version.status).toBe(0);
        expect(version.stdout).toBe(`${manifest.version}\n`);

        const help = spawnSync(binPath, ['--help'], {
          cwd: root,
          env: cleanEnv,
          encoding: 'utf8',
        });
        expect(help.status).toBe(0);
        expect(help.stdout).toContain('--config <path>');
        expect(help.stdout).toContain('GENTLE_MCP_CONFIG');
        expect(help.stdout).toContain('gentle_create_session');

        for (const relativePath of [
          'package.json',
          'dist/index.js',
          'README.md',
          'CHANGELOG.md',
          'docs/operations.md',
          'docs/controller-guide.md',
          'docs/mcp-tools.md',
          'docs/testing.md',
          'docs/architecture.md',
          'docs/protocols.md',
          'docs/security.md',
          'docs/autonomous-dialog-contract.md',
          'examples/gentle-mcp.config.json',
          'examples/sample-client.mjs',
        ]) {
          expect(existsSync(join(packageRoot, relativePath)), relativePath).toBe(true);
        }

        const rootWorkspace = join(root, 'workspace');
        mkdirSync(rootWorkspace, { recursive: true });
        const configPath = join(root, 'gentle-mcp.config.json');
        writeFileSync(
          configPath,
          `${JSON.stringify(
            {
              gentleShellBin: cleanEnv.GENTLE_SHELL_BIN,
              workspaceRoots: [rootWorkspace],
              logLevel: 'info',
            },
            null,
            2,
          )}\n`,
          'utf8',
        );

        const invalidConfigPath = join(root, 'bad.config.json');
        writeFileSync(invalidConfigPath, '{"unknownField":true}\n', 'utf8');
        const invalid = spawnSync(binPath, ['--config', invalidConfigPath], {
          cwd: root,
          env: cleanEnv,
          encoding: 'utf8',
        });
        expect(invalid.status).toBe(1);
        expect(invalid.stdout).toBe('');
        expect(invalid.stderr).toContain('configuration error:');
        expect(invalid.stderr).toContain('unknown configuration field');
        expect(() => JSON.parse(invalid.stderr.trim())).not.toThrow();

        let stderrText = '';
        const transport = new StdioClientTransport({
          command: binPath,
          args: ['--config', configPath],
          cwd: root,
          env: cleanEnv as Record<string, string>,
          stderr: 'pipe',
        });
        transport.stderr?.on('data', (chunk: Buffer | string) => {
          stderrText += String(chunk);
        });
        const client = new Client({ name: 'gentle-mcp-release-install-test', version: '1.0.0' });
        try {
          await client.connect(transport, { timeout: 30_000 });
          const serverVersion = client.getServerVersion();
          expect(serverVersion?.name).toBe('gentle-mcp');
          expect(serverVersion?.version).toBe(manifest.version);

          const tools = await client.listTools(undefined, { timeout: 15_000 });
          expect(tools.tools).toHaveLength(30);

          const created = resultPayload(
            await client.callTool(
              { name: 'gentle_create_session', arguments: { workspace: rootWorkspace } },
              undefined,
              { timeout: 30_000 },
            ),
          );
          const session = created.session as Record<string, unknown>;
          expect(typeof session.id).toBe('string');
          const sessionId = session.id as string;

          const listed = resultPayload(
            await client.callTool({ name: 'gentle_list_sessions', arguments: {} }, undefined, {
              timeout: 15_000,
            }),
          );
          const sessions = listed.sessions as Array<Record<string, unknown>>;
          expect(sessions.some((entry) => entry.id === sessionId)).toBe(true);

          const status = resultPayload(
            await client.callTool(
              { name: 'gentle_get_status', arguments: { sessionId } },
              undefined,
              { timeout: 15_000 },
            ),
          );
          expect((status.session as Record<string, unknown>).id).toBe(sessionId);

          const closed = resultPayload(
            await client.callTool(
              { name: 'gentle_close_session', arguments: { sessionId } },
              undefined,
              { timeout: 30_000 },
            ),
          );
          const closedSession = closed.session as Record<string, unknown>;
          expect(closedSession.id).toBe(sessionId);
          expect(['stopped', 'failed']).toContain(closedSession.state);
          expect(closedSession.exit).not.toBeNull();
        } finally {
          await client.close();
        }

        await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
        expect(stderrText).toContain('connected over stdio');
        const stderrLines = stderrText
          .trim()
          .split('\n')
          .filter((line) => line.trim() !== '');
        expect(stderrLines.length).toBeGreaterThan(0);
        for (const line of stderrLines) {
          expect(() => JSON.parse(line)).not.toThrow();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
