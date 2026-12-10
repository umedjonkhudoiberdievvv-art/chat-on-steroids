import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  createSession,
  flushSessions,
  initSessionStore,
  readAsset,
  resetSessionStoreForTests,
  saveHandoff,
  sessionsRoot,
  unsetSessionRootForTests,
  upsertMessageEvent,
  writeAsset
} from '../src/main/session/store.js';

let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-integrity-'));
  initConfigPath(dir); initSessionStore(dir); initDurableStore(dir);
  await saveConfig(defaultConfig());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await flushSessions(); await flushDurable();
  resetSessionStoreForTests(); unsetSessionRootForTests(); resetDurableForTests();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/**
 * Records fsync and rename calls, so a test can prove a write was flushed before its temporary
 * name was published. Without this the difference between "renamed" and "durable" is invisible.
 */
function trackPublication(): { order: string[]; restore: () => void } {
  const order: string[] = [];
  const realOpen = fs.open.bind(fs);
  const open = vi.spyOn(fs, 'open').mockImplementation(((file: any, flags: any, mode?: any) =>
    realOpen(file, flags, mode).then((handle: any) => {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { order.push(`sync:${path.basename(String(file))}`); await sync(); };
      return handle;
    })) as any);
  const realRename = fs.rename.bind(fs);
  const rename = vi.spyOn(fs, 'rename').mockImplementation((async (from: any, to: any) => {
    order.push(`rename:${path.basename(String(from))}`);
    return realRename(from, to);
  }) as any);
  return { order, restore: () => { open.mockRestore(); rename.mockRestore(); } };
}

it('replaces a truncated asset instead of accepting it as complete', async () => {
  const session = await createSession({ conversationId: 'asset-truncated' });
  const data = Buffer.alloc(4096, 7);
  const id = `${createHash('sha256').update(data).digest('hex').slice(0, 32)}.png`;
  const assets = path.join(sessionsRoot(), session.id, 'assets');
  await fs.mkdir(assets, { recursive: true });
  // The shape a crash or a full disk leaves behind: the canonical name exists, the bytes are short.
  await fs.writeFile(path.join(assets, id), data.subarray(0, 512));

  const reference = await writeAsset(session.id, data, 'image/png');

  expect(reference?.id).toBe(id);
  expect(reference?.bytes).toBe(data.length);
  expect((await fs.stat(path.join(assets, id))).size).toBe(data.length);
  expect((await readAsset(session.id, id))?.length).toBe(data.length);
  expect((await fs.readdir(assets)).filter(name => name.endsWith('.tmp'))).toEqual([]);
});

it('refuses to read a non-file at an asset name and replaces it on the next write', async () => {
  const session = await createSession({ conversationId: 'asset-directory' });
  const data = Buffer.from('overflow text that lives in the asset store');
  const id = `${createHash('sha256').update(data).digest('hex').slice(0, 32)}.txt`;
  const assets = path.join(sessionsRoot(), session.id, 'assets');
  await fs.mkdir(path.join(assets, id), { recursive: true });

  expect(await readAsset(session.id, id)).toBeNull();

  const reference = await writeAsset(session.id, data, 'text/plain');
  expect(reference?.id).toBe(id);
  expect((await fs.stat(path.join(assets, id))).isFile()).toBe(true);
  expect(await readAsset(session.id, id)).toEqual(data);
});

it('flushes a canonical message shard before publishing it', async () => {
  const session = await createSession({ conversationId: 'shard-fsync' });
  const message = { time: 1, source: 'extension' as const, kind: 'user_message' as const, messageId: 'shard-1', message: { text: 'hello', chars: 5, truncated: false } };
  const tracking = trackPublication();
  try {
    await upsertMessageEvent(session.id, message);
  } finally {
    tracking.restore();
  }
  const shard = (await fs.readdir(path.join(sessionsRoot(), session.id, 'messages'))).find(name => name.endsWith('.json'));
  expect(shard).toBeDefined();
  const syncAt = tracking.order.findIndex(entry => entry.startsWith(`sync:${shard}.`));
  const renameAt = tracking.order.findIndex(entry => entry.startsWith(`rename:${shard}.`));
  expect(syncAt).toBeGreaterThanOrEqual(0);
  expect(renameAt).toBeGreaterThan(syncAt);
});

it('flushes a handoff before publishing it', async () => {
  const session = await createSession({ conversationId: 'handoff-fsync' });
  const tracking = trackPublication();
  try {
    await saveHandoff({ version: 1, id: 'handoff-1', sessionId: session.id, createdAt: 1, text: 'brief', sourceEvents: 0, sourceTokens: 0, notes: [] });
  } finally {
    tracking.restore();
  }
  const target = path.join(sessionsRoot(), session.id, 'handoffs', 'handoff-1.json');
  expect(JSON.parse(await fs.readFile(target, 'utf8')).text).toBe('brief');
  const syncAt = tracking.order.findIndex(entry => entry.startsWith('sync:handoff-1.json.'));
  const renameAt = tracking.order.findIndex(entry => entry.startsWith('rename:handoff-1.json.'));
  expect(syncAt).toBeGreaterThanOrEqual(0);
  expect(renameAt).toBeGreaterThan(syncAt);
});
