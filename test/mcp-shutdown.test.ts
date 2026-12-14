/**
 * Shutdown controller tests (issue #8, S10).
 *
 * Three callers can ask the process to stop — two signals plus a vanished client —
 * and two of them usually arrive together. What matters is that the release runs
 * once, that a second request joins the first instead of cutting it short, and that
 * an incomplete release exits non-zero.
 */
import { describe, expect, it, vi } from 'vitest';

import { createShutdownController, hookProtocolClose } from '../src/mcp/shutdown.js';

/** A controller over a release that resolves, plus its recorded outcomes. */
function build(release: () => Promise<void>): {
  readonly exit: ReturnType<typeof vi.fn>;
  readonly logs: string[];
  readonly controller: ReturnType<typeof createShutdownController>;
} {
  const exit = vi.fn<(code: number) => void>();
  const logs: string[] = [];
  const controller = createShutdownController({
    log: (level, message) => {
      logs.push(`${level}: ${message}`);
    },
    release,
    exit,
  });
  return { exit, logs, controller };
}

describe('createShutdownController', () => {
  it('releases once and exits 0 when cleanup completed', async () => {
    const release = vi.fn(async () => {});
    const { exit, controller } = build(release);

    controller.trigger('SIGTERM');
    await controller.shutdown('SIGINT');

    expect(release).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(controller.failed).toBe(false);
  });

  it('joins a repeated request instead of starting a second cleanup', async () => {
    const gate: { finish?: () => void } = {};
    const release = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          gate.finish = resolve;
        }),
    );
    const { exit, controller } = build(release);

    const first = controller.shutdown('SIGTERM');
    const second = controller.shutdown('stdin closed');
    controller.trigger('SIGINT');

    expect(release).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();

    gate.finish?.();
    await first;
    await second;
    await Promise.resolve();

    // A second signal did not cut the in-flight cleanup short: one release, and the
    // exit happened only after it settled.
    expect(release).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('exits 1 when the release failed, and says so on stderr', async () => {
    const { exit, logs, controller } = build(async () => {
      throw new Error('a child refused to stop');
    });

    await controller.shutdown('SIGTERM');
    controller.trigger('SIGTERM');
    await Promise.resolve();

    expect(controller.failed).toBe(true);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs.join('\n')).toContain('shutdown incomplete: a child refused to stop');
  });

  it('logs the reason once, however many callers ask', async () => {
    const { logs, controller } = build(async () => {});

    controller.trigger('SIGTERM');
    controller.trigger('stdin closed');
    await controller.shutdown('SIGINT');

    const starts = logs.filter((line) => line.includes('shutting down:'));
    expect(starts).toHaveLength(1);
  });
});

describe('hookProtocolClose', () => {
  it('installs the hook on the protocol and triggers the release when it closes', async () => {
    const release = vi.fn(async () => {});
    const { exit, controller } = build(release);
    const protocol: { onclose?: (() => void) | undefined } = {};

    hookProtocolClose(protocol, controller);
    expect(typeof protocol.onclose).toBe('function');

    protocol.onclose?.();
    await controller.shutdown('joined');
    await Promise.resolve();

    expect(release).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
