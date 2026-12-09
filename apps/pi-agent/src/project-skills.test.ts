import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from '@earendil-works/pi-coding-agent';
import { supportPromptResources } from './agent.js';
import { createProjectSkillReadTool, getProjectSkills, inlineSkillBody } from './project-skills.js';

const temporaryDirectories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('Pi project Skill loading', () => {
  it('puts the support Skill body in the system prompt while other Skills and references stay on demand', async () => {
    const skills = getProjectSkills();
    const readTool = createProjectSkillReadTool(skills);
    const { systemPrompt, advertisedSkills } = supportPromptResources(skills, 'DIRECTORY-SNAPSHOT');
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: path.join(os.tmpdir(), 'pi-support-agent-test'),
      noContextFiles: true,
      skillsOverride: current => ({ skills: advertisedSkills, diagnostics: current.diagnostics }),
      systemPromptOverride: () => systemPrompt,
      appendSystemPromptOverride: () => [],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(),
      customTools: [readTool],
      tools: ['read'],
    });

    expect(session.systemPrompt).toContain('# Dify SaaS Ticket Investigation and Reply');
    expect(session.systemPrompt).not.toContain('name: dify-saas-support');
    expect(session.systemPrompt).not.toContain('<name>dify-saas-support</name>');
    expect(session.systemPrompt).toContain('<name>openconnector-routing</name>');
    expect(session.systemPrompt).not.toContain('# OpenConnector Investigation Routing');
    expect(session.systemPrompt).toContain('DIRECTORY-SNAPSHOT');
    const registeredRead = (session as any)._toolRegistry.get('read');
    const referencedPaths = [...session.systemPrompt.matchAll(/\]\(([^)]*references\/[^)]+\.md)\)/g)].map(match => match[1]);
    expect(referencedPaths.length).toBeGreaterThan(0);
    for (const referencePath of referencedPaths) {
      expect(path.isAbsolute(referencePath)).toBe(true);
      const reference = await registeredRead.execute('read-reference', { path: referencePath });
      expect(reference.content[0].text).toMatch(/^# /);
    }
    await expect(registeredRead.execute('read-outside', { path: path.resolve(process.cwd(), 'package.json') }))
      .rejects.toThrow(/outside project Skill/);
  });

  it('inlines a Skill without its frontmatter and resolves only relative Markdown links', () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-skill-inline-'));
    temporaryDirectories.push(temporaryDirectory);
    const skillDirectory = path.join(temporaryDirectory, 'skills', 'inline-skill');
    fs.mkdirSync(skillDirectory, { recursive: true });
    fs.writeFileSync(path.join(skillDirectory, 'SKILL.md'), [
      '---', 'name: inline-skill', 'description: Inline test.', '---', '',
      '# Inline Skill', '',
      'See [Billing](references/billing.md), [Guide](./guide.md#limits), [Docs](https://docs.example/a.md) and [Top](#scope).',
    ].join('\n'));
    const [skill] = getProjectSkills(temporaryDirectory);
    const realDirectory = fs.realpathSync(skillDirectory);

    expect(inlineSkillBody(skill)).toBe([
      '# Inline Skill', '',
      `See [Billing](${path.join(realDirectory, 'references/billing.md')}), [Guide](${path.join(realDirectory, 'guide.md')}#limits), [Docs](https://docs.example/a.md) and [Top](#scope).`,
    ].join('\n'));
  });

  it('blocks reading non-Skill files and symlink escapes', async () => {
    const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-skill-read-'));
    temporaryDirectories.push(temporaryDirectory);
    const skillDirectory = path.join(temporaryDirectory, 'skills', 'test-skill');
    fs.mkdirSync(skillDirectory, { recursive: true });
    fs.writeFileSync(path.join(skillDirectory, 'SKILL.md'), '---\nname: test-skill\ndescription: Test read boundary.\n---\n# Test\n');
    const skills = getProjectSkills(temporaryDirectory);
    const readTool = createProjectSkillReadTool(skills);
    const outsideFile = path.join(temporaryDirectory, 'outside.md');
    fs.writeFileSync(outsideFile, 'outside marker');
    await expect(readTool.execute('read-outside', { path: outsideFile }))
      .rejects.toThrow(/outside project Skill/);
    const link = path.join(skillDirectory, 'escape.md');
    fs.symlinkSync(outsideFile, link);
    await expect(readTool.execute('read-link', { path: link }))
      .rejects.toThrow(/outside project Skill/);
  });

  describe('with skill edits from a shared volume', () => {
    function skillWithEditsDirectory() {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-skill-edits-'));
      temporaryDirectories.push(root);
      const repoSkill = path.join(root, 'skills', 'a');
      fs.mkdirSync(path.join(repoSkill, 'references'), { recursive: true });
      fs.writeFileSync(path.join(repoSkill, 'SKILL.md'), '---\nname: a\ndescription: Repo version.\n---\n# Repo\n');
      fs.writeFileSync(path.join(repoSkill, 'references', 'x.md'), '# Reference X\n');
      const editsDir = path.join(root, 'skill-edits');
      fs.mkdirSync(path.join(editsDir, 'a'), { recursive: true });
      const writeEdit = (content: string) => fs.writeFileSync(path.join(editsDir, 'a', 'SKILL.md'), content);
      return { root, repoSkill, editsDir, writeEdit };
    }

    it('uses a valid edited SKILL.md and keeps the repo baseDir', () => {
      const { root, repoSkill, editsDir, writeEdit } = skillWithEditsDirectory();
      writeEdit('---\nname: a\ndescription: Edited version.\n---\n# Edited\nSee [X](references/x.md).\n');

      const [skill] = getProjectSkills(root, editsDir);

      expect(skill.filePath).toBe(fs.realpathSync(path.join(editsDir, 'a', 'SKILL.md')));
      expect(skill.baseDir).toBe(fs.realpathSync(repoSkill));
      expect(skill.description).toBe('Edited version.');
      expect(inlineSkillBody(skill)).toBe(`# Edited\nSee [X](${path.join(fs.realpathSync(repoSkill), 'references/x.md')}).`);
    });

    it('falls back to the repo file when the edit lacks a description', () => {
      const { root, repoSkill, editsDir, writeEdit } = skillWithEditsDirectory();
      writeEdit('---\nname: a\n---\n# Edited\n');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const [skill] = getProjectSkills(root, editsDir);

      expect(skill.filePath).toBe(fs.realpathSync(path.join(repoSkill, 'SKILL.md')));
      expect(skill.description).toBe('Repo version.');
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[Skills\] Ignoring edited a: /));
    });

    it('falls back when the edit renames the skill', () => {
      const { root, repoSkill, editsDir, writeEdit } = skillWithEditsDirectory();
      writeEdit('---\nname: renamed\ndescription: Edited version.\n---\n# Edited\n');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const skills = getProjectSkills(root, editsDir);

      expect(skills.map(skill => skill.name)).toEqual(['a']);
      expect(skills[0].filePath).toBe(fs.realpathSync(path.join(repoSkill, 'SKILL.md')));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring edited a: '));
    });

    it('does not follow a symlinked edit', () => {
      const { root, repoSkill, editsDir } = skillWithEditsDirectory();
      const target = path.join(root, 'elsewhere.md');
      fs.writeFileSync(target, '---\nname: a\ndescription: Linked.\n---\n# Linked\n');
      fs.symlinkSync(target, path.join(editsDir, 'a', 'SKILL.md'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const [skill] = getProjectSkills(root, editsDir);

      expect(skill.filePath).toBe(fs.realpathSync(path.join(repoSkill, 'SKILL.md')));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Ignoring edited a: '));
    });

    it.skipIf(process.getuid?.() === 0)('keeps the repo Skill when the edit cannot be read', () => {
      const { root, repoSkill, editsDir, writeEdit } = skillWithEditsDirectory();
      writeEdit('---\nname: a\ndescription: Edited version.\n---\n# Edited\n');
      const editPath = path.join(editsDir, 'a', 'SKILL.md');
      fs.chmodSync(editPath, 0o000);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const skills = getProjectSkills(root, editsDir);

        expect(skills).toHaveLength(1);
        expect(skills[0].filePath).toBe(fs.realpathSync(path.join(repoSkill, 'SKILL.md')));
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[Skills\] Ignoring edited a: cannot read it/));
      } finally {
        fs.chmodSync(editPath, 0o644);
      }
    });

    it('lets the read tool open the edited file and repo references but not other files in the edits dir', async () => {
      const { root, repoSkill, editsDir, writeEdit } = skillWithEditsDirectory();
      writeEdit('---\nname: a\ndescription: Edited version.\n---\n# Edited\n');
      fs.writeFileSync(path.join(editsDir, 'a', 'notes.md'), '# Notes\n');
      fs.writeFileSync(path.join(editsDir, 'a', 'base.sha256'), 'abc\n');
      const readTool = createProjectSkillReadTool(getProjectSkills(root, editsDir));

      const edited = await readTool.execute('read-edit', { path: path.join(editsDir, 'a', 'SKILL.md') });
      expect(edited.content[0].text).toContain('# Edited');
      const reference = await readTool.execute('read-reference', { path: path.join(repoSkill, 'references', 'x.md') });
      expect(reference.content[0].text).toContain('# Reference X');
      await expect(readTool.execute('read-notes', { path: path.join(editsDir, 'a', 'notes.md') }))
        .rejects.toThrow(/outside project Skill/);
      await expect(readTool.execute('read-hash', { path: path.join(editsDir, 'a', 'base.sha256') }))
        .rejects.toThrow(/outside project Skill/);
    });

    it('behaves as before without an edits dir', () => {
      const { root, repoSkill, editsDir } = skillWithEditsDirectory();
      fs.rmSync(editsDir, { recursive: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const [skill] = getProjectSkills(root, editsDir);

      expect(skill.filePath).toBe(fs.realpathSync(path.join(repoSkill, 'SKILL.md')));
      expect(skill.description).toBe('Repo version.');
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
