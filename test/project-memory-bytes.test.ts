import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  changeProjectMemory, initMemoryStore, projectMemoryContext, recallProjectMemory, rememberProjectMemory,
} from '../src/main/memory';

const alpha = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const beta = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const query = 'Orbit palette';
const fact = 'Orbit palette violet café \uFFFD';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'cos-project-bytes-'));
  initMemoryStore(dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function approve() {
  const [entry] = await rememberProjectMemory(alpha, fact);
  await changeProjectMemory(alpha, entry!.id, fact, { action: 'share', enabled: true }, 'one');
}

it('rejects an invalid UTF-8 snapshot on reload instead of projecting or overwriting a changed fact', async () => {
  await approve();
  const file = path.join(dir, 'project-memory.json');
  const original = await readFile(file);
  const damaged = Buffer.from(original);
  const offset = damaged.indexOf('violet');
  expect(offset).toBeGreaterThan(0);
  damaged[offset] = 0xff;
  await writeFile(file, damaged);
  initMemoryStore(dir);

  const attempts = await Promise.allSettled([
    projectMemoryContext(alpha, query, 'one'),
    recallProjectMemory(alpha, '', 'one'),
    rememberProjectMemory(beta, 'unrelated edit'),
  ]);
  expect.soft(attempts.map(item => item.status)).toEqual(['rejected', 'rejected', 'rejected']);
  expect.soft((await readFile(file)).equals(damaged)).toBe(true);
  expect(await readdir(dir)).toEqual(['project-memory.json']);

  // A valid, literally encoded replacement character is data, not corruption.
  await writeFile(file, original);
  initMemoryStore(dir);
  expect(await projectMemoryContext(alpha, query, 'one')).toContain(fact);
  expect(await recallProjectMemory(beta)).toEqual([]);
});

it('keeps approval scoped through reload and ends it at the exact 30-day boundary without rewriting the ledger', async () => {
  const start = 1_800_000_000_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  await approve();
  const file = path.join(dir, 'project-memory.json');
  const before = await readFile(file);
  clock.mockReturnValue(start + 30 * 86_400_000 - 1);
  initMemoryStore(dir);
  expect(await projectMemoryContext(alpha, query, 'one')).toContain(fact);
  expect(await projectMemoryContext(alpha, query, 'two')).toBe('');
  expect(await projectMemoryContext(beta, query, 'one')).toBe('');
  clock.mockReturnValue(start + 30 * 86_400_000);
  initMemoryStore(dir);
  expect(await projectMemoryContext(alpha, query, 'one')).toBe('');
  expect((await recallProjectMemory(alpha, '', 'one'))[0]).toMatchObject({ text: fact });
  expect((await recallProjectMemory(alpha, '', 'one'))[0]?.shared).toBeUndefined();
  expect((await readFile(file)).equals(before)).toBe(true);
});
