import fs from 'node:fs';
import path from 'node:path';
import {
  createReadToolDefinition,
  createSyntheticSourceInfo,
  type Skill,
} from '@earendil-works/pi-coding-agent';
import type { CustomTool } from './mcp.js';

function withinDirectory(filePath: string, directory: string): boolean {
  const relative = path.relative(directory, filePath);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function skillFrontmatter(content: string): { name: string; description: string } | undefined {
  const name = content.match(/^name:\s*(.+)$/m);
  const description = content.match(/^description:\s*(.+)$/m);
  return name && description ? { name: name[1].trim(), description: description[1].trim() } : undefined;
}

/**
 * The admin console's edit of a repo Skill, when it is safe to use: a regular
 * file (never a symlink) that stays inside the edits directory, still carries
 * both frontmatter fields, and keeps the Skill's name. Returns undefined when
 * there is no edit, and warns before falling back when an edit is unusable.
 */
function adoptedSkillEdit(
  editsRoot: string | undefined,
  id: string,
  repoName: string,
): { filePath: string; description: string } | undefined {
  if (!editsRoot) return undefined;
  const editPath = path.join(editsRoot, id, 'SKILL.md');
  const ignore = (reason: string): undefined => {
    console.warn(`[Skills] Ignoring edited ${id}: ${reason}`);
    return undefined;
  };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(editPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return ignore(`cannot read it (${(error as Error).message})`);
  }
  if (!stat.isFile()) return ignore('it is not a regular file');
  // The admin console writes this volume while the agent runs: a file removed
  // or unreadable after lstat must cost only this edit, never the Skill list.
  let canonicalPath: string;
  let content: string;
  try {
    canonicalPath = fs.realpathSync(editPath);
    if (!withinDirectory(canonicalPath, editsRoot)) return ignore('it resolves outside the edits directory');
    content = fs.readFileSync(canonicalPath, 'utf8');
  } catch (error) {
    return ignore(`cannot read it (${(error as Error).message})`);
  }
  const fields = skillFrontmatter(content);
  if (!fields) return ignore('it needs both name and description');
  if (fields.name !== repoName) return ignore(`it renames the Skill to ${fields.name}`);
  return { filePath: canonicalPath, description: fields.description };
}

export function getProjectSkills(
  cwd = process.cwd(),
  editsDir = process.env.CASEWORK_SKILL_EDITS_DIR ?? '/app/skill-edits',
): Skill[] {
  const possiblePaths = [
    path.resolve(cwd, 'skills'),
    path.resolve(cwd, '../skills'),
    path.resolve(cwd, '../../skills'),
    '/app/skills',
  ];
  const skillsDir = possiblePaths.find(candidate => fs.existsSync(candidate));
  if (!skillsDir) return [];

  const root = fs.realpathSync(skillsDir);
  const editsRoot = fs.existsSync(editsDir) ? fs.realpathSync(editsDir) : undefined;
  const projectSkills: Skill[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(root, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillPath) || !fs.lstatSync(skillPath).isFile()) continue;
    const canonicalPath = fs.realpathSync(skillPath);
    if (!withinDirectory(canonicalPath, root)) continue;
    const fields = skillFrontmatter(fs.readFileSync(canonicalPath, 'utf8'));
    if (!fields) continue;
    const edit = adoptedSkillEdit(editsRoot, entry.name, fields.name);
    const filePath = edit?.filePath ?? canonicalPath;
    projectSkills.push({
      name: fields.name,
      description: edit?.description ?? fields.description,
      filePath,
      // References keep resolving against the repo directory, never the edits one.
      baseDir: path.dirname(canonicalPath),
      sourceInfo: createSyntheticSourceInfo(filePath, { source: 'project' }),
      disableModelInvocation: false,
    });
  }
  return projectSkills;
}

/**
 * A Skill body for direct inclusion in the system prompt: frontmatter removed
 * and relative Markdown links resolved against the Skill directory, so the
 * read tool can open its references by absolute path.
 */
export function inlineSkillBody(skill: Skill): string {
  const body = fs.readFileSync(skill.filePath, 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
  return body.replace(/\]\(([^)\s]+)\)/g, (link, target: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) return link;
    const anchorAt = target.indexOf('#');
    const file = anchorAt === -1 ? target : target.slice(0, anchorAt);
    const anchor = anchorAt === -1 ? '' : target.slice(anchorAt);
    return `](${path.join(skill.baseDir, file)}${anchor})`;
  });
}

/**
 * Pi's native `read` tool, restricted to project Skill Markdown files: any
 * `.md` inside a Skill's directory, plus each Skill's own SKILL.md, which is
 * the only file the tool may open from the edits directory.
 */
export function createProjectSkillReadTool(skills: readonly Skill[]): CustomTool {
  const allowedDirectories = skills.map(skill => fs.realpathSync(skill.baseDir));
  // getProjectSkills already stores canonical paths; resolving again could throw for an edit removed since.
  const allowedFiles = new Set(skills.map(skill => skill.filePath));
  const checkedPath = async (filePath: string): Promise<string> => {
    const canonicalPath = await fs.promises.realpath(filePath);
    if (path.extname(canonicalPath).toLowerCase() !== '.md' ||
        !(allowedFiles.has(canonicalPath) ||
          allowedDirectories.some(directory => withinDirectory(canonicalPath, directory)))) {
      throw new Error('Reading outside project Skill Markdown files is not allowed');
    }
    return canonicalPath;
  };
  return createReadToolDefinition(process.cwd(), {
    operations: {
      access: async filePath => {
        await fs.promises.access(await checkedPath(filePath), fs.constants.R_OK);
      },
      readFile: async filePath => fs.promises.readFile(await checkedPath(filePath)),
    },
  }) as unknown as CustomTool;
}
