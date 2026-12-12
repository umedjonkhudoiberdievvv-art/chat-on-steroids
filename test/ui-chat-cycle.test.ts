import { expect, it, vi } from 'vitest';
import { T0, boot, settle, summary, type SessionSummary } from './renderer-timeline.harness.js';

vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), hasTabs: () => false,
  tabs: () => [], newTab: () => null, selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));
vi.mock('../src/renderer/file-code-editor.js', () => ({ createProjectDiffViewer: async () => ({ destroy: () => {}, language: 'TypeScript' }) }));

const row = (id: string, updatedAt: number): SessionSummary => ({ ...summary([]), id, title: id, conversationId: `chat-${id}`, chatIds: [`chat-${id}`], updatedAt });

it('Ctrl+Tab walks the sidebar order and wraps, and leaves an open dialog its keys', async () => {
  const a = row('cycle-a', T0 + 300), b = row('cycle-b', T0 + 200), c = row('cycle-c', T0 + 100);
  const { w } = await boot([], true, [], [], { sessions: [a, b, c] });
  const selected = () => w.document.querySelector<HTMLElement>('.sess.is-sel')?.dataset.id;
  expect(selected()).toBe('cycle-a'); // newest first, as the sidebar draws them
  const press = async (shiftKey = false) => {
    const event = new w.KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, shiftKey, bubbles: true, cancelable: true });
    w.document.dispatchEvent(event);
    await settle();
    return event;
  };

  expect((await press()).defaultPrevented).toBe(true);
  expect(selected()).toBe('cycle-b');
  await press();
  expect(selected()).toBe('cycle-c');
  await press();
  expect(selected()).toBe('cycle-a'); // wraps
  await press(true);
  expect(selected()).toBe('cycle-c'); // back, wrapping the other way

  // Inside a modal dialog the tab cycle is not the chat list's.
  const dialog = w.document.createElement('dialog');
  dialog.setAttribute('open', '');
  w.document.body.append(dialog);
  const inside = new w.KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true });
  dialog.dispatchEvent(inside);
  await settle();
  expect(inside.defaultPrevented).toBe(false);
  expect(selected()).toBe('cycle-c');
});
