import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applicableSkillsForTask, contextHashFor, persistVerifiedSkill } from '../src/main/skill-learning';
import { initSkillsPath, skillsDirectory } from '../src/main/skills';

describe('learned scope after an inconsistent restore', () => {
  const alpha = 'C:\\fixtures\\alpha', beta = 'C:\\fixtures\\beta';
  const a = contextHashFor(alpha)!, b = contextHashFor(beta)!;
  const task = 'open calculator';
  const visible = async (scope?: string) => (await applicableSkillsForTask(task, 3, scope)).map(s => s.id);
  const header = 'context_hash: ' + a;
  const proof = '- context: ' + a;
  it.each([
    ['mismatched header and provenance', (s: string) => s.replace(header, 'context_hash: ' + b)],
    ['duplicate scope', (s: string) => s.replace(header, header + '\ncontext_hash: ' + b)],
    ['truncated values', (s: string) => s.replace(header, 'context_hash: ab').replace(proof, '- context: ab')],
    ['invalid suffix', (s: string) => s.replace(proof, proof + 'f')],
  ] as const)('does not apply or rewrite a document with %s', async (_label, damage) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cos-sl-scope-'));
    try {
      await initSkillsPath(dir);
      const saved = await persistVerifiedSkill(
        { task, steps: [{ tool: 'launch_app', args: { app: 'calc' }, effect: 'confirmed' }], verified: true },
        { sessionId: 'scope-fixture', origin: 'kernel', evidenceTool: 'launch_app', success: true,
          evidence: 'calculator window appeared', contextKey: alpha },
      );
      expect(saved).not.toBeNull();
      const file = path.join(skillsDirectory()!, saved!.id, 'SKILL.md');
      const original = await readFile(file, 'utf8');
      expect(original).toContain(header);
      expect(original).toContain(proof);
      const damaged = damage(original);
      expect(damaged).not.toBe(original);
      await writeFile(file, damaged, 'utf8');
      await initSkillsPath(dir);
      expect([await visible(beta), await visible(alpha), await visible()]).toEqual([[], [], []]);
      expect(await readFile(file, 'utf8')).toBe(damaged);
      await writeFile(file, original, 'utf8');
      await initSkillsPath(dir);
      expect([await visible(beta), await visible(alpha), await visible()]).toEqual([[], [saved!.id], []]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('preserves legacy bindings with a merged BOM or nonbreaking indent, never a bare scope key', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cos-sl-legacy-'));
    try {
      await initSkillsPath(dir);
      const saved = await persistVerifiedSkill(
        { task, steps: [{ tool: 'launch_app', args: { app: 'calc' }, effect: 'confirmed' }], verified: true },
        { sessionId: 'scope-legacy', origin: 'kernel', evidenceTool: 'launch_app', success: true,
          evidence: 'calculator window appeared', contextKey: alpha },
      );
      const file = path.join(skillsDirectory()!, saved!.id, 'SKILL.md');
      const legacy = (await readFile(file, 'utf8')).replace(proof, '').replace(/\r?\n/g, '\r\n');
      for (const key of ['\ufeff' + header, '\u00a0' + header, 'context_hash']) {
        const document = legacy.replace(header, key);
        await writeFile(file, document, 'utf8');
        await initSkillsPath(dir);
        const expected = key === 'context_hash' ? [] : [saved!.id];
        expect.soft([await visible(beta), await visible(alpha), await visible()], JSON.stringify(key))
          .toEqual([[], expected, []]);
        expect(await readFile(file, 'utf8')).toBe(document);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
