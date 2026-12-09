import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UnifiedExecProcessManager } from '../src/main/codex/unified-exec.js';

// The OS owns repaint bytes. Control that external boundary, while exercising the real
// manager, unread buffer, collection loop and completion behavior without a native console.
const pty = vi.hoisted(() => ({
  data: null as ((data: string) => void) | null,
  exit: null as ((event: { exitCode: number }) => void) | null,
  deferKillExit: false,
  pid: 0
}));
vi.mock('node-pty', () => ({
  default: { spawn: () => ({
    get pid() { return pty.pid; },
    onData: (listener: (data: string) => void) => { pty.data = listener; },
    onExit: (listener: (event: { exitCode: number }) => void) => { pty.exit = listener; },
    write: () => {},
    resize: () => {},
    // A ConPTY handle that is not ready yet queues kill() instead of firing it now.
    kill: () => { if (!pty.deferKillExit) pty.exit?.({ exitCode: 0 }); }
  }) }
}));

let manager: UnifiedExecProcessManager;
const truncationPolicy = { kind: 'tokens' as const, tokens: 10_000 };
beforeEach(() => { pty.data = null; pty.exit = null; pty.deferKillExit = false; pty.pid = 0; manager = new UnifiedExecProcessManager(1_000); });
afterEach(async () => { pty.deferKillExit = false; await manager.terminateAllProcesses(); });

it('drains each PTY chunk once without suppressing a newly emitted screen repaint', async () => {
  const processId = manager.allocateProcessId();
  const started = await manager.execCommand({
    command: ['fixture-pty'], shellType: 'bash', hookCommand: 'controlled terminal stream',
    processId, yieldTimeMs: 1, maxOutputTokens: undefined, truncationPolicy,
    cwd: process.cwd(), displayCwd: '/fixture', env: {}, tty: true
  });
  expect(started.processId).toBe(processId);
  expect(started.rawOutput.toString()).toBe('');
  const poll = () => manager.writeStdin({ processId, input: '', yieldTimeMs: 1,
    maxOutputTokens: undefined, truncationPolicy });

  pty.data!('first=received\r\n');
  expect((await poll()).rawOutput.toString()).toBe('first=received\r\n');
  expect((await poll()).rawOutput.toString()).toBe('');

  const repaint = '\u001b[Hfirst=received\r\nsecond=done\r\n';
  pty.data!(repaint);
  pty.exit!({ exitCode: 0 });
  const finished = await poll();
  expect(finished.rawOutput.toString()).toBe(repaint);
  expect(finished.exitCode).toBe(0);
  expect(finished.replayed).not.toBe(true);
  // Historical rereads remain possible, but are explicitly labelled rather than presented
  // as newly produced output. The live unread cursor above must never read this history.
  const retained = await poll();
  expect(retained.replayed).toBe(true);
  expect(retained.rawOutput.toString()).toBe('first=received\r\n' + repaint);
});

it('lets the person watch a running command without taking anything from the agent\'s own reads (#1920)', async () => {
  const processId = manager.allocateProcessId();
  const started = await manager.execCommand({
    command: ['fixture-pty'], shellType: 'bash', hookCommand: 'watched stream',
    processId, yieldTimeMs: 1, maxOutputTokens: undefined, truncationPolicy,
    cwd: process.cwd(), displayCwd: '/fixture', env: {}, tty: true
  });
  const incarnation = manager.listProcesses().find(row => row.processId === processId)!.incarnation;
  pty.data!('before watching\r\n');
  const seen: string[] = [];
  let ended: number | null | undefined;
  expect(manager.watchOutput(processId, incarnation + 1, () => undefined, () => undefined)).toBeNull();
  const watch = manager.watchOutput(processId, incarnation, chunk => seen.push(chunk.toString()), done => { ended = done.exitCode; })!;
  expect(watch.history.toString()).toBe('before watching\r\n');
  pty.data!('while watching\r\n');
  expect(seen).toEqual(['while watching\r\n']);
  // The agent's poll reads both, exactly as without a viewer.
  const poll = () => manager.writeStdin({ processId, input: '', yieldTimeMs: 1, maxOutputTokens: undefined, truncationPolicy });
  expect((await poll()).rawOutput.toString()).toBe('before watching\r\nwhile watching\r\n');
  pty.exit!({ exitCode: 3 });
  await poll();
  // The exit line follows once the output went quiet (a PTY's last data can trail its exit).
  await vi.waitFor(() => expect(ended).toBe(3), { timeout: 3_000 });
  // A closed view hears nothing more.
  const second = manager.allocateProcessId();
  await manager.execCommand({ command: ['fixture-pty'], shellType: 'bash', hookCommand: 'closed view', processId: second, yieldTimeMs: 1,
    maxOutputTokens: undefined, truncationPolicy, cwd: process.cwd(), displayCwd: '/fixture', env: {}, tty: true });
  const secondIncarnation = manager.listProcesses().find(row => row.processId === second)!.incarnation;
  const late: string[] = [];
  manager.watchOutput(second, secondIncarnation, chunk => late.push(chunk.toString()), () => undefined)!.unsubscribe();
  pty.data!('after closing\r\n');
  expect(late).toEqual([]);
  expect(started.processId).toBe(processId);
});

// CodeRabbit on #2052: a PTY can deliver its last output just after it reports its exit.
it('shows output that arrives just after a PTY exits before the exit line', async () => {
  const processId = manager.allocateProcessId();
  await manager.execCommand({ command: ['fixture-pty'], shellType: 'bash', hookCommand: 'late tail', processId, yieldTimeMs: 1,
    maxOutputTokens: undefined, truncationPolicy, cwd: process.cwd(), displayCwd: '/fixture', env: {}, tty: true });
  const incarnation = manager.listProcesses().find(row => row.processId === processId)!.incarnation;
  const events: string[] = [];
  manager.watchOutput(processId, incarnation, chunk => events.push(`data ${chunk.toString().trim()}`), done => events.push(`exit ${done.exitCode}`));
  pty.exit!({ exitCode: 0 });
  await new Promise(resolve => setTimeout(resolve, 20));
  pty.data!('last line\r\n');
  await vi.waitFor(() => expect(events).toContain('exit 0'), { timeout: 3_000 });
  expect(events).toEqual(['data last line', 'exit 0']);
});

it('waits for the real PTY exit on terminate instead of inventing one while ConPTY is not ready', async () => {
  // pid stays 0 and kill() is only queued: the handle reports no process yet, so there
  // is nothing terminateProcessTree could act on and no exit to synthesize from.
  pty.deferKillExit = true;
  const processId = manager.allocateProcessId();
  await manager.execCommand({
    command: ['fixture-pty'], shellType: 'bash', hookCommand: 'not-ready terminate',
    processId, yieldTimeMs: 1, maxOutputTokens: undefined, truncationPolicy,
    cwd: process.cwd(), displayCwd: '/fixture', env: {}, tty: true
  });
  let settled = false;
  const terminating = manager.terminateProcess(processId).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(settled).toBe(false);
  expect(manager.listProcesses().map(row => row.processId)).toContain(processId);
  pty.exit!({ exitCode: 0 });
  await expect(terminating).resolves.toBe(true);
  expect(settled).toBe(true);
  expect(manager.listProcesses().map(row => row.processId)).not.toContain(processId);
});
