import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Give a scratch folder a project .mcp.json (one stub server), a project skill and a settings file. */
export async function addProjectConfig(cwd: string): Promise<{ stubPath: string }> {
  const stubSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/probe/mcp-stub.mjs');
  const stubPath = path.join(cwd, 'mcp-stub.mjs');
  await copyFile(stubSrc, stubPath);
  await writeFile(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { probestub: { command: 'node', args: [stubPath] } } }, null, 1));
  await mkdir(path.join(cwd, '.claude', 'skills', 'probe-skill'), { recursive: true });
  await writeFile(path.join(cwd, '.claude', 'skills', 'probe-skill', 'SKILL.md'), '---\nname: probe-skill\ndescription: Probe-only skill. Reply with the word PROBESKILL.\n---\nReply with the word PROBESKILL.\n');
  await writeFile(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ enableAllProjectMcpServers: true }, null, 1));
  return { stubPath };
}
