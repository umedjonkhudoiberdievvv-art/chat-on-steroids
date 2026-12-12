import { expect, it, vi } from 'vitest';
import { seedBranchHistory } from '../src/main/session/branch-history.js';

const copied = vi.hoisted(() => [] as string[]);

vi.mock('../src/main/session/store.js', () => {
  const write = async (_session: string, event: { messageId: string }) => { copied.push(event.messageId); };
  return {
    getSession: async (id: string) => id === 'branch'
      ? { conversationId: 'new', origin: { fromSessionId: 'source', branchOf: { messageId: 'reply' } } }
      : {},
    readEvents: async (id: string) => id !== 'source' ? [] : [
      { kind: 'user_message', messageId: 'first', time: 1, seq: 1, message: { text: 'First' } },
      { kind: 'assistant_message', messageId: 'previous', time: 2, seq: 2, message: { text: 'Done' }, final: true },
      // Two questions and the final answer share a first position. The later steps belong
      // after both questions but before the answer, and never before the previous final.
      { kind: 'user_message', messageId: 'q1', time: 3, seq: 3, message: { text: 'A' } },
      { kind: 'user_message', messageId: 'q2', time: 4, seq: 4, origin: 3, message: { text: 'B' } },
      { kind: 'assistant_message', messageId: 'reply', time: 5, seq: 5, origin: 3, message: { text: 'OK' }, state: 'final' },
      { kind: 'page_tool', messageId: 'step-a', time: 6, seq: 6, label: 'A' },
      { kind: 'page_tool', messageId: 'step-b', time: 7, seq: 7, origin: 6, label: 'B' },
      { kind: 'user_message', messageId: 'next', time: 8, seq: 8, message: { text: 'Later' } }
    ],
    appendEvent: write, upsertMessageEvent: write, readOverflowText: vi.fn(), writeOverflowText: vi.fn()
  };
});

it('keeps tied questions and steps stable within their branch exchange (#482)', async () => {
  copied.length = 0;
  expect(await seedBranchHistory('branch', 'new')).toBe(7);
  expect(copied).toEqual(['first', 'previous', 'q1', 'q2', 'step-a', 'step-b', 'reply']);
});
