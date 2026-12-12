import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applicableSkillsForTask, persistVerifiedSkill } from '../src/main/skill-learning';
import { initSkillsPath, skillsDirectory } from '../src/main/skills';

it('keeps equally titled skills task-scoped on reload and skips only the corrupt document', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cos-sl-bytes-'));
  const scope = 'C:\\fixtures\\palette';
  const prefix = 'open calculator ' + 'workspace '.repeat(17);
  const first = prefix + 'alpha', second = prefix + 'beta';
  const save = (task: string) => persistVerifiedSkill(
    { task, steps: [{ tool: 'launch_app', args: { app: 'calc' }, effect: 'confirmed' }], verified: true },
    { origin: 'kernel', evidenceTool: 'launch_app', evidence: 'calculator window appeared',
      success: true, sessionId: 'bytes-fixture', contextKey: scope },
  );
  const visible = async (task: string) => (await applicableSkillsForTask(task, 3, scope)).map(s => s.id);
  try {
    await initSkillsPath(dir);
    const a = await save(first), b = await save(second);
    expect(a!.description).toBe(b!.description);
    expect(a!.id).not.toBe(b!.id);
    await initSkillsPath(dir);
    expect(await visible(first)).toEqual([a!.id]);
    expect(await visible(second)).toEqual([b!.id]);
    const file = path.join(skillsDirectory()!, a!.id, 'SKILL.md');
    const bytes = await readFile(file);
    const at = bytes.indexOf('calculator window appeared');
    expect(at).toBeGreaterThan(0);
    bytes[at] = 0xff;
    await writeFile(file, bytes);
    await initSkillsPath(dir);
    expect(await visible(first)).toEqual([]);
    expect(await visible(second)).toEqual([b!.id]);
    expect((await readFile(file)).equals(bytes)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('uses an intact task rather than a shortened label at the emoji boundary', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cos-sl-label-'));
  const scope = 'C:\\fixtures\\palette';
  const task = 'open calculator ' + 'workspace '.repeat(15) + 'workspace🌟 alpha';
  try {
    await initSkillsPath(dir);
    const saved = await persistVerifiedSkill(
      { task, steps: [{ tool: 'launch_app', args: { app: 'calc' }, effect: 'confirmed' }], verified: true },
      { origin: 'kernel', evidenceTool: 'launch_app', evidence: 'calculator window appeared',
        success: true, sessionId: 'label-fixture', contextKey: scope },
    );
    await initSkillsPath(dir);
    const file = path.join(skillsDirectory()!, saved!.id, 'SKILL.md');
    const visible = async () => (await applicableSkillsForTask(task, 3, scope)).map(s => s.id);
    expect.soft(await visible()).toEqual([saved!.id]);
    const document = await readFile(file, 'utf8');
    expect(document).toContain('Task: ' + task);
    await writeFile(file, document.replace('Task: ' + task, ''), 'utf8');
    await initSkillsPath(dir);
    expect(await visible()).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
