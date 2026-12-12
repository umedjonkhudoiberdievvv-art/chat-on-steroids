import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Capabilities } from '../src/shared/types.js';
import {
  activationPostcondition, closePostcondition, postconditionForEffect,
  processGone, stateChanged, stateChangedTo, valueChanged
} from '../src/main/computer/postconditions';

describe('valueChanged (idempotent-safe expected value, PC-2)', () => {
  it('already at the expected value passes (no false failure → no blind re-toggle)', () => {
    expect(valueChanged(50, 50, 50).passed).toBe(true);
  });
  it('unchanged but NOT the expected value fails', () => {
    expect(valueChanged(30, 30, 50).passed).toBe(false);
  });
  it('changed away from the expected value fails', () => {
    expect(valueChanged(50, 60, 50).passed).toBe(false);
  });
  it('without expected, only a real change passes', () => {
    expect(valueChanged(1, 1).passed).toBe(false);
    expect(valueChanged(1, 2).passed).toBe(true);
  });
});

describe('postcondition effect mapping (false-positive audit)', () => {
  it('confirmed -> success; unverifiable -> unknown (never success)', () => {
    expect(postconditionForEffect('confirmed').kind).toBe('success');
    expect(postconditionForEffect('unverifiable').kind).toBe('unknown');
  });
  it('suspected_noop -> unknown, NOT failure (unproven effect must not claim proven failure or invite blind duplicate retry)', () => {
    const r = postconditionForEffect('suspected_noop');
    expect(r.kind).toBe('unknown');
    expect(r.checks[0]!.passed).toBe(false);
    expect(r.summary).not.toContain('failure');
  });
  it('unrecognised effect -> unknown (never success)', () => {
    expect(postconditionForEffect('').kind).toBe('unknown');
    expect(postconditionForEffect('whatever').kind).toBe('unknown');
  });
});

describe('stateChangedTo (idempotent-safe expected state)', () => {
  it('passes when already in the expected state (stateChanged alone false-fails here)', () => {
    expect(stateChanged('foreground', 'foreground').passed).toBe(false);
    expect(stateChangedTo('foreground', 'foreground', 'foreground').passed).toBe(true);
  });
  it('passes on transition to expected, fails on transition elsewhere or no move', () => {
    expect(stateChangedTo('open', 'foreground', 'foreground').passed).toBe(true);
    expect(stateChangedTo('open', 'minimized', 'foreground').passed).toBe(false);
    expect(stateChangedTo('open', 'open', 'foreground').passed).toBe(false);
  });
});

describe('activationPostcondition (activate_window read-back)', () => {
  const label = 'window 71';
  it('open -> foreground: success with a real state_changed transition check', () => {
    const r = activationPostcondition('open', { exists: true, state: 'foreground' }, label);
    expect(r.kind).toBe('success');
    expect(r.checks.map(c => c.name)).toContain('state_changed');
  });
  it('foreground -> foreground: idempotent success, no false failure from unchanged state', () => {
    const r = activationPostcondition('foreground', { exists: true, state: 'foreground' }, label);
    expect(r.kind).toBe('success');
    expect(r.checks.map(c => c.name)).not.toContain('state_changed');
  });
  it('open -> minimized: changed but wrong end state is partial, never success', () => {
    expect(activationPostcondition('open', { exists: true, state: 'minimized' }, label).kind).toBe('partial');
  });
  it('open -> open: failure (accepted focus command provably did not execute)', () => {
    expect(activationPostcondition('open', { exists: true, state: 'open' }, label).kind).toBe('failure');
  });
  it('window gone/unreadable after: unknown, never success', () => {
    const r = activationPostcondition('open', { exists: false }, label);
    expect(r.kind).toBe('unknown');
    expect(r.checks.map(c => c.name)).toEqual(['process_exists']);
  });
  it('pre-read failed (before undefined) + ends foreground: success on end-state check alone', () => {
    expect(activationPostcondition(undefined, { exists: true, state: 'foreground' }, label).kind).toBe('success');
  });
});

describe('closePostcondition (Alt+F4 read-back: accepted vs executed)', () => {
  const label = 'window 71';
  it('observed gone -> success via process_gone check', () => {
    const r = closePostcondition(true, label);
    expect(r.kind).toBe('success');
    expect(r.checks[0]).toMatchObject({ name: 'process_gone', passed: true });
    expect(processGone(true, label).passed).toBe(true);
  });
  it('still present -> unknown (close may be pending a dialog; accepted != executed, but not proven failure)', () => {
    const r = closePostcondition(false, label);
    expect(r.kind).toBe('unknown');
    expect(r.checks[0]).toMatchObject({ name: 'process_gone', passed: false });
  });
  it('read-back failed -> unknown, never success', () => {
    expect(closePostcondition(null, label).kind).toBe('unknown');
  });
});
// Registrar integration: mocked native API + mocked light getWindowState read-backs.
// Mirrors test/tools-desktop-windows.test.ts harness.
const native = vi.hoisted(() => ({
  act: vi.fn(), getWindowState: vi.fn(), call: null as any, apis: [] as any[],
  allowUnattributed: false, correlations: new Map<string, { sessionId: string }>()
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ multiAgent: { allowUnattributedCalls: native.allowUnattributed } }) }));
vi.mock('../src/main/session/correlation.js', () => ({
  requestCorrelation: (requestId: string) => native.correlations.get(requestId) ?? null,
  onRequestCorrelation: () => () => undefined
}));
vi.mock('../src/main/computer/index.js', () => ({
  ComputerError: class extends Error {}, act: native.act, getWindowState: native.getWindowState
}));
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCall: () => native.call, noteCount: vi.fn() }));
const ask = vi.hoisted(() => ({ refusal: null as string | null, asked: [] as unknown[], ended: 0 }));
vi.mock('../src/main/desktop-ask-window.js', () => ({
  askBeforeDesktopStep: async (...step: unknown[]) => { ask.asked.push(step); return ask.refusal; },
  desktopStepEnded: () => { ask.ended++; }
}));
vi.mock('../src/main/computer/windows-api.js', async importOriginal => {
  const original = await importOriginal<typeof import('../src/main/computer/windows-api.js')>();
  return { ...original, createWindowsComputerApi: () => {
    const api = Object.fromEntries(original.WINDOWS_API_METHODS.map(name => [name, vi.fn().mockResolvedValue(undefined)]));
    native.apis.push(api);
    return api;
  } };
});
import { registerWindowsDesktopTools } from '../src/main/mcp/tools-desktop-windows.js';
import { ComputerError } from '../src/main/computer/index.js';

function surface() {
  const caps = { screen: true, control: true, clipboardRead: true, clipboardWrite: true } as Capabilities;
  const tools = new Map<string, { config: any; handler: (input: any) => Promise<any> }>();
  registerWindowsDesktopTools({ caps, exposedCaps: { ...caps },
    register: (name: string, config: any, handler: any) => tools.set(name, { config, handler }),
    guarded: async (cap: keyof Capabilities, _name: string, run: () => Promise<any>) => caps[cap] ? run() : { isError: true, content: [{ type: 'text', text: 'TOOL_DISABLED' }] }
  } as never);
  return { tools, call: (name: string, args: any = {}) => tools.get(name)!.handler(tools.get(name)!.config.inputSchema.parse(args)) };
}
const win = { app: 'fixture.exe', id: 71 };
let seq = 0;
beforeEach(() => {
  vi.clearAllMocks(); native.apis.length = 0; native.correlations.clear(); native.allowUnattributed = false; ask.refusal = null;
  native.call = { caller: { sessionId: `pc-${++seq}` } };
});
const stateRead = (state: string) => ({ window: { id: 71, app: 'fixture.exe', title: 'Fixture', process: 'fixture.exe', state } });
describe('registrar read-back wiring', () => {
  it('activate_window: open -> foreground read-back confirms success, dispatched exactly once', async () => {
    const api = surface();
    native.getWindowState
      .mockResolvedValueOnce(stateRead('open'))
      .mockResolvedValueOnce(stateRead('foreground'));
    const r = await api.call('activate_window', { window: win });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.outcome).toBe('success');
    expect(r.structuredContent.effect).toBe('confirmed');
    expect(r.structuredContent.postcondition).toBe('success: 2/2 checks passed');
    expect(native.apis.at(-1)!.activate_window).toHaveBeenCalledTimes(1);
  });

  it('activate_window already foreground: idempotent success, not a false failure', async () => {
    const api = surface();
    native.getWindowState
      .mockResolvedValueOnce(stateRead('foreground'))
      .mockResolvedValueOnce(stateRead('foreground'));
    const r = await api.call('activate_window', { window: win });
    expect(r.structuredContent.outcome).toBe('success');
    expect(native.apis.at(-1)!.activate_window).toHaveBeenCalledTimes(1);
  });

  it('activate_window still open after: outcome failure, still dispatched only once (no blind retry)', async () => {
    const api = surface();
    native.getWindowState
      .mockResolvedValueOnce(stateRead('open'))
      .mockResolvedValueOnce(stateRead('open'));
    const r = await api.call('activate_window', { window: win });
    expect(r.structuredContent.outcome).toBe('failure');
    expect(r.structuredContent.effect).toBe('unverifiable');
    expect(native.apis.at(-1)!.activate_window).toHaveBeenCalledTimes(1);
  });

  it('activate_window read-back throws: outcome unknown, action result preserved (not an error)', async () => {
    const api = surface();
    native.getWindowState
      .mockResolvedValueOnce(stateRead('open'))
      .mockRejectedValueOnce(new ComputerError('WINDOW_NOT_FOUND: gone'));
    const r = await api.call('activate_window', { window: win });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.outcome).toBe('unknown');
    expect(native.apis.at(-1)!.activate_window).toHaveBeenCalledTimes(1);
  });
});
describe('registrar close read-back (process termination path)', () => {
  it('Alt+F4 + window observed gone afterwards: success via process_gone, key sent exactly once', async () => {
    const api = surface();
    native.getWindowState
      .mockResolvedValueOnce(stateRead('open')) // browser-chord target check (non-browser)
      .mockRejectedValueOnce(new ComputerError('WINDOW_NOT_FOUND: no such window'));
    const r = await api.call('press_key', { window: win, key: 'Alt+F4' });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent.outcome).toBe('success');
    expect(r.structuredContent.effect).toBe('confirmed');
    expect(r.structuredContent.postcondition).toBe('success: 1/1 checks passed');
    expect(native.apis.at(-1)!.press_key).toHaveBeenCalledTimes(1);
  });

  it('Alt+F4 + window still present: unknown (accepted != executed; close may be pending), never success', async () => {
    const api = surface();
    native.getWindowState
      .mockResolvedValueOnce(stateRead('open'))
      .mockResolvedValueOnce(stateRead('open'));
    const r = await api.call('press_key', { window: win, key: 'Alt+F4' });
    expect(r.structuredContent.outcome).toBe('unknown');
    expect(r.structuredContent.effect).toBe('unverifiable');
    expect(native.apis.at(-1)!.press_key).toHaveBeenCalledTimes(1);
  });

  it('Alt+F4 + read-back backend error (not WINDOW_NOT_FOUND): unknown, not a false process_gone', async () => {
    const api = surface();
    native.getWindowState
      .mockResolvedValueOnce(stateRead('open'))
      .mockRejectedValueOnce(new ComputerError('HELPER_DISCONNECTED: backend down'));
    const r = await api.call('press_key', { window: win, key: 'Alt+F4' });
    expect(r.structuredContent.outcome).toBe('unknown');
    expect(native.apis.at(-1)!.press_key).toHaveBeenCalledTimes(1);
  });

  it('non-close chord: no close read-back invented, outcome stays unknown', async () => {
    const api = surface();
    const r = await api.call('press_key', { window: win, key: 'Control_L+s' });
    expect(r.structuredContent.outcome).toBe('unknown');
    expect(native.apis.at(-1)!.press_key).toHaveBeenCalledTimes(1);
  });

  it('type_text/click: no fake verification staged; outcome unknown with zero read-backs', async () => {
    const api = surface();
    const typed = await api.call('type_text', { window: win, text: 'hi' });
    expect(typed.structuredContent.outcome).toBe('unknown');
    expect(typed.structuredContent.effect).toBe('unverifiable');
    expect(native.getWindowState).not.toHaveBeenCalled();
    expect(native.apis.at(-1)!.type_text).toHaveBeenCalledTimes(1);
  });
});
