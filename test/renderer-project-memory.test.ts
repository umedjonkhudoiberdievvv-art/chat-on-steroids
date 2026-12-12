import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dom: JSDOM;
beforeEach(() => {
  dom = new JSDOM('<body></body>', { url: 'https://local.test/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Event: dom.window.Event });
});
afterEach(() => dom.window.close());

it('uses only explicit project-local actions and renders recalled text literally', async () => {
  const { openProjectMemory } = await import('../src/renderer/project-memory-dialog.js');
  const project = { id: 'project-a', name: 'Alpha', path: '/alpha', createdAt: 1 };
  const fact = { id: 'fact-1', text: '<img src=x onerror=alert(1)>', createdAt: 1 };
  const projectMemory = vi.fn(async (request: { action: string }) => ({
    ok: true as const, data: request.action === 'remember' ? [fact] : []
  }));
  const writeClipboard = vi.fn(async () => ({ ok: true as const, data: true }));
  const error = vi.fn();
  await openProjectMemory({ projectMemory, writeClipboard }, project, error);
  const press = (name: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === name)!.click();
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
  expect(projectMemory.mock.calls).toEqual([[{ action: 'recall', projectId: project.id, query: '' }]]);
  const draft = document.querySelector('textarea')!;
  draft.value = fact.text;
  draft.dispatchEvent(new dom.window.Event('input'));
  expect(projectMemory).toHaveBeenCalledTimes(1);
  press('Remember');
  await settle();
  expect(projectMemory).toHaveBeenLastCalledWith({ action: 'remember', projectId: project.id, text: fact.text });
  expect(document.querySelector('li')!.textContent).toContain(fact.text);
  expect(document.querySelector('img')).toBeNull();
  expect(writeClipboard).not.toHaveBeenCalled();
  press('Copy');
  await settle();
  expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(fact.text);
  const share = document.querySelector<HTMLInputElement>('li input[type=checkbox]')!;
  expect(share.checked).toBe(false);
  press('Edit');
  const edit = document.querySelector<HTMLTextAreaElement>('li textarea')!;
  expect(edit.value).toBe(fact.text);
  press('Cancel');
  press('Forget');
  await settle();
  expect(projectMemory).toHaveBeenLastCalledWith({ action: 'forget', projectId: project.id, id: fact.id });
  press('Done');
  expect(document.querySelector('dialog')).toBeNull();
  expect(error).not.toHaveBeenCalled();
});

it('requires a separate opt-in per fact, with the exact text shown, and turns sharing off after an edit', async () => {
  const { openProjectMemory } = await import('../src/renderer/project-memory-dialog.js');
  const project = { id: 'project-a', name: 'Alpha', path: '/alpha', createdAt: 1 };
  const fact = { id: 'fact-2', text: 'Electron runtime', createdAt: 1 };
  const projectMemory = vi.fn(async (request: { action: string }) => ({
    ok: true as const, data: [{ ...fact, ...(request.action === 'share' ? { shared: true as const } : {}) }]
  }));
  await openProjectMemory({ projectMemory, writeClipboard: vi.fn() }, project, vi.fn());
  const shared = () => document.querySelector<HTMLInputElement>('li input[type=checkbox]')!;
  const press = (name: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent === name)!.click();
  expect(shared().checked).toBe(false);
  shared().click();
  await Promise.resolve();
  expect(projectMemory).toHaveBeenLastCalledWith({ action: 'share', enabled: true, id: fact.id, previous: fact.text, projectId: project.id });
  expect(shared().checked).toBe(true);
  press('Edit');
  document.querySelector<HTMLTextAreaElement>('li textarea')!.value = 'Electron stable';
  press('Save');
  await Promise.resolve();
  expect(projectMemory).toHaveBeenLastCalledWith({ action: 'edit', text: 'Electron stable', id: fact.id, previous: fact.text, projectId: project.id });
  expect(shared().checked).toBe(false);
});
