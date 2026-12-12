import { describe, it, expect } from 'vitest';
import { createMemoryStore, addEntry, removeEntry, isStale, pruneStale, search, dedup, compressContext, type MemoryEntry } from '../src/main/memory';

const entry = (over: Partial<MemoryEntry> = {}): MemoryEntry => ({
  id: '1', text: 'apple', tags: [], createdAt: 0, ttlMs: 0, importance: 0.5, ...over,
});

describe('memory', () => {
  it('add + dedup by text (higher importance wins)', () => {
    let s = createMemoryStore();
    s = addEntry(s, { id: '1', text: 'hello', tags: [], createdAt: 0, ttlMs: 0, importance: 0.5 });
    s = addEntry(s, { id: '2', text: 'hello', tags: [], createdAt: 0, ttlMs: 0, importance: 0.9 });
    expect(s.entries.length).toBe(1);
    expect(s.entries[0]!.importance).toBe(0.9);
  });
  it('removeEntry', () => {
    let s = createMemoryStore();
    s = addEntry(s, { id: '1', text: 'hello', tags: [], createdAt: 0, ttlMs: 0, importance: 0.5 });
    s = removeEntry(s, '1');
    expect(s.entries.length).toBe(0);
  });
  it('isStale / pruneStale', () => {
    const e = { id: '1', text: 'x', tags: [], createdAt: 0, ttlMs: 100, importance: 0.5 };
    expect(isStale(e, 200)).toBe(true);
    expect(isStale(e, 50)).toBe(false);
    let s = createMemoryStore();
    s = addEntry(s, e);
    s = pruneStale(s, 200);
    expect(s.entries.length).toBe(0);
  });
  it('search relevance', () => {
    let s = createMemoryStore();
    s = addEntry(s, { id: '1', text: 'apple banana', tags: [], createdAt: 0, ttlMs: 0, importance: 0.5 });
    s = addEntry(s, { id: '2', text: 'cherry', tags: [], createdAt: 0, ttlMs: 0, importance: 0.5 });
    const r = search(s, 'apple');
    expect(r.length).toBe(1);
    expect(r[0]!.id).toBe('1');
  });
  it('dedup', () => {
    let s = createMemoryStore();
    s = { entries: [
      { id: '1', text: 'Hello', tags: [], createdAt: 0, ttlMs: 0, importance: 0.5 },
      { id: '2', text: 'hello', tags: [], createdAt: 0, ttlMs: 0, importance: 0.5 },
    ] };
    s = dedup(s);
    expect(s.entries.length).toBe(1);
  });
  it('compressContext within budget', () => {
    const items = [
      { id: 'a', text: 'a', importance: 0.9, tokens: 10 },
      { id: 'b', text: 'b', importance: 0.1, tokens: 10 },
      { id: 'c', text: 'c', importance: 0.5, tokens: 10 },
    ];
    const kept = compressContext(items, 20);
    expect(kept.length).toBe(2);
    expect(kept.map(k => k.id)).toContain('a');
  });

  describe('regressions (QA hunt M-1..M-4)', () => {
    it('search never returns a non-matching entry, however important it is', () => {
      const s = { entries: [entry({ text: 'apple', importance: 1 })] };
      expect(search(s, 'zebra')).toHaveLength(0);
      expect(search(s, '')).toHaveLength(0);
      expect(search(s, '   ')).toHaveLength(0);
    });

    it('search still ranks matching entries by importance', () => {
      let s = createMemoryStore();
      s = addEntry(s, entry({ id: 'low', text: 'apple pie', importance: 0.1 }));
      s = addEntry(s, entry({ id: 'high', text: 'apple tart', importance: 0.9 }));
      expect(search(s, 'apple').map(e => e.id)).toEqual(['high', 'low']);
    });

    it('search with a negative or zero limit returns nothing (no slice(0,-1))', () => {
      let s = createMemoryStore();
      s = addEntry(s, entry({ id: '1', text: 'apple one' }));
      s = addEntry(s, entry({ id: '2', text: 'apple two' }));
      expect(search(s, 'apple', -1)).toHaveLength(0);
      expect(search(s, 'apple', 0)).toHaveLength(0);
      expect(search(s, 'apple', 1)).toHaveLength(1);
    });

    it('dedup keeps the highest-importance copy for case/whitespace variants', () => {
      let s = { entries: [entry({ id: '1', text: 'Hello', importance: 0.1 })] };
      s = addEntry(s, entry({ id: '2', text: '  HELLO  ', importance: 0.9 }));
      s = dedup(s);
      expect(s.entries).toHaveLength(1);
      expect(s.entries[0]!.importance).toBe(0.9);
    });

    it('addEntry merges case variants instead of storing both', () => {
      let s = createMemoryStore();
      s = addEntry(s, entry({ id: '1', text: 'Hello', importance: 0.2 }));
      s = addEntry(s, entry({ id: '2', text: 'hello', importance: 0.8 }));
      expect(s.entries).toHaveLength(1);
      expect(s.entries[0]!.importance).toBe(0.8);
    });

    it('compressContext counts a duplicate id once and emits it once', () => {
      const kept = compressContext([
        { id: 'a', text: 'a', importance: 1, tokens: 10 },
        { id: 'a', text: 'a-dup', importance: 0, tokens: 10 },
        { id: 'b', text: 'b', importance: 0.5, tokens: 5 },
      ], 15);
      expect(kept.reduce((n, i) => n + i.tokens, 0)).toBeLessThanOrEqual(15);
      expect(kept.filter(i => i.id === 'a')).toHaveLength(1);
      expect(kept.map(i => i.id)).toEqual(['a', 'b']); // original order preserved
    });

    it('compressContext treats a non-finite budget as zero instead of stalling on NaN', () => {
      const items = [
        { id: 'a', text: 'a', importance: 1, tokens: 5 },
        { id: 'z', text: 'z', importance: 0, tokens: 0 },
      ];
      // Math.max(0, NaN) is NaN and `used + tokens <= NaN` is always false, so a
      // NaN budget silently kept only the zero-token items.
      expect(compressContext(items, Number.NaN).map(i => i.id)).toEqual(['z']);
      expect(compressContext(items, Number.POSITIVE_INFINITY).map(i => i.id)).toEqual(['a', 'z']);
    });

    it('compressContext never exceeds the budget for adversarial token counts', () => {
      const items = [
        { id: 'a', text: 'a', importance: 0.9, tokens: 7 },
        { id: 'b', text: 'b', importance: 0.8, tokens: Number.NaN },
        { id: 'c', text: 'c', importance: 0.7, tokens: -5 },
        { id: 'd', text: 'd', importance: 0.6, tokens: 100 },
        { id: 'e', text: 'e', importance: 0.5, tokens: 3 },
      ];
      for (const budget of [0, 3, 10, 50]) {
        const kept = compressContext(items, budget);
        expect(kept.reduce((n, i) => n + Math.max(0, i.tokens), 0)).toBeLessThanOrEqual(budget);
        expect(new Set(kept.map(i => i.id)).size).toBe(kept.length);
      }
    });

    it('addEntry never downgrades importance when the same id is re-saved', () => {
      let s = createMemoryStore();
      s = addEntry(s, entry({ id: '1', text: 'user prefers Russian', importance: 0.9 }));
      s = addEntry(s, entry({ id: '1', text: 'user prefers Russian language', importance: 0.2 }));
      expect(s.entries).toHaveLength(1);
      expect(s.entries[0]!.text).toBe('user prefers Russian language'); // text updates
      expect(s.entries[0]!.importance).toBe(0.9); // confidence does not
    });

    it('addEntry collapses duplicate id slots already present in a store', () => {
      const s = { entries: [
        entry({ id: 'dup', text: 'fact a', importance: 0.2 }),
        entry({ id: 'dup', text: 'fact b', importance: 0.8 }),
      ] };
      const out = addEntry(s, entry({ id: 'dup', text: 'fact c', importance: 0.1 }));
      expect(out.entries).toHaveLength(1);
      expect(out.entries[0]!.id).toBe('dup');
      expect(out.entries[0]!.importance).toBe(0.8);
    });

    it('dedup collapses entries sharing an id but not text, keeping the best copy', () => {
      const s = dedup({ entries: [
        entry({ id: 'dup', text: 'fact a', importance: 0.3 }),
        entry({ id: 'dup', text: 'fact b', importance: 0.7 }),
        entry({ id: 'other', text: 'fact c', importance: 0.5 }),
      ] });
      expect(s.entries.map(e => [e.id, e.text])).toEqual([['dup', 'fact b'], ['other', 'fact c']]);
    });
  });
});
