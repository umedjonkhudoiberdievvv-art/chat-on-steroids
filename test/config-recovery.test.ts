import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, loadConfig, saveConfig } from '../src/main/config.js';

let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-config-'));
  initConfigPath(dir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

it('restores the last saved settings when the file is emptied by a torn write', async () => {
  const first = { ...defaultConfig(), multiAgent: { ...defaultConfig().multiAgent, globalMaxWorkers: 5 }, roots: [{ name: 'work', path: dir }] };
  await saveConfig(first);
  const second = { ...first, multiAgent: { ...first.multiAgent, globalMaxWorkers: 3 } };
  await saveConfig(second);
  // The rename landed but the bytes did not: an empty primary, a readable copy beside it.
  await fs.writeFile(path.join(dir, 'config.json'), '', 'utf8');
  const loaded = await loadConfig();
  expect(loaded.roots).toEqual(first.roots);
  expect(loaded.multiAgent.globalMaxWorkers).toBe(5);
});

it('keeps the safe read-only defaults when an emptied file has no saved copy', async () => {
  await fs.writeFile(path.join(dir, 'config.json'), '', 'utf8');
  const loaded = await loadConfig();
  expect(loaded.readOnly).toBe(true);
  expect(loaded.roots).toEqual([]);
});

it('does not adopt the saved copy over a file that still has hand-edited content', async () => {
  await saveConfig(defaultConfig());
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'work', path: dir }] });
  await fs.writeFile(path.join(dir, 'config.json'), '{ "roots": [', 'utf8');
  const loaded = await loadConfig();
  // Corruption must never widen permissions: a non-empty unreadable file still recovers
  // to the conservative read-only defaults rather than to whatever was saved before.
  expect(loaded.readOnly).toBe(true);
  expect(loaded.roots).toEqual([]);
});

it('publishes the settings durably and keeps the previous ones as valid JSON', async () => {
  await saveConfig(defaultConfig());
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'work', path: dir }] });
  const backup = JSON.parse(await fs.readFile(path.join(dir, 'config.json.bak'), 'utf8'));
  expect(Array.isArray(backup.roots)).toBe(true);
  const leftovers = (await fs.readdir(dir)).filter(name => name.startsWith('config.json.tmp'));
  expect(leftovers).toEqual([]);
});
