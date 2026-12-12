import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initMemoryStore, remember, forget, currentMemory, memoryPrompt,
  MAX_MEMORY_ENTRIES, MAX_MEMORY_PROMPT_CHARS, type MemoryEntry,
} from '../src/main/memory';

// Persistence/concurrency regressions for the durable memory store: these run
// against the real file path (no fs mock), because the bugs are in the ordering
// and the on-disk format, not in the pure helpers.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'cos-mem-race-'));
  initMemoryStore(dir);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const entry = (over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: '1', text: 'fact', tags: [], createdAt: 1, ttlMs: 0, importance: 0.5, ...over,
});
const storeFile = () => path.join(dir, 'memory.json');

describe('memory race / persistence', () => {
  it('concurrent remember() calls all land on disk', async () => {
    const facts = Array.from({ length: 25 }, (_, i) => entry({ id: `c${i}`, text: `concurrent fact ${i}`, createdAt: i + 1 }));
    await Promise.all(facts.map(f => remember(f)));
    initMemoryStore(dir);
    const ids = currentMemory().entries.map(e => e.id).sort();
    expect(ids).toEqual(facts.map(f => f.id).sort());
  });

  it('a forget that follows a pending remember wins, and remember still reports its own snapshot', async () => {
    const saved = remember(entry({ id: 'A', text: 'alpha fact' }));
    const deleted = forget('A');
    const [r1, r2] = await Promise.all([saved, deleted]);
    expect(r1.entries.map(e => e.id)).toEqual(['A']);
    expect(r2.entries).toEqual([]);
    initMemoryStore(dir);
    expect(currentMemory().entries).toEqual([]);
  });

  it('a remember that follows a forget re-adds the id', async () => {
    await remember(entry({ id: 'A', text: 'alpha fact' }));
    const [, restored] = await Promise.all([
      forget('A'),
      remember(entry({ id: 'A', text: 'alpha fact v2', importance: 0.8 })),
    ]);
    expect(restored.entries.map(e => e.text)).toEqual(['alpha fact v2']);
    initMemoryStore(dir);
    expect(currentMemory().entries.map(e => e.text)).toEqual(['alpha fact v2']);
  });

  it('re-saving the same id with a lower importance never downgrades the stored fact', async () => {
    await remember(entry({ id: 'pref', text: 'user prefers Russian', importance: 0.9 }));
    await remember(entry({ id: 'pref', text: 'user prefers Russian language', importance: 0.2 }));
    initMemoryStore(dir);
    const [stored] = currentMemory().entries;
    expect(stored!.text).toBe('user prefers Russian language');
    expect(stored!.importance).toBe(0.9);
  });

  it('concurrent re-saves of one id keep the highest importance', async () => {
    await Promise.all([
      remember(entry({ id: 'k', text: 'first', importance: 0.9 })),
      remember(entry({ id: 'k', text: 'second', importance: 0.1 })),
    ]);
    initMemoryStore(dir);
    expect(currentMemory().entries).toHaveLength(1);
    expect(currentMemory().entries[0]!.importance).toBe(0.9);
  });

  it('duplicate ids on disk are collapsed on load and cannot resurrect after forget', async () => {
    writeFileSync(storeFile(), JSON.stringify({ entries: [
      entry({ id: 'dup', text: 'fact a', importance: 0.2 }),
      entry({ id: 'dup', text: 'fact b', importance: 0.8 }),
    ] }));
    initMemoryStore(dir);
    expect(currentMemory().entries).toHaveLength(1);
    expect(currentMemory().entries[0]!.text).toBe('fact b'); // best copy kept
    await forget('dup');
    initMemoryStore(dir);
    expect(currentMemory().entries).toEqual([]);
  });

  it('recovers the last complete batch from memory.json.tmp after a crash before rename', () => {
    writeFileSync(storeFile(), '{"entries":[{"id":"1","text":"torn');
    writeFileSync(`${storeFile()}.tmp`, JSON.stringify({ entries: [entry({ id: '2', text: 'newer fact' })] }));
    initMemoryStore(dir);
    expect(currentMemory().entries.map(e => e.text)).toEqual(['newer fact']);
  });

  it('recovers from memory.json.tmp when the main file is missing', () => {
    writeFileSync(`${storeFile()}.tmp`, JSON.stringify({ entries: [entry({ id: '2', text: 'only copy' })] }));
    initMemoryStore(dir);
    expect(currentMemory().entries.map(e => e.text)).toEqual(['only copy']);
  });

  it('a store larger than the cap is bounded on load, keeping the most important', () => {
    const entries = Array.from({ length: MAX_MEMORY_ENTRIES + 50 }, (_, i) =>
      entry({ id: `e${i}`, text: `fact ${i}`, importance: i === MAX_MEMORY_ENTRIES + 10 ? 1 : 0.5 }));
    writeFileSync(storeFile(), JSON.stringify({ entries }));
    initMemoryStore(dir);
    expect(currentMemory().entries).toHaveLength(MAX_MEMORY_ENTRIES);
    expect(currentMemory().entries.some(e => e.importance === 1)).toBe(true);
  });

  it('memoryPrompt stays bounded for one huge memory entry', async () => {
    await remember(entry({ id: 'big', text: 'A'.repeat(200_000), importance: 1 }));
    const prompt = memoryPrompt();
    expect(prompt.length).toBeLessThanOrEqual(MAX_MEMORY_PROMPT_CHARS);
    expect(prompt.split('\n')).toHaveLength(2);
  });
});
