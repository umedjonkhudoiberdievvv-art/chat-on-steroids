import { afterEach, expect, it, vi } from 'vitest';
import { correlationBelongsToSession, requestCorrelationKey, observeRequestCorrelation, requestCorrelation } from '../src/main/session/correlation.js';
import { recordToolCall, REQUEST_ID_GRACE_MS, resetRecorderForTests } from '../src/main/session/recorder.js';

// The storage boundary and all side-effecting services are inert. Never run a
// repair or touch a profile: prove the wake is queued *after* the stalled append.
const fake = vi.hoisted(() => ({ append: vi.fn(), scan: vi.fn(), durable: vi.fn() }));
vi.mock('sharp', () => ({ default: vi.fn() }));
vi.mock('../src/main/session/store.js', () => ({
  MAX_TOOL_ARGS_CHARS: 4096, MAX_TOOL_RESULT_CHARS: 4096,
  indexedSessions: fake.scan, appendEvent: fake.append,
  createSession: async () => ({ id: 'bucket-test', title: 'Unattributed activity' }),
  getSession: async () => ({ id: 'bucket-test', chatIds: [] })
}));
vi.mock('../src/main/durable.js', () => ({ writeDurableSnapshotSoon: fake.durable }));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ sessions: { record: true } }) }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));
vi.mock('../src/main/agents.js', () => ({ reconcileAgentRequestOwners: async () => {} }));
vi.mock('../src/main/session/request-plans.js', () => ({ attachRequestPlan: async () => {} }));
vi.mock('../src/main/session/request-trace.js', () => ({ requestTraceNote: () => '' }));
vi.mock('../src/main/session/summarize.js', () => ({ summarizeToolCall: () => ({ title: 'fake' }) }));
vi.mock('../src/main/redaction.js', () => ({ redactCredentialText: (s: string) => s }));
vi.mock('../src/main/mcp/call-context.js', () => ({
  currentCall: () => null, emptyEvidence: () => ({ assets: [], changes: [], reviews: [] })
}));
vi.mock('../src/shared/session.js', () => ({ CHAT_ACTIVE_MS: 120_000, UNATTRIBUTED_SESSION_TITLE: 'Unattributed activity' }));
vi.mock('../src/shared/chat-models.js', () => ({}));
vi.mock('../src/shared/chat-error.js', () => ({}));
vi.mock('../src/shared/chronology.js', () => ({}));
vi.mock('../src/main/session/title.js', () => ({}));
vi.mock('../src/main/session/resume-gate.js', () => ({}));
vi.mock('../src/main/session/edits.js', () => ({}));
vi.mock('../src/main/session/automatic-replies.js', () => ({}));
vi.mock('../src/main/tunnel/route-settle.js', () => ({}));
vi.mock('../src/main/session/blocked-chats.js', () => ({}));

const ingress = '00000000-1111-9222-8333-444444444444';
const page = '00000000-1111-4222-8333-444444444444';
afterEach(() => {
  resetRecorderForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([true, false])('wakes after append only for the exact late proof: %s', async exact => {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  fake.append.mockImplementation(async (_id: string, event: {kind: string}) => {
    if (event.kind === 'tool_call') await gate;
  });
  const filed = recordToolCall({ requestId: ingress, tool: 'read', args: {}, content: [],
    startedAt: 4, durationMs: 1, outcome: 'ok', endsActivity: true });
  await vi.advanceTimersByTimeAsync(REQUEST_ID_GRACE_MS);
  expect(fake.append).toHaveBeenCalledTimes(2);
  const owner = { requestId: exact ? page : page.slice(0, -1) + '5', sessionId: 'durable-first',
    conversationId: 'original', observedAt: 9, tool: 'read', messageId: 'first' };
  expect(observeRequestCorrelation(owner)).toBe('stored');
  expect(observeRequestCorrelation({ ...owner, sessionId: 'durable-later', observedAt: 10 })).toBe('same');
  expect(observeRequestCorrelation({ ...owner, conversationId: 'other' })).toBe('refused');
  expect(requestCorrelation(ingress)?.sessionId).toBe(exact ? 'durable-first' : undefined);
  const scheduled = vi.spyOn(globalThis, 'setTimeout');
  release();
  expect(await filed).toMatchObject({ requestId: ingress, attribution: 'unattributed', conversationId: null });
  expect(scheduled.mock.calls.filter(([, ms]) => ms === 250)).toHaveLength(exact ? 1 : 0);
  expect(fake.scan).not.toHaveBeenCalled();
});

it('keeps repair-key equivalence scoped to the registry and the historical session epoch', () => {
  expect(requestCorrelationKey(page)).toBe(requestCorrelationKey(ingress));
  expect(requestCorrelationKey(page)).not.toBe(requestCorrelationKey(page.slice(0, -1) + '5'));
  expect(requestCorrelationKey('opaque-A')).not.toBe(requestCorrelationKey('opaque-a'));
  const proof = { sessionId: 'original', conversationId: 'first' };
  expect(correlationBelongsToSession(proof, { id: 'original', chatIds: ['first', 'current'] })).toBe(true);
  expect(correlationBelongsToSession(proof, { id: 'other', chatIds: ['first'] })).toBe(false);
  expect(correlationBelongsToSession(proof, { id: 'original', chatIds: ['current'] })).toBe(false);
  expect(correlationBelongsToSession(proof, null)).toBe(false);
});
