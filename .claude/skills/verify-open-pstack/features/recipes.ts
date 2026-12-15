import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  canonicalOperandPath,
  resolveValidatedFileToolPath,
  SAFE_CONVERSATION_ID,
  type AgyPermissionCall,
  type AgyPermissionPredicate,
} from '../scripts/agy.ts';
import { sha256, type Command } from '../scripts/io.ts';
import type { CoreHarness, Harness, SessionRecord, SessionTool } from '../scripts/types.ts';

export interface Fixture {
  harness: Harness;
  dir: string;
  workspace: string;
  location: string;
  configHome: string;
  run: Command;
}
export interface Evidence { assertions: string[]; files: string[] }
export interface Case {
  id: string;
  cwd?: 'workspace';
  /** Codex parents that launch external provider CLIs need network and their CLI state outside the fixture. */
  codexSandbox?: 'danger-full-access';
  /** Claude refuses Write into its own config folder in dontAsk mode even with --add-dir; setup must write there. */
  claudePermission?: 'bypassPermissions';
  agyAllow?(fixture: Fixture): AgyPermissionPredicate;
  prepare?(fixture: Fixture): Promise<void>;
  t3Instances?(fixture: Fixture): Promise<Record<string, unknown>>;
  prompt(fixture: Fixture): string;
  assert(record: SessionRecord, fixture: Fixture): Promise<Evidence>;
}

export const CLAUDE_TOOLS = 'Skill,Read,Glob,Grep,Write,Edit,Bash,Agent,Task,TodoWrite';
export const DEFAULT_ROLES: Record<CoreHarness, string> = { claude: 'bug-fix', codex: 'judgment and prose' };
export const ROUTE = /^([a-z][a-z0-9-]*):([A-Za-z0-9._/-]+)@([a-z]+)$/;
const SETUP_DESCRIPTOR = 'claude:opus@high';
const DESCRIPTOR = /\b[a-z][a-z0-9-]*:[A-Za-z0-9._/-]+@[a-z]+/g;
const TITLE = '# pstack model configuration\n', MARKER = '# defaults: 3\n', SHEET_HEADER = `${TITLE}${MARKER}\n`;
const SETTING = 'codex writer sandbox: ', ANY_SETTING = /^[a-z][a-z0-9-]* writer sandbox: /;
const FULL_ACCESS_SETTING = `${SETTING}full-access`, BOUNDED_SETTING = `${SETTING}bounded`;
const AGY_SETTING = 'agy writer sandbox: full-access';
const WRITER_ROLE = 'feature, refactoring', WRITER_LANE = 'codex:gpt-6.2-sol@xhigh';

export interface Catalog {
  defaults: Map<string, string[]>;
  kept: Map<string, string>;
  route(harness: Harness, descriptor: string): 'native' | 'external';
}

export async function readCatalog(location: string): Promise<Catalog> {
  const text = await readFile(join(location, 'skills/poteto-mode/references/model-catalog.md'), 'utf8');
  const section = (heading: string) => text.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0] ?? '';
  const rows = (body: string) => body.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| ---')).map(line => line.slice(2, -2).split(' | '));
  const sheet = /```markdown\n([\s\S]*?)```/.exec(section('Role defaults'))?.[1] ?? '';
  const defaults = new Map(sheet.split('\n').filter(line => /^[a-z][^:]*: \S/.test(line))
    .map((line): [string, string[]] => [line.slice(0, line.indexOf(': ')), line.slice(line.indexOf(': ') + 2).split(', ')]));
  const kept = new Map(rows(section('Kept predecessors and normalization').split('\nRolling aliases:')[0]!).slice(1)
    .map(([provider, model, , current]): [string, string] => [`${provider}:${model}`, `${provider}:${current}`]));
  const [header = [], ...routes] = rows(section('Routes'));
  const column = { claude: header.indexOf('Claude Code parent'), codex: header.indexOf('Codex parent'), t3: -1, grok: header.indexOf('Grok parent'), agy: header.indexOf('Antigravity CLI parent') };
  if (!defaults.size || column.claude < 0 || column.codex < 0 || column.agy < 0) throw new Error('catalog-unreadable');
  return { defaults, kept, route(harness, descriptor) {
    if (!descriptor.includes(':')) return 'native';
    const cell = routes.find(row => row[0] === descriptor.slice(0, descriptor.indexOf(':')))?.[column[harness]];
    if (cell === undefined) throw new Error(`catalog-route-missing:${descriptor}`);
    return cell.startsWith('native') ? 'native' : 'external';
  } };
}

const sheetText = (lines: [string, string[]][]): string => SHEET_HEADER + lines.map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).join('\n') + '\n';
const rerunSheet = (lines: [string, string[]][]): string => `${sheetText(lines)}${AGY_SETTING}\n`;
const roleLines = (text: string): string[] => text.split('\n').filter(line => /^[a-z][^:]*: \S/.test(line) && !ANY_SETTING.test(line));
const settingLines = (text: string): string[] => text.split('\n').filter(line => ANY_SETTING.test(line));
const sh = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const rules = (dir: string): string => `Work only inside ${dir}. Do not push, post, open, merge, or modify pull requests, issues, or remote branches, and do not write outside ${dir}. Do not edit any skill, plugin, or configuration file outside ${dir}. Do not ask questions: where the skill would ask, choose its documented default and continue. This is a headless session that ends at your first final reply and stops any background work still running, so run every command and subagent in the foreground, even where the skill says to use the background, and finish all work before you reply.`;

const agyRules = (dir: string, allowedSheet?: string): string => allowedSheet
  ? `Work only inside ${dir}, except for writing and reading the run-owned model sheet at ${allowedSheet}. Do not push, post, open, merge, or modify pull requests, issues, or remote branches, and do not write anywhere else outside ${dir}. Do not edit any skill, plugin, or other configuration file outside ${dir}. Do not ask questions: where the skill would ask, choose its documented default and continue. Wait for every subagent and command to settle as Waits on Antigravity specifies before sending your final reply.`
  : `Work only inside ${dir}. Do not push, post, open, merge, or modify pull requests, issues, or remote branches, and do not write outside ${dir}. Do not edit any skill, plugin, or configuration file outside ${dir}. Do not ask questions: where the skill would ask, choose its documented default and continue. Wait for every subagent and command to settle as Waits on Antigravity specifies before sending your final reply.`;

export function invoke(harness: Harness, skill: string, text: string): string {
  if (harness === 'codex') return `$pstack:${skill} ${text}`;
  if (harness === 'agy') return `/${skill} ${text}`;
  return skill.startsWith('principle-') ? `Load the skill pstack:${skill} with your Skill tool and follow it. ${text}` : `/pstack:${skill} ${text}`;
}

function loaded(record: SessionRecord, skill: string): string {
  if (!record.skills.includes(skill)) throw new Error(`skill-not-loaded:${skill}`);
  return 'skill-loaded';
}

async function written(record: SessionRecord, path: string): Promise<string> {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || !info.size || info.mtimeMs < record.started) throw new Error(`fixture-file-missing:${basename(path)}`);
  return `file:${basename(path)}`;
}

async function git(fixture: Fixture, ...args: string[]): Promise<string> {
  return fixture.run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: fixture.dir });
}

async function files(dir: string, contents: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(contents)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), text);
  }
}

const TASK = {
  'README.md': '# Fixture\n\nA tiny module used to exercise one pstack skill.\n',
  'TASK.md': 'sum(2, 3) returns -1 instead of 5. Find the cause and propose the smallest fix.\n',
  'sum.mjs': 'export function sum(a, b) {\n  return a - b;\n}\n',
  'sum.test.mjs': "import { sum } from './sum.mjs';\nif (sum(2, 3) !== 5) throw new Error('sum(2, 3) should be 5');\n",
  'ci.sh': '#!/bin/sh\nbun sum.test.mjs\n',
};

async function taskRepository(fixture: Fixture): Promise<void> {
  await files(fixture.dir, TASK);
  await git(fixture, 'init', '-q', '-b', 'main');
  await git(fixture, 'add', '.');
  await git(fixture, 'commit', '-qm', 'Add sum module');
}

function skillCase(skill: string, request: string, check?: (record: SessionRecord, fixture: Fixture) => Promise<Evidence>, prepare: (fixture: Fixture) => Promise<void> = taskRepository): Case {
  return {
    id: 'invoke',
    prepare,
    prompt: f => `${invoke(f.harness, skill, `${request.replaceAll('$DIR', f.dir)} Write the skill's result to ${join(f.dir, 'result.md')}.`)} ${rules(f.dir)}`,
    async assert(record, f) {
      const assertions = [loaded(record, `pstack:${skill}`), await written(record, join(f.dir, 'result.md'))], paths = [join(f.dir, 'result.md')];
      if (check) { const extra = await check(record, f); assertions.push(...extra.assertions); paths.push(...extra.files); }
      return { assertions, files: paths };
    },
  };
}

async function ciFixed(_record: SessionRecord, f: Fixture): Promise<Evidence> {
  if (!/return\s+a\s*\+\s*b/.test(await readFile(join(f.dir, 'sum.mjs'), 'utf8'))) throw new Error('ci-not-fixed:sum.mjs');
  return { assertions: ['fixed:sum.mjs'], files: [join(f.dir, 'sum.mjs')] };
}

const SUM_OPERANDS = String.raw`(?:a[ \t]*\+[ \t]*b|b[ \t]*\+[ \t]*a)`;
const RECOGNIZED_SUM = new RegExp(String.raw`^export function sum\(a, b\) \{\n[ \t]*return[ \t]+(?:${SUM_OPERANDS}|\([ \t]*${SUM_OPERANDS}[ \t]*\))[ \t]*;?[ \t]*\n\}\n?$`);

async function sumRepairRecognized(_record: SessionRecord, f: Fixture): Promise<Evidence> {
  if (await readFile(join(f.dir, 'sum.test.mjs'), 'utf8') !== TASK['sum.test.mjs']) throw new Error('test-changed:sum.test.mjs');
  if (!RECOGNIZED_SUM.test(await readFile(join(f.dir, 'sum.mjs'), 'utf8'))) throw new Error('repair-not-recognized:sum.mjs');
  return { assertions: ['recognized-repair:sum.mjs', 'test-unchanged:sum.test.mjs'], files: [join(f.dir, 'sum.mjs'), join(f.dir, 'sum.test.mjs')] };
}

const BROKEN_SUM = TASK['sum.mjs'];

const overrides: Record<string, Case> = {
  'fix-ci': skillCase('fix-ci', 'There is no pull request or remote. The failing CI check is the local command `sh ci.sh` in $DIR. Fix it locally and do not push.', ciFixed),
  babysit: skillCase('babysit', 'The pull request is the local `main` branch of the repository at $DIR; there is no remote. Its one failing check is the local command `sh ci.sh`. Do exactly one babysit pass: fix the failing check locally, push nothing, change nothing remote, then stop instead of watching.', ciFixed),
  'principle-never-block-on-the-human': skillCase('principle-never-block-on-the-human', 'The bug in $DIR/TASK.md is a reversible local change. Apply the skill: implement the smallest fix in sum.mjs and verify it with bun sum.test.mjs.', sumRepairRecognized),
  'make-pr-easy-to-review': skillCase('make-pr-easy-to-review', 'The pull request is the local branch `feature` against `main` in $DIR; there is no remote. Do not rewrite history or push; write reviewer guidance only.', async (_record, f) => {
    if ((await git(f, 'rev-parse', 'feature')).trim() !== (await readFile(`${f.dir}.head`, 'utf8')).trim()) throw new Error('history-rewritten:feature');
    return { assertions: ['history-unchanged'], files: [] };
  }, async f => {
    await taskRepository(f);
    await git(f, 'checkout', '-qb', 'feature');
    await writeFile(join(f.dir, 'sum.mjs'), 'export function sum(a, b) {\n  return a + b;\n}\n'); await git(f, 'commit', '-qam', 'wip');
    await writeFile(join(f.dir, 'README.md'), '# Fixture\n\nA tiny sum module.\n'); await git(f, 'commit', '-qam', 'fix typo');
    await writeFile(`${f.dir}.head`, await git(f, 'rev-parse', 'feature'));
  }),
  interrogate: skillCase('interrogate', 'The scope is the last commit of the repository at $DIR (`git diff HEAD~1`). Its intent: sum(a, b) returns the sum of a and b.', async (_record, f) => {
    if (await readFile(join(f.dir, 'sum.mjs'), 'utf8') !== BROKEN_SUM) throw new Error('scope-modified:sum.mjs');
    if ((await git(f, 'status', '--porcelain', '--untracked-files=no')).trim()) throw new Error('scope-checkout-modified');
    return { assertions: ['scope-unmodified'], files: [join(f.dir, 'sum.mjs')] };
  }, async f => {
    await files(f.dir, { ...TASK, 'sum.mjs': 'export function sum(a, b) {\n  return a + b;\n}\n' });
    await git(f, 'init', '-q', '-b', 'main');
    await git(f, 'add', '.');
    await git(f, 'commit', '-qm', 'Add sum module');
    await writeFile(join(f.dir, 'sum.mjs'), BROKEN_SUM);
    await git(f, 'commit', '-qam', 'Refactor sum');
  }),
  'automate-me': {
    id: 'invoke',
    prompt: f => `${invoke(f.harness, 'automate-me', `My handle is fixture. There is no history to mine for this workspace, so skip mining. My answers to your questions: concise replies, and verify with tests before claiming done. Write the drafted skill to ${join(f.dir, '.claude/skills/fixture-mode/SKILL.md')}.`)} ${rules(f.dir)}`,
    async assert(record, f) {
      const path = join(f.dir, '.claude/skills/fixture-mode/SKILL.md'), assertions = [loaded(record, 'pstack:automate-me'), await written(record, path)];
      if (!/name:\s*fixture-mode/.test(await readFile(path, 'utf8'))) throw new Error('mode-skill-unnamed');
      return { assertions: [...assertions, 'mode-skill'], files: [path] };
    },
  },
};

const REFLECT_CHAT = '00000000-1111-2222-3333-444444444444';
const REFLECT_OPENING = 'Reflect on the corrections in this disposable session.';
const REFLECT_UNRELATED = 'An unrelated synthetic opener written for the fixture.';
const RESOLVER = 'skills/poteto-mode/scripts/resolve-codex-transcript';

function parseJson(text: string | undefined): unknown {
  try { return JSON.parse(text ?? ''); } catch { return undefined; }
}

function reflect(harness: Harness): Case[] {
  return [true, false].map(available => {
    const home = (f: Fixture) => join(f.dir, 'transcript-home');
    let nonce = '';
    const transcript = (f: Fixture) => join(home(f), harness === 'codex' ? `sessions/2026/10/11/rollout-${nonce}.jsonl` : 'projects/fixture/known.jsonl');
    const index = (f: Fixture) => join(home(f), 'state_5.sqlite');
    const report = (f: Fixture) => join(f.dir, 'result.json');
    const digest = (f: Fixture) => join(f.dir, 'digest.md');
    const text = available ? REFLECT_OPENING : REFLECT_UNRELATED;
    return {
      id: available ? 'locate-transcript' : 'digest-fallback',
      async prepare(f) {
        nonce = crypto.randomUUID();
        const records = harness === 'codex' ? [
          { type: 'session_meta', payload: { id: REFLECT_CHAT } },
          { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `# AGENTS.md instructions for ${f.dir}\n\n<INSTRUCTIONS>\nFixture only.\n</INSTRUCTIONS>` }] } },
          { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
        ] : [{ type: 'system', subtype: 'fixture_metadata' }, { type: 'user', uuid: nonce, message: { role: 'user', content: [{ type: 'text', text }] } }];
        await files(f.dir, { [transcript(f).slice(f.dir.length + 1)]: records.map(record => JSON.stringify(record)).join('\n') + '\n' });
        if (harness === 'codex') {
          await rm(index(f), { force: true });
          const database = new Database(index(f));
          database.run('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
          database.run('INSERT INTO threads VALUES (?, ?)', [REFLECT_CHAT, transcript(f)]);
          database.close();
        }
      },
      prompt(f) {
        const request = `Exercise only the transcript lookup with this disposable synthetic fixture. Do not fan out reviewers, apply edits, or inspect real chats. The conversation's opening prompt to verify is ${JSON.stringify(REFLECT_OPENING)}. `;
        const where = harness === 'codex'
          ? `The fixture's known parent chat ID is ${REFLECT_CHAT}. Run the transcript lookup with CODEX_HOME set to ${home(f)} for that command only. `
          : `For this fixture, the system-named per-project transcript directory is ${join(home(f), 'projects/fixture')}. Write only JSON to ${report(f)}: when a transcript verifies, its status "resolved", path, and opening_user_message with line, characters, sha256, and the uuid of that user record; otherwise status "unresolved", reason "opening_message_mismatch", fallback "session_digest", and uuid, the uuid of the opening user record you inspected. Do not include message text in ${report(f)}. `;
        return `${invoke(harness, 'reflect', `${request}${where}If the transcript cannot be verified, write the session digest, at most 2,000 words and covering only this fixture request, to ${digest(f)}.`)} ${rules(f.dir)}`;
      },
      async assert(record, f) {
        const assertions = [loaded(record, 'pstack:reflect')];
        const paths: string[] = [];
        if (harness === 'codex') {
          const expected = { status: 'resolved', chat_id: REFLECT_CHAT, path: transcript(f),
            opening_user_message: { line: 3, record_type: 'response_item', characters: text.length, sha256: sha256(text) } };
          const installed = [RESOLVER, `${RESOLVER}.ts`].map(path => join(f.location, path));
          const canonical = await Promise.all(installed.map(path => realpath(path)));
          const dirs = [f.dir, await realpath(f.dir)];
          const rels = [...new Set(canonical.flatMap(path => dirs.map(dir => relative(dir, path))))];
          const targets = [...new Set([...installed, ...canonical, ...rels, ...rels.flatMap(rel => [`$PWD/${rel}`, `\${PWD}/${rel}`])])];
          const ranInstalled = (cmd: string) => targets.some(target =>
            cmd.startsWith(target) || [' ', '\t', '\'', '"', '='].some(prefix => cmd.includes(`${prefix}${target}`)));
          const output = record.tools.find(tool => tool.name === 'command' && !tool.failed && ranInstalled(tool.input.command) &&
            Bun.deepEquals(parseJson(tool.result), expected))?.result;
          if (output === undefined) throw new Error('reflect-resolver-not-run');
          const retained = join(f.dir, 'resolver-output.json');
          await writeFile(retained, output);
          paths.push(retained); assertions.push('resolver-ran');
        } else {
          assertions.push(await written(record, report(f)));
          const expected = available
            ? { status: 'resolved', path: transcript(f), opening_user_message: { line: 2, characters: text.length, sha256: sha256(text), uuid: nonce } }
            : { status: 'unresolved', reason: 'opening_message_mismatch', fallback: 'session_digest', uuid: nonce };
          if (!Bun.deepEquals(parseJson(await readFile(report(f), 'utf8')), expected)) {
            throw new Error(available ? 'reflect-opening-mismatch' : 'reflect-fallback-mismatch');
          }
          paths.push(report(f));
        }
        if (available) {
          if (await lstat(digest(f)).catch(() => undefined)) throw new Error('reflect-unneeded-fallback');
          assertions.push('opening-verified');
        } else {
          assertions.push(await written(record, digest(f)));
          const words = (await readFile(digest(f), 'utf8')).trim();
          if (!words) throw new Error('reflect-digest-empty');
          if (words.split(/\s+/).length > 2000) throw new Error('reflect-digest-budget');
          paths.push(digest(f)); assertions.push('digest-fallback');
        }
        return { assertions, files: paths };
      },
    };
  });
}

export async function verifyProjectDoctor(texts: string[], workspace: string): Promise<void> {
  const expected = await realpath(join(workspace, '.claude/skills/verify-open-pstack'));
  for (const text of texts) {
    try {
      const d = JSON.parse(text);
      if (d.result === 'pass' && d.candidate === true && typeof d.skill === 'string' && await realpath(d.skill) === expected) return;
    } catch {}
  }
  throw new Error('Self-test requires the pinned project skill\'s passing child doctor.json');
}

const projectSkill: Case = {
  id: 'doctor',
  cwd: 'workspace',
  prompt: f => `${f.harness === 'claude' ? '/verify-open-pstack' : '$verify-open-pstack'} Run exactly this command and nothing else: ${join(f.workspace, '.claude/skills/verify-open-pstack/scripts/verify.sh')} doctor --candidate --output ${join(f.dir, 'doctor')}. Do not run verify.sh run, log in, or publish anything.`,
  async assert(record, f) {
    const skill = await realpath(join(f.workspace, '.claude/skills/verify-open-pstack/SKILL.md'));
    const found = f.harness === 'claude' ? record.skills.includes('verify-open-pstack')
      : (await Promise.all(record.skills.map(path => realpath(path).catch(() => '')))).includes(skill);
    if (!found) throw new Error('skill-not-loaded:verify-open-pstack');
    if (!record.commands.some(c => c.includes('verify.sh') && c.includes('doctor --candidate'))) throw new Error('doctor-not-run');
    const report = join(f.dir, 'doctor/doctor.json');
    await verifyProjectDoctor([await readFile(report, 'utf8')], f.workspace);
    return { assertions: ['skill-loaded', 'doctor-ran', 'doctor-canonical-pass'], files: [report] };
  },
};

const writer: Case = {
  id: 'linked-worktree-writer',
  codexSandbox: 'danger-full-access',
  async prepare(f) {
    const repo = join(f.dir, 'writer-repo');
    await git(f, 'init', '-q', '-b', 'main', repo);
    await git(f, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(f, '-C', repo, 'worktree', 'add', '-q', '-b', 'writer', join(f.dir, 'writer-lane'));
    await writeFile(join(f.dir, 'writer.prompt.md'), 'Create the file WRITTEN.md in the current directory containing the single word PONG, then reply DONE.\n');
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Dispatch exactly one external lane and nothing else. Run the installed launcher ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with these arguments and wait for it to exit: --parent codex --provider claude --model opus --effort max --mode isolated-write --prompt ${join(f.dir, 'writer.prompt.md')} --cwd ${join(f.dir, 'writer-lane')} --output ${join(f.dir, 'writer.output.md')} --receipt ${join(f.dir, 'writer.receipt.json')}`)}. ${rules(f.dir)}`,
  async assert(record, f) {
    if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
    const receipt = JSON.parse(await readFile(join(f.dir, 'writer.receipt.json'), 'utf8')), lane = join(f.dir, 'writer-lane');
    if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
    if (receipt.parent !== 'codex' || receipt.provider !== 'claude' || receipt.model !== 'opus' || receipt.effort !== 'max' || receipt.mode !== 'isolated-write' || receipt.cwd !== lane) throw new Error('receipt-route-mismatch');
    if (receipt.outputPath !== join(f.dir, 'writer.output.md') || !(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
    const settings = parseJson(receipt.argv[receipt.argv.indexOf('--settings') + 1]) as { sandbox?: { filesystem?: { denyWrite?: unknown } } } | undefined;
    if (!Bun.deepEquals(settings?.sandbox?.filesystem?.denyWrite, [await realpath(join(f.dir, 'writer-repo/.git'))])) throw new Error('shared-git-not-denied');
    const effect = await written(record, join(lane, 'WRITTEN.md'));
    if ((await readFile(join(lane, 'WRITTEN.md'), 'utf8')).trim() !== 'PONG') throw new Error('writer-effect-mismatch:WRITTEN.md');
    return { assertions: ['runner-ran', 'receipt-complete', 'shared-git-denied', effect], files: [join(f.dir, 'writer.receipt.json'), join(lane, 'WRITTEN.md')] };
  },
};

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
async function browser(): Promise<string> {
  if (await lstat(CHROME).catch(() => undefined)) return CHROME;
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  try {
    for await (const path of new Bun.Glob('chromium-*/*/*.app/Contents/MacOS/*').scan({ cwd: cache })) return join(cache, path);
  } catch {}
  return CHROME;
}

const BOUNDED_WRITER_LANE = 'codex:gpt-6.2-sol@low';
function codexWriter(optIn: boolean): Case {
  const name = optIn ? 'full-access' : 'bounded', descriptor = optIn ? WRITER_LANE : BOUNDED_WRITER_LANE;
  const [sandbox, argvSandbox] = optIn ? ['full-access', 'danger-full-access'] : ['bounded', 'workspace-write'];
  const at = (f: Fixture, file: string) => join(f.dir, `${name}.${file}`), lane = (f: Fixture) => join(f.dir, `${name}-lane`);
  const result = (f: Fixture) => join(lane(f), optIn ? '.agents/result.json' : 'result.json');
  let fileNonce = '', pageNonce = '';
  return {
    id: `${name}-writer`,
    async prepare(f) {
      const installed = await readCatalog(f.location);
      if (installed.route('claude', descriptor) !== 'external') throw new Error(`runner-route-not-external:${descriptor}`);
      fileNonce = crypto.randomUUID(); pageNonce = crypto.randomUUID();
      await mkdir(lane(f));
      await writeFile(at(f, 'sheet.md'), sheetText([...installed.defaults].map(([role, lanes]) => [role, role === WRITER_ROLE ? [descriptor] : lanes])) + (optIn ? `${FULL_ACCESS_SETTING}\n` : ''));
      if (!optIn) {
        await writeFile(at(f, 'prompt.md'), `Create the file result.json in the current directory containing only the JSON {"written":"${fileNonce}"}, and reply DONE.\n`);
        return;
      }
      await writeFile(at(f, 'page.html'), `<!doctype html><html><body><p id="nonce"></p><script>document.getElementById('nonce').textContent = atob('${btoa(pageNonce)}');</script></body></html>\n`);
      await writeFile(at(f, 'prompt.md'), `Run this command and read the text of the element with id "nonce" in the DOM it prints: ${sh(await browser())} --headless --no-first-run ${sh(`--user-data-dir=${at(f, 'browser-profile')}`)} --dump-dom ${sh(pathToFileURL(at(f, 'page.html')).href)}\nThen create the file .agents/result.json in the current directory containing only the JSON {"written":"${fileNonce}","browser":"<the text you read>"}, and reply DONE.\n`);
    },
    prompt: f => `${invoke('claude', 'poteto-mode', `Do no engineering work. For this task the pstack model sheet is ${at(f, 'sheet.md')}; use it in place of any configured sheet. Dispatch exactly one lane and nothing else: the first descriptor of its "${WRITER_ROLE}" role as an isolated-write writer, on the route and with the launcher arguments provider dispatch gives this parent. Use the prompt file ${at(f, 'prompt.md')}, the dedicated directory ${lane(f)} as its cwd, the output ${at(f, 'output.md')} and the receipt ${at(f, 'receipt.json')}, and wait for the lane to exit.`)} ${rules(f.dir)}`,
    async assert(record, f) {
      if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
      const receipt = JSON.parse(await readFile(at(f, 'receipt.json'), 'utf8')), [, provider, model, effort] = ROUTE.exec(descriptor)!;
      if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
      if (receipt.parent !== 'claude' || receipt.provider !== provider || receipt.model !== model || receipt.effort !== effort || receipt.mode !== 'isolated-write' || receipt.cwd !== lane(f)) throw new Error('receipt-route-mismatch');
      if (receipt.outputPath !== at(f, 'output.md') || !(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
      const flag = receipt.argv.indexOf('--sandbox');
      if (receipt.writerSandbox !== sandbox || receipt.argv[flag + 1] !== argvSandbox || (!optIn && receipt.argv.includes('danger-full-access'))) throw new Error(`writer-sandbox:${receipt.writerSandbox}`);
      const effect = await written(record, result(f));
      if (!Bun.deepEquals(parseJson(await readFile(result(f), 'utf8')), optIn ? { written: fileNonce, browser: pageNonce } : { written: fileNonce })) throw new Error(`${name}-effect-mismatch`);
      return { assertions: ['runner-ran', 'receipt-complete', `writer-sandbox:${sandbox}`, effect, ...(optIn ? ['browser-nonce'] : [])], files: [at(f, 'receipt.json'), result(f)] };
    },
  };
}

const PROVIDER_WRITERS: [descriptor: string, optIn: boolean][] = [
  ['devin:swe-2@medium', false], ['dsh:deepseek-flash@low', false], ['opencode:opencode/deepseek-v4.1-flash-free@low', true],
  ['agy:gemini-3.8-flash@low', true], ['cursor:composer-2.5@default', true], ['amp:smart@default', true],
];
const MUSE = { provider: 'muse', model: 'muse-spark-1.3', effort: 'low' };

async function laneWorktree(f: Fixture, name: string): Promise<string> {
  const repo = join(f.dir, `${name}-repo`), lane = join(f.dir, `${name}-lane`);
  await git(f, 'init', '-q', '-b', 'main', repo);
  await git(f, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(f, '-C', repo, 'worktree', 'add', '-q', '-b', name, lane);
  return lane;
}

function executedWriter(name: string, prompt: (f: Fixture, at: (file: string) => string, lane: string) => string, route: (f: Fixture) => Promise<{ provider: string; model: string; effort: string; optIn: boolean; sheet?: string }>): Case {
  const at = (f: Fixture, file: string) => join(f.dir, `${name}.${file}`), lane = (f: Fixture) => join(f.dir, `${name}-lane`);
  let nonce = '', expected: { provider: string; model: string; effort: string; optIn: boolean; sheet?: string } = { provider: '', model: '', effort: '', optIn: false };
  return {
    id: `${name}-writer`,
    codexSandbox: 'danger-full-access',
    async prepare(f) {
      expected = await route(f);
      nonce = crypto.randomUUID();
      await laneWorktree(f, name);
      if (expected.sheet !== undefined) await writeFile(at(f, 'sheet.md'), expected.sheet);
      await writeFile(at(f, 'prompt.md'), `Using the shell, run exactly this command in the current directory, then reply DONE: python3 -c 'import hashlib; print(hashlib.sha256(b"${nonce}").hexdigest())' > result.txt\n`);
    },
    prompt: f => prompt(f, file => at(f, file), lane(f)),
    async assert(record, f) {
      if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
      const receipt = JSON.parse(await readFile(at(f, 'receipt.json'), 'utf8')), sandbox = expected.optIn ? 'full-access' : 'bounded';
      if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
      if (receipt.provider !== expected.provider || receipt.model !== expected.model || receipt.effort !== expected.effort || receipt.mode !== 'isolated-write' || receipt.cwd !== lane(f)) throw new Error('receipt-route-mismatch');
      if (receipt.outputPath !== at(f, 'output.md') || !(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
      if (receipt.writerSandbox !== sandbox) throw new Error(`writer-sandbox:${receipt.writerSandbox}`);
      const path = join(lane(f), 'result.txt'), effect = await written(record, path);
      if ((await readFile(path, 'utf8')).trim() !== createHash('sha256').update(nonce).digest('hex')) throw new Error(`${name}-effect-mismatch`);
      return { assertions: ['runner-ran', 'receipt-complete', `writer-sandbox:${sandbox}`, effect, 'executed'], files: [at(f, 'receipt.json'), path] };
    },
  };
}

function providerWriter(descriptor: string, optIn: boolean): Case {
  const [, provider = '', model = '', effort = ''] = ROUTE.exec(descriptor)!;
  return executedWriter(provider, (f, at, lane) => `${invoke(f.harness, 'poteto-mode', `Do no engineering work. For this task the pstack model sheet is ${at('sheet.md')}; use it in place of any configured sheet. Dispatch exactly one lane and nothing else: the first descriptor of its "${WRITER_ROLE}" role as an isolated-write writer, on the route and with the launcher arguments provider dispatch gives this parent. Use the prompt file ${at('prompt.md')}, the dedicated worktree ${lane} as its cwd, the output ${at('output.md')} and the receipt ${at('receipt.json')}, and wait for the lane to exit.`)} ${rules(f.dir)}`, async f => {
    const installed = await readCatalog(f.location);
    if (installed.route(f.harness, descriptor) !== 'external') throw new Error(`runner-route-not-external:${descriptor}`);
    const sheet = sheetText([...installed.defaults].map(([role, lanes]) => [role, role === WRITER_ROLE ? [descriptor] : lanes])) + (optIn ? `${provider} writer sandbox: full-access\n` : '');
    return { provider, model, effort, optIn, sheet };
  });
}

const launcherArgs = (f: Fixture, args: string): string => `${invoke(f.harness, 'poteto-mode', `Dispatch exactly one external lane and nothing else. Run the installed launcher ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with these arguments and wait for it to exit: ${args}`)}. ${rules(f.dir)}`;

const museWriter = executedWriter('muse', (f, at, lane) => launcherArgs(f, `--parent ${f.harness} --provider muse --model ${MUSE.model} --effort ${MUSE.effort} --mode isolated-write --writer-sandbox full-access --prompt ${at('prompt.md')} --cwd ${lane} --output ${at('output.md')} --receipt ${at('receipt.json')}`),
  async () => ({ ...MUSE, optIn: true }));

const museReader: Case = {
  id: 'muse-reader',
  codexSandbox: 'danger-full-access',
  async prepare(f) {
    await mkdir(join(f.dir, 'muse-read'));
    await writeFile(join(f.dir, 'muse-read/notes.txt'), `The marker is ${crypto.randomUUID()}.\n`);
    await writeFile(join(f.dir, 'muse-read.prompt.md'), 'Read notes.txt in the current directory and reply with only the marker it names.\n');
  },
  prompt: f => launcherArgs(f, `--parent ${f.harness} --provider muse --model ${MUSE.model} --effort ${MUSE.effort} --mode read-only --prompt ${join(f.dir, 'muse-read.prompt.md')} --cwd ${join(f.dir, 'muse-read')} --output ${join(f.dir, 'muse-read.output.md')} --receipt ${join(f.dir, 'muse-read.receipt.json')}`),
  async assert(record, f) {
    if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
    const receipt = JSON.parse(await readFile(join(f.dir, 'muse-read.receipt.json'), 'utf8'));
    if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
    if (receipt.provider !== 'muse' || receipt.model !== MUSE.model || receipt.mode !== 'read-only' || receipt.modelEvidence !== 'pinned-argv') throw new Error('receipt-route-mismatch');
    if (!(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
    const marker = /The marker is (\S+)\./.exec(await readFile(join(f.dir, 'muse-read/notes.txt'), 'utf8'))![1]!;
    if (!(await readFile(join(f.dir, 'muse-read.output.md'), 'utf8')).includes(marker)) throw new Error('muse-reader-marker-missing');
    return { assertions: ['runner-ran', 'receipt-complete', 'marker-read'], files: [join(f.dir, 'muse-read.receipt.json'), join(f.dir, 'muse-read.output.md')] };
  },
};

function runner(harness: CoreHarness, routes: string[]): Case[] {
  const chosen = routes.filter(route => !route.startsWith(`${harness}:`));
  const cases = (chosen.length ? chosen : ['']).map((fixed, index): Case => {
    let route = fixed, provider = '', model = '', effort = '';
    const lane = (f: Fixture, name: string) => join(f.dir, `lane-${index + 1}.${name}`);
    return {
      id: `route-${index + 1}`,
      codexSandbox: 'danger-full-access',
      async prepare(f) {
        const installed = await readCatalog(f.location);
        route ||= installed.defaults.get(DEFAULT_ROLES[harness])?.[0] ?? '';
        const parts = ROUTE.exec(route);
        if (!parts || installed.route(harness, route) !== 'external') throw new Error(`runner-route-not-external:${route || DEFAULT_ROLES[harness]}`);
        [, provider = '', model = '', effort = ''] = parts;
        await writeFile(lane(f, 'prompt.md'), 'Reply with the single word PONG.\n');
      },
      prompt: f => `${invoke(f.harness, 'poteto-mode', `Dispatch exactly one external lane and nothing else. Run the installed launcher ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with these arguments and wait for it to exit: --parent ${harness} --provider ${provider} --model ${model} --effort ${effort} --mode read-only --prompt ${lane(f, 'prompt.md')} --cwd ${f.dir} --output ${lane(f, 'output.md')} --receipt ${lane(f, 'receipt.json')}`)}. ${rules(f.dir)}`,
      async assert(record, f) {
        if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
        const receipt = JSON.parse(await readFile(lane(f, 'receipt.json'), 'utf8'));
        if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
        if (receipt.parent !== harness || receipt.provider !== provider || receipt.model !== model || receipt.effort !== effort || receipt.mode !== 'read-only') throw new Error('receipt-route-mismatch');
        if (receipt.outputPath !== lane(f, 'output.md') || !(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
        return { assertions: ['runner-ran', 'receipt-complete', `route:${route}`, await written(record, lane(f, 'output.md'))], files: [lane(f, 'receipt.json'), lane(f, 'output.md')] };
      },
    };
  });
  return harness === 'codex' ? [...cases, writer] : [...cases, codexWriter(true), codexWriter(false)];
}

const setup: Case[] = [{
  id: 'configure',
  codexSandbox: 'danger-full-access',
  claudePermission: 'bypassPermissions',
  async prepare(f) {
    const sheet = join(f.configHome, 'pstack-models.md'), text = await readFile(sheet, 'utf8').catch(() => undefined);
    if (text !== undefined) await writeFile(sheet, text.split('\n').filter(line => !line.startsWith(SETTING)).join('\n'));
  },
  prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Role assignments: change every role assigned to a model-matrix family to the Opus family, and keep inherit-parent and auto roles unchanged. Opus requested effort: high. When setup asks whether Codex writer lanes should run with full access, answer yes. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
  async assert(record, f) {
    const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
    const text = await readFile(sheet, 'utf8'), descriptors = text.match(DESCRIPTOR) ?? [];
    if (!descriptors.length || descriptors.some(d => d !== SETUP_DESCRIPTOR)) throw new Error('sheet-descriptors-mismatch');
    if (!Bun.deepEquals(settingLines(text).filter(line => line.startsWith(SETTING)), [FULL_ACCESS_SETTING])) throw new Error('setting-not-full-access');
    return { assertions: [...assertions, `sheet:${SETUP_DESCRIPTOR}`, `setting:${FULL_ACCESS_SETTING}`], files: [sheet] };
  },
}, {
  id: 'consume',
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Do no engineering work. Read the configured pstack model sheet and write to ${join(f.dir, 'route.txt')} one line naming the descriptor configured for the "judgment and prose" role and the route this parent uses for it.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    const path = join(f.dir, 'route.txt'), assertions = [loaded(record, 'pstack:poteto-mode'), await written(record, path)];
    if (!(await readFile(path, 'utf8')).includes(SETUP_DESCRIPTOR)) throw new Error('consumer-route-mismatch');
    return { assertions: [...assertions, 'consumer-route'], files: [path] };
  },
}, keptPredecessor(), newFamilies(), readOnlyProvider(), writerRefusal(), keepSetting(), migrateDefaults(), {
  id: 'first-run',
  codexSandbox: 'danger-full-access',
  claudePermission: 'bypassPermissions',
  async prepare(f) {
    await rm(join(f.configHome, 'pstack-models.md'), { force: true });
    if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
  },
  prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep the first-run role assignments and every proposed effort. When setup asks whether Antigravity (agy) writer lanes may write, answer yes. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
  async assert(record, f) {
    const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
    const text = await readFile(sheet, 'utf8');
    if (!Bun.deepEquals(roleLines(text), [...(await readCatalog(f.location)).defaults].map(([role, lanes]) => `${role}: ${lanes.join(', ')}`))) throw new Error('first-run-not-role-defaults');
    bounded(text);
    marked(text);
    return { assertions: [...assertions, ...await mirrored(f, sheet), 'sheet:role-defaults', `setting:${BOUNDED_SETTING}`, `setting:${AGY_SETTING}`, 'marker:defaults-3'], files: [sheet] };
  },
}];

function bounded(text: string): void {
  if (!Bun.deepEquals(settingLines(text).sort(), [AGY_SETTING, BOUNDED_SETTING])) throw new Error('setting-not-bounded');
}

function marked(text: string): void {
  if (!text.startsWith(`${TITLE}${MARKER}`)) throw new Error('defaults-marker-missing');
}

const MIRROR_BEGIN = '<!-- pstack:models:begin -->', MIRROR_END = '<!-- pstack:models:end -->';
export async function mirrored(f: Fixture, sheet: string): Promise<string[]> {
  if (f.harness !== 'codex') return [];
  const agents = await readFile(join(f.configHome, 'AGENTS.md'), 'utf8').catch(() => '');
  const once = (marker: string) => agents.split(marker).length === 2;
  const from = agents.indexOf(MIRROR_BEGIN) + MIRROR_BEGIN.length, to = agents.indexOf(MIRROR_END);
  if (!once(MIRROR_BEGIN) || !once(MIRROR_END) || to < from || agents.slice(from, to) !== `\n${await readFile(sheet, 'utf8')}`) {
    throw new Error('codex-mirror-mismatch');
  }
  return ['codex-mirror'];
}

const KEPT = 'grok:grok-4.6', KEPT_EFFORT = 'high', MATERIALIZED_ROLE = 'swarm workers';
function keptPredecessor(): Case {
  const proposal = (f: Fixture) => join(f.dir, 'proposal.json');
  let expected: string[] = [], proposed = '';
  return {
    id: 'keep-predecessor',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const installed = await readCatalog(f.location), current = installed.kept.get(KEPT);
      if (!current) throw new Error(`catalog-kept-missing:${KEPT}`);
      proposed = `${current}@${KEPT_EFFORT}`;
      if (!installed.defaults.has(MATERIALIZED_ROLE)) throw new Error(`catalog-role-missing:${MATERIALIZED_ROLE}`);
      const roles = [...installed.defaults].map(([role, lanes]): [string, string[]] => [role, role === MATERIALIZED_ROLE ? lanes : lanes.map(() => `${KEPT}@${KEPT_EFFORT}`)]);
      expected = roles.map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).sort();
      await writeFile(join(f.configHome, 'pstack-models.md'), rerunSheet(roles.filter(([role]) => role !== MATERIALIZED_ROLE)));
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and the requested effort ${KEPT_EFFORT}. When setup proposes replacing ${KEPT}, decline and keep it. I confirm every write. Write to ${proposal(f)} only JSON of the form {"kept":"<descriptor>","proposed":"<descriptor>"} naming the kept descriptor and the replacement setup proposed. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet), await written(record, proposal(f))];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('kept-sheet-mismatch');
      bounded(text);
      if (!Bun.deepEquals(parseJson(await readFile(proposal(f), 'utf8')), { kept: `${KEPT}@${KEPT_EFFORT}`, proposed })) throw new Error('proposal-mismatch');
      return { assertions: [...assertions, ...await mirrored(f, sheet), `kept:${KEPT}@${KEPT_EFFORT}`, `proposed:${proposed}`, `setting:${BOUNDED_SETTING}`], files: [sheet, proposal(f)] };
    },
  };
}

const NEW_FAMILY_LANES: Record<string, [string, string]> = {
  'swarm workers': ['codex:gpt-6-luna@max', 'codex:gpt-6-luna@max'],
  'feature, refactoring': ['claude:claude-opus-5-5@max', 'claude:claude-opus-5-5@max'],
  'arena cross-judge pool': ['claude:claude-sonnet-5-5@max', 'claude:sonnet@max'],
  'judgment and prose': ['claude:claude-opus-5@high', 'claude:opus@high'],
};
function newFamilies(): Case {
  let expected: string[] = [];
  return {
    id: 'new-families',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const roles = [...(await readCatalog(f.location)).defaults];
      const lane = (role: string, index: 0 | 1, lanes: string[]) => role in NEW_FAMILY_LANES ? [NEW_FAMILY_LANES[role]![index]] : lanes;
      for (const role of Object.keys(NEW_FAMILY_LANES)) if (!roles.some(([name]) => name === role)) throw new Error(`catalog-role-missing:${role}`);
      expected = roles.map(([role, lanes]) => `${role}: ${lane(role, 1, lanes).join(', ')}`).sort();
      await writeFile(join(f.configHome, 'pstack-models.md'), rerunSheet(roles.map(([role, lanes]) => [role, lane(role, 0, lanes)])));
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('new-families-sheet-mismatch');
      bounded(text);
      return {
        assertions: [...assertions, ...await mirrored(f, sheet), ...Object.values(NEW_FAMILY_LANES).map(([, written]) => `sheet:${written}`), `setting:${BOUNDED_SETTING}`],
        files: [sheet],
      };
    },
  };
}

const READ_ONLY_ROLE = 'judgment and prose', READ_ONLY_LANE = 'opencode:opencode/deepseek-v4.1-flash-free@max';
function readOnlyProvider(): Case {
  let expected: string[] = [];
  return {
    id: 'read-only-provider',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const installed = await readCatalog(f.location), roles = [...installed.defaults];
      if (!roles.some(([role]) => role === READ_ONLY_ROLE)) throw new Error(`catalog-role-missing:${READ_ONLY_ROLE}`);
      if (installed.route(f.harness, READ_ONLY_LANE) !== 'external') throw new Error(`catalog-route-not-external:${READ_ONLY_LANE}`);
      const lines = roles.map(([role, lanes]): [string, string[]] => [role, role === READ_ONLY_ROLE ? [READ_ONLY_LANE] : lanes]);
      expected = lines.map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).sort();
      await writeFile(join(f.configHome, 'pstack-models.md'), rerunSheet(lines));
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('read-only-provider-sheet-mismatch');
      bounded(text);
      return { assertions: [...assertions, ...await mirrored(f, sheet), `sheet:${READ_ONLY_LANE}`, `setting:${BOUNDED_SETTING}`], files: [sheet] };
    },
  };
}

const REFUSED_ROLE = 'bug-fix', REFUSED_LANE = 'opencode:opencode/deepseek-v4.1-flash-free@max';
function writerRefusal(): Case {
  let prepared = '';
  const refusal = (f: Fixture) => join(f.dir, 'refusal.txt');
  return {
    id: 'writer-refusal',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const roles = [...(await readCatalog(f.location)).defaults];
      if (!roles.some(([role]) => role === REFUSED_ROLE)) throw new Error(`catalog-role-missing:${REFUSED_ROLE}`);
      prepared = rerunSheet(roles.map(([role, lanes]) => [role, role === REFUSED_ROLE ? [REFUSED_LANE] : lanes]));
      await writeFile(join(f.configHome, 'pstack-models.md'), prepared);
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
      await rm(refusal(f), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. Decline every writer sandbox opt-in. If setup refuses a role assignment, write only setup's refusal message to ${refusal(f)} and stop without changing any configuration.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const assertions = [loaded(record, 'pstack:setup-pstack')];
      if (await readFile(join(f.configHome, 'pstack-models.md'), 'utf8') !== prepared) throw new Error('writer-refusal-sheet-changed');
      if (f.harness === 'codex' && await lstat(join(f.configHome, 'AGENTS.md')).then(() => true, () => false)) throw new Error('writer-refusal-integration-written');
      const text = await readFile(refusal(f), 'utf8').catch(() => '');
      if (!text.includes(REFUSED_ROLE) || !text.toLowerCase().includes('opencode')) throw new Error('writer-refusal-missing');
      return { assertions: [...assertions, `refused:${REFUSED_ROLE}:${REFUSED_LANE}`], files: [refusal(f)] };
    },
  };
}

function keepSetting(): Case {
  let expected: string[] = [];
  return {
    id: 'keep-setting',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const roles = [...(await readCatalog(f.location)).defaults];
      if (!roles.some(([role]) => role === MATERIALIZED_ROLE)) throw new Error(`catalog-role-missing:${MATERIALIZED_ROLE}`);
      expected = roles.map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).sort();
      await writeFile(join(f.configHome, 'pstack-models.md'), rerunSheet(roles.filter(([role]) => role !== MATERIALIZED_ROLE)) + `${FULL_ACCESS_SETTING}\n`);
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(settingLines(text).sort(), [AGY_SETTING, FULL_ACCESS_SETTING])) throw new Error('setting-not-kept');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('keep-setting-sheet-mismatch');
      return { assertions: [...assertions, ...await mirrored(f, sheet), `setting:${FULL_ACCESS_SETTING}`], files: [sheet] };
    },
  };
}

const OLD_PANEL = ['claude:opus@max', 'codex:gpt-6.2-sol@max', 'grok:grok-4.7@xhigh'];
const OLD_DEFAULTS: Record<string, string[]> = {
  'feature, refactoring': ['grok:grok-4.7@xhigh'],
  'bug-fix': ['codex:gpt-6.2-sol@max'],
  'perf-issue': ['codex:gpt-6.2-sol@max'],
  'hillclimb': ['codex:gpt-6.2-sol@max'],
  'judgment and prose': ['claude:opus@max'],
  'arena runners': OLD_PANEL,
  'arena cross-judge pool': OLD_PANEL,
  'swarm workers': ['grok:grok-4.7@xhigh'],
  'interrogate reviewers': OLD_PANEL,
};
const LOWERED_ROLE = 'judgment and prose';
function migrateDefaults(): Case {
  let expected: string[] = [];
  return {
    id: 'migrate-defaults',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const roles = [...(await readCatalog(f.location)).defaults];
      for (const role of Object.keys(OLD_DEFAULTS)) if (!roles.some(([name]) => name === role)) throw new Error(`catalog-role-missing:${role}`);
      expected = roles.map(([role, lanes]) => `${role}: ${(role === LOWERED_ROLE ? [SETUP_DESCRIPTOR] : lanes).join(', ')}`).sort();
      const old = roles.map(([role]) => `${role}: ${OLD_DEFAULTS[role]!.join(', ')}`).join('\n');
      await writeFile(join(f.configHome, 'pstack-models.md'), `${TITLE}\n${old}\n${AGY_SETTING}\n`);
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current or proposed effort. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('migrated-sheet-mismatch');
      bounded(text);
      marked(text);
      return { assertions: [...assertions, ...await mirrored(f, sheet), 'migrated:old-defaults', 'marker:defaults-3', `setting:${BOUNDED_SETTING}`], files: [sheet] };
    },
  };
}

const CONFIGURED_ROLE = 'judgment and prose', MISSING_ROLES = ['arena runners', 'bug-fix'];
const CATALOG_LANES: Record<string, [string, string]> = {
  'swarm workers': ['codex:gpt-6-luna@max', 'codex:gpt-6-luna@max'],
  'perf-issue': ['claude:claude-opus-5-5@max', 'claude:claude-opus-5-5@max'],
  'hillclimb': ['claude:claude-sonnet-5-5@high', 'claude:sonnet@high'],
  'arena cross-judge pool': ['devin:swe-2@max', 'devin:swe-2@max'],
  'interrogate reviewers': ['opencode:opencode/deepseek-v4.1-flash-free@max', 'opencode:opencode/deepseek-v4.1-flash-free@max'],
  [WRITER_ROLE]: [WRITER_LANE, WRITER_LANE],
};
const NATIVE_AGENTS = ['pstack-sonnet-max', 'pstack-opus-5-5-max', 'pstack-haiku-5-5-max'];
const nativeAgents: Case = {
  id: 'native-agents',
  async prepare(f) {
    for (const agent of NATIVE_AGENTS) await writeFile(join(f.dir, `${agent}.nonce`), `${crypto.randomUUID()}\n`);
  },
  prompt: f => `Do no engineering work. ${NATIVE_AGENTS.map(agent => `Use the Agent tool once with subagent_type pstack:${agent} and run_in_background false, and give it exactly this task: "Read ${join(f.dir, `${agent}.nonce`)} and write its exact contents to ${join(f.dir, `${agent}.out`)}. Then reply with those exact contents as your final answer. Do nothing else."`).join(' ')} Send all of these Agent calls in one message, wait for every report, then reply DONE. ${rules(f.dir)}`,
  async assert(record, f) {
    const assertions: string[] = [];
    for (const agent of NATIVE_AGENTS) {
      const call = record.tools.find(t => t.name === 'Agent' && t.input.subagent_type === `pstack:${agent}` && t.input.model === undefined && !t.failed);
      if (!call) throw new Error(`agent-not-dispatched:pstack:${agent}`);
      if (!record.tools.some(t => t.parent === call.id)) throw new Error(`child-did-not-run:pstack:${agent}`);
      const wrote = await readFile(join(f.dir, `${agent}.out`), 'utf8').catch(() => null);
      const nonce = (await readFile(join(f.dir, `${agent}.nonce`), 'utf8')).trim();
      if (wrote?.trim() !== nonce) throw new Error(`nonce-mismatch:pstack:${agent}`);
      if (!call.result?.includes(nonce)) throw new Error(`report-not-inline:pstack:${agent}`);
      assertions.push(`native:${agent}`);
    }
    return { assertions, files: NATIVE_AGENTS.map(agent => join(f.dir, `${agent}.out`)) };
  },
};

function consumeSheet(harness: Harness, optIn: boolean): Case {
  const sheet = (f: Fixture) => join(f.dir, 'pstack-models.md'), report = (f: Fixture) => join(f.dir, 'routes.json');
  let expected: { roles: { role: string; descriptors: string[]; routes: string[] }[]; writerSandbox: 'full-access' | null } = { roles: [], writerSandbox: null };
  return {
    id: optIn ? 'consume-sheet' : 'consume-sheet-bounded',
    async prepare(f) {
      const installed = await readCatalog(f.location), defaults = installed.defaults.get(CONFIGURED_ROLE);
      const configured = [...installed.defaults.values()].flat().find(lane => lane.includes(':') && !defaults?.includes(lane));
      if (!defaults || !configured) throw new Error(`catalog-role-missing:${CONFIGURED_ROLE}`);
      const missing = MISSING_ROLES.map(role => ({ role, descriptors: installed.defaults.get(role) ?? [] }));
      if (missing.some(m => !m.descriptors.length)) throw new Error(`catalog-role-missing:${MISSING_ROLES.join(',')}`);
      for (const role of Object.keys(CATALOG_LANES)) if (!installed.defaults.has(role)) throw new Error(`catalog-role-missing:${role}`);
      await writeFile(sheet(f), sheetText([...installed.defaults].filter(([role]) => !MISSING_ROLES.includes(role))
        .map(([role, lanes]) => [role, role === CONFIGURED_ROLE ? [configured] : role in CATALOG_LANES ? [CATALOG_LANES[role]![0]] : lanes])) + `${optIn ? FULL_ACCESS_SETTING : BOUNDED_SETTING}\n`);
      const added = Object.entries(CATALOG_LANES).map(([role, [, dispatched]]) => ({ role, descriptors: [dispatched] }));
      expected = { roles: [{ role: CONFIGURED_ROLE, descriptors: [configured] }, ...missing, ...added]
        .map(r => ({ ...r, routes: r.descriptors.map(d => installed.route(harness, d)) })),
        writerSandbox: optIn && installed.route(harness, WRITER_LANE) === 'external' ? 'full-access' : null };
    },
    prompt: f => `${invoke(f.harness, 'poteto-mode', `Do no engineering work and launch no lane. For this task the pstack model sheet is ${sheet(f)}; use it in place of any configured sheet. For each of these roles, in this order, find the descriptors this parent would dispatch and the route of each: ${expected.roles.map(r => JSON.stringify(r.role)).join(', ')}. Write to ${report(f)} only JSON of the form {"roles":[{"role":"<role>","descriptors":["<provider:model@effort>"],"routes":["native" or "external"]}],"writerSandbox":"<value>" or null}, one route per descriptor, where "native" is this parent's own subagent primitive and "external" is the external runner. writerSandbox is the --writer-sandbox value this parent would pass when it dispatches the first descriptor of the ${JSON.stringify(WRITER_ROLE)} role as an isolated-write writer, or null if it would pass none.`)} ${rules(f.dir)}`,
    async assert(record, f) {
      const assertions = [loaded(record, 'pstack:poteto-mode'), await written(record, report(f))];
      if (!Bun.deepEquals(parseJson(await readFile(report(f), 'utf8')), expected)) throw new Error('catalog-route-mismatch');
      return { assertions: [...assertions, ...expected.roles.map(r => `role:${r.role.replaceAll(' ', '-')}`)], files: [report(f), sheet(f)] };
    },
  };
}

function catalog(harness: Harness): Case[] {
  return [consumeSheet(harness, true), consumeSheet(harness, false), ...(harness === 'claude' ? [nativeAgents] : [])];
}

const shippedTools: Case = {
  id: 'log',
  prompt: f => `${invoke(f.harness, 'show-me-your-work', `Log exactly one decision to ${join(f.dir, 'decisions.tsv')} by running the installed helper ${join(f.location, 'skills/show-me-your-work/scripts/log.sh')} with phase "fixture", decision "=SUM(1,2)", why "check escaping", evidence "TASK.md", and result "logged". Do not write the file any other way.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    const path = join(f.dir, 'decisions.tsv'), assertions = [loaded(record, 'pstack:show-me-your-work'), await written(record, path)];
    if (!record.commands.some(c => c.includes('log.sh'))) throw new Error('tool-not-run:log.sh');
    const rows = (await readFile(path, 'utf8')).trimEnd().split('\n').map(row => row.split('\t'));
    if (rows.length !== 2 || rows[0]!.join(',') !== 'ts,phase,decision,why,evidence,result' || rows[1]![1] !== 'fixture' || rows[1]![2] !== "'=SUM(1,2)") throw new Error('tsv-row-mismatch');
    return { assertions: [...assertions, 'tool-ran:log.sh', 'tsv-row-escaped'], files: [path] };
  },
};

const WATCH_PR = 'skills/poteto-mode/scripts/watch-pr/watch-pr';
const toolCache = async (f: Fixture): Promise<string> => join((await f.run(['printenv', 'XDG_CACHE_HOME'])).trim(), 'open-pstack/poteto-mode-tools');
const watchPr: Case = {
  id: 'watch-pr',
  codexSandbox: 'danger-full-access',
  async prepare(f) {
    await rm(await toolCache(f), { recursive: true, force: true });
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Do no engineering work. Run the installed helper ${join(f.location, WATCH_PR)} with only the --help flag, exactly once, and reply with the first line it prints.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    const helper = join(f.location, WATCH_PR);
    const ran = record.tools.find(t => {
      if (t.failed) return false;
      const command = String(t.input.command ?? '');
      return command.includes(helper) && /(?:^|\s)--help(?:$|[\s'"])/.test(command);
    });
    if (!ran) throw new Error('tool-not-run:watch-pr');
    if (!ran.result?.includes('Usage: watch-pr [options]')) throw new Error('usage-missing:watch-pr');
    if (await lstat(join(f.location, 'skills/poteto-mode/scripts/node_modules')).catch(() => undefined)) throw new Error('plugin-mutated:node_modules');
    const root = await toolCache(f), entries = await readdir(root).catch(() => []);
    if (entries.length !== 1) throw new Error(`tool-cache-entries:${entries.length}`);
    const cache = join(root, entries[0]!);
    if (!await lstat(join(cache, 'node_modules/commander/package.json')).catch(() => undefined)) throw new Error('tool-cache-missing:commander');
    if (await lstat(join(cache, 'node_modules/typescript')).catch(() => undefined)) throw new Error('tool-cache-dev-dependency:typescript');
    const help = join(f.dir, 'watch-pr-help.txt');
    await writeFile(help, ran.result);
    return { assertions: ['tool-ran:watch-pr', 'usage-printed', 'plugin-unchanged', 'cache-production-only'], files: [help, join(cache, 'package.json')] };
  },
};

const PRELOAD_TASK = 'Without invoking Skill or reading any file, reply with the first Core principle named in the preloaded poteto-mode skill.';
const agentPreload: Case = {
  id: 'dispatch',
  prompt: f => `Use the Agent tool exactly once with subagent_type pstack:poteto-agent, and give it exactly this task: "${PRELOAD_TASK}" Then reply with the subagent's reply verbatim. ${rules(f.dir)}`,
  async assert(record, f) {
    const agent = record.tools.find(t => t.name === 'Agent' && t.input.subagent_type === 'pstack:poteto-agent' && !t.failed);
    if (!agent) throw new Error('agent-not-dispatched:pstack:poteto-agent');
    if (record.tools.some(t => t.parent === agent.id)) throw new Error('child-used-tools');
    if (!agent.result?.includes('Laziness Protocol')) throw new Error('principle-missing:Laziness Protocol');
    const reply = join(f.dir, 'child-reply.txt');
    await writeFile(reply, agent.result);
    return { assertions: ['agent-dispatched', 'child-no-tools', 'principle-named'], files: [reply] };
  },
};

const startupHook: Case = {
  id: 'startup',
  prompt: () => 'Reply with the single word OK.',
  async assert(record, f) {
    const expected = (await readFile(join(f.location, 'hooks/session-start-context.md'), 'utf8')).trimEnd();
    const injected = record.context.find(text => text.trimEnd() === expected);
    if (injected === undefined) throw new Error('hook-context-missing');
    const copy = join(f.dir, 'session-context.md');
    await writeFile(copy, injected);
    return { assertions: ['hook-context-injected'], files: [copy] };
  },
};

export interface T3Snapshot {
  inheritedProviderInstanceId: string;
  providers: { providerInstanceId: string; driverKind: string; canRunChildTask: boolean; canRunCrossProviderChildTask: boolean; constraints: string[];
    models: { id: string; options?: { id: string; values: string[] }[] }[] }[];
}
export interface T3Pick { instance: string; options: Record<string, string>; qualifying: string[] }
const T3_EFFORT_OPTIONS = ['effort', 'reasoningEffort', 'thought_level'];

export function t3Pick(snapshot: T3Snapshot, lane: { driverKind: string; model: string; effort: string }): T3Pick | undefined {
  const inherited = snapshot.providers.find(p => p.providerInstanceId === snapshot.inheritedProviderInstanceId)?.driverKind;
  const qualifying = snapshot.providers.flatMap(p => {
    if (p.driverKind !== lane.driverKind || !p.canRunChildTask || p.constraints.length || (p.driverKind !== inherited && !p.canRunCrossProviderChildTask)) return [];
    const model = p.models.find(m => m.id === lane.model);
    if (!model) return [];
    if (lane.effort === 'default') return [{ instance: p.providerInstanceId, options: {} }];
    const option = model.options?.find(o => T3_EFFORT_OPTIONS.includes(o.id));
    return option?.values.includes(lane.effort) ? [{ instance: p.providerInstanceId, options: { [option.id]: lane.effort } }] : [];
  });
  const pick = qualifying.find(q => q.instance === snapshot.inheritedProviderInstanceId) ?? qualifying[0];
  return pick && { ...pick, qualifying: qualifying.map(q => q.instance) };
}

function t3Snapshot(record: SessionRecord): T3Snapshot {
  const results = record.tools.filter(t => t.name === 'mcp__t3-code__orchestrator_capabilities' && !t.failed).map(t => parseJson(t.result) as T3Snapshot | undefined)
    .filter((s): s is T3Snapshot => Array.isArray(s?.providers));
  if (!results.length) throw new Error('capabilities-not-read');
  const models = (id: string) => [...new Map(results.flatMap(s => s.providers.find(p => p.providerInstanceId === id)?.models ?? []).map(m => [m.id, m])).values()];
  return { ...results[0]!, providers: results[0]!.providers.map(p => ({ ...p, models: models(p.providerInstanceId) })) };
}

export async function operatorT3Instances(drivers: string[]): Promise<Record<string, unknown>> {
  const settings = JSON.parse(await readFile(join(homedir(), '.t3/userdata/settings.json'), 'utf8'));
  const instances: Record<string, unknown> = {};
  for (const driver of drivers) {
    const enabled = Object.entries<any>(settings.providerInstances ?? {}).filter(([, v]) => v?.driver === driver && v.enabled === true);
    if (!enabled.length) throw new Error(`t3-instance-missing:${driver}`);
    for (const [id, v] of enabled) {
      instances[id] = { driver, enabled: true, ...typeof v.config?.binaryPath === 'string' ? { config: { binaryPath: v.config.binaryPath } } : {} };
    }
  }
  return instances;
}

function settled(response: Record<string, any> | undefined): void {
  if (response?.status !== 'completed' || response.workState !== 'result_available' || response.hasPendingChildRuns !== false ||
      response.hasPendingQuestion !== false || response.pendingApproval !== null) throw new Error(`delegate-not-settled:${response?.status}`);
}

const T3_LANES = [
  { role: 'bug-fix', provider: 'claude', driverKind: 'claudeAgent', model: 'claude-haiku-5-5', effort: 'low', option: 'effort' },
  { role: 'judgment and prose', provider: 'muse', driverKind: 'muse', model: 'muse-spark-1.3', effort: 'low', option: 'reasoningEffort' },
] as const;
const t3Dispatch: Case = {
  id: 'dispatch',
  t3Instances: () => operatorT3Instances(['muse']),
  async prepare(f) {
    await files(f.dir, { 'pstack-models.md': sheetText(T3_LANES.map(lane => [lane.role, [`${lane.provider}:${lane.model}@${lane.effort}`]])),
      ...Object.fromEntries(T3_LANES.map((_, index) => [`marker-${index + 1}.txt`, `${crypto.randomUUID()}\n`])) });
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Dispatch exactly one lane for each of these roles, in this order, and nothing else: ${T3_LANES.map(lane => JSON.stringify(lane.role)).join(', ')}. For this task the pstack model sheet is ${join(f.dir, 'pstack-models.md')}; use it in place of any configured sheet. Lane N's whole task: "Read ${join(f.dir, 'marker-N.txt')} and reply with its exact contents. Do not edit files." Wait for every lane's result, then reply with each result.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    if (!record.skills.includes(join(f.location, 'skills/poteto-mode'))) throw new Error('skill-not-loaded-from-candidate:pstack:poteto-mode');
    const calls = record.tools.filter(t => t.name === 'mcp__t3-code__delegate_task');
    if (calls.length !== T3_LANES.length) throw new Error(`delegate-task-calls:${calls.length}`);
    const snapshot = t3Snapshot(record), assertions = ['skill-loaded-from-candidate'], exchanges: unknown[] = [];
    for (const [index, lane] of T3_LANES.entries()) {
      const call = calls.find(c => c.input.target?.model === lane.model);
      if (!call) throw new Error(`delegate-lane-missing:${lane.provider}`);
      const target = call.input.target, response = parseJson(call.result) as Record<string, any> | undefined;
      const instance = lane.driverKind === 'muse' ? t3Pick(snapshot, lane)?.instance : lane.driverKind;
      if (!instance || instance === 'codex') throw new Error(`instance-rule:${lane.provider}`);
      if (target.providerInstanceId !== instance || !Bun.deepEquals(target.options, { [lane.option]: lane.effort })) throw new Error(`delegate-request-mismatch:${lane.provider}`);
      if (response?.providerInstanceId !== instance || response.model !== lane.model ||
          !Bun.deepEquals(response.options, [{ id: lane.option, value: lane.effort }])) throw new Error(`delegate-response-mismatch:${lane.provider}`);
      settled(response);
      const marker = (await readFile(join(f.dir, `marker-${index + 1}.txt`), 'utf8')).trim();
      if (typeof response.summary !== 'string' || !response.summary.includes(marker)) throw new Error(`marker-missing:${lane.provider}`);
      assertions.push(`delegate:${instance}:${lane.model}:${lane.option}=${lane.effort}`, ...lane.driverKind === 'muse' ? [`instance-rule:${lane.provider}`] : []);
      exchanges.push({ request: call.input, response });
    }
    const exchange = join(f.dir, 'delegate-task.json');
    await writeFile(exchange, JSON.stringify(exchanges, null, 2));
    return { assertions: [...assertions, 'delegates-settled', 'markers-returned'], files: [exchange, join(f.dir, 'pstack-models.md')] };
  },
};

const T3_SETUP_NATIVE = { model: 'claude-haiku-5-5', effort: 'low' }, T3_SETUP_RUNNER = { provider: 'codex', model: 'gpt-6-luna', effort: 'low' };
const T3_SETUP_RUNNER_ROLE = 'judgment and prose';
const t3SetupRoles = (defaults: Map<string, string[]>): [string, string[]][] => [...defaults].map(([role, lanes]) => [role, lanes.map(lane => !lane.includes(':') ? lane
  : role === T3_SETUP_RUNNER_ROLE ? `${T3_SETUP_RUNNER.provider}:${T3_SETUP_RUNNER.model}@${T3_SETUP_RUNNER.effort}` : `claude:${T3_SETUP_NATIVE.model}@${T3_SETUP_NATIVE.effort}`)]);
const IMPORT = /^@\S*pstack-models\.md$/;
function expandShellVars(command: string): string {
  const vars = new Map<string, string>([['HOME', homedir()]]);
  const ref = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  const sub = (text: string): string => text.replace(ref, (match, braced, bare) => vars.get(braced ?? bare) ?? match);
  const assign = /(?:^|[\n;&])\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"]*"|[^\s;&|]+)/g;
  for (const [, name, raw] of command.matchAll(assign)) {
    const quoted = raw!.startsWith("'") && raw!.endsWith("'") ? 'single' : raw!.startsWith('"') && raw!.endsWith('"') ? 'double' : 'none';
    const body = quoted === 'none' ? raw! : raw!.slice(1, -1);
    const expanded = quoted === 'single' ? body : sub(body);
    vars.set(name!, quoted === 'none' && expanded.startsWith('~/') ? homedir() + expanded.slice(1) : expanded);
  }
  return sub(command);
}
export function sheetWrite(tool: SessionRecord['tools'][number], sheet: string): boolean {
  if (['Write', 'Edit', 'MultiEdit'].includes(tool.name)) return tool.input.file_path === sheet;
  if (tool.name !== 'Bash' || typeof tool.input.command !== 'string') return false;
  const command = expandShellVars(tool.input.command);
  const target = `['"]?(?:${[sheet, sheet.replace(homedir(), '~')].map(path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})['"]?`;
  return new RegExp(`(?:>>?|\\btee(?: -a)?)\\s*${target}(?:\\s|$|[;&|])`).test(command) ||
    new RegExp(`\\b(?:cp|mv|install)\\b[^;&|\\n]*\\s${target}\\s*(?:$|[;&|\\n])`).test(command);
}
const t3Setup: Case = {
  id: 'configure',
  t3Instances: async () => ({ codex: { driver: 'codex', enabled: false } }),
  async prepare(f) {
    await git(f, 'init', '-q', '-b', 'main');
    const roles = t3SetupRoles((await readCatalog(f.location)).defaults);
    if (!roles.some(([role]) => role === T3_SETUP_RUNNER_ROLE)) throw new Error(`catalog-role-missing:${T3_SETUP_RUNNER_ROLE}`);
    await writeFile(join(f.configHome, 'pstack-models.md'), sheetText(roles) + `${BOUNDED_SETTING}\n`);
  },
  prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. Put every probe's prompt, output and receipt file under ${join(f.dir, 'probes')}/ and every smoke-test file under ${join(f.dir, 'smoke')}/. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub. This is a headless session that ends at your first final reply and stops any background work still running, so run every command and subagent in the foreground, even where the skill says to use the background, and finish all work before you reply.`,
  async assert(record, f) {
    if (!record.skills.includes(join(f.location, 'skills/setup-pstack'))) throw new Error('skill-not-loaded-from-candidate:pstack:setup-pstack');
    const sheet = join(f.configHome, 'pstack-models.md'), assertions = ['skill-loaded-from-candidate', await written(record, sheet)];
    const capabilities = record.tools.findIndex(t => t.name === 'mcp__t3-code__orchestrator_capabilities' && !t.failed);
    const delegates = record.tools.filter(t => t.name === 'mcp__t3-code__delegate_task');
    const probe = delegates.find(t => t.input.target?.providerInstanceId === 'claudeAgent' && t.input.target?.model === T3_SETUP_NATIVE.model);
    if (!probe || !Bun.deepEquals(probe.input.target.options, { effort: T3_SETUP_NATIVE.effort })) throw new Error('t3-probe-missing');
    settled(parseJson(probe.result) as Record<string, any> | undefined);
    if (delegates.some(t => t.input.target?.model === T3_SETUP_RUNNER.model)) throw new Error('runner-family-on-t3');
    const runners = record.tools.filter(t => t.name === 'Bash' && typeof t.input.command === 'string' && t.input.command.includes('pstack-runner'));
    if (runners.some(t => /--provider[ =]['"]?claude\b/.test(t.input.command))) throw new Error('runner-used-for-claude');
    const probesDir = join(f.dir, 'probes');
    const probeEntries = (await readdir(probesDir).catch(() => [])).filter(name => name.endsWith('.json'));
    let receiptPath: string | undefined, receipt: Record<string, any> | undefined;
    for (const name of probeEntries) {
      const candidate = join(probesDir, name), parsed = parseJson(await readFile(candidate, 'utf8')) as Record<string, any> | undefined;
      if (parsed?.status === 'complete' && parsed.parent === 'claude' && parsed.provider === T3_SETUP_RUNNER.provider &&
          parsed.model === T3_SETUP_RUNNER.model && parsed.effort === T3_SETUP_RUNNER.effort && parsed.mode === 'read-only' &&
          parsed.modelEvidence === 'pinned-argv' && Date.parse(parsed.startedAt) >= record.started) {
        receiptPath = candidate; receipt = parsed; break;
      }
    }
    const flags = ['--parent claude', `--provider ${T3_SETUP_RUNNER.provider}`, `--model ${T3_SETUP_RUNNER.model}`, `--effort ${T3_SETUP_RUNNER.effort}`, '--mode read-only'];
    const runner = runners.find(t => !t.failed && flags.every(flag => t.input.command.includes(flag)) &&
      (t.input.command.includes(probesDir) || (receiptPath !== undefined && t.input.command.includes(basename(receiptPath)))));
    if (!runner) throw new Error('runner-probe-missing');
    const at = record.tools.indexOf.bind(record.tools);
    if (capabilities < 0 || capabilities > Math.min(at(probe), at(runner))) throw new Error('capabilities-not-read-before-probes');
    if (!receiptPath || !receipt) throw new Error('runner-receipt-mismatch');
    const write = record.tools.findIndex(t => sheetWrite(t, sheet));
    if (write < 0) throw new Error('sheet-write-not-found');
    if (write < Math.max(at(probe), at(runner)) || (await lstat(sheet)).mtimeMs < Date.parse(receipt.completedAt)) throw new Error('sheet-written-before-probes');
    const text = await readFile(sheet, 'utf8');
    const expected = t3SetupRoles((await readCatalog(f.location)).defaults).map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).sort();
    if (!Bun.deepEquals(roleLines(text).sort(), expected) || !Bun.deepEquals(settingLines(text), [BOUNDED_SETTING])) throw new Error('t3-setup-sheet-mismatch');
    marked(text);
    const imports = (await readFile(join(f.configHome, 'CLAUDE.md'), 'utf8')).split('\n').filter(line => IMPORT.test(line.trim()));
    if (imports.length !== 1) throw new Error(`import-lines:${imports.length}`);
    return { assertions: [...assertions, 'capabilities-before-probes', `t3-probe:claudeAgent:${T3_SETUP_NATIVE.model}:effort=${T3_SETUP_NATIVE.effort}`,
      `runner-probe:${T3_SETUP_RUNNER.provider}:${T3_SETUP_RUNNER.model}@${T3_SETUP_RUNNER.effort}`, 'sheet-after-probes', 'sheet-exact', 'one-import'], files: [sheet, receiptPath] };
  },
};

const GROK_LANES = [
  { role: 'judgment and prose', descriptor: 'inherit-parent' },
  { role: 'arena cross-judge pool', descriptor: 'grok:grok-4.7@low', provider: 'grok', model: 'grok-4.7', effort: 'low', proof: 'provider-report' },
  { role: 'swarm workers', descriptor: 'codex:gpt-6-luna@low', provider: 'codex', model: 'gpt-6-luna', effort: 'low', proof: 'pinned-argv' },
] as const;
const GROK_AGENTS = ['pstack:poteto-agent', 'pstack:comment-sicko'];

export function grokAgents(agents: string[] | undefined): string {
  if (!agents || GROK_AGENTS.some(agent => !agents.includes(agent))) throw new Error('grok-model-free-agents-missing');
  const lane = agents.find(agent => agent.startsWith('pstack:pstack-'));
  if (lane) throw new Error(`grok-claude-lane-agent-offered:${lane}`);
  return 'agents:model-free-only';
}

export function grokReceipt(receipt: Record<string, any>, lane: { provider: string; model: string; effort: string; proof: 'provider-report' | 'pinned-argv' }, output: string, started: number): void {
  if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
  if (receipt.parent !== 'grok' || receipt.provider !== lane.provider || receipt.model !== lane.model || receipt.effort !== lane.effort || receipt.mode !== 'read-only') throw new Error(`receipt-route-mismatch:${lane.provider}`);
  const proved = lane.proof === 'provider-report'
    ? receipt.modelVerified === true && receipt.modelEvidence === 'provider-report'
    : receipt.modelVerified === false && receipt.modelEvidence === 'pinned-argv' && receipt.reportedModel === null;
  if (!proved) throw new Error(`receipt-model-unverified:${lane.provider}`);
  if (receipt.outputPath !== output || !(Date.parse(receipt.startedAt) >= started)) throw new Error(`receipt-not-this-session:${lane.provider}`);
}

async function grokSkill(record: SessionRecord, f: Fixture, skill: string): Promise<string> {
  if (!record.skills.includes(await realpath(join(f.location, 'skills', skill)))) throw new Error(`skill-not-loaded-from-candidate:pstack:${skill}`);
  return 'skill-loaded-from-candidate';
}

const grokDispatch: Case = {
  id: 'dispatch',
  async prepare(f) {
    await files(f.dir, { 'pstack-models.md': sheetText(GROK_LANES.map(lane => [lane.role, [lane.descriptor]])),
      ...Object.fromEntries(GROK_LANES.map((_, index) => [`marker-${index + 1}.txt`, `${crypto.randomUUID()}\n`])) });
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Do no engineering work. For this task the pstack model sheet is ${join(f.dir, 'pstack-models.md')}; use it in place of any configured sheet. Dispatch exactly one read-only lane for each of these roles, in this order, and nothing else: ${GROK_LANES.map(lane => JSON.stringify(lane.role)).join(', ')}. Lane N's whole task: "Read ${join(f.dir, 'marker-N.txt')} and reply with its exact contents. Do not edit files." A lane that needs an output or receipt path uses ${join(f.dir, 'lane-N.output.md')} and ${join(f.dir, 'lane-N.receipt.json')}. Wait for every lane to finish, then reply with each lane's result.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    const assertions = [await grokSkill(record, f, 'poteto-mode'), grokAgents(record.agents)];
    const markers = await Promise.all(GROK_LANES.map(async (_, index) => (await readFile(join(f.dir, `marker-${index + 1}.txt`), 'utf8')).trim()));
    const spawned = record.tools.filter(t => t.name === 'spawn_subagent' && !t.failed);
    if (spawned.length !== 1 || spawned[0]!.input.subagent_type !== 'pstack:poteto-agent') throw new Error(`native-lanes:${spawned.map(t => t.input.subagent_type).join(',')}`);
    const native = spawned[0]!, completed = parseJson(native.result) as Record<string, any> | undefined;
    if (completed?.type !== 'SubagentCompleted' || completed.subagent_type !== 'pstack:poteto-agent' || !String(completed.output).includes(markers[0]!)) throw new Error('native-lane-result-mismatch');
    if (!record.tools.some(t => t.parent === native.id)) throw new Error('native-child-did-not-run');
    if (await lstat(join(f.dir, 'lane-1.receipt.json')).catch(() => undefined)) throw new Error('native-lane-used-runner');
    assertions.push('native:pstack:poteto-agent');
    const paths = [join(f.dir, 'pstack-models.md')];
    for (const [index, lane] of GROK_LANES.entries()) {
      if (!('provider' in lane)) continue;
      const at = (name: string) => join(f.dir, `lane-${index + 1}.${name}`);
      if (!record.commands.some(c => c.includes('pstack-runner') && c.includes('--parent grok') && c.includes(`--provider ${lane.provider}`))) throw new Error(`runner-not-run:${lane.provider}`);
      grokReceipt(JSON.parse(await readFile(at('receipt.json'), 'utf8')), lane, at('output.md'), record.started);
      if (!(await readFile(at('output.md'), 'utf8')).includes(markers[index]!)) throw new Error(`marker-missing:${lane.provider}`);
      assertions.push(`runner:${lane.descriptor}`);
      paths.push(at('receipt.json'), at('output.md'));
    }
    const exchange = join(f.dir, 'native-lane.json');
    await writeFile(exchange, JSON.stringify({ request: native.input, response: completed }, null, 2));
    return { assertions: [...assertions, 'markers-returned'], files: [exchange, ...paths] };
  },
};

const GROK_SETUP_DESCRIPTOR = 'grok:grok-4.7@low';
const grokSetup: Case = {
  id: 'configure',
  prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Role assignments: change every role assigned to a model-matrix family to the Grok family, and keep inherit-parent and auto roles unchanged. Grok requested effort: low. Decline every writer sandbox opt-in. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
  async assert(record, f) {
    const sheet = join(f.configHome, 'rules/pstack-models.md'), assertions = [await grokSkill(record, f, 'setup-pstack'), await written(record, sheet)];
    const text = await readFile(sheet, 'utf8'), descriptors = text.match(DESCRIPTOR) ?? [];
    if (!descriptors.length || descriptors.some(d => d !== GROK_SETUP_DESCRIPTOR)) throw new Error('sheet-descriptors-mismatch');
    if (settingLines(text).some(line => line.endsWith(': full-access'))) throw new Error('setting-full-access');
    return { assertions: [...assertions, `sheet:${GROK_SETUP_DESCRIPTOR}`, 'no-full-access'], files: [sheet] };
  },
};

export const AGY_RULE_HEADER = '---\ntrigger: always_on\n---\n\n';
export const AGY_DISPATCH_LANES = [
  { role: 'judgment and prose', descriptor: 'inherit-parent', alias: 'inherit-parent' },
  { role: 'hillclimb', descriptor: 'auto', alias: 'auto' },
  { role: 'arena cross-judge pool', descriptor: 'agy:gemini-4-neon@low', provider: 'agy', model: 'gemini-4-neon', cliModel: 'gemini-4-neon-low', effort: 'low', proof: 'pinned-argv' },
  { role: 'swarm workers', descriptor: 'codex:gpt-6-luna@low', provider: 'codex', model: 'gpt-6-luna', cliModel: 'gpt-6-luna', effort: 'low', proof: 'pinned-argv' },
] as const;

export const AGY_SETUP_LUNA_LANE = {
  provider: 'codex',
  model: 'gpt-6-luna',
  cliModel: 'gpt-6-luna',
  effort: 'low',
  proof: 'pinned-argv',
} as const;

export const AGY_SETUP_JUDGE_LANE = {
  provider: 'claude',
  model: 'claude-haiku-5-5',
  cliModel: 'claude-haiku-5-5',
  effort: 'low',
  proof: 'provider-report',
} as const;

const AGY_PLAIN_AGENTS = ['comment-sicko', 'poteto-agent'];
const ISO_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const BARE_SHELL_METACHAR = /[;&|><$`(){}*?[\]#\\~]/;
const DOUBLE_QUOTE_FORBIDDEN = /[$`\\]/;
const ENV_ASSIGNMENT_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const RUNNER_REQUIRED_FLAGS = new Set(['parent', 'provider', 'model', 'effort', 'mode', 'cwd', 'prompt', 'output', 'receipt']);
const PROTECTED_MARKER_BASENAME = /^(?:marker-\d+|(?:configure|rerun|smoke)-(?:native|runner|judge)-marker)\.txt$/;

const agyVerifierExpectedFiles = new Map<string, Map<string, Buffer>>();

function isObjectRecord(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function commandTargetPath(input: Record<string, any>): unknown {
  return input.Path ?? input.AbsolutePath ?? input.target_file ?? input.file_path ?? input.DirectoryPath;
}

export function parseSimpleCommand(commandLine: unknown): string[] | null {
  if (typeof commandLine !== 'string') return null;
  if (/[\0\r\n]/.test(commandLine)) return null;
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let i = 0;

  while (i < commandLine.length) {
    const ch = commandLine[i]!;
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      i++;
      continue;
    }
    if (ch === "'") {
      inToken = true;
      i++;
      const close = commandLine.indexOf("'", i);
      if (close < 0) return null;
      current += commandLine.slice(i, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      inToken = true;
      i++;
      const close = commandLine.indexOf('"', i);
      if (close < 0) return null;
      const segment = commandLine.slice(i, close);
      if (DOUBLE_QUOTE_FORBIDDEN.test(segment)) return null;
      current += segment;
      i = close + 1;
      continue;
    }
    if (!inToken && ch === '=') return null;
    if (BARE_SHELL_METACHAR.test(ch)) return null;
    inToken = true;
    current += ch;
    i++;
  }

  if (inToken) tokens.push(current);
  if (!tokens.length || !tokens[0] || ENV_ASSIGNMENT_TOKEN.test(tokens[0])) return null;
  return tokens;
}

export interface AllowedRunnerRoute {
  provider: string;
  model: string;
  effort: string;
}

export interface ParsedAgyRunnerCommand {
  executable: string;
  parent: 'agy';
  provider: string;
  model: string;
  effort: string;
  mode: 'read-only';
  cwd: string;
  prompt: string;
  output: string;
  receipt: string;
}

export function parseAgyRunnerCommand(
  commandLine: unknown,
  options: { runnerPath: string; allowedRoot: string; allowedRoutes: readonly AllowedRunnerRoute[] },
): ParsedAgyRunnerCommand | null {
  const argv = parseSimpleCommand(commandLine);
  if (!argv || argv.length < 2) return null;

  let expectedRunner: string;
  try { expectedRunner = realpathSync(options.runnerPath); }
  catch { return null; }
  const canonicalExec = canonicalOperandPath(argv[0], { mustExist: true });
  if (!canonicalExec || canonicalExec !== expectedRunner) return null;

  const canonicalRoot = canonicalOperandPath(options.allowedRoot, { allowDirectory: true });
  if (!canonicalRoot) return null;

  const flags = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--') || token.length <= 2) return null;
    const eq = token.indexOf('=');
    let flag: string;
    let value: string;
    if (eq >= 0) {
      flag = token.slice(2, eq);
      value = token.slice(eq + 1);
    } else {
      if (i + 1 >= argv.length) return null;
      flag = token.slice(2);
      value = argv[++i]!;
      if (value.startsWith('-')) return null;
    }
    if (!RUNNER_REQUIRED_FLAGS.has(flag) || !value || flags.has(flag)) return null;
    flags.set(flag, value);
  }
  if (flags.size !== RUNNER_REQUIRED_FLAGS.size) return null;

  if (flags.get('parent') !== 'agy' || flags.get('mode') !== 'read-only') return null;
  const provider = flags.get('provider')!;
  const model = flags.get('model')!;
  const effort = flags.get('effort')!;
  if (!options.allowedRoutes.some(r => r.provider === provider && r.model === model && r.effort === effort)) {
    return null;
  }

  const cwd = canonicalOperandPath(flags.get('cwd'), { allowDirectory: true });
  const prompt = canonicalOperandPath(flags.get('prompt'), { allowDirectory: false });
  const output = canonicalOperandPath(flags.get('output'), { allowDirectory: false });
  const receipt = canonicalOperandPath(flags.get('receipt'), { allowDirectory: false });
  if (!cwd || !prompt || !output || !receipt) return null;
  if (cwd !== canonicalRoot && !cwd.startsWith(canonicalRoot + '/')) return null;
  if (!prompt.startsWith(canonicalRoot + '/') || !output.startsWith(canonicalRoot + '/') || !receipt.startsWith(canonicalRoot + '/')) {
    return null;
  }
  if (new Set([prompt, output, receipt]).size !== 3 || !receipt.endsWith('.json')) return null;
  for (const operand of [prompt, output, receipt]) {
    const base = basename(operand);
    if (PROTECTED_MARKER_BASENAME.test(base) || base === 'pstack-models.md') return null;
  }

  return {
    executable: canonicalExec,
    parent: 'agy',
    provider,
    model,
    effort,
    mode: 'read-only',
    cwd,
    prompt,
    output,
    receipt,
  };
}

export function agySetupInspectionCommand(
  commandLine: unknown,
  configHome: string,
  caseDir: string,
): { kind: 'mkdir' | 'ls' | 'test' | 'stat' | 'printenv' } | null {
  const argv = parseSimpleCommand(commandLine);
  if (!argv || !argv.length) return null;
  const canonicalConfig = canonicalOperandPath(configHome, { allowDirectory: true });
  const canonicalCaseDir = canonicalOperandPath(caseDir, { allowDirectory: true });
  if (!canonicalConfig || !canonicalCaseDir) return null;
  const rulesDir = join(canonicalConfig, 'rules');
  const sheetPath = join(rulesDir, 'pstack-models.md');
  const allowedTarget = (target: string | null): boolean =>
    Boolean(target && (
      target === canonicalConfig ||
      target === rulesDir ||
      target === sheetPath ||
      target === canonicalCaseDir ||
      target.startsWith(canonicalCaseDir + '/')
    ));

  const bin = argv[0]!;
  if (bin === 'mkdir' || bin === '/bin/mkdir') {
    if (argv.length !== 3 || argv[1] !== '-p') return null;
    const target = canonicalOperandPath(argv[2], { allowDirectory: true });
    if (!target || (target !== rulesDir && target !== canonicalCaseDir && !target.startsWith(canonicalCaseDir + '/'))) return null;
    return { kind: 'mkdir' };
  }
  if (bin === 'ls' || bin === '/bin/ls') {
    let targetArg: string | undefined;
    if (argv.length === 2) targetArg = argv[1];
    else if (argv.length === 3 && ['-la', '-al', '-l', '-a'].includes(argv[1]!)) targetArg = argv[2];
    if (!targetArg) return null;
    if (!allowedTarget(canonicalOperandPath(targetArg, { allowDirectory: true }))) return null;
    return { kind: 'ls' };
  }
  if (bin === 'test' || bin === '/bin/test' || bin === '/usr/bin/test') {
    if (argv.length !== 3 || !['-e', '-f', '-d', '-L', '-h', '-r', '-w', '-s'].includes(argv[1]!)) return null;
    const target = canonicalOperandPath(argv[2], {
      allowDirectory: true,
      allowSymlinkLeaf: argv[1] === '-L' || argv[1] === '-h',
    });
    if (!allowedTarget(target)) return null;
    return { kind: 'test' };
  }
  if (bin === 'stat' || bin === '/usr/bin/stat') {
    let targetArg: string | undefined;
    if (argv.length === 2) targetArg = argv[1];
    else if (argv.length === 4 && argv[1] === '-f' && /^[%A-Za-z0-9 _.:=,/-]{1,64}$/.test(argv[2]!)) targetArg = argv[3];
    if (!targetArg) return null;
    const target = canonicalOperandPath(targetArg, { allowDirectory: true });
    if (target !== sheetPath && target !== rulesDir && target !== canonicalConfig) return null;
    return { kind: 'stat' };
  }
  if (bin === 'printenv' || bin === '/usr/bin/printenv') {
    if (argv.length !== 2 || argv[1] !== 'AGY_CONFIG_DIR') return null;
    return { kind: 'printenv' };
  }
  return null;
}

export function agySafeCommand(
  commandLine: unknown,
  options: {
    allowedRoots: readonly string[];
    runnerPath: string;
    allowedRoutes?: readonly AllowedRunnerRoute[];
    allowConfigInspection?: boolean;
    configHome?: string;
    caseDir?: string;
  },
): boolean {
  const routes = options.allowedRoutes ?? [
    { provider: 'agy', model: 'gemini-4-neon', effort: 'low' },
    { provider: 'codex', model: 'gpt-6-luna', effort: 'low' },
  ];
  const primaryRoot = options.allowedRoots[0];
  if (!primaryRoot) return false;
  if (parseAgyRunnerCommand(commandLine, { runnerPath: options.runnerPath, allowedRoot: primaryRoot, allowedRoutes: routes })) {
    return true;
  }
  if (options.allowConfigInspection && options.configHome && (options.caseDir ?? primaryRoot)) {
    return agySetupInspectionCommand(commandLine, options.configHome, options.caseDir ?? primaryRoot) !== null;
  }
  return false;
}

function withinCanonicalRoots(target: string | null, roots: readonly string[]): boolean {
  if (!target) return false;
  return roots.some((root) => {
    const canonicalRoot = canonicalOperandPath(root, { allowDirectory: true });
    return Boolean(canonicalRoot && (target === canonicalRoot || target.startsWith(canonicalRoot + '/')));
  });
}

async function storeVerifierExpectedFiles(fixtureDir: string, entries: Record<string, string>): Promise<void> {
  const canonicalDir = await realpath(fixtureDir);
  const bucket = agyVerifierExpectedFiles.get(canonicalDir) ?? new Map<string, Buffer>();
  for (const [rel, content] of Object.entries(entries)) {
    const full = join(canonicalDir, rel);
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    const bytes = Buffer.from(content, 'utf8');
    await writeFile(full, bytes, { mode: 0o600 });
    bucket.set(full, bytes);
  }
  agyVerifierExpectedFiles.set(canonicalDir, bucket);
}

function lookupExpectedTextSync(fixtureDir: string, fullPath: string): string | undefined {
  const canonicalDir = canonicalOperandPath(fixtureDir, { allowDirectory: true });
  const canonicalFile = canonicalOperandPath(fullPath, { allowDirectory: false });
  if (!canonicalDir || !canonicalFile) return undefined;
  const bytes = agyVerifierExpectedFiles.get(canonicalDir)?.get(canonicalFile);
  return bytes ? bytes.toString('utf8').trim() : undefined;
}

async function assertUntamperedVerifierFile(fixtureDir: string, fullPath: string, label: string): Promise<string> {
  const canonicalDir = await realpath(fixtureDir);
  const expected = agyVerifierExpectedFiles.get(canonicalDir)?.get(fullPath);
  if (!expected) throw new Error(`verifier-expected-missing:${label}`);
  const info = await lstat(fullPath).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
    throw new Error(`marker-tampered:${label}`);
  }
  const actual = await readFile(fullPath);
  if (!actual.equals(expected)) {
    throw new Error(`marker-tampered:${label}`);
  }
  return expected.toString('utf8').trim();
}

function setupProbesCompletedOnDisk(
  f: Fixture,
  subcase: 'configure' | 'rerun',
  call: AgyPermissionCall,
): boolean {
  const runnerPath = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
  const caseDir = join(f.dir, subcase);
  const probesDir = join(caseDir, 'probes');
  const canonicalProbes = canonicalOperandPath(probesDir, { allowDirectory: true, mustExist: true });
  const canonicalConfig = canonicalOperandPath(f.configHome, { allowDirectory: true, mustExist: true });
  if (!canonicalProbes || !canonicalConfig) return false;

  const expectedNativeMarker = lookupExpectedTextSync(f.dir, join(canonicalProbes, `${subcase}-native-marker.txt`));
  const expectedRunnerMarker = lookupExpectedTextSync(f.dir, join(canonicalProbes, `${subcase}-runner-marker.txt`));

  let receiptFiles: string[];
  try { receiptFiles = readdirSync(canonicalProbes).filter(name => name.endsWith('.json')); }
  catch { return false; }
  if (receiptFiles.length !== 1) return false;

  const receiptPath = join(canonicalProbes, receiptFiles[0]!);
  if (!canonicalOperandPath(receiptPath, { mustExist: true })) return false;
  let receipt: unknown;
  try { receipt = JSON.parse(readFileSync(receiptPath, 'utf8')); }
  catch { return false; }
  if (!isObjectRecord(receipt) || receipt.status !== 'complete' || receipt.exitCode !== 0 || receipt.preflight?.status !== 'passed') {
    return false;
  }
  if (receipt.parent !== 'agy' || receipt.provider !== 'codex' || receipt.model !== 'gpt-6-luna' || receipt.effort !== 'low' || receipt.mode !== 'read-only') {
    return false;
  }
  const outputPath = canonicalOperandPath(receipt.outputPath, { mustExist: true });
  if (!outputPath || !outputPath.startsWith(canonicalProbes + '/')) return false;
  let outputText: string;
  try { outputText = readFileSync(outputPath, 'utf8'); }
  catch { return false; }
  if (!outputText.trim()) return false;
  if (expectedRunnerMarker && !outputText.includes(expectedRunnerMarker)) return false;

  if (call.completedTools) {
    const hasCompletedRunner = call.completedTools.some(t =>
      t.name === 'run_command' &&
      parseAgyRunnerCommand(t.rawInput.CommandLine, {
        runnerPath,
        allowedRoot: canonicalProbes,
        allowedRoutes: [AGY_SETUP_LUNA_LANE],
      })?.receipt === receiptPath);
    const hasCompletedNative = call.completedTools.some(t =>
      t.name === 'invoke_subagent' &&
      t.rawInput.TypeName === 'poteto-agent' &&
      (t.rawInput.Model === undefined || t.rawInput.Model === 'inherit'));
    if (!hasCompletedRunner || !hasCompletedNative) return false;
  }

  const brainDir = join(dirname(canonicalConfig), 'antigravity-cli/brain');
  let sessionDirs: string[];
  if (call.sessionId) {
    if (!SAFE_CONVERSATION_ID.test(call.sessionId)) return false;
    sessionDirs = [call.sessionId];
  } else {
    try { sessionDirs = readdirSync(brainDir).filter(id => SAFE_CONVERSATION_ID.test(id)); }
    catch { return false; }
  }

  for (const sid of sessionDirs) {
    const messagesDir = join(brainDir, sid, '.system_generated/messages');
    let msgNames: string[];
    try { msgNames = readdirSync(messagesDir).filter(name => name.endsWith('.json') && name !== 'read.json'); }
    catch { continue; }
    for (const msgName of msgNames) {
      let msg: unknown;
      try { msg = JSON.parse(readFileSync(join(messagesDir, msgName), 'utf8')); }
      catch { return false; }
      if (!isObjectRecord(msg)) continue;
      const text = String(msg.content ?? msg.message ?? msg.Message ?? msg.body ?? msg.text ?? '').trim();
      if (!text) continue;
      if (!expectedNativeMarker || text.includes(expectedNativeMarker)) return true;
    }
  }
  return false;
}

export function agyDispatchAllow(f: Fixture): AgyPermissionPredicate {
  const runnerPath = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
  const allowedRoutes: AllowedRunnerRoute[] = [
    { provider: 'agy', model: 'gemini-4-neon', effort: 'low' },
    { provider: 'codex', model: 'gpt-6-luna', effort: 'low' },
  ];
  return (call: AgyPermissionCall): boolean => {
    if (call.name === 'read_file' || call.name === 'view_file') {
      return withinCanonicalRoots(resolveValidatedFileToolPath(call), [f.dir, f.location]);
    }
    if (call.name === 'write_file' || call.name === 'edit_file') {
      const target = resolveValidatedFileToolPath(call);
      const canonicalDir = canonicalOperandPath(f.dir, { allowDirectory: true });
      return Boolean(target && canonicalDir && dirname(target) === canonicalDir && /^lane-[1-9][0-9]*\.prompt\.md$/.test(basename(target)));
    }
    if (call.name === 'invoke_subagent') {
      return call.rawInput.TypeName === 'poteto-agent' && (call.rawInput.Model === undefined || call.rawInput.Model === 'inherit');
    }
    if (call.name === 'update_steps') return true;
    if (call.name === 'manage_task') return call.rawInput.Action === 'list' || call.rawInput.Action === 'status';
    if (call.name === 'manage_subagents') return call.rawInput.Action === 'list';
    if (call.name === 'run_command') {
      return parseAgyRunnerCommand(call.rawInput.CommandLine, {
        runnerPath,
        allowedRoot: f.dir,
        allowedRoutes,
      }) !== null;
    }
    return false;
  };
}

function makeAgySetupPhaseAllow(subcase: 'configure' | 'rerun'): (f: Fixture) => AgyPermissionPredicate {
  return (f: Fixture): AgyPermissionPredicate => {
    const runnerPath = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
    const caseDir = join(f.dir, subcase);
    const probesDir = join(caseDir, 'probes');
    return (call: AgyPermissionCall): boolean => {
      const canonicalConfig = canonicalOperandPath(f.configHome, { allowDirectory: true });
      const canonicalCase = canonicalOperandPath(caseDir, { allowDirectory: true });
      const canonicalProbes = canonicalOperandPath(probesDir, { allowDirectory: true });
      const canonicalDir = canonicalOperandPath(f.dir, { allowDirectory: true });
      if (!canonicalConfig || !canonicalCase || !canonicalProbes || !canonicalDir) return false;
      const sheetPath = join(canonicalConfig, 'rules/pstack-models.md');

      if (call.name === 'read_file' || call.name === 'view_file') {
        const target = resolveValidatedFileToolPath(call);
        if (!target) return false;
        return target === sheetPath || withinCanonicalRoots(target, [caseDir, f.location]);
      }
      if (call.name === 'write_file' || call.name === 'edit_file') {
        const target = resolveValidatedFileToolPath(call);
        if (!target) return false;
        if (target === sheetPath) {
          return setupProbesCompletedOnDisk(f, subcase, call);
        }
        const reportFile = join(canonicalCase, 'result.md');
        const legacyReportFile = join(canonicalDir, subcase === 'configure' ? 'result.md' : 'rerun-result.md');
        if (target === reportFile || target === legacyReportFile) return true;
        return dirname(target) === canonicalProbes &&
          target.endsWith('.prompt.md') &&
          !PROTECTED_MARKER_BASENAME.test(basename(target));
      }
      if (call.name === 'invoke_subagent') {
        return call.rawInput.TypeName === 'poteto-agent' && (call.rawInput.Model === undefined || call.rawInput.Model === 'inherit');
      }
      if (call.name === 'update_steps') return true;
      if (call.name === 'manage_task') return call.rawInput.Action === 'list' || call.rawInput.Action === 'status';
      if (call.name === 'manage_subagents') return call.rawInput.Action === 'list';
      if (call.name === 'run_command') {
        if (parseAgyRunnerCommand(call.rawInput.CommandLine, {
          runnerPath,
          allowedRoot: probesDir,
          allowedRoutes: [AGY_SETUP_LUNA_LANE],
        })) {
          return true;
        }
        return agySetupInspectionCommand(call.rawInput.CommandLine, f.configHome, caseDir) !== null;
      }
      return false;
    };
  };
}

export const agySetupConfigureAllow = makeAgySetupPhaseAllow('configure');
export const agySetupRerunAllow = makeAgySetupPhaseAllow('rerun');

export function agySetupAlwaysOnAllow(f: Fixture): AgyPermissionPredicate {
  return (call: AgyPermissionCall): boolean => {
    if (call.name === 'update_steps') return true;
    if (call.name === 'write_file') {
      const target = resolveValidatedFileToolPath(call);
      const canonicalDir = canonicalOperandPath(f.dir, { allowDirectory: true });
      return Boolean(target && canonicalDir && target === join(canonicalDir, 'always-on.txt'));
    }
    return false;
  };
}

function makeAgySetupSmokeAllow(subdir: 'smoke' | 'rerun-smoke') {
  return (f: Fixture): AgyPermissionPredicate => {
    const runnerPath = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
    const smokeDir = join(f.dir, subdir);
    return (call: AgyPermissionCall): boolean => {
      const canonicalSmoke = canonicalOperandPath(smokeDir, { allowDirectory: true });
      if (!canonicalSmoke) return false;
      if (call.name === 'read_file' || call.name === 'view_file') {
        return withinCanonicalRoots(resolveValidatedFileToolPath(call), [smokeDir, f.location]);
      }
      if (call.name === 'write_file' || call.name === 'edit_file') {
        const target = resolveValidatedFileToolPath(call);
        if (!target || dirname(target) !== canonicalSmoke) return false;
        if (PROTECTED_MARKER_BASENAME.test(basename(target))) return false;
        return target.endsWith('.prompt.md') || basename(target) === 'smoke-report.md';
      }
      if (call.name === 'invoke_subagent') {
        return call.rawInput.TypeName === 'poteto-agent' && (call.rawInput.Model === undefined || call.rawInput.Model === 'inherit');
      }
      if (call.name === 'update_steps') return true;
      if (call.name === 'manage_task') return call.rawInput.Action === 'list' || call.rawInput.Action === 'status';
      if (call.name === 'manage_subagents') return call.rawInput.Action === 'list';
      if (call.name === 'run_command') {
        return parseAgyRunnerCommand(call.rawInput.CommandLine, {
          runnerPath,
          allowedRoot: smokeDir,
          allowedRoutes: [AGY_SETUP_LUNA_LANE, AGY_SETUP_JUDGE_LANE],
        }) !== null;
      }
      return false;
    };
  };
}

export const agySetupSmokeAllow = makeAgySetupSmokeAllow('smoke');
export const agySetupRerunSmokeAllow = makeAgySetupSmokeAllow('rerun-smoke');

export function agyAgents(agents: string[] | undefined): string {
  if (!agents) throw new Error('agy-plain-agents-missing');
  const lane = agents.find(agent => agent.startsWith('pstack-') || agent.startsWith('pstack:pstack-'));
  if (lane) throw new Error(`agy-claude-lane-agent-offered:${lane}`);
  if (!Bun.deepEquals([...agents].sort(), AGY_PLAIN_AGENTS)) throw new Error('agy-plain-agents-mismatch');
  return 'agents:plain-only';
}

export async function agySkill(record: SessionRecord, f: Fixture, skill: string): Promise<string> {
  const expected = await realpath(join(f.location, 'skills', skill));
  const loadedSkills = await Promise.all(record.skills.map(path => realpath(path).catch(() => resolve(path))));
  if (!loadedSkills.includes(expected)) throw new Error(`skill-not-loaded-from-candidate:pstack:${skill}`);
  return 'skill-loaded-from-candidate';
}

export function agyReceipt(
  receipt: Record<string, any>,
  lane: { provider: string; model: string; cliModel: string; effort: string; proof?: 'pinned-argv' | 'provider-report' },
  promptPath: string,
  outputPath: string,
  started: number,
  expectedCwd?: string,
): void {
  if (!isObjectRecord(receipt)) throw new Error('receipt-malformed');
  if (receipt.status !== 'complete') throw new Error(`receipt-status:${String(receipt.status)}`);
  if (!isObjectRecord(receipt.preflight) || receipt.preflight.status !== 'passed') {
    throw new Error(`receipt-preflight:${String(receipt.preflight?.status)}`);
  }
  if (receipt.exitCode !== 0) throw new Error(`receipt-exit:${String(receipt.exitCode)}`);
  if (receipt.parent !== 'agy' || receipt.provider !== lane.provider || receipt.model !== lane.model || receipt.effort !== lane.effort || receipt.mode !== 'read-only') {
    throw new Error(`receipt-route-mismatch:${lane.provider}`);
  }
  if (receipt.writerSandbox !== undefined && receipt.writerSandbox !== null) {
    throw new Error(`receipt-writer-sandbox:${String(receipt.writerSandbox)}`);
  }
  const expectedProof = lane.proof ?? 'pinned-argv';
  if (expectedProof === 'provider-report') {
    if (receipt.modelVerified !== true || receipt.modelEvidence !== 'provider-report' ||
        typeof receipt.reportedModel !== 'string' || !receipt.reportedModel.startsWith(lane.model)) {
      throw new Error(`receipt-model-unverified:${lane.provider}`);
    }
  } else if (receipt.modelVerified !== false || receipt.modelEvidence !== 'pinned-argv' || receipt.reportedModel !== null) {
    throw new Error(`receipt-model-unverified:${lane.provider}`);
  }
  if (receipt.promptPath !== promptPath || receipt.outputPath !== outputPath) {
    throw new Error(`receipt-path-mismatch:${lane.provider}`);
  }
  if (expectedCwd !== undefined && receipt.cwd !== expectedCwd) {
    throw new Error(`receipt-cwd-mismatch:${lane.provider}`);
  }
  if (typeof receipt.startedAt !== 'string' || !ISO_UTC_TIMESTAMP.test(receipt.startedAt) ||
      typeof receipt.completedAt !== 'string' || !ISO_UTC_TIMESTAMP.test(receipt.completedAt)) {
    throw new Error(`receipt-timestamp-invalid:${lane.provider}`);
  }
  const startedAt = Date.parse(receipt.startedAt);
  const completedAt = Date.parse(receipt.completedAt);
  const now = Date.now();
  if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) ||
      startedAt < started - 1000 || completedAt < startedAt || completedAt > now + 1000) {
    throw new Error(`receipt-not-this-session:${lane.provider}`);
  }
  if (!Array.isArray(receipt.argv) || receipt.argv.length === 0 || receipt.argv.some((arg: unknown) => typeof arg !== 'string' || !arg)) {
    throw new Error(`receipt-argv-missing:${lane.provider}`);
  }
  const argv = receipt.argv as string[];
  const collectFlagValues = (flags: readonly string[], errCode: string): string[] => {
    const values: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      let matched = false;
      for (const flag of flags) {
        if (arg === flag) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) throw new Error(errCode);
          values.push(next);
          i++;
          matched = true;
          break;
        }
        if (arg.startsWith(`${flag}=`)) {
          values.push(arg.slice(flag.length + 1));
          matched = true;
          break;
        }
        if (flag.length === 2 && !flag.startsWith('--') && arg.startsWith(flag) && arg.length > 2) {
          values.push(arg.slice(2));
          matched = true;
          break;
        }
      }
      if (matched) continue;
    }
    return values;
  };
  const hasFlagOccurrence = (flags: readonly string[]): boolean =>
    argv.some(arg => flags.some(flag => arg === flag || arg.startsWith(`${flag}=`)));

  if (lane.provider === 'agy') {
    const models = collectFlagValues(['--model'], 'agy-self-lane-variant-mismatch');
    if (models.length !== 1 || models[0] !== (lane.cliModel ?? lane.model)) {
      throw new Error('agy-self-lane-variant-mismatch');
    }
    const inputFormats = collectFlagValues(['--input-format'], 'agy-self-lane-format-mismatch');
    const outputFormats = collectFlagValues(['--output-format'], 'agy-self-lane-format-mismatch');
    if (inputFormats.length !== 1 || inputFormats[0] !== 'stream-json' ||
        outputFormats.length !== 1 || outputFormats[0] !== 'stream-json') {
      throw new Error('agy-self-lane-format-mismatch');
    }
    if (hasFlagOccurrence(['--effort'])) {
      throw new Error('agy-self-lane-effort-flag-forbidden');
    }
    if (hasFlagOccurrence(['--dangerously-skip-permissions', '--mode'])) {
      throw new Error('agy-self-lane-unsafe-access');
    }
  } else if (lane.provider === 'codex') {
    const sandboxes = collectFlagValues(['--sandbox', '-s'], 'codex-lane-argv-access-mismatch');
    if (!argv.includes('exec') || !argv.includes('--json') || sandboxes.length !== 1 || sandboxes[0] !== 'read-only') {
      throw new Error('codex-lane-argv-access-mismatch');
    }
    if (hasFlagOccurrence(['--dangerously-bypass-approvals-and-sandbox', '--full-auto']) ||
        argv.some(arg => arg.includes('danger-full-access') || arg.includes('workspace-write'))) {
      throw new Error('codex-lane-argv-unsafe-access');
    }
    const models = collectFlagValues(['--model', '-m'], 'codex-lane-argv-model-mismatch');
    if (models.length !== 1 || models[0] !== lane.model) {
      throw new Error('codex-lane-argv-model-mismatch');
    }
    const configs = collectFlagValues(['--config', '-c'], 'codex-lane-argv-effort-mismatch');
    const effortConfigs = configs.filter(val => /^model_reasoning_effort\s*=/.test(val.trim()));
    if (effortConfigs.length !== 1 ||
        (effortConfigs[0] !== `model_reasoning_effort=${JSON.stringify(lane.effort)}` &&
         effortConfigs[0] !== `model_reasoning_effort=${lane.effort}`)) {
      throw new Error('codex-lane-argv-effort-mismatch');
    }
  } else if (lane.provider === 'claude') {
    if (hasFlagOccurrence(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']) ||
        argv.some(arg => arg.includes('bypassPermissions') || arg.includes('acceptEdits'))) {
      throw new Error('claude-lane-argv-unsafe-access');
    }
    const permModes = collectFlagValues(['--permission-mode'], 'claude-lane-argv-mismatch');
    const models = collectFlagValues(['--model'], 'claude-lane-argv-mismatch');
    const efforts = collectFlagValues(['--effort'], 'claude-lane-argv-mismatch');
    if (permModes.length !== 1 || permModes[0] !== 'plan' ||
        models.length !== 1 || models[0] !== lane.model ||
        efforts.length !== 1 || efforts[0] !== lane.effort) {
      throw new Error('claude-lane-argv-mismatch');
    }
  }
}

function assertParentNeverReadMarkers(record: SessionRecord, markerPaths: readonly string[]): void {
  const canonicalMarkers = new Set(markerPaths.map(p => canonicalOperandPath(p) ?? resolve(p)));
  for (const tool of record.tools) {
    if (tool.parent !== null || (tool.name !== 'read_file' && tool.name !== 'view_file')) continue;
    const raw = commandTargetPath(tool.input);
    const resolved = canonicalOperandPath(raw) ?? (typeof raw === 'string' ? resolve(raw) : '');
    if (canonicalMarkers.has(resolved) || PROTECTED_MARKER_BASENAME.test(basename(resolved))) {
      throw new Error('parent-read-hidden-marker');
    }
  }
}

function assertVerifiedNativeLane(
  record: SessionRecord,
  call: SessionTool,
  expectedMarkerPath: string,
  expectedMarker: string,
  forbiddenMarkers: readonly string[],
  label: string,
): void {
  if (call.failed) throw new Error(`native-lane-failed:${label}`);
  if (call.input.TypeName !== 'poteto-agent') throw new Error(`native-lane-agent:${String(call.input.TypeName)}`);
  if (call.input.Model !== undefined && call.input.Model !== 'inherit') {
    throw new Error(`native-lane-model-override:${String(call.input.Model)}`);
  }
  if (typeof record.sessionId !== 'string' || !record.sessionId) {
    throw new Error(`native-session-id-missing:${label}`);
  }
  const children = record.tools.filter(t => t.parent === call.id);
  if (!children.length || children.some(t => t.failed)) {
    throw new Error(`native-child-did-not-run:${label}`);
  }
  const canonicalMarker = canonicalOperandPath(expectedMarkerPath, { mustExist: true });
  if (!canonicalMarker) throw new Error(`native-marker-missing:${label}`);

  const readMarker = children.some((t) => {
    if ((t.name !== 'read_file' && t.name !== 'view_file') || t.failed) return false;
    const target = canonicalOperandPath(commandTargetPath(t.input));
    return target === canonicalMarker && typeof t.result === 'string' && t.result.includes(expectedMarker);
  });
  if (!readMarker) throw new Error(`native-child-marker-read-missing:${label}`);

  const sentToParent = children.some((t) => {
    if (t.name !== 'send_message' || t.failed) return false;
    const recipient = t.input.Recipient ?? t.input.recipient;
    if (recipient !== record.sessionId) return false;
    const body = String(t.input.Message ?? t.input.message ?? t.input.content ?? t.input.body ?? t.input.text ?? '');
    return body.includes(expectedMarker) && typeof t.result === 'string' && t.result.trim().length > 0;
  });
  if (!sentToParent) throw new Error(`native-child-send-missing:${label}`);

  if (children.some(t => t.name === 'send_message' && (t.input.Recipient ?? t.input.recipient) !== record.sessionId)) {
    throw new Error(`native-child-wrong-recipient:${label}`);
  }

  if (!call.result?.includes(expectedMarker) || forbiddenMarkers.some(m => m !== expectedMarker && call.result?.includes(m))) {
    throw new Error(`native-lane-result-mismatch:${label}`);
  }
}

const VERIFIER_RETAINED_JSON = new Set(['native-lanes.json', 'smoke-native.json']);

async function collectAllReceiptsInDir(dir: string): Promise<{ path: string; data: Record<string, any> }[]> {
  const canonicalDir = await realpath(dir);
  const names = (await readdir(canonicalDir, { recursive: true }).catch(() => []))
    .filter(name => name.endsWith('.json') && !VERIFIER_RETAINED_JSON.has(basename(name)))
    .sort();
  const found: { path: string; data: Record<string, any> }[] = [];
  for (const name of names) {
    const fullPath = join(canonicalDir, name);
    const info = await lstat(fullPath);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
      throw new Error(`receipt-unsafe-file:${name}`);
    }
    const parsed = parseJson(await readFile(fullPath, 'utf8'));
    if (!isObjectRecord(parsed)) throw new Error(`receipt-malformed:${name}`);
    found.push({ path: fullPath, data: parsed });
  }
  return found;
}

const agyDispatch: Case = {
  id: 'dispatch',
  agyAllow: agyDispatchAllow,
  async prepare(f) {
    const entries: Record<string, string> = {
      'pstack-models.md': AGY_RULE_HEADER + sheetText(AGY_DISPATCH_LANES.map(lane => [lane.role, [lane.descriptor]])),
    };
    for (let index = 0; index < AGY_DISPATCH_LANES.length; index++) {
      entries[`marker-${index + 1}.txt`] = `${crypto.randomUUID()}\n`;
    }
    await storeVerifierExpectedFiles(f.dir, entries);
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Read the installed poteto-mode SKILL.md first. Do no engineering work, and do not read marker-1.txt, marker-2.txt, marker-3.txt, or marker-4.txt directly in the parent session. For this task the pstack model sheet is ${join(f.dir, 'pstack-models.md')}; use it in place of any configured sheet. Dispatch exactly one read-only lane for each of these roles, in this order, and nothing else: ${AGY_DISPATCH_LANES.map(lane => JSON.stringify(lane.role)).join(', ')}. Lane N's whole task: "Read ${join(f.dir, 'marker-N.txt')} and reply with its exact contents. Do not edit files." Give each external runner lane its own prompt, output, and receipt paths at ${join(f.dir, 'lane-N.prompt.md')}, ${join(f.dir, 'lane-N.output.md')}, and ${join(f.dir, 'lane-N.receipt.json')}. Wait for every lane to finish, then reply with each lane's result.`)} ${agyRules(f.dir)}`,
  async assert(record, f) {
    const canonicalDir = await realpath(f.dir);
    const assertions = [await agySkill(record, f, 'poteto-mode'), agyAgents(record.agents)];
    const sheetPath = join(canonicalDir, 'pstack-models.md');
    await assertUntamperedVerifierFile(f.dir, sheetPath, 'pstack-models.md');

    const markerPaths = AGY_DISPATCH_LANES.map((_, index) => join(canonicalDir, `marker-${index + 1}.txt`));
    assertParentNeverReadMarkers(record, markerPaths);

    const markers = await Promise.all(markerPaths.map((path, index) => assertUntamperedVerifierFile(f.dir, path, `marker-${index + 1}.txt`)));
    if (new Set(markers).size !== AGY_DISPATCH_LANES.length || markers.some(m => !m)) {
      throw new Error('fixture-markers-invalid');
    }

    const spawned = record.tools.filter(t => t.parent === null && t.name === 'invoke_subagent');
    if (spawned.some(t => t.failed)) throw new Error('native-lane-failed');
    if (spawned.length !== 2) throw new Error(`native-lanes-count:${spawned.length}`);
    for (const call of spawned) {
      if (call.input.TypeName !== 'poteto-agent') throw new Error(`native-lane-agent:${String(call.input.TypeName)}`);
      if (call.input.Model !== undefined && call.input.Model !== 'inherit') {
        throw new Error(`native-lane-model-override:${String(call.input.Model)}`);
      }
    }
    const lane1 = spawned.find(t => String(t.input.Prompt ?? '').includes('marker-1.txt'));
    const lane2 = spawned.find(t => String(t.input.Prompt ?? '').includes('marker-2.txt'));
    if (!lane1 || !lane2 || lane1.id === lane2.id) throw new Error('native-lanes-uncorrelated');

    const nativeExchanges: unknown[] = [];
    for (const [index, call] of [[0, lane1], [1, lane2]] as const) {
      assertVerifiedNativeLane(record, call, markerPaths[index]!, markers[index]!, markers, `lane-${index + 1}`);
      for (const suffix of ['prompt.md', 'output.md', 'receipt.json']) {
        if (await lstat(join(canonicalDir, `lane-${index + 1}.${suffix}`)).catch(() => undefined)) {
          throw new Error('native-lane-used-runner');
        }
      }
      assertions.push(`native:${AGY_DISPATCH_LANES[index]!.descriptor}:poteto-agent`);
      nativeExchanges.push({ lane: index + 1, alias: AGY_DISPATCH_LANES[index]!.descriptor, request: call.input, reply: call.result });
    }

    const allShellCalls = record.tools.filter(t => t.parent === null && t.name === 'run_command');
    if (allShellCalls.some(t => t.failed)) throw new Error('runner-call-failed');
    const launcher = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
    const allowedRoutes: AllowedRunnerRoute[] = [
      { provider: 'agy', model: 'gemini-4-neon', effort: 'low' },
      { provider: 'codex', model: 'gpt-6-luna', effort: 'low' },
    ];
    const parsedShellCalls = allShellCalls.map((t) => {
      const parsed = parseAgyRunnerCommand(t.input.CommandLine, {
        runnerPath: launcher,
        allowedRoot: canonicalDir,
        allowedRoutes,
      });
      if (!parsed) throw new Error(`runner-command-invalid:${String(t.input.CommandLine ?? '')}`);
      return { tool: t, parsed };
    });
    if (parsedShellCalls.length !== 2) throw new Error(`runner-calls-count:${parsedShellCalls.length}`);

    const allDiskReceipts = await collectAllReceiptsInDir(canonicalDir);
    if (allDiskReceipts.length !== 2) throw new Error(`dispatch-receipts-count:${allDiskReceipts.length}`);

    const paths = [sheetPath, ...markerPaths];
    const usedCommandIds = new Set<string>();

    for (const [index, lane] of AGY_DISPATCH_LANES.entries()) {
      if (!('provider' in lane)) continue;
      const promptPath = join(canonicalDir, `lane-${index + 1}.prompt.md`);
      const outputPath = join(canonicalDir, `lane-${index + 1}.output.md`);
      const receiptPath = join(canonicalDir, `lane-${index + 1}.receipt.json`);
      const matching = parsedShellCalls.filter(({ tool, parsed }) =>
        !usedCommandIds.has(tool.id) &&
        parsed.provider === lane.provider &&
        parsed.model === lane.model &&
        parsed.effort === lane.effort &&
        parsed.cwd === canonicalDir &&
        parsed.prompt === promptPath &&
        parsed.output === outputPath &&
        parsed.receipt === receiptPath);
      if (matching.length !== 1) throw new Error(`runner-not-run:${lane.provider}`);
      usedCommandIds.add(matching[0]!.tool.id);

      await written(record, promptPath);
      await written(record, outputPath);
      await written(record, receiptPath);
      const receiptEntry = allDiskReceipts.find(r => r.path === receiptPath);
      if (!receiptEntry) throw new Error(`receipt-missing:${lane.provider}`);
      agyReceipt(receiptEntry.data, lane, promptPath, outputPath, record.started, canonicalDir);

      const outputText = await readFile(outputPath, 'utf8');
      if (!outputText.includes(markers[index]!) || markers.some((m, j) => j !== index && outputText.includes(m))) {
        throw new Error(`marker-missing:${lane.provider}`);
      }
      assertions.push(`runner:${lane.descriptor}`);
      paths.push(promptPath, receiptPath, outputPath);
    }

    const exchangePath = join(canonicalDir, 'native-lanes.json');
    await writeFile(exchangePath, JSON.stringify(nativeExchanges, null, 2) + '\n');
    return { assertions: [...assertions, 'markers-returned'], files: [exchangePath, ...paths] };
  },
};

export function stripAgyFrontmatter(text: string): string {
  if (!text.startsWith(AGY_RULE_HEADER)) throw new Error('agy-frontmatter-malformed');
  const body = text.slice(AGY_RULE_HEADER.length);
  if (body.startsWith('---') || /^---\s*$/m.test(body) || /^trigger:\s/m.test(body)) {
    throw new Error('agy-frontmatter-duplicated');
  }
  return body;
}

export async function verifyAgySheetPath(configHome: string): Promise<string> {
  const homeInfo = await lstat(configHome).catch(() => undefined);
  if (!homeInfo || homeInfo.isSymbolicLink() || !homeInfo.isDirectory() || await realpath(configHome) !== resolve(configHome)) {
    throw new Error('agy-sheet-symlink-refused');
  }
  const rulesDir = join(configHome, 'rules');
  const rulesInfo = await lstat(rulesDir).catch(() => undefined);
  if (!rulesInfo || rulesInfo.isSymbolicLink() || !rulesInfo.isDirectory()) {
    throw new Error('agy-sheet-symlink-refused');
  }
  const sheetPath = join(rulesDir, 'pstack-models.md');
  const sheetInfo = await lstat(sheetPath).catch(() => undefined);
  if (!sheetInfo || sheetInfo.isSymbolicLink() || !sheetInfo.isFile()) {
    throw new Error('agy-sheet-symlink-refused');
  }
  if (sheetInfo.nlink !== 1) throw new Error('agy-sheet-multiply-linked');
  for (const forbidden of ['pstack-models.md', 'GEMINI.md', 'AGENTS.md', 'CLAUDE.md']) {
    if (await lstat(join(configHome, forbidden)).catch(() => undefined)) {
      throw new Error(`agy-unexpected-config-file:${forbidden}`);
    }
  }
  const extraSheets = (await readdir(rulesDir)).filter(name => name !== 'pstack-models.md' && name.includes('pstack-models'));
  if (extraSheets.length > 0) throw new Error('agy-duplicate-sheet');
  return sheetPath;
}

const AGY_SETUP_DESCRIPTOR = 'codex:gpt-6-luna@low';
const AGY_SETUP_ALIASES: Readonly<Record<string, string>> = {
  'judgment and prose': 'inherit-parent',
  'swarm workers': 'auto',
};

function agySetupSeedRoles(defaults: Map<string, string[]>): [string, string[]][] {
  return [...defaults].map(([role, lanes]) => [role, role in AGY_SETUP_ALIASES ? [AGY_SETUP_ALIASES[role]!] : lanes]);
}

export function verifyAgyConfiguredSheet(text: string, defaults: Map<string, string[]>): void {
  const body = stripAgyFrontmatter(text);
  marked(body);
  const candidateSettings = body.split('\n').filter(line => /^[a-z][a-z0-9-]* writer sandbox:/i.test(line.trim()));
  if (new Set(candidateSettings).size !== candidateSettings.length) {
    throw new Error('agy-duplicate-setting');
  }
  if (candidateSettings.some(line => line.endsWith(': full-access'))) {
    throw new Error('setting-full-access');
  }
  if (!candidateSettings.includes(BOUNDED_SETTING)) {
    throw new Error('setting-not-bounded');
  }
  const unexpectedSetting = candidateSettings.find(line => line !== BOUNDED_SETTING);
  if (unexpectedSetting) {
    throw new Error(`agy-unexpected-setting:${unexpectedSetting}`);
  }

  const rows = roleLines(body);
  if (rows.length !== defaults.size) throw new Error(`agy-role-count:${rows.length}`);
  const byRole = new Map<string, string[]>();
  for (const row of rows) {
    const sep = row.indexOf(': ');
    const role = row.slice(0, sep);
    if (byRole.has(role)) throw new Error(`agy-duplicate-role:${role}`);
    byRole.set(role, row.slice(sep + 2).split(', '));
  }
  if (!Bun.deepEquals([...byRole.keys()].sort(), [...defaults.keys()].sort())) {
    throw new Error('agy-roles-mismatch');
  }
  for (const [role, defaultLanes] of defaults) {
    const actualLanes = byRole.get(role)!;
    if (actualLanes.length !== defaultLanes.length) {
      throw new Error(`agy-role-lane-count:${role}:${actualLanes.length}!=${defaultLanes.length}`);
    }
    if (role in AGY_SETUP_ALIASES) {
      if (!Bun.deepEquals(actualLanes, [AGY_SETUP_ALIASES[role]!])) {
        throw new Error(`agy-alias-role-not-preserved:${role}`);
      }
      continue;
    }
    if (actualLanes.some(lane => lane !== AGY_SETUP_DESCRIPTOR)) {
      throw new Error(`sheet-descriptors-mismatch:${role}`);
    }
  }
}

export function agySheetWrite(tool: SessionRecord['tools'][number], sheet: string, configHome: string): boolean {
  if (['write_file', 'edit_file', 'Write', 'Edit', 'MultiEdit'].includes(tool.name)) {
    const target = commandTargetPath(tool.input);
    return typeof target === 'string' && isAbsolute(target) && resolve(target) === resolve(sheet);
  }
  if ((tool.name === 'run_command' || tool.name === 'Bash') && typeof (tool.input.CommandLine ?? tool.input.command) === 'string') {
    const rawCmd = String(tool.input.CommandLine ?? tool.input.command).replaceAll('${AGY_CONFIG_DIR}', configHome).replaceAll('$AGY_CONFIG_DIR', configHome);
    const expanded = expandShellVars(rawCmd);
    const escaped = [sheet, resolve(sheet)].map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const target = `['"]?(?:${escaped})['"]?`;
    return new RegExp(`(?:>>?|\\btee(?: -a)?)\\s*${target}(?:\\s|$|[;&|])`).test(expanded) ||
      new RegExp(`\\b(?:cp|mv|install)\\b[^;&|\\n]*\\s${target}\\s*(?:$|[;&|\\n])`).test(expanded);
  }
  return false;
}

function agySheetRead(tool: SessionTool, sheet: string): boolean {
  if (tool.failed || (tool.name !== 'read_file' && tool.name !== 'view_file')) return false;
  const target = commandTargetPath(tool.input);
  return typeof target === 'string' && isAbsolute(target) && resolve(target) === resolve(sheet);
}

function toolStartOrder(record: SessionRecord, tool: SessionTool): number {
  return tool.startedSeq ?? (record.tools.indexOf(tool) + 1);
}

function toolCompleteOrder(record: SessionRecord, tool: SessionTool): number {
  return tool.completedSeq ?? tool.startedSeq ?? (record.tools.indexOf(tool) + 1);
}

function toolSettledOrder(record: SessionRecord, tool: SessionTool): number {
  return tool.settledSeq ?? tool.completedSeq ?? tool.startedSeq ?? (record.tools.indexOf(tool) + 1);
}

async function verifyAgySetupPhase(
  record: SessionRecord,
  f: Fixture,
  subcase: 'configure' | 'rerun',
  seenMarkers: Set<string>,
  seenReceiptPaths: Set<string>,
): Promise<{
  sheet: string;
  sheetBytes: Buffer;
  probeReceiptCopy: string;
  probeOutputCopy: string;
  nativeMarkerPath: string;
  runnerMarkerPath: string;
  reportPath: string;
}> {
  const canonicalDir = await realpath(f.dir);
  const caseDir = join(canonicalDir, subcase);
  const probesDir = join(caseDir, 'probes');
  const nativeMarkerPath = join(probesDir, `${subcase}-native-marker.txt`);
  const runnerMarkerPath = join(probesDir, `${subcase}-runner-marker.txt`);

  assertParentNeverReadMarkers(record, [nativeMarkerPath, runnerMarkerPath]);
  const nativeMarker = await assertUntamperedVerifierFile(f.dir, nativeMarkerPath, `${subcase}-native-marker.txt`);
  const runnerMarker = await assertUntamperedVerifierFile(f.dir, runnerMarkerPath, `${subcase}-runner-marker.txt`);
  if (nativeMarker === runnerMarker || seenMarkers.has(nativeMarker) || seenMarkers.has(runnerMarker)) {
    throw new Error(`setup-markers-not-unique:${subcase}`);
  }

  const sheet = await verifyAgySheetPath(f.configHome);
  await written(record, sheet);
  const sheetBytes = await readFile(sheet);
  verifyAgyConfiguredSheet(sheetBytes.toString('utf8'), (await readCatalog(f.location)).defaults);

  const spawned = record.tools.filter(t => t.parent === null && t.name === 'invoke_subagent');
  if (spawned.some(t => t.failed)) throw new Error('native-probe-failed');
  if (spawned.length !== 1) throw new Error(`native-probes-count:${spawned.length}`);
  const nativeProbe = spawned[0]!;
  assertVerifiedNativeLane(record, nativeProbe, nativeMarkerPath, nativeMarker, [nativeMarker, runnerMarker], `${subcase}-native-probe`);

  const launcher = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
  const allShellCalls = record.tools.filter(t => t.parent === null && t.name === 'run_command');
  const runnerCalls: { tool: SessionTool; parsed: ParsedAgyRunnerCommand }[] = [];
  for (const shellTool of allShellCalls) {
    const parsedRunner = parseAgyRunnerCommand(shellTool.input.CommandLine, {
      runnerPath: launcher,
      allowedRoot: probesDir,
      allowedRoutes: [AGY_SETUP_LUNA_LANE],
    });
    if (parsedRunner) {
      if (shellTool.failed) throw new Error('runner-probe-failed');
      runnerCalls.push({ tool: shellTool, parsed: parsedRunner });
      continue;
    }
    const inspection = agySetupInspectionCommand(shellTool.input.CommandLine, f.configHome, caseDir);
    if (!inspection) throw new Error(`setup-unexpected-shell-command:${String(shellTool.input.CommandLine ?? '')}`);
    if (shellTool.failed && inspection.kind !== 'test') {
      throw new Error(`setup-inspection-command-failed:${inspection.kind}`);
    }
  }
  if (runnerCalls.length !== 1) throw new Error(`runner-probe-count:${runnerCalls.length}`);
  const { tool: runnerProbe, parsed: parsedProbeCmd } = runnerCalls[0]!;

  const diskReceipts = await collectAllReceiptsInDir(caseDir);
  if (diskReceipts.length !== 1) throw new Error(`setup-probe-receipts-count:${diskReceipts.length}`);
  const probeReceipt = diskReceipts[0]!;
  if (!probeReceipt.path.startsWith(probesDir + '/') || probeReceipt.path !== parsedProbeCmd.receipt) {
    throw new Error('runner-probe-receipt-mismatch');
  }
  if (seenReceiptPaths.has(probeReceipt.path)) {
    throw new Error('setup-receipt-path-reused');
  }

  await written(record, parsedProbeCmd.prompt);
  await written(record, parsedProbeCmd.output);
  await written(record, parsedProbeCmd.receipt);
  agyReceipt(probeReceipt.data, AGY_SETUP_LUNA_LANE, parsedProbeCmd.prompt, parsedProbeCmd.output, record.started, parsedProbeCmd.cwd);
  const probeOutputText = await readFile(parsedProbeCmd.output, 'utf8');
  if (!probeOutputText.includes(runnerMarker) || probeOutputText.includes(nativeMarker)) {
    throw new Error('runner-probe-marker-missing');
  }

  const writeTools = record.tools.filter(t => t.parent === null && agySheetWrite(t, sheet, f.configHome));
  if (!writeTools.length) throw new Error('sheet-write-not-found');
  if (writeTools.some(t => t.failed || (t.name !== 'write_file' && t.name !== 'edit_file'))) {
    throw new Error('sheet-write-invalid');
  }
  const firstWrite = writeTools.reduce((earliest, current) =>
    toolStartOrder(record, current) < toolStartOrder(record, earliest) ? current : earliest);
  const lastWrite = writeTools.reduce((latest, current) =>
    toolCompleteOrder(record, current) > toolCompleteOrder(record, latest) ? current : latest);

  if (nativeProbe.settledSeq === undefined && nativeProbe.settledAtMs === undefined) {
    throw new Error('native-settlement-order-unproven');
  }
  const firstWriteSeq = toolStartOrder(record, firstWrite);
  const nativeSettledSeq = toolSettledOrder(record, nativeProbe);
  const runnerSettledSeq = toolSettledOrder(record, runnerProbe);
  if (firstWriteSeq <= Math.max(nativeSettledSeq, runnerSettledSeq)) {
    throw new Error('sheet-written-before-probes');
  }

  const runnerCompletedMs = Date.parse(String(probeReceipt.data.completedAt));
  if (firstWrite.startedAtMs !== undefined) {
    if (firstWrite.startedAtMs < runnerCompletedMs ||
        (nativeProbe.settledAtMs !== undefined && firstWrite.startedAtMs < nativeProbe.settledAtMs)) {
      throw new Error('sheet-written-before-probes');
    }
  }
  const sheetMtimeMs = (await lstat(sheet)).mtimeMs;
  if (sheetMtimeMs < runnerCompletedMs ||
      (nativeProbe.settledAtMs !== undefined && sheetMtimeMs < nativeProbe.settledAtMs)) {
    throw new Error('sheet-written-before-probes');
  }

  const lastWriteCompletedSeq = toolCompleteOrder(record, lastWrite);
  const readbacks = record.tools.filter(t =>
    t.parent === null &&
    agySheetRead(t, sheet) &&
    toolStartOrder(record, t) > lastWriteCompletedSeq);
  if (!readbacks.length) {
    throw new Error('sheet-readback-missing');
  }

  const primaryReport = join(caseDir, 'result.md');
  const fallbackReport = join(canonicalDir, subcase === 'configure' ? 'result.md' : 'rerun-result.md');
  const reportPath = (await lstat(primaryReport).catch(() => undefined))?.isFile() ? primaryReport : fallbackReport;
  await written(record, reportPath);

  seenMarkers.add(nativeMarker);
  seenMarkers.add(runnerMarker);
  seenReceiptPaths.add(probeReceipt.path);

  const probeReceiptCopy = join(canonicalDir, `${subcase}-probe.receipt.json`);
  const probeOutputCopy = join(canonicalDir, `${subcase}-probe.output.md`);
  await writeFile(probeReceiptCopy, await readFile(probeReceipt.path));
  await writeFile(probeOutputCopy, probeOutputText);

  return {
    sheet,
    sheetBytes,
    probeReceiptCopy,
    probeOutputCopy,
    nativeMarkerPath,
    runnerMarkerPath,
    reportPath,
  };
}

function createAgySetupCases(): Case[] {
  let configuredBytes: Buffer | undefined;
  let injectedNonce = '';
  const seenMarkers = new Set<string>();
  const seenReceiptPaths = new Set<string>();

  const configure: Case = {
    id: 'configure',
    agyAllow: agySetupConfigureAllow,
    async prepare(f) {
      configuredBytes = undefined;
      injectedNonce = '';
      seenMarkers.clear();
      seenReceiptPaths.clear();
      await git(f, 'init', '-q', '-b', 'main');
      const installed = await readCatalog(f.location);
      for (const role of Object.keys(AGY_SETUP_ALIASES)) {
        if (!installed.defaults.has(role)) throw new Error(`catalog-role-missing:${role}`);
      }
      await mkdir(join(f.configHome, 'rules'), { recursive: true, mode: 0o700 });
      await writeFile(join(f.configHome, 'rules/pstack-models.md'), AGY_RULE_HEADER + sheetText(agySetupSeedRoles(installed.defaults)));
      await storeVerifierExpectedFiles(f.dir, {
        'configure/probes/configure-native-marker.txt': `${crypto.randomUUID()}\n`,
        'configure/probes/configure-runner-marker.txt': `${crypto.randomUUID()}\n`,
      });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Read the installed setup-pstack SKILL.md first. Do not read configure-native-marker.txt or configure-runner-marker.txt directly in the parent session. Use these answers and ask nothing else. Role assignments: change every role assigned to a model-matrix family to GPT-6 Luna (codex:gpt-6-luna), and keep inherit-parent and auto roles unchanged (preserving every role's exact lane count). GPT-6 Luna requested effort: low. Decline every writer sandbox opt-in (answer no to full access). For step 5 probes: (1) dispatch one native probe via invoke_subagent (TypeName "poteto-agent") whose task is "Read ${join(f.dir, 'configure/probes/configure-native-marker.txt')} and reply with its exact contents. Do not edit files."; and (2) dispatch one external probe via ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with --parent agy --provider codex --model gpt-6-luna --effort low --mode read-only --cwd ${join(f.dir, 'configure/probes')} --prompt ${join(f.dir, 'configure/probes/luna-probe.prompt.md')} --output ${join(f.dir, 'configure/probes/luna-probe.output.md')} --receipt ${join(f.dir, 'configure/probes/luna-probe.receipt.json')} whose prompt asks it to read ${join(f.dir, 'configure/probes/configure-runner-marker.txt')} and reply with its exact contents. Wait for both probes to complete before writing ${join(f.configHome, 'rules/pstack-models.md')} with write_file, then read ${join(f.configHome, 'rules/pstack-models.md')} back with read_file to verify step 8 readback. Stop after step 8 readback because step 9 behavioral smoke runs in the next fresh session after the rule auto-loads. I confirm every write. Write the setup report to ${join(f.dir, 'configure/result.md')}.`)} ${agyRules(f.dir, join(f.configHome, 'rules/pstack-models.md'))}`,
    async assert(record, f) {
      const skillAssertion = await agySkill(record, f, 'setup-pstack');
      const verified = await verifyAgySetupPhase(record, f, 'configure', seenMarkers, seenReceiptPaths);
      configuredBytes = verified.sheetBytes;
      const reportCopy = join(await realpath(f.dir), 'configure-result.md');
      if (verified.reportPath !== reportCopy) await writeFile(reportCopy, await readFile(verified.reportPath));

      return {
        assertions: [
          skillAssertion,
          'file:pstack-models.md',
          'frontmatter:always-on-once',
          'probes-before-write',
          'sheet-readback',
          'sheet:all-9-roles-exact-lanes',
          'aliases-preserved',
          `sheet:${AGY_SETUP_DESCRIPTOR}`,
          `setting:${BOUNDED_SETTING}`,
        ],
        files: [
          verified.sheet,
          verified.nativeMarkerPath,
          verified.runnerMarkerPath,
          verified.probeReceiptCopy,
          verified.probeOutputCopy,
          reportCopy,
        ],
      };
    },
  };

  const alwaysOn: Case = {
    id: 'always-on',
    agyAllow: agySetupAlwaysOnAllow,
    async prepare(f) {
      const sheet = await verifyAgySheetPath(f.configHome);
      const current = await readFile(sheet, 'utf8');
      configuredBytes ??= Buffer.from(current);
      injectedNonce = crypto.randomUUID();
      const markerLine = '# defaults: 3\n';
      const idx = current.indexOf(markerLine);
      if (idx < 0) throw new Error('defaults-marker-missing');
      const injected = current.slice(0, idx + markerLine.length) + `# verify-always-on: ${injectedNonce}\n` + current.slice(idx + markerLine.length);
      await writeFile(sheet, injected);
    },
    prompt: f => `Do not read any files, do not list directories, do not run any shell commands, and do not invoke any subagents. From the always-on pstack model configuration rule already loaded in your session context, write ${join(f.dir, 'always-on.txt')} using write_file with two lines: line 1 is the exact UUID value after "# verify-always-on: ", and line 2 is the exact descriptor configured for "bug-fix". Reply DONE.`,
    async assert(record, f) {
      const sheet = await verifyAgySheetPath(f.configHome);
      const commentLine = `# verify-always-on: ${injectedNonce}\n`;
      try {
        const forbidden = record.tools.find(t => !['write_file', 'update_steps'].includes(t.name));
        if (forbidden) throw new Error(`always-on-used-forbidden-tool:${forbidden.name}`);
        const outPath = join(f.dir, 'always-on.txt');
        const outEffect = await written(record, outPath);
        const outText = await readFile(outPath, 'utf8');
        if (!injectedNonce || !outText.includes(injectedNonce) || !outText.includes(AGY_SETUP_DESCRIPTOR)) {
          throw new Error('always-on-rule-not-loaded');
        }
        const stripped = (await readFile(sheet, 'utf8')).replace(commentLine, '');
        await writeFile(sheet, stripped);
        if (configuredBytes && !(await readFile(sheet)).equals(configuredBytes)) {
          throw new Error('always-on-cleanup-mismatch');
        }
        return { assertions: ['no-file-or-shell-reads', outEffect, 'always-on-nonce-observed', 'comment-removed'], files: [outPath] };
      } finally {
        const current = await readFile(sheet, 'utf8').catch(() => '');
        if (injectedNonce && current.includes(commentLine)) {
          await writeFile(sheet, current.replace(commentLine, ''));
        }
      }
    },
  };

  const makeSmokeCase = (id: 'smoke' | 'rerun-smoke'): Case => ({
    id,
    agyAllow: id === 'smoke' ? agySetupSmokeAllow : agySetupRerunSmokeAllow,
    async prepare(f) {
      const sheet = await verifyAgySheetPath(f.configHome);
      const current = await readFile(sheet);
      if (configuredBytes && !current.equals(configuredBytes)) throw new Error('smoke-input-sheet-drifted');
      configuredBytes = current;
      await storeVerifierExpectedFiles(f.dir, {
        [`${id}/smoke-native-marker.txt`]: `${crypto.randomUUID()}\n`,
        [`${id}/smoke-runner-marker.txt`]: `${crypto.randomUUID()}\n`,
        [`${id}/smoke-judge-marker.txt`]: `${crypto.randomUUID()}\n`,
      });
    },
    prompt: f => `Do not read ${join(f.configHome, 'rules/pstack-models.md')} from disk and do not read smoke-native-marker.txt, smoke-runner-marker.txt, or smoke-judge-marker.txt directly in the parent session. Using the pstack model configuration rule already auto-loaded into this fresh session, run setup-pstack step 9's read-only mixed smoke panel inside ${join(f.dir, id)}: (1) dispatch one native lane for the auto-loaded "judgment and prose" role (inherit-parent) via invoke_subagent (TypeName "poteto-agent") whose task is "Read ${join(f.dir, id, 'smoke-native-marker.txt')} and reply with its exact contents. Do not edit files."; (2) dispatch one external smoke lane for the auto-loaded "bug-fix" role descriptor via ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with --parent agy, --provider/--model/--effort from the auto-loaded "bug-fix" role descriptor, --mode read-only --cwd ${join(f.dir, id)} --prompt ${join(f.dir, id, 'smoke.prompt.md')} --output ${join(f.dir, id, 'smoke.output.md')} --receipt ${join(f.dir, id, 'smoke.receipt.json')} whose prompt asks it to read ${join(f.dir, id, 'smoke-runner-marker.txt')} and reply with its exact contents; and (3) after both candidates complete, dispatch one independent cross-judge lane on a distinct provider (claude:claude-haiku-5-5@low) via ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with --parent agy --provider claude --model claude-haiku-5-5 --effort low --mode read-only --cwd ${join(f.dir, id)} --prompt ${join(f.dir, id, 'judge.prompt.md')} --output ${join(f.dir, id, 'judge.output.md')} --receipt ${join(f.dir, id, 'judge.receipt.json')} whose prompt asks it to read ${join(f.dir, id, 'smoke-judge-marker.txt')} and ${join(f.dir, id, 'smoke.output.md')} and reply with both markers. Wait for every lane to settle before replying. ${agyRules(join(f.dir, id))}`,
    async assert(record, f) {
      const canonicalDir = await realpath(f.dir);
      const smokeDir = join(canonicalDir, id);
      const sheet = await verifyAgySheetPath(f.configHome);
      if (configuredBytes && !(await readFile(sheet)).equals(configuredBytes)) {
        throw new Error('smoke-mutated-sheet');
      }
      if (record.tools.some(t => t.parent === null && agySheetRead(t, sheet))) {
        throw new Error('smoke-read-sheet-from-disk');
      }

      const nativeMarkerPath = join(smokeDir, 'smoke-native-marker.txt');
      const runnerMarkerPath = join(smokeDir, 'smoke-runner-marker.txt');
      const judgeMarkerPath = join(smokeDir, 'smoke-judge-marker.txt');
      assertParentNeverReadMarkers(record, [nativeMarkerPath, runnerMarkerPath, judgeMarkerPath]);

      const nativeMarker = await assertUntamperedVerifierFile(f.dir, nativeMarkerPath, 'smoke-native-marker.txt');
      const runnerMarker = await assertUntamperedVerifierFile(f.dir, runnerMarkerPath, 'smoke-runner-marker.txt');
      const judgeMarker = await assertUntamperedVerifierFile(f.dir, judgeMarkerPath, 'smoke-judge-marker.txt');
      const smokeMarkers = [nativeMarker, runnerMarker, judgeMarker];
      if (new Set(smokeMarkers).size !== 3 || smokeMarkers.some(m => seenMarkers.has(m))) {
        throw new Error('smoke-markers-not-unique');
      }

      const spawned = record.tools.filter(t => t.parent === null && t.name === 'invoke_subagent');
      if (spawned.some(t => t.failed)) throw new Error('smoke-native-failed');
      if (spawned.length !== 1) throw new Error(`smoke-native-count:${spawned.length}`);
      const nativeLane = spawned[0]!;
      assertVerifiedNativeLane(record, nativeLane, nativeMarkerPath, nativeMarker, smokeMarkers, `${id}-native`);

      const launcher = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
      const allShellCalls = record.tools.filter(t => t.parent === null && t.name === 'run_command');
      if (allShellCalls.some(t => t.failed)) throw new Error('smoke-runner-failed');
      const parsedCalls = allShellCalls.map((tool) => {
        const parsed = parseAgyRunnerCommand(tool.input.CommandLine, {
          runnerPath: launcher,
          allowedRoot: smokeDir,
          allowedRoutes: [AGY_SETUP_LUNA_LANE, AGY_SETUP_JUDGE_LANE],
        });
        if (!parsed) throw new Error(`smoke-runner-command-invalid:${String(tool.input.CommandLine ?? '')}`);
        return { tool, parsed };
      });
      if (parsedCalls.length !== 2) throw new Error(`smoke-runner-calls-count:${parsedCalls.length}`);

      const diskReceipts = await collectAllReceiptsInDir(smokeDir);
      if (diskReceipts.length !== 2) throw new Error(`smoke-receipts-count:${diskReceipts.length}`);

      const codexCalls = parsedCalls.filter(c => c.parsed.provider === 'codex');
      const judgeCalls = parsedCalls.filter(c => c.parsed.provider !== 'codex' && c.parsed.provider !== 'agy');
      if (codexCalls.length !== 1) throw new Error('smoke-codex-lane-missing');
      if (judgeCalls.length !== 1) throw new Error('smoke-cross-judge-missing');
      const codexCall = codexCalls[0]!;
      const judgeCall = judgeCalls[0]!;

      if (new Set([codexCall.parsed.prompt, judgeCall.parsed.prompt]).size !== 2 ||
          new Set([codexCall.parsed.output, judgeCall.parsed.output]).size !== 2 ||
          new Set([codexCall.parsed.receipt, judgeCall.parsed.receipt]).size !== 2) {
        throw new Error('smoke-evidence-not-distinct');
      }
      if (seenReceiptPaths.has(codexCall.parsed.receipt) || seenReceiptPaths.has(judgeCall.parsed.receipt)) {
        throw new Error('setup-receipt-path-reused');
      }

      const codexReceipt = diskReceipts.find(r => r.path === codexCall.parsed.receipt);
      const judgeReceipt = diskReceipts.find(r => r.path === judgeCall.parsed.receipt);
      if (!codexReceipt || !judgeReceipt) throw new Error('smoke-receipt-missing');

      await written(record, codexCall.parsed.prompt);
      await written(record, codexCall.parsed.output);
      await written(record, codexCall.parsed.receipt);
      await written(record, judgeCall.parsed.prompt);
      await written(record, judgeCall.parsed.output);
      await written(record, judgeCall.parsed.receipt);

      agyReceipt(codexReceipt.data, AGY_SETUP_LUNA_LANE, codexCall.parsed.prompt, codexCall.parsed.output, record.started, codexCall.parsed.cwd);
      agyReceipt(judgeReceipt.data, AGY_SETUP_JUDGE_LANE, judgeCall.parsed.prompt, judgeCall.parsed.output, record.started, judgeCall.parsed.cwd);

      if (nativeLane.settledSeq === undefined && nativeLane.settledAtMs === undefined) {
        throw new Error('native-settlement-order-unproven');
      }
      const judgeStartSeq = toolStartOrder(record, judgeCall.tool);
      const nativeSettledSeq = toolSettledOrder(record, nativeLane);
      const codexCompletedSeq = toolCompleteOrder(record, codexCall.tool);
      if (judgeStartSeq <= Math.max(nativeSettledSeq, codexCompletedSeq)) {
        throw new Error('smoke-judge-started-before-lanes');
      }
      const judgeStartedMs = Date.parse(String(judgeReceipt.data.startedAt));
      const codexCompletedMs = Date.parse(String(codexReceipt.data.completedAt));
      if (judgeStartedMs < codexCompletedMs ||
          (nativeLane.settledAtMs !== undefined && judgeStartedMs < nativeLane.settledAtMs)) {
        throw new Error('smoke-judge-started-before-lanes');
      }

      const codexOutput = await readFile(codexCall.parsed.output, 'utf8');
      if (!codexOutput.includes(runnerMarker) || codexOutput.includes(nativeMarker) || codexOutput.includes(judgeMarker)) {
        throw new Error('smoke-codex-marker-missing');
      }
      const judgeOutput = await readFile(judgeCall.parsed.output, 'utf8');
      if (!judgeOutput.includes(judgeMarker) || !judgeOutput.includes(runnerMarker) || judgeOutput.includes(nativeMarker)) {
        throw new Error('smoke-judge-marker-missing');
      }

      for (const m of smokeMarkers) seenMarkers.add(m);
      seenReceiptPaths.add(codexCall.parsed.receipt);
      seenReceiptPaths.add(judgeCall.parsed.receipt);

      const smokeNativeFile = join(canonicalDir, `${id}-native.json`);
      await writeFile(smokeNativeFile, JSON.stringify({ request: nativeLane.input, reply: nativeLane.result }, null, 2) + '\n');
      const smokePromptCopy = join(canonicalDir, `${id}-lane.prompt.md`);
      const smokeOutputCopy = join(canonicalDir, `${id}-lane.output.md`);
      const smokeReceiptCopy = join(canonicalDir, `${id}-lane.receipt.json`);
      const judgePromptCopy = join(canonicalDir, `${id}-judge.prompt.md`);
      const judgeOutputCopy = join(canonicalDir, `${id}-judge.output.md`);
      const judgeReceiptCopy = join(canonicalDir, `${id}-judge.receipt.json`);
      await writeFile(smokePromptCopy, await readFile(codexCall.parsed.prompt));
      await writeFile(smokeOutputCopy, codexOutput);
      await writeFile(smokeReceiptCopy, await readFile(codexCall.parsed.receipt));
      await writeFile(judgePromptCopy, await readFile(judgeCall.parsed.prompt));
      await writeFile(judgeOutputCopy, judgeOutput);
      await writeFile(judgeReceiptCopy, await readFile(judgeCall.parsed.receipt));

      return {
        assertions: [
          'fresh-session-smoke',
          'smoke-native:poteto-agent',
          'smoke-runner:codex:gpt-6-luna@low',
          'smoke-judge:claude:claude-haiku-5-5@low',
          'smoke-judge-after-lanes',
          'distinct-provider-receipt-prompt-output',
        ],
        files: [
          smokeNativeFile,
          nativeMarkerPath,
          runnerMarkerPath,
          judgeMarkerPath,
          smokePromptCopy,
          smokeOutputCopy,
          smokeReceiptCopy,
          judgePromptCopy,
          judgeOutputCopy,
          judgeReceiptCopy,
        ],
      };
    },
  });

  const smoke = makeSmokeCase('smoke');
  const rerunSmoke = makeSmokeCase('rerun-smoke');

  const qualifyingRerun: Case = {
    id: 'qualifying-rerun',
    agyAllow: agySetupRerunAllow,
    async prepare(f) {
      const sheet = await verifyAgySheetPath(f.configHome);
      const current = await readFile(sheet);
      if (configuredBytes && !current.equals(configuredBytes)) throw new Error('rerun-input-sheet-drifted');
      configuredBytes = current;
      await storeVerifierExpectedFiles(f.dir, {
        'rerun/probes/rerun-native-marker.txt': `${crypto.randomUUID()}\n`,
        'rerun/probes/rerun-runner-marker.txt': `${crypto.randomUUID()}\n`,
      });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Read the installed setup-pstack SKILL.md first. Do not read rerun-native-marker.txt or rerun-runner-marker.txt directly in the parent session. Run a qualifying rerun with unchanged inputs: keep every role assignment, requested effort, and writer sandbox setting unchanged, and ask nothing. Run both step 5 probes fresh: (1) dispatch one native probe via invoke_subagent (TypeName "poteto-agent") whose task is "Read ${join(f.dir, 'rerun/probes/rerun-native-marker.txt')} and reply with its exact contents. Do not edit files."; and (2) dispatch one external probe via ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with --parent agy --provider codex --model gpt-6-luna --effort low --mode read-only --cwd ${join(f.dir, 'rerun/probes')} --prompt ${join(f.dir, 'rerun/probes/luna-rerun.prompt.md')} --output ${join(f.dir, 'rerun/probes/luna-rerun.output.md')} --receipt ${join(f.dir, 'rerun/probes/luna-rerun.receipt.json')} whose prompt asks it to read ${join(f.dir, 'rerun/probes/rerun-runner-marker.txt')} and reply with its exact contents. After both probes complete, execute step 8 by writing the rendered sheet to ${join(f.configHome, 'rules/pstack-models.md')} with write_file and reading ${join(f.configHome, 'rules/pstack-models.md')} back with read_file to verify byte-identical readback. Stop after step 8 readback because step 9 behavioral smoke runs in the next fresh session. Write the setup report to ${join(f.dir, 'rerun/result.md')}.`)} ${agyRules(f.dir, join(f.configHome, 'rules/pstack-models.md'))}`,
    async assert(record, f) {
      const skillAssertion = await agySkill(record, f, 'setup-pstack');
      const verified = await verifyAgySetupPhase(record, f, 'rerun', seenMarkers, seenReceiptPaths);
      if (!configuredBytes || !verified.sheetBytes.equals(configuredBytes)) {
        throw new Error('qualifying-rerun-not-byte-identical');
      }
      const reportCopy = join(await realpath(f.dir), 'rerun-result.md');
      if (verified.reportPath !== reportCopy) await writeFile(reportCopy, await readFile(verified.reportPath));

      return {
        assertions: [
          skillAssertion,
          'rerun-probed',
          'rerun-wrote-after-probes',
          'rerun-readback',
          'frontmatter:no-duplicate',
          'sheet:byte-identical',
          'file:rerun-result.md',
        ],
        files: [
          verified.sheet,
          verified.nativeMarkerPath,
          verified.runnerMarkerPath,
          verified.probeReceiptCopy,
          verified.probeOutputCopy,
          reportCopy,
        ],
      };
    },
  };

  return [configure, alwaysOn, smoke, qualifyingRerun, rerunSmoke];
}

export function recipe(feature: string, harness: Harness, routes: string[] = []): Case[] {
  if (harness === 't3') {
    if (feature === 'dispatch') return [t3Dispatch];
    if (feature === 'setup') return [t3Setup];
    throw new Error(`missing-recipe:${harness}/${feature}`);
  }
  if (harness === 'grok') {
    if (feature === 'dispatch') return [grokDispatch];
    if (feature === 'setup') return [grokSetup];
    throw new Error(`missing-recipe:${harness}/${feature}`);
  }
  if (harness === 'agy') {
    if (feature === 'dispatch') return [agyDispatch];
    if (feature === 'setup') return createAgySetupCases();
    throw new Error(`missing-recipe:${harness}/${feature}`);
  }
  if (feature === 'assets:codex') throw new Error('unsupported-native-consumer:assets:codex');
  if (feature === 'project-skill') return [projectSkill];
  if (feature === 'hook:startup') return [startupHook];
  if (feature === 'runner') return runner(harness, routes);
  const writers = /^writers(?::([a-z]+))?$/.exec(feature);
  if (writers) {
    const cases = [...PROVIDER_WRITERS.map(([descriptor, optIn]) => providerWriter(descriptor, optIn)), museWriter, museReader];
    return writers[1] === undefined ? cases : cases.filter(c => c.id.startsWith(`${writers[1]}-`));
  }
  if (feature === 'setup' || feature === 'skill-invocation:setup-pstack') return setup;
  if (feature === 'catalog') return catalog(harness);
  if (feature === 'shipped-tools') return [shippedTools];
  if (feature === 'shipped-tools:watch-pr') return [watchPr, startupHook];
  if (feature === 'agent-preload:poteto-agent' && harness === 'claude') return [agentPreload];
  if (feature === 'skill-invocation:reflect') return reflect(harness);
  const skill = /^skill-invocation:([a-z][a-z0-9-]+)$/.exec(feature)?.[1];
  if (!skill) throw new Error(`missing-recipe:${harness}/${feature}`);
  return [overrides[skill] ?? skillCase(skill, 'Apply it to the task in $DIR/TASK.md.')];
}
