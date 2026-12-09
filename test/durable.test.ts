import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  durableRevision,
  flushDurable,
  initDurableStore,
  readDurable,
  recoverDurable,
  resetDurableForTests,
  writeDurableNow,
  writeDurableSoon,
  writeDurableSnapshotSoon
} from '../src/main/durable.js';
import { getLog, resetLoggerForTests } from '../src/main/logger.js';

const cleanup: string[] = [];

it('invalidates only the recovered ledger projection after a successful atomic recovery', async () => {
  const dir = await tempStore();
  await writeDurableNow('probe', []);
  const before = durableRevision('probe'), other = durableRevision('other');
  const file = path.join(dir, 'state', 'probe.json');
  await fs.writeFile(file, '{broken');
  const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('injected recovery failure'));
  await expect(recoverDurable('probe', [])).rejects.toThrow('injected recovery failure');
  expect(durableRevision('probe')).toBe(before);
  rename.mockRestore();
  await recoverDurable('probe', []);
  expect(durableRevision('probe')).toBeGreaterThan(before);
  expect(durableRevision('other')).toBe(other);
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetDurableForTests();
  resetLoggerForTests();
  for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

it.runIf(process.platform !== 'win32')('writes state files and directory owner-only on POSIX', async () => {
  const dir = await tempStore();
  await writeDurableNow('probe', { secret: true });
  expect((await fs.stat(path.join(dir, 'state', 'probe.json'))).mode & 0o777).toBe(0o600);
  expect((await fs.stat(path.join(dir, 'state'))).mode & 0o777).toBe(0o700);
});

async function tempStore(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clf-durable-'));
  cleanup.push(dir);
  initDurableStore(dir);
  return dir;
}

describe('durable state commit boundary', () => {
  it.each(['immediate write', 'recovery'])('%s syncs the temporary file before rename and the containing directory afterward', async operation => {
    const dir = await tempStore();
    if (operation === 'recovery') await writeDurableNow('probe', { generation: 0 });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    try {
      const events: string[] = [];
      const realOpen = fs.open.bind(fs);
      vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
        if (String(file) === path.join(dir, 'state')) {
          events.push('open directory');
          return {
            sync: async () => { events.push('sync directory'); },
            close: async () => { events.push('close directory'); }
          } as unknown as Awaited<ReturnType<typeof realOpen>>;
        }
        events.push('open temporary');
        const handle = await realOpen(file, flags, mode);
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          events.push('sync temporary');
          await sync();
        });
        const close = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          events.push('close temporary');
          await close();
        });
        return handle;
      });
      const realRename = fs.rename.bind(fs);
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        events.push('rename');
        await realRename(from, to);
      });

      if (operation === 'recovery') await recoverDurable('probe', { generation: 1 });
      else await writeDurableNow('probe', { generation: 1 });

      expect(events).toEqual([
        'open temporary', 'sync temporary', 'close temporary',
        'rename', 'open directory', 'sync directory', 'close directory'
      ]);
      await expect(readDurable('probe')).resolves.toEqual({ generation: 1 });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it.each(['EBADF', 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP'])('accepts an unsupported directory sync (%s) after publication', async code => {
    const dir = await tempStore();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    try {
      const realOpen = fs.open.bind(fs);
      vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
        if (String(file) !== path.join(dir, 'state')) return realOpen(file, flags, mode);
        return {
          sync: async () => { throw Object.assign(new Error('directory sync unsupported'), { code }); },
          close: async () => undefined
        } as unknown as Awaited<ReturnType<typeof realOpen>>;
      });

      await expect(writeDurableNow('probe', { generation: 1 })).resolves.toBeUndefined();
      await expect(readDurable('probe')).resolves.toEqual({ generation: 1 });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('rejects a genuine directory sync failure without acknowledging persistence', async () => {
    const dir = await tempStore();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
    try {
      const realOpen = fs.open.bind(fs);
      vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
        if (String(file) !== path.join(dir, 'state')) return realOpen(file, flags, mode);
        return {
          sync: async () => { throw Object.assign(new Error('injected directory sync failure'), { code: 'EIO' }); },
          close: async () => undefined
        } as unknown as Awaited<ReturnType<typeof realOpen>>;
      });
      const onPersisted = vi.fn();

      await expect(writeDurableNow('probe', { generation: 1 }, { onPersisted })).rejects.toMatchObject({ code: 'EIO' });
      expect(onPersisted).not.toHaveBeenCalled();
      await expect(readDurable('probe')).resolves.toEqual({ generation: 1 });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('allows a missing strict ledger and reads a committed one', async () => {
    await tempStore();
    await expect(readDurable('probe', { strict: true })).resolves.toBeNull();
    await writeDurableNow('probe', { generation: 1 });
    await expect(readDurable('probe', { strict: true })).resolves.toEqual({ generation: 1 });
  });

  it.each(['malformed JSON', 'JSON null'])('rejects %s without exposing its contents, preserving tolerant reads', async kind => {
    const dir = await tempStore();
    await writeDurableNow('probe', {});
    const file = path.join(dir, 'state', 'probe.json');
    const broken = kind === 'JSON null' ? 'null' : '{"private-diagnostic":"fixture-only"';
    await fs.writeFile(file, broken);
    await expect(readDurable('probe', { strict: true })).rejects.toThrow(/^Could not read probe state$/);
    await expect(readDurable('probe')).resolves.toBeNull();
    expect(await fs.readFile(file, 'utf8')).toBe(broken);
  });

  it('rejects a strict I/O failure instead of treating it as a missing ledger', async () => {
    await tempStore();
    vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error('fixture-only diagnostic'), { code: 'EACCES' }));
    await expect(readDurable('probe', { strict: true })).rejects.toThrow(/^Could not read probe state$/);
    await expect(readDurable('probe')).resolves.toBeNull();
  });

  it('logs once why a strict read failed, naming only the safe cause, and again when the cause changes (#2308)', async () => {
    const dir = await tempStore();
    await writeDurableNow('probe', {});
    const file = path.join(dir, 'state', 'probe.json');
    await fs.writeFile(file, '{"private-diagnostic":"fixture-only"');
    for (let i = 0; i < 3; i++) await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    const read = vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error(`read '${file}' fixture-only`), { code: 'EBUSY' }));
    for (let i = 0; i < 3; i++) await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    read.mockRestore();
    const lines = getLog().map(entry => entry.message).filter(line => line.includes('probe state'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('damaged');
    expect(lines[1]).toContain('EBUSY');
    expect(lines.join('\n')).not.toMatch(/fixture-only|private-diagnostic/);
    // A read that works again clears the memory, so a later failure is reported again.
    await writeDurableNow('probe', {});
    await readDurable('probe', { strict: true });
    await fs.writeFile(file, 'null');
    await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    expect(getLog().map(entry => entry.message).filter(line => line.includes('probe state'))).toHaveLength(3);
  });

  it('keeps the strict failure memory across a tolerant read of a file that still fails strictly (#2308)', async () => {
    const dir = await tempStore();
    await writeDurableNow('probe', {});
    await fs.writeFile(path.join(dir, 'state', 'probe.json'), 'null');
    await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    await expect(readDurable('probe')).resolves.toBeNull();
    await expect(readDurable('probe', { strict: true })).rejects.toThrow();
    expect(getLog().map(entry => entry.message).filter(line => line.includes('probe state'))).toHaveLength(1);
  });

  it('starts independent pending files during flush without duplicating an active immediate write', async () => {
    await tempStore();
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const realRename = fs.rename.bind(fs);
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return realRename(...args);
    });
    const first = writeDurableNow('first', { version: 1 });
    await blocked;
    writeDurableSoon('independent', { ready: true });
    const flushing = flushDurable();
    try {
      await vi.waitFor(async () => expect(await readDurable('independent')).toEqual({ ready: true }));
    } finally { release(); }
    await Promise.all([first, flushing]);
    expect(rename).toHaveBeenCalledTimes(2);
  });

  it('lets an independent file commit while preserving the blocked file FIFO', async () => {
    await tempStore();
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return realRename(...args);
    });
    const first = writeDurableNow('first', { version: 1 });
    await blocked;
    const second = writeDurableNow('first', { version: 2 });
    try {
      await writeDurableNow('independent', { ready: true });
      await expect(readDurable('independent')).resolves.toEqual({ ready: true });
      await expect(readDurable('first')).resolves.toBeNull();
    } finally { release(); }
    await Promise.all([first, second]);
    await expect(readDurable('first')).resolves.toEqual({ version: 2 });
  });

  it('coalesces lazy allocations and retains a captured snapshot after a failed write', async () => {
    await tempStore();
    let version = 1;
    const snapshot = vi.fn(() => ({ version }));
    for (let i = 0; i < 50; i++) writeDurableSnapshotSoon('projection', snapshot);
    expect(snapshot).not.toHaveBeenCalled();
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('busy'));
    await expect(flushDurable()).rejects.toThrow('busy');
    expect(snapshot).toHaveBeenCalledTimes(1);
    version = 2;
    rename.mockRestore();
    await flushDurable();
    expect(snapshot).toHaveBeenCalledTimes(1);
    await expect(readDurable('projection')).resolves.toEqual({ version: 1 });
  });

  it('never substitutes a later lazy projection for an immediate commit generation', async () => {
    await tempStore();
    const writes: unknown[] = [];
    const realWrite = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      writes.push(JSON.parse(String(args[1])));
      return realWrite(...args);
    });
    const immediate = writeDurableNow('projection', { version: 1 });
    writeDurableSnapshotSoon('projection', () => ({ version: 2 }));
    await immediate;
    await flushDurable();
    expect(writes).toEqual([{ version: 1 }, { version: 2 }]);
  });

  it('rejects a failed immediate atomic rename and preserves the snapshot for retry', async () => {
    await tempStore();
    const busy = Object.assign(new Error('injected rename contention'), { code: 'EBUSY' });
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(busy);
    const onPersisted = vi.fn();

    await expect(writeDurableNow('probe', { generation: 1 }, { onPersisted })).rejects.toMatchObject({ code: 'EBUSY' });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(onPersisted).not.toHaveBeenCalled();

    rename.mockRestore();
    await flushDurable();
    await expect(readDurable('probe')).resolves.toEqual({ generation: 1 });
    expect(onPersisted).toHaveBeenCalledOnce();
  });

  it('logs only a safe error code when a durable write fails, never the local state path', async () => {
    const dir = await tempStore();
    const privatePath = path.join(dir, 'state', 'probe.json');
    const failure = Object.assign(new Error(`rename '${privatePath}.tmp' -> '${privatePath}'`), { code: 'EIO' });
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(failure);

    await expect(writeDurableNow('probe', { generation: 1 })).rejects.toMatchObject({ code: 'EIO' });
    const log = getLog().map(entry => entry.message).join('\n');
    expect(log).toContain('could not save probe state: EIO');
    expect(log).not.toContain(dir);

    rename.mockRestore();
    await flushDurable();
  });

  it.each(['PRIVATE_CHAT_ID', 'ENOTRECOVERABLE'])('does not trust unlisted durable error code %s', async code => {
    const dir = await tempStore();
    const privatePath = path.join(dir, 'state', 'probe.json');
    const failure = Object.assign(new Error(`rename '${privatePath}.tmp' -> '${privatePath}'`), { code });
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(failure);

    await expect(writeDurableNow('probe', { generation: 1 })).rejects.toMatchObject({ code });
    const log = getLog().map(entry => entry.message).join('\n');
    expect(log).toContain('could not save probe state: write failed');
    expect(log).not.toContain(code);
    expect(log).not.toContain(dir);

    rename.mockRestore();
    await flushDurable();
  });

  it('never lets an older in-flight generation erase a newer pending value', async () => {
    await tempStore();
    const onPersisted = vi.fn();
    let releaseRename!: () => void;
    const renameEntered = new Promise<void>((resolve) => {
      vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
        resolve();
        await new Promise<void>((release) => {
          releaseRename = release;
        });
        return vi.importActual<typeof import('node:fs/promises')>('node:fs/promises').then((real) =>
          real.rename(args[0] as string, args[1] as string)
        );
      });
    });

    const first = writeDurableNow('probe', { generation: 1 }, { onPersisted });
    await renameEntered;
    writeDurableSoon('probe', { generation: 2 });
    releaseRename();
    await first;
    expect(onPersisted).toHaveBeenCalledOnce();
    await flushDurable();

    await expect(readDurable('probe')).resolves.toEqual({ generation: 2 });
    expect(onPersisted).toHaveBeenCalledOnce();
  });

  it('flushes pending state even when its debounce timer is no longer the authority', async () => {
    await tempStore();
    writeDurableSoon('probe', { generation: 3 });
    await flushDurable();
    await expect(readDurable('probe')).resolves.toEqual({ generation: 3 });
  });

  it('attempts every pending state file even when one shutdown flush fails', async () => {
    await tempStore();
    const failed = Object.assign(new Error('injected swarm rename failure'), { code: 'EBUSY' });
    const realRename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(`${path.sep}swarm.json`)) throw failed;
      return realRename(from, to);
    });

    // Keep the failing entry first: the regression is that flushDurable used to throw here
    // and never even try the unrelated continuation snapshot queued behind it.
    writeDurableSoon('swarm', { run: 1 });
    writeDurableSoon('continuations', { token: 'safe' });

    await expect(flushDurable()).rejects.toMatchObject({ code: 'EBUSY' });
    await expect(readDurable('continuations')).resolves.toEqual({ token: 'safe' });
  });
});
