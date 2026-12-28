import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { Plugin } from '../shared/types.js';
import { HttpError, inside, safePath, jsonRead, jsonWrite } from './storage.js';
import { CADFLOW_PLUGIN_ID } from './builtin.js';
import { tr } from '../shared/i18n.js';

const exec = promisify(execFile);
export function parseSource(input: string) {
  const match = input.trim().match(/^(?:https:\/\/github\.com\/)?([\w-]+)\/([\w.-]+?)(?:\.git)?(?:#([\w./-]+))?\/?$/);
  if (!match || match[2].includes('..') || match[3]?.startsWith('-')) throw new HttpError(400, tr('请输入 GitHub 仓库地址，可在末尾用 # 指定分支或提交', 'Enter a GitHub repository URL; add # at the end to name a branch or commit'));
  return { url: `https://github.com/${match[1]}/${match[2]}.git`, id: `${match[1]}-${match[2]}`.toLowerCase(), ref: match[3] };
}
export async function discoverSkills(root: string): Promise<Plugin['skills']> {
  const found: Plugin['skills'] = [];
  async function visit(dir: string, depth: number) {
    if (depth > 5) return;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(file, depth + 1);
      else if (entry.name === 'SKILL.md') {
        const source = await fs.readFile(file, 'utf8');
        const name = source.match(/^name:\s*["']?([^\r\n"']+)/m)?.[1]?.trim();
        const description = source.match(/^description:\s*["']?([^\r\n"']+)/m)?.[1]?.trim();
        if (name && description) found.push({ name, description, path: path.relative(root, path.dirname(file)).split(path.sep).join('/') });
      }
    }
  }
  await visit(root, 0);
  if (found.length > 100) throw new HttpError(400, tr('插件包含过多 Skill', 'The plugin contains too many skills'));
  return found;
}
export class Plugins {
  private installing = false;
  readonly root: string;
  constructor(dataRoot: string) { this.root = path.join(dataRoot, 'plugins'); }
  async list(): Promise<Plugin[]> {
    await fs.mkdir(this.root, { recursive: true });
    const entries = await fs.readdir(this.root, { withFileTypes: true });
    const plugins = await Promise.all(entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => jsonRead<Plugin | null>(path.join(this.root, e.name, 'plugin.json'), null)));
    return plugins.filter((p): p is Plugin => !!p && p.id !== CADFLOW_PLUGIN_ID);
  }
  async install(source: string): Promise<Plugin> {
    if (this.installing) throw new HttpError(409, tr('另一个插件正在安装', 'Another plugin is being installed'));
    const { url, id, ref } = parseSource(source);
    if (id === CADFLOW_PLUGIN_ID) throw new HttpError(409, tr('CadFlow 建模能力已内置于 Studio，无需另行安装', 'CadFlow modeling is built into Studio; no separate install is needed'));
    if ((await this.list()).some(p => p.id === id)) throw new HttpError(409, tr('这个插件已经安装', 'This plugin is already installed'));
    this.installing = true;
    const stage = path.resolve(this.root, `.install-${randomUUID()}`);
    try {
      await exec('git', ['clone', '--depth', '1', '--filter=blob:none', '--sparse', url, stage], { timeout: 180_000, windowsHide: true, maxBuffer: 2_000_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      if (ref) {
        await exec('git', ['fetch', '--depth', '1', 'origin', ref], { cwd: stage, timeout: 120_000, windowsHide: true });
        await exec('git', ['checkout', '--detach', 'FETCH_HEAD'], { cwd: stage, timeout: 120_000, windowsHide: true });
      }
      await exec('git', ['sparse-checkout', 'set', 'skills'], { cwd: stage, timeout: 120_000, windowsHide: true });
      const skills = await discoverSkills(stage);
      if (!skills.length) throw new HttpError(400, tr('仓库没有符合 Agent Skills 格式的 SKILL.md', 'The repository has no SKILL.md in Agent Skills format'));
      const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: stage, windowsHide: true });
      const plugin: Plugin = { id, name: id.endsWith('cadflow-skill') ? 'CadFlow' : skills[0].name, description: skills[0].description, source: url.replace(/\.git$/, ''), revision: stdout.trim(), installedAt: new Date().toISOString(), enabled: true, skills };
      // On Windows git/antivirus can briefly hold the checkout open. Publish only
      // skill resources, never the .git directory or executable package hooks.
      // The manifest is the commit point; list() ignores incomplete directories.
      const destination = path.resolve(this.root, id);
      if (!inside(this.root, destination) || destination === path.resolve(this.root)) throw new HttpError(400, tr('无效插件目录', 'Invalid plugin folder'));
      await fs.mkdir(destination);
      try {
        for (const skill of skills) {
          const from = path.join(stage, skill.path), to = path.join(destination, skill.path);
          await fs.cp(from, to, { recursive: true, force: false, errorOnExist: true, filter: async file => !(await fs.lstat(file)).isSymbolicLink() && path.basename(file) !== '.git' });
        }
        const license = path.join(stage, 'LICENSE');
        const licenseStat = await fs.lstat(license).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (licenseStat?.isSymbolicLink()) throw new HttpError(400, tr('插件 LICENSE 不能是符号链接', 'The plugin LICENSE cannot be a symbolic link'));
        if (licenseStat?.isFile()) await fs.copyFile(license, path.join(destination, 'LICENSE'));
        await jsonWrite(path.join(destination, 'plugin.json'), plugin);
      } catch (error) {
        await fs.rm(destination, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); throw error;
      }
      return plugin;
    } catch (error) {
      const cause = error as NodeJS.ErrnoException;
      if (cause.code === 'ENOENT' && cause.syscall === 'spawn git') throw new HttpError(503, tr('插件安装需要 Git，请先安装 Git 后重试', 'Installing plugins needs Git; install Git and try again'));
      throw error;
    } finally {
      this.installing = false;
      if (inside(this.root, stage) && path.basename(stage).startsWith('.install-')) await fs.rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    }
  }
  async enable(id: string, enabled: boolean) {
    if (id === CADFLOW_PLUGIN_ID) throw new HttpError(409, tr('内置建模能力不能停用', 'Built-in modeling cannot be disabled'));
    const plugin = (await this.list()).find(p => p.id === id);
    if (!plugin) throw new HttpError(404, tr('插件不存在', 'Plugin does not exist'));
    plugin.enabled = enabled; await jsonWrite(path.join(this.root, plugin.id, 'plugin.json'), plugin); return plugin;
  }
  async remove(id: string) {
    if (id === CADFLOW_PLUGIN_ID) throw new HttpError(409, tr('内置建模能力不能卸载', 'Built-in modeling cannot be uninstalled'));
    const plugin = (await this.list()).find(p => p.id === id);
    if (!plugin) throw new HttpError(404, tr('插件不存在', 'Plugin does not exist'));
    const target = path.resolve(this.root, plugin.id);
    if (!inside(this.root, target) || target === path.resolve(this.root)) throw new HttpError(400, tr('无效插件路径', 'Invalid plugin path'));
    await fs.rm(target, { recursive: true, force: true });
  }
  // DSH discovers immediate child directories of .coserve/skills, its project skill root.
  // Keep references beside each SKILL.md and leave project-authored and bundled skills alone.
  private workspaceUpdates = Promise.resolve();
  syncWorkspace(workspace: string) {
    const update = this.workspaceUpdates.then(() => this.publishSkills(workspace));
    this.workspaceUpdates = update.catch(() => {});
    return update;
  }
  private async publishSkills(workspace: string) {
    const root = await safePath(workspace, '.coserve/skills');
    const marker = '.castudio-plugin';
    const wanted = new Set<string>();
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const plugin of await this.list()) {
      if (!plugin.enabled) continue;
      const pluginRoot = await safePath(this.root, plugin.id);
      for (const skill of plugin.skills) {
        const key = createHash('sha256').update(JSON.stringify([plugin.id, plugin.revision, skill.path])).digest('hex');
        const name = 'castudio-plugin-' + key;
        wanted.add(name);
        const destination = path.join(root, name);
        if (entries.some(entry => entry.name === name)) {
          if (await fs.readFile(await safePath(root, path.join(name, marker)), 'utf8') !== name) throw new Error('扩展目录与已有项目文件冲突');
          continue;
        }
        const source = skill.path ? await safePath(pluginRoot, skill.path) : pluginRoot;
        const stage = await fs.mkdtemp(path.join(path.dirname(root), '.plugin-'));
        try {
          await fs.cp(source, stage, { recursive: true, filter: async file => !(await fs.lstat(file)).isSymbolicLink() });
          await fs.writeFile(path.join(stage, marker), name);
          await fs.rename(stage, destination);
        } finally {
          await fs.rm(stage, { recursive: true, force: true });
        }
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^castudio-plugin-[a-f0-9]{64}$/.test(entry.name) || wanted.has(entry.name)) continue;
      const directory = path.join(root, entry.name);
      const owner = await fs.readFile(path.join(directory, marker), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (owner === entry.name) await fs.rm(directory, { recursive: true });
    }
  }
  async skillPaths() {
    return (await this.list()).filter(p => p.enabled).flatMap(p => p.skills.map(s => path.join(this.root, p.id, s.path)));
  }
}
