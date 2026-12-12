import { expect, it, vi } from 'vitest';
import { boot } from './renderer-timeline.harness.js';

// The docks are what is under test; the terminal, pet and editor are not.
vi.mock('../src/renderer/workspace-terminal.js', () => ({ createWorkspaceTerminal: () => ({
  update: vi.fn(), show: vi.fn(), hide: vi.fn(), hasTabs: () => false,
  tabs: () => [], newTab: () => null, selectTab: vi.fn(), closeTab: vi.fn()
}) }));
vi.mock('../src/renderer/pet.js', () => ({ initPet: () => Object.assign(() => {}, { toggle: () => {}, isVisible: () => false }) }));
vi.mock('../src/renderer/file-code-editor.js', () => ({ createProjectDiffViewer: async () => ({ destroy: () => {}, language: 'TypeScript' }) }));

it('keeps the bottom panel height the person set when the window resizes while it is hidden', async () => {
  const { w } = await boot([], true);
  const app = w.document.querySelector<HTMLElement>('.app')!;
  const bottom = w.document.getElementById('workDockBottom') as HTMLElement;
  const handle = w.document.querySelector<HTMLElement>('.terminal-resize')!;
  const toggle = w.document.getElementById('terminalToggle') as HTMLButtonElement;
  // jsdom lays nothing out: model the dock as the CSS variable says, as the real box would be.
  Object.defineProperty(bottom, 'offsetHeight', {
    configurable: true,
    get: () => bottom.hidden ? 0 : Math.round(Number.parseFloat(app.style.getPropertyValue('--terminal-height')) || 0)
  });
  Object.assign(handle, { setPointerCapture: () => {}, releasePointerCapture: () => {}, hasPointerCapture: () => true });
  const pointer = (type: string, y: number) => {
    const event = new w.Event(type, { bubbles: true });
    Object.assign(event, { pointerId: 7, button: 0, clientY: y });
    handle.dispatchEvent(event);
  };
  const height = () => app.style.getPropertyValue('--terminal-height');

  toggle.click(); // open the bottom dock
  expect(height()).toBe('250px');
  // Drag the divider up 150px.
  pointer('pointerdown', 600);
  pointer('pointermove', 450);
  pointer('pointerup', 450);
  expect(height()).toBe('400px');

  // Hide it, then resize the window: the height just chosen must survive.
  toggle.click();
  expect(bottom.hidden).toBe(true);
  w.dispatchEvent(new w.Event('resize'));
  expect(height()).toBe('400px');
});
