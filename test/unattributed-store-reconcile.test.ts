import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initConfigPath } from '../src/main/config.js';
import { appendEvent, completeProcessCall, createSession, flushSessions, getSession, initSessionStore,
  readEvents, recordProcessCall, resetSessionStoreForTests, rewriteUnattributedToolCalls, setSessionOrigin,
  unsetSessionRootForTests } from '../src/main/session/store.js';
import type { SessionEvent } from '../src/shared/session.js';

type Tool = Extract<SessionEvent, { kind: 'tool_call' }>;
const row = (id: string) => ({
  kind: 'tool_call' as const, source: 'mcp' as const, time: Date.now(),
  call: { callId: id, requestId: 'request-' + id, attribution: 'unattributed' as const, conversationId: null,
    attributionMethod: 'unattributed' as const, tool: 'read',
    args: { text: '{}', chars: 2, truncated: false }, result: { text: 'ok', chars: 2, truncated: false },
    durationMs: 1, outcome: 'ok' as const, summary: { title: id, tone: 'neutral' as const, kind: 'read' as const } },
});
const processRow = (id: string) => {
  const e = row(id);
  return { ...e, call: { ...e.call, tool: 'exec_command', process: { sessionId: 'process-' + id } } };
};
let dir: string, bucket: string;
const calls = async () => (await readEvents(bucket, { kinds: ['tool_call'] })) as Tool[];
const ids = async () => (await calls()).map(event => event.call.callId);
const restart = async () => {
  await flushSessions();
  resetSessionStoreForTests();
  initSessionStore(dir);
};
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-holding-store-'));
  initConfigPath(dir);
  initSessionStore(dir);
  const summary = await createSession({ title: 'Unattributed activity' });
  bucket = summary.id;
  await appendEvent(bucket, { kind: 'session_start', source: 'app', time: Date.now(), conversationId: null, title: summary.title });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await flushSessions();
  resetSessionStoreForTests();
  unsetSessionRootForTests();
  await fs.rm(dir, { recursive: true, force: true });
});

it('keeps a canonical process arriving after the scan even when all scanned calls were moved', async () => {
  const moved = await appendEvent(bucket, row('moved'));
  await recordProcessCall(bucket, processRow('new'));
  expect(await rewriteUnattributedToolCalls(bucket, [], moved.seq, true)).toEqual({ retained: 1, deleted: false });
  await completeProcessCall(bucket, 'new', { completedAt: Date.now(), durationMs: 50, exitCode: 0 });
  await restart();
  expect(await ids()).toEqual(['new']);
  expect((await calls())[0]?.call.process?.exitCode).toBe(0);
  expect((await getSession(bucket))?.toolCalls).toBe(1);
});

it('does not resurrect a moved canonical UUID or duplicate a retained one through the incremental feed', async () => {
  await recordProcessCall(bucket, processRow('moved'));
  await recordProcessCall(bucket, processRow('stays'));
  const snapshot = await calls();
  const kept = snapshot.filter(e => e.call.callId === 'stays');
  await rewriteUnattributedToolCalls(bucket, kept, snapshot.at(-1)!.seq);
  expect.soft(await ids()).toEqual(['stays']);
  expect.soft((await readEvents(bucket, { kinds: ['tool_call'], from: 1 }))).toHaveLength(1);
  await restart();
  const next = await appendEvent(bucket, row('later'));
  expect(await ids()).toEqual(['stays', 'later']);
  expect(next.seq).toBeGreaterThan(kept[0]!.seq);
  expect((await getSession(bucket))?.toolCalls).toBe(2);
});

it('does not remove a session that acquired an exact origin after the repair scan', async () => {
  const moved = await appendEvent(bucket, row('claimed'));
  await setSessionOrigin(bucket, { kind: 'desktop', agentId: null, fromSessionId: null, task: '' }, 'Unattributed activity');
  await expect(rewriteUnattributedToolCalls(bucket, [], moved.seq, true)).rejects.toThrow();
  await restart();
  expect((await getSession(bucket))?.origin?.kind).toBe('desktop');
  expect(await ids()).toEqual(['claimed']);
});

it('preserves non-tool work added after the scan', async () => {
  const moved = await appendEvent(bucket, row('claimed'));
  await appendEvent(bucket, { kind: 'note', source: 'app', time: Date.now(), message: { text: 'fixture', chars: 7, truncated: false } });
  await expect(rewriteUnattributedToolCalls(bucket, [], moved.seq, true)).rejects.toThrow();
  await restart();
  expect((await readEvents(bucket, { kinds: ['note'] }))).toHaveLength(1);
});

it('maintains current source projection when metadata fails after publishing a replacement journal', async () => {
  await appendEvent(bucket, row('moved'));
  const keeper = await appendEvent(bucket, row('kept')) as Tool;
  await flushSessions();
  const real = fs.rename.bind(fs);
  let changed = false;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (changed && path.basename(String(to)) === 'meta.json') throw new Error('synthetic metadata interruption');
    await real(from, to);
    if (path.basename(String(to)) === 'events.jsonl') changed = true;
  });
  try { await expect(rewriteUnattributedToolCalls(bucket, [keeper], keeper.seq)).rejects.toThrow(); }
  finally { spy.mockRestore(); }
  expect(changed).toBe(true);
  expect.soft((await getSession(bucket))?.toolCalls).toBe(1);
  await appendEvent(bucket, row('next'));
  await restart();
  expect(await ids()).toEqual(['kept', 'next']);
  expect((await getSession(bucket))?.toolCalls).toBe(2);
});

it('never drops an undecodable source row while removing the last scanned call', async () => {
  const moved = await appendEvent(bucket, row('moved'));
  const file = path.join(dir, 'sessions', bucket, 'events.jsonl');
  await fs.appendFile(file, Buffer.from([0xff, 0x0a]));
  const before = await fs.readFile(file);
  await expect(rewriteUnattributedToolCalls(bucket, [], moved.seq, true)).rejects.toThrow();
  expect((await fs.readFile(file)).equals(before)).toBe(true);
});

it('rejects an ambiguous repeated call UUID rather than deleting a second request under its name', async () => {
  await appendEvent(bucket, row('duplicate'));
  const other = row('duplicate');
  other.call.requestId = 'different-request';
  const moved = await appendEvent(bucket, other);
  const file = path.join(dir, 'sessions', bucket, 'events.jsonl');
  const before = await fs.readFile(file);
  await expect(rewriteUnattributedToolCalls(bucket, [], moved.seq, true)).rejects.toThrow();
  expect((await fs.readFile(file)).equals(before)).toBe(true);
});
