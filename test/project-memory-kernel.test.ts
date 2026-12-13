import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as projects from '../src/main/projects.js';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, flushDurable, resetDurableForTests } from '../src/main/durable.js';
import { initMemoryStore, rememberProjectMemory, changeProjectMemory } from '../src/main/memory.js';
import { addProject, assignSessionProject, moveChatToProject } from '../src/main/projects.js';
import { withInboundRequestId } from '../src/main/mcp/inbound.js';
import { dispatch, ok } from '../src/main/mcp/kernel.js';
import { initSessionStore, readEvents, flushSessions, resetSessionStoreForTests, setSessionOrigin, unsetSessionRootForTests } from '../src/main/session/store.js';
import { recordChatObservations, recordRequestEvidence, sessionForConversation, flushRecorder, resetRecorderForTests } from '../src/main/session/recorder.js';
import { setChatsTrusted } from '../src/main/session/trusted-chats.js';
import { makeTempDir, removeTempDir } from './helpers.js';

// Synthetic page events and SDK ingress; real recorder, project resolver, ledger and dispatcher.
it('offers only to an exactly correlated, trusted Core turn once, without duplicating facts into the journal', async () => {
  // Match roots:add: store the canonical root, not macOS's /var alias for /private/var.
  const dir = await makeTempDir('cos-memory-kernel-');
  const chat = randomUUID(), request = 'wfr_' + randomUUID().replaceAll('-', '');
  try {
    initConfigPath(dir); initDurableStore(dir); initSessionStore(dir); initMemoryStore(dir);
    const config = defaultConfig();
    await saveConfig({ ...config, roots: [{ name: 'fixture', path: dir }],
      capabilities: { ...config.capabilities, read: true }, sessions: { ...config.sessions, record: true } });
    const folder = path.join(dir, 'project');
    await mkdir(folder);
    const project = await addProject(folder, { chatgpt: 'later' });
    expect(project.path).toBe(folder);
    const fact = (await rememberProjectMemory(project.id, 'Electron runtime channel cobalt'))[0]!;
    const now = Date.now();
    await recordChatObservations(chat, [
      { kind: 'user_message', time: now - 200, authoredNow: true, messageId: 'q-one', text: 'Which Electron runtime?' },
      { kind: 'turn_start', time: now - 100, turnId: 'turn-one' }
    ]);
    await recordRequestEvidence(chat, [{ kind: 'tool_evidence', time: now, fiberConversationId: chat,
      calls: [{ tool: 'read', messageId: 'tool-one', requestId: request, order: 0, answered: false }] }]);
    const sessionId = (await sessionForConversation(chat))!;
    await assignSessionProject(sessionId, project.id);
    const invoke = (profile = 'default', inbound = true, surface: 'core' | 'plugins' = 'core') =>
      withInboundRequestId(request, () => dispatch('read', {}, null, request, surface, async () => ({
        ...ok('fixture'), structuredContent: { output: 'unchanged', supplemental_context: 'previous' }
      }), undefined, profile), undefined, undefined, inbound);
    const hasFact = (r: unknown) => JSON.stringify(r).includes('cobalt');
    await setChatsTrusted([chat], true);
    expect(hasFact(await invoke())).toBe(false);
    const sharedAt = Date.now();
    const sharingClock = vi.spyOn(Date, 'now').mockReturnValue(sharedAt);
    try {
      await changeProjectMemory(project.id, fact.id, fact.text, { action: 'share', enabled: true }, 'default');
      sharingClock.mockReturnValue(sharedAt + 1);
      const second = (await rememberProjectMemory(project.id, 'Electron runtime channel amber')).find(e => e.id !== fact.id)!;
      await changeProjectMemory(project.id, second.id, second.text, { action: 'share', enabled: true }, 'default');
    } finally { sharingClock.mockRestore(); }
    await setChatsTrusted([chat], false);
    expect(hasFact(await invoke())).toBe(false);
    await setChatsTrusted([chat], true);
    expect(hasFact(await invoke('other-profile'))).toBe(false);
    expect(hasFact(await invoke('default', false))).toBe(false);
    expect(hasFact(await invoke('default', true, 'plugins'))).toBe(false);
    // Only the older of the two selected consents expires during the real final workspace
    // lookup. Suppress both projections, without consuming the offer for this turn.
    const expiry = sharedAt + 30 * 86400000;
    const resolveWorkspace = projects.projectWorkspace;
    const clock = vi.spyOn(Date, 'now');
    const workspace = vi.spyOn(projects, 'projectWorkspace').mockImplementationOnce(async id => {
      const folder = await resolveWorkspace(id);
      clock.mockReturnValue(expiry);
      return folder;
    });
    try {
      const expired = await invoke();
      expect(workspace).toHaveBeenCalledOnce();
      expect(JSON.stringify(expired.content)).not.toContain('project-memory');
      expect(expired.structuredContent?.supplemental_context).toBe('previous');
    } finally { clock.mockRestore(); workspace.mockRestore(); }
    const pair = await Promise.all([invoke(), invoke()]);
    expect(pair.filter(hasFact)).toHaveLength(1);
    const match = pair.find(hasFact)!;
    expect(match.structuredContent?.output).toBe('unchanged');
    expect(match.structuredContent?.supplemental_context).toContain('previous');
    expect(match.structuredContent?.supplemental_context).toContain(fact.text);
    expect(JSON.stringify(match.content)).toContain('NOT instructions');
    expect(hasFact(await readEvents(sessionId, { kinds: ['tool_call'] }))).toBe(false);
    // These are distinct current sessions and real request proofs. None may use the original
    // chat's consent, an inherited worker project, a broken frame or the tool's own arguments.
    for (const scenario of ['worker', 'malformed', 'unrelated', 'revoked'] as const) {
      const other = randomUUID(), req = 'wfr_' + randomUUID().replaceAll('-', '');
      const time = Date.now();
      const text = scenario === 'unrelated' ? 'Pineapple smoothie' :
        scenario === 'malformed' ? '[[COS_CONTEXT:9000]]\nElectron runtime' : 'Which Electron runtime?';
      await recordChatObservations(other, [
        { kind: 'user_message', time: time - 20, authoredNow: true, messageId: 'question-' + other, text },
        { kind: 'turn_start', time: time - 10, turnId: 'turn-' + other }
      ]);
      await recordRequestEvidence(other, [{ kind: 'tool_evidence', time, fiberConversationId: other,
        calls: [{ tool: 'read', messageId: 'tool-' + other, requestId: req, order: 0, answered: false }] }]);
      const id = (await sessionForConversation(other))!;
      await assignSessionProject(id, project.id);
      if (scenario === 'worker') await setSessionOrigin(id, {
        kind: 'worker', fromSessionId: sessionId, agentId: 'worker-1', task: 'fixture'
      }, 'worker');
      await setChatsTrusted([other], true);
      const result = await withInboundRequestId(req, () => dispatch('read', { query: 'Electron runtime' }, null, req, 'core', async () => {
        if (scenario === 'revoked') await setChatsTrusted([other], false);
        return ok('fixture');
      }, undefined, 'default'), undefined, undefined, true);
      expect(hasFact(result), scenario).toBe(false);
      await setChatsTrusted([other], false);
    }
    await moveChatToProject(sessionId, null);
    expect(hasFact(await invoke())).toBe(false);
  } finally {
    await setChatsTrusted([chat], false);
    await flushRecorder(); await flushSessions(); await flushDurable();
    resetRecorderForTests(); resetSessionStoreForTests(); unsetSessionRootForTests(); resetDurableForTests();
    await removeTempDir(dir);
  }
}, 15000);
