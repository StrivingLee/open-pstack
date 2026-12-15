import { afterEach, describe, expect, test } from 'bun:test';
import { link as hardlink, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import registryData from '../features/registry.json';
import {
  AGY_DISPATCH_LANES,
  AGY_RULE_HEADER,
  agyAgents,
  agyDispatchAllow,
  agyReceipt,
  agySafeCommand,
  agySetupAlwaysOnAllow,
  agySetupConfigureAllow,
  agySheetWrite,
  readCatalog,
  recipe,
  stripAgyFrontmatter,
  verifyAgyConfiguredSheet,
  verifyAgySheetPath,
  type Fixture,
} from '../features/recipes.ts';
import {
  AGY_DEFAULT_MODEL,
  agyInstallation,
  agyLaunch,
  agyLoginProbe,
  agyPermissionAnswer,
  agySession,
  parseAgy,
} from './agy.ts';
import { agyEnv, command, treeHash } from './io.ts';
import type { SessionRecord } from './types.ts';

const MAIN = '01a1bc71-6890-7753-8fe5-126e7a38df5c';
const CHILD_1 = '01a1bc71-7514-7380-a5ac-8381a8802b0c';
const CHILD_2 = '01a1bc71-8888-7380-a5ac-8381a8802b0d';
const USAGE = { inputTokens: 120, outputTokens: 45, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 175 };

const roots: string[] = [];
const savedEnv = { HOME: process.env.HOME, PSTACK_VERIFY_AGY_MODEL: process.env.PSTACK_VERIFY_AGY_MODEL };
afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pstack-agy-')));
  roots.push(root);
  return root;
}

const agentMsg = (message: Record<string, unknown>) => JSON.stringify({ from: 'agent', message });
const clientMsg = (message: Record<string, unknown>) => JSON.stringify({ from: 'client', message });
const acpUpdate = (sessionId: string, update: Record<string, unknown>) =>
  agentMsg({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
const acpCall = (sessionId: string, toolCallId: string, name: string, rawInput: Record<string, unknown>, status = 'in_progress') =>
  acpUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId, name, title: name, rawInput, status });
const acpDone = (sessionId: string, toolCallId: string, rawOutput?: unknown, status = 'completed') =>
  acpUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status, ...(rawOutput !== undefined ? { rawOutput } : {}) });

const PLUGINS_JSON = JSON.stringify([{
  name: 'pstack',
  enabled: true,
  version: '1.22.0',
  source: 'antigravity',
  path: '/isolated/install/.gemini/config/plugins/pstack',
  skills: registryData.skills,
  agents: ['comment-sicko', 'poteto-agent'],
}]);

const PARENT_TRANSCRIPT = [
  JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nprompt\n</USER_REQUEST>' }),
  JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-low', content: 'done' }),
].join('\n');

function baseHandshake(sessionId = MAIN, modelId = AGY_DEFAULT_MODEL): string[] {
  return [
    clientMsg({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } }),
    agentMsg({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' } } }),
    clientMsg({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/fixture', mcpServers: [] } }),
    agentMsg({ jsonrpc: '2.0', id: 2, result: { sessionId, models: { currentModelId: 'default' } } }),
    clientMsg({ jsonrpc: '2.0', id: 3, method: 'session/set_model', params: { sessionId, modelId } }),
    agentMsg({ jsonrpc: '2.0', id: 3, result: {} }),
    clientMsg({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'go' }] } }),
  ];
}

const promptEnd = (usage: unknown = USAGE, stopReason = 'end_turn') =>
  agentMsg({ jsonrpc: '2.0', id: 4, result: { stopReason, ...(usage !== null ? { usage } : {}) } });

describe('ACP stream and native artifact parsing', () => {
  test('handles out-of-order interleaved events, skill loads, non-zero commands, and correlated subagents', () => {
    const stream = [
      ...baseHandshake(),
      acpDone(MAIN, 'call_skill', 'skill contents', 'completed'),
      acpCall(MAIN, 'call_skill', 'read_file', { Path: '/isolated/install/.gemini/config/plugins/pstack/skills/poteto-mode/SKILL.md' }, 'in_progress'),
      acpCall(MAIN, 'call_sub_1', 'invoke_subagent', { TypeName: 'poteto-agent', Role: 'lane-1', Prompt: 'Read /f/marker-1.txt' }),
      acpCall(MAIN, 'call_sub_2', 'invoke_subagent', { TypeName: 'poteto-agent', Role: 'lane-2', Prompt: 'Read /f/marker-2.txt' }),
      acpDone(MAIN, 'call_sub_2'),
      acpDone(MAIN, 'call_sub_1'),
      acpCall(MAIN, 'call_probe_test', 'run_command', { CommandLine: 'test -L /f/regular' }),
      acpCall(MAIN, 'call_runner', 'run_command', { CommandLine: '/isolated/pstack-runner --parent agy' }),
      agentMsg({
        jsonrpc: '2.0',
        id: '1',
        method: 'session/request_permission',
        params: {
          sessionId: MAIN,
          toolCall: { toolCallId: 'call_runner' },
          options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
        },
      }),
      clientMsg({ jsonrpc: '2.0', id: '1', result: { outcome: { outcome: 'selected', optionId: 'allow' } } }),
      acpDone(MAIN, 'call_probe_test', { output: 'exited 1', exit_code: 1 }, 'completed'),
      acpDone(MAIN, 'call_runner', { output: 'Command exited with code 0.', exit_code: 0 }, 'completed'),
      promptEnd(),
    ].join('\n');

    const promptText = 'Do not count /spoofed/skills/fake/SKILL.md in prompt text';
    const parentNative = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: `<USER_REQUEST>\n${promptText}\n</USER_REQUEST>\n<skill name="setup-pstack" path="/isolated/install/.gemini/config/plugins/pstack/skills/setup-pstack/SKILL.md"/>`,
      }),
    ].join('\n');

    const child1Transcript = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Read /f/marker-1.txt' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/f/marker-1.txt"' } },
          { name: 'send_message', args: { Recipient: JSON.stringify(MAIN), Message: '"MARKER_ONE"' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'MARKER_ONE\n' }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: 'sent' }),
    ].join('\n');

    const child2Transcript = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'Read /f/marker-2.txt' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file', args: { Path: '"/f/marker-2.txt"' } }],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'MARKER_TWO\n' }),
    ].join('\n');

    const subagents = JSON.stringify({
      subagents: [
        { meta: { conversationId: CHILD_2, subagentDescriptor: { typeName: 'poteto-agent', role: 'lane-2' }, state: 'IDLE', spawnStepIndex: 4 }, transcript: child2Transcript },
        { meta: { conversationId: CHILD_1, subagentDescriptor: { typeName: 'poteto-agent', role: 'lane-1' }, state: 'DONE', spawnStepIndex: 3 }, transcript: child1Transcript },
      ],
      messages: [{ id: 'msg_2', senderConversationId: CHILD_2, content: 'MARKER_TWO' }],
    });

    const record = parseAgy(stream, 0, 100, PLUGINS_JSON, parentNative, subagents, promptText);
    expect(record.skills).toEqual([
      '/isolated/install/.gemini/config/plugins/pstack/skills/poteto-mode',
      '/isolated/install/.gemini/config/plugins/pstack/skills/setup-pstack',
    ]);
    expect(record.commands).toEqual(['/isolated/pstack-runner --parent agy']);
    expect(record.agents).toEqual(['comment-sicko', 'poteto-agent']);
    expect(record.tools.find(t => t.id === 'call_probe_test')?.failed).toBe(true);
    expect(record.tools.find(t => t.id === 'call_runner')?.failed).toBe(false);
    expect(record.tools.find(t => t.id === 'call_sub_1')?.result).toBe('MARKER_ONE');
    expect(record.tools.find(t => t.id === 'call_sub_2')?.result).toBe('MARKER_TWO');
    expect(record.tools.filter(t => t.parent === 'call_sub_1').map(t => [t.name, t.input.Path])).toEqual([
      ['read_file', '/f/marker-1.txt'],
      ['send_message', undefined],
    ]);
    expect(record.tools.filter(t => t.parent === 'call_sub_2').map(t => [t.name, t.input.Path])).toEqual([
      ['read_file', '/f/marker-2.txt'],
    ]);
  });

  test('fails closed on provider warning chunks, missing usage, JSON-RPC errors, wrong session, pending/failed/denied tools, and unfinished children', () => {
    const emptySubagents = JSON.stringify({ subagents: [], messages: [] });

    const warningStream = [
      ...baseHandshake(),
      acpUpdate(MAIN, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\u26a0 HTTP 429 Quota exhausted\n' } }),
      promptEnd(null),
    ].join('\n');
    expect(() => parseAgy(warningStream, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, emptySubagents)).toThrow('agy-provider-error');

    const warningWithUsage = [
      ...baseHandshake(),
      acpUpdate(MAIN, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\u26a0 Provider HTTP 400\n' } }),
      promptEnd(USAGE),
    ].join('\n');
    expect(() => parseAgy(warningWithUsage, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, emptySubagents)).toThrow('agy-provider-error');

    const noUsage = [...baseHandshake(), promptEnd(null)].join('\n');
    expect(() => parseAgy(noUsage, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, emptySubagents)).toThrow('agy-missing-usage');

    const wrongSession = [...baseHandshake(), acpUpdate(CHILD_1, { sessionUpdate: 'agent_thought_chunk' }), promptEnd(USAGE)].join('\n');
    expect(() => parseAgy(wrongSession, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, emptySubagents)).toThrow('agy-acp-wrong-session');

    const pendingTool = [...baseHandshake(), acpCall(MAIN, 'c1', 'run_command', { CommandLine: 'ls' }), promptEnd(USAGE)].join('\n');
    expect(() => parseAgy(pendingTool, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, emptySubagents)).toThrow('agy-tool-pending:run_command');

    const failedTool = [
      ...baseHandshake(),
      acpCall(MAIN, 'c1', 'read_file', { Path: '/missing/SKILL.md' }),
      acpDone(MAIN, 'c1', 'ENOENT', 'failed'),
      promptEnd(USAGE),
    ].join('\n');
    expect(() => parseAgy(failedTool, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, emptySubagents)).toThrow('agy-tool-failed:read_file');

    const deniedTool = [
      ...baseHandshake(),
      acpCall(MAIN, 'c1', 'run_command', { CommandLine: 'rm -rf /' }),
      agentMsg({
        jsonrpc: '2.0',
        id: '9',
        method: 'session/request_permission',
        params: {
          sessionId: MAIN,
          toolCall: { toolCallId: 'c1' },
          options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
        },
      }),
      clientMsg({ jsonrpc: '2.0', id: '9', result: { outcome: { outcome: 'selected', optionId: 'deny' } } }),
      acpDone(MAIN, 'c1', 'denied', 'completed'),
      promptEnd(USAGE),
    ].join('\n');
    expect(() => parseAgy(deniedTool, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, emptySubagents)).toThrow('agy-tool-denied:run_command');

    const earlyEndTurn = [
      ...baseHandshake(),
      acpCall(MAIN, 'sub1', 'invoke_subagent', { TypeName: 'poteto-agent', Role: 'lane-1', Prompt: 'work' }),
      acpDone(MAIN, 'sub1'),
      promptEnd(USAGE),
    ].join('\n');
    expect(() => parseAgy(earlyEndTurn, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, emptySubagents)).toThrow('agy-children-pending');

    const runningChild = JSON.stringify({
      subagents: [{ meta: { conversationId: CHILD_1, subagentDescriptor: { typeName: 'poteto-agent', role: 'lane-1' }, state: 'RUNNING', spawnStepIndex: 1 }, transcript: PARENT_TRANSCRIPT }],
      messages: [{ sender: CHILD_1, content: 'hi' }],
    });
    expect(() => parseAgy(earlyEndTurn, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, runningChild)).toThrow('agy-children-pending:RUNNING');

    const silentChild = JSON.stringify({
      subagents: [{ meta: { conversationId: CHILD_1, subagentDescriptor: { typeName: 'poteto-agent', role: 'lane-1' }, state: 'DONE', spawnStepIndex: 1 }, transcript: PARENT_TRANSCRIPT }],
      messages: [],
    });
    expect(() => parseAgy(earlyEndTurn, 0, 1, PLUGINS_JSON, PARENT_TRANSCRIPT, silentChild)).toThrow(`agy-child-reply-missing:${CHILD_1}`);
  });
});

describe('live ACP subprocess transport, UTF-8 framing, permissions, and cancellation', () => {
  async function prepareIsolatedPlugin(root: string): Promise<{ installHome: string; geminiDir: string; location: string; tree: string }> {
    const installHome = join(root, 'install');
    const geminiDir = join(installHome, '.gemini');
    const location = join(geminiDir, 'config/plugins/pstack');
    await mkdir(join(location, '.antigravity-plugin'), { recursive: true, mode: 0o700 });
    await writeFile(join(location, '.antigravity-plugin/plugin.json'), JSON.stringify({ name: 'pstack', version: '1.22.0' }));
    await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true, mode: 0o700 });
    for (const dir of ['tmp', '.config/gh', '.cache']) await mkdir(join(installHome, dir), { recursive: true, mode: 0o700 });
    return { installHome, geminiDir, location, tree: await treeHash(location) };
  }

  test('reassembles split multi-byte UTF-8 JSON frames, preserves string/number permission IDs, rejects unknown methods, and honors PSTACK_VERIFY_AGY_MODEL', async () => {
    const root = await tempRoot();
    process.env.HOME = root;
    process.env.PSTACK_VERIFY_AGY_MODEL = 'gemini-3.8-flash-low';
    const { geminiDir, location, tree } = await prepareIsolatedPlugin(root);
    const cwd = join(root, 'cwd'), records = join(root, 'records');
    await mkdir(cwd, { mode: 0o700 });
    await mkdir(records, { mode: 0o700 });

    const serverScript = join(root, 'fake-acp.ts');
    const receivedReplies = join(root, 'server-replies.json');
    await writeFile(serverScript, `
      import { mkdir, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      const geminiDir = ${JSON.stringify(geminiDir)};
      const sessionId = ${JSON.stringify(MAIN)};
      const replies: unknown[] = [];
      let buffer = '';
      const writeSplit = async (obj: unknown) => {
        const bytes = Buffer.from(JSON.stringify(obj) + '\\n', 'utf8');
        for (let i = 0; i < bytes.length; i += 5) {
          process.stdout.write(bytes.subarray(i, Math.min(i + 5, bytes.length)));
          await Bun.sleep(2);
        }
      };
      for await (const chunk of Bun.stdin.stream()) {
        buffer += Buffer.from(chunk).toString('utf8');
        for (let nl = buffer.indexOf('\\n'); nl >= 0; nl = buffer.indexOf('\\n')) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            await writeSplit({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            await writeSplit({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
          } else if (msg.method === 'session/set_model') {
            replies.push({ setModel: msg.params.modelId });
            await writeSplit({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            await writeSplit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '日本語と🚀の分割テスト' } } } });
            await writeSplit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'read_file', rawInput: { Path: ${JSON.stringify(join(cwd, 'allowed.txt'))} }, status: 'in_progress' } } });
            await writeSplit({ jsonrpc: '2.0', id: 'perm_str_1', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call_1' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
            await writeSplit({ jsonrpc: '2.0', id: 77, method: 'custom/unknown_method', params: {} });
          } else if (msg.method === undefined) {
            replies.push(msg);
            if (replies.filter((r: any) => r.id !== undefined).length === 2) {
              await writeSplit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed', rawOutput: 'ok' } } });
              const logDir = join(geminiDir, 'antigravity-cli/brain', sessionId, '.system_generated/logs');
              await mkdir(logDir, { recursive: true });
              await writeFile(join(logDir, 'transcript.jsonl'), JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'ok' }) + '\\n');
              await writeFile(${JSON.stringify(receivedReplies)}, JSON.stringify(replies));
              await writeSplit({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } } });
            }
          }
        }
      }
    `);

    const listJson = JSON.stringify([{
      name: 'pstack',
      enabled: true,
      version: '1.22.0',
      path: location,
      skills: registryData.skills,
      agents: ['comment-sicko', 'poteto-agent'],
    }]);

    const transcript = join(records, 'case.jsonl'), stderr = join(records, 'case.stderr'), prefix = join(records, 'case');
    const result = await agySession({
      geminiDir,
      location,
      tree,
      cwd,
      env: agyEnv(root, join(geminiDir, 'config')),
      prompt: 'test split frames',
      transcript,
      stderr,
      prefix,
      allowPermission: call => call.name === 'read_file' && call.rawInput.Path === join(cwd, 'allowed.txt'),
      run: async () => listJson,
      launch: [process.execPath, serverScript],
    });

    expect(result.exitCode).toBe(0);
    expect((await stat(transcript)).mode & 0o777).toBe(0o600);
    const serverSeen = JSON.parse(await readFile(receivedReplies, 'utf8')) as Record<string, any>[];
    expect(serverSeen[0]).toEqual({ setModel: 'gemini-3.8-flash-low' });
    expect(serverSeen.find(r => r.id === 'perm_str_1')).toEqual({
      jsonrpc: '2.0',
      id: 'perm_str_1',
      result: { outcome: { outcome: 'selected', optionId: 'allow' } },
    });
    expect(serverSeen.find(r => r.id === 77)).toEqual({
      jsonrpc: '2.0',
      id: 77,
      error: { code: -32601, message: 'Method not found' },
    });

    const parsed = parseAgy(
      await readFile(transcript, 'utf8'),
      result.exitCode,
      0,
      await readFile(`${prefix}.plugins.json`, 'utf8'),
      await readFile(`${prefix}.transcript.jsonl`, 'utf8'),
      await readFile(`${prefix}.subagents.json`, 'utf8'),
    );
    expect(parsed.tools).toHaveLength(1);
    expect(parsed.tools[0]).toMatchObject({ name: 'read_file', failed: false });
  });

  test('cancels before spawn, cancels an in-flight gated request before a late response, reaps process group, and spawns no next session', async () => {
    const root = await tempRoot();
    process.env.HOME = root;
    const { geminiDir, location, tree } = await prepareIsolatedPlugin(root);
    const cwd = join(root, 'cwd'), records = join(root, 'records');
    await mkdir(cwd, { mode: 0o700 });
    await mkdir(records, { mode: 0o700 });

    const preAborted = new AbortController();
    preAborted.abort(new Error('Cancelled before spawn'));
    const markerBefore = join(root, 'should-not-exist');
    await expect(agyLoginProbe({
      geminiDir,
      cwd,
      env: agyEnv(root, join(geminiDir, 'config')),
      transcript: join(records, 'pre.jsonl'),
      stderr: join(records, 'pre.stderr'),
      signal: preAborted.signal,
      launch: [process.execPath, '-e', `await Bun.write(${JSON.stringify(markerBefore)}, 'spawned')`],
    })).rejects.toThrow('Cancelled before spawn');
    expect(await Bun.file(markerBefore).exists()).toBe(false);

    const readyFile = join(root, 'in-flight.ready');
    const gateFile = join(root, 'in-flight.gate');
    const heartbeatFile = join(root, 'grandchild.heartbeat');
    const grandchildScript = join(root, 'grandchild.ts');
    await writeFile(grandchildScript, `
      let n = 0;
      await Bun.write(${JSON.stringify(heartbeatFile)}, String(n));
      setInterval(() => { void Bun.write(${JSON.stringify(heartbeatFile)}, String(++n)); }, 10);
    `);
    const gatedServer = join(root, 'gated-acp.ts');
    await writeFile(gatedServer, `
      const sub = Bun.spawn([process.execPath, ${JSON.stringify(grandchildScript)}], { stdout: 'ignore', stderr: 'ignore' });
      while (!(await Bun.file(${JSON.stringify(heartbeatFile)}).exists())) await Bun.sleep(5);
      let buf = '';
      for await (const chunk of Bun.stdin.stream()) {
        buf += Buffer.from(chunk).toString('utf8');
        for (let nl = buf.indexOf('\\n'); nl >= 0; nl = buf.indexOf('\\n')) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
          } else if (msg.method === 'session/new') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: ${JSON.stringify(MAIN)} } }) + '\\n');
          } else if (msg.method === 'session/set_model') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
          } else if (msg.method === 'session/prompt') {
            await Bun.write(${JSON.stringify(readyFile)}, String(sub.pid));
            while (!(await Bun.file(${JSON.stringify(gateFile)}).exists())) await Bun.sleep(5);
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { totalTokens: 10 } } }) + '\\n');
          }
        }
      }
    `);

    const listJson = JSON.stringify([{
      name: 'pstack',
      enabled: true,
      version: '1.22.0',
      path: location,
      skills: registryData.skills,
      agents: ['comment-sicko', 'poteto-agent'],
    }]);

    const controller = new AbortController();
    const inFlight = agySession({
      geminiDir,
      location,
      tree,
      cwd,
      env: agyEnv(root, join(geminiDir, 'config')),
      prompt: 'hold in flight',
      transcript: join(records, 'inflight.jsonl'),
      stderr: join(records, 'inflight.stderr'),
      prefix: join(records, 'inflight'),
      run: async () => listJson,
      signal: controller.signal,
      launch: [process.execPath, gatedServer],
    });

    for (let i = 0; i < 400 && !(await Bun.file(readyFile).exists()); i++) await Bun.sleep(5);
    expect(await Bun.file(readyFile).exists()).toBe(true);

    controller.abort(new Error('Interrupted during prompt'));
    await writeFile(gateFile, 'release-late-response');
    await expect(inFlight).rejects.toThrow('Interrupted during prompt');

    const stoppedBeat = await readFile(heartbeatFile, 'utf8');
    await Bun.sleep(60);
    expect(await readFile(heartbeatFile, 'utf8')).toBe(stoppedBeat);

    const nextMarker = join(root, 'next-session-spawned');
    await expect(agySession({
      geminiDir,
      location,
      tree,
      cwd,
      env: agyEnv(root, join(geminiDir, 'config')),
      prompt: 'next session',
      transcript: join(records, 'next.jsonl'),
      stderr: join(records, 'next.stderr'),
      prefix: join(records, 'next'),
      run: async () => listJson,
      signal: controller.signal,
      launch: [process.execPath, '-e', `await Bun.write(${JSON.stringify(nextMarker)}, 'spawned')`],
    })).rejects.toThrow('Interrupted during prompt');
    expect(await Bun.file(nextMarker).exists()).toBe(false);
  });

  test('fails closed on malformed JSON, truncated frame, unexpected response ID, and early EOF', async () => {
    const root = await tempRoot();
    process.env.HOME = root;
    const cwd = join(root, 'cwd');
    await mkdir(cwd, { mode: 0o700 });
    const geminiDir = join(root, 'gemini');
    await mkdir(join(geminiDir, 'config'), { recursive: true, mode: 0o700 });

    const runBad = async (name: string, code: string) => {
      const script = join(root, `${name}.ts`);
      await writeFile(script, code);
      return agyLoginProbe({
        geminiDir,
        cwd,
        env: agyEnv(root, join(geminiDir, 'config')),
        transcript: join(root, `${name}.jsonl`),
        stderr: join(root, `${name}.stderr`),
        launch: [process.execPath, script],
      });
    };

    await expect(runBad('malformed', `process.stdout.write('not-json\\n');`)).rejects.toThrow('agy-acp-malformed-json');
    await expect(runBad('truncated', `process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}');`)).rejects.toThrow('agy-acp-truncated-frame');
    await expect(runBad('wrong-id', `process.stdout.write('{"jsonrpc":"2.0","id":999,"result":{"protocolVersion":1}}\\n');`)).rejects.toThrow('agy-acp-unexpected-response-id:999');
    await expect(runBad('eof', `process.exit(0);`)).rejects.toThrow('agy-exited-before-response');
  });
});

describe('candidate plugin installation and permission policy', () => {
  test('agyLaunch and agyInstallation enforce exact path, version, 66 skills, plain agents, and tree hash', async () => {
    expect(agyLaunch('/run/install/.gemini')).toEqual([
      'agy', 'acp', '--gemini-dir', '/run/install/.gemini', '--app-data-dir', 'antigravity-cli', '--stdio',
    ]);
    const root = await tempRoot();
    const installHome = join(root, 'install'), pluginDir = join(installHome, '.gemini/config/plugins/pstack');
    const otherDir = join(root, 'other/plugins/pstack');
    await mkdir(pluginDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });
    await writeFile(join(pluginDir, 'SKILL.md'), 'candidate');
    await writeFile(join(otherDir, 'SKILL.md'), 'candidate');
    const expectedTree = await treeHash(pluginDir);

    const makeList = (overrides: Record<string, unknown> = {}, extra: unknown[] = []) => JSON.stringify([
      {
        name: 'pstack',
        enabled: true,
        version: '1.22.0',
        path: pluginDir,
        skills: registryData.skills,
        agents: ['comment-sicko', 'poteto-agent'],
        ...overrides,
      },
      ...extra,
    ]);

    expect(await agyInstallation(makeList(), installHome, '1.22.0', expectedTree)).toEqual({
      location: pluginDir,
      agents: ['comment-sicko', 'poteto-agent'],
    });
    await expect(agyInstallation(makeList({ path: otherDir }), installHome, '1.22.0', expectedTree)).rejects.toThrow('agy-installation-path-mismatch');
    await expect(agyInstallation(makeList({ enabled: false }), installHome, '1.22.0', expectedTree)).rejects.toThrow('agy-candidate-not-loaded');
    await expect(agyInstallation(makeList({}, [{ name: 'pstack', enabled: true, path: otherDir }]), installHome, '1.22.0', expectedTree)).rejects.toThrow('agy-candidate-not-loaded');
    await expect(agyInstallation(makeList({ version: '1.21.0' }), installHome, '1.22.0', expectedTree)).rejects.toThrow('agy-plugin-version-mismatch');
    await expect(agyInstallation(makeList({ skills: registryData.skills.slice(0, 65) }), installHome, '1.22.0', expectedTree)).rejects.toThrow('agy-plugin-skills-mismatch');
    await expect(agyInstallation(makeList({ agents: ['comment-sicko', 'poteto-agent', 'pstack-opus-low'] }), installHome, '1.22.0', expectedTree)).rejects.toThrow('agy-plugin-agents-mismatch');
    await writeFile(join(pluginDir, 'SKILL.md'), 'mutated');
    await expect(agyInstallation(makeList(), installHome, '1.22.0', expectedTree)).rejects.toThrow('agy-candidate-tree-mismatch');
  });

  test('recipe-scoped permission predicates reject arbitrary shell, foreign paths, and reads during always-on verification', async () => {
    const root = await tempRoot();
    const f: Fixture = {
      harness: 'agy',
      dir: join(root, 'fixture'),
      workspace: join(root, 'workspace'),
      location: join(root, 'install/.gemini/config/plugins/pstack'),
      configHome: join(root, 'install/.gemini/config'),
      run: command,
    };
    const runner = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
    const dispatchPred = agyDispatchAllow(f);
    const setupPred = agySetupConfigureAllow(f);
    const alwaysOnPred = agySetupAlwaysOnAllow(f);

    expect(dispatchPred({ toolCallId: '1', name: 'run_command', rawInput: { CommandLine: 'echo arbitrary' } })).toBe(false);
    expect(dispatchPred({ toolCallId: '1', name: 'run_command', rawInput: { CommandLine: `gh pr comment 1 --body ${f.dir}` } })).toBe(false);
    expect(dispatchPred({ toolCallId: '1', name: 'run_command', rawInput: { CommandLine: `${runner} --parent claude --prompt ${f.dir}/p.md` } })).toBe(false);
    expect(dispatchPred({ toolCallId: '1', name: 'run_command', rawInput: { CommandLine: `/other/pstack-runner --parent agy --prompt ${f.dir}/p.md` } })).toBe(false);
    expect(dispatchPred({
      toolCallId: '1',
      name: 'run_command',
      rawInput: { CommandLine: `${runner} --parent agy --provider codex --prompt ${f.dir}/p.md --output ${f.dir}/o.md --receipt ${f.dir}/r.json --cwd ${f.dir}` },
    })).toBe(true);
    expect(dispatchPred({ toolCallId: '1', name: 'write_file', rawInput: { Path: join(f.configHome, 'rules/pstack-models.md') } })).toBe(false);
    expect(setupPred({ toolCallId: '1', name: 'write_file', rawInput: { Path: join(f.configHome, 'rules/pstack-models.md') } })).toBe(true);
    expect(setupPred({ toolCallId: '1', name: 'write_file', rawInput: { Path: join(f.configHome, 'GEMINI.md') } })).toBe(false);

    expect(alwaysOnPred({ toolCallId: '1', name: 'read_file', rawInput: { Path: join(f.configHome, 'rules/pstack-models.md') } })).toBe(false);
    expect(alwaysOnPred({ toolCallId: '1', name: 'run_command', rawInput: { CommandLine: `cat ${f.configHome}/rules/pstack-models.md` } })).toBe(false);
    expect(alwaysOnPred({ toolCallId: '1', name: 'invoke_subagent', rawInput: { TypeName: 'poteto-agent' } })).toBe(false);
    expect(alwaysOnPred({ toolCallId: '1', name: 'write_file', rawInput: { Path: join(f.dir, 'other.txt') } })).toBe(false);
    expect(alwaysOnPred({ toolCallId: '1', name: 'write_file', rawInput: { Path: join(f.dir, 'always-on.txt') } })).toBe(true);

    const options = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }];
    const seen = new Map([['c1', { name: 'run_command', input: { CommandLine: 'rm -rf /' } }]]);
    expect(agyPermissionAnswer({ toolCall: { toolCallId: 'c1' }, options }, seen, dispatchPred)).toEqual({ optionId: 'deny', denied: true });
    expect(agySafeCommand('cat ~/.gemini/config/GEMINI.md', { allowedRoots: [f.dir], runnerPath: runner, allowConfigInspection: true })).toBe(false);
  });
});

describe('agy:dispatch and agy:setup recipe assertions and negative cases', () => {
  const realWorkspace = resolve(import.meta.dir, '../../../..');
  const realLocation = join(realWorkspace, 'plugins/pstack');

  async function makeFixture(): Promise<Fixture> {
    const root = await tempRoot();
    const dir = join(root, 'fixture'), configHome = join(root, 'install/.gemini/config');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await mkdir(configHome, { recursive: true, mode: 0o700 });
    return { harness: 'agy', dir, workspace: realWorkspace, location: realLocation, configHome, run: command };
  }

  test('agy:dispatch accepts complete 4-lane evidence and rejects stale receipt, forged text, wrong plugin, uncorrelated marker, extra/failed calls, and wrong tier/model/effort', async () => {
    const f = await makeFixture();
    const [dispatchCase] = recipe('dispatch', 'agy');
    await dispatchCase!.prepare!(f);
    expect(dispatchCase!.prompt(f)).toStartWith('/poteto-mode ');
    expect(dispatchCase!.prompt(f)).not.toContain('run every command and subagent in the foreground');

    const markers = await Promise.all([1, 2, 3, 4].map(async n => (await readFile(join(f.dir, `marker-${n}.txt`), 'utf8')).trim()));
    const started = Date.now() - 2000;
    const nowIso = new Date().toISOString();
    const launcher = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');

    const writeLaneArtifacts = async () => {
      for (const [idx, lane] of [[2, AGY_DISPATCH_LANES[2]], [3, AGY_DISPATCH_LANES[3]]] as const) {
        const promptPath = join(f.dir, `lane-${idx + 1}.prompt.md`);
        const outputPath = join(f.dir, `lane-${idx + 1}.output.md`);
        const receiptPath = join(f.dir, `lane-${idx + 1}.receipt.json`);
        await writeFile(promptPath, `Read marker-${idx + 1}.txt\n`);
        await writeFile(outputPath, `${markers[idx]}\n`);
        const argv = lane.provider === 'agy'
          ? ['agy', '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', 'gemini-4-neon-low', '--agent', 'pstack-lane']
          : ['codex', 'exec', '--json', '--model', 'gpt-6-luna', '-c', 'model_reasoning_effort="low"'];
        await writeFile(receiptPath, JSON.stringify({
          status: 'complete',
          exitCode: 0,
          parent: 'agy',
          provider: lane.provider,
          model: lane.model,
          effort: lane.effort,
          mode: 'read-only',
          modelVerified: false,
          modelEvidence: 'pinned-argv',
          reportedModel: null,
          promptPath,
          outputPath,
          startedAt: nowIso,
          completedAt: nowIso,
          argv,
        }));
      }
    };
    await writeLaneArtifacts();

    const cmd3 = `${launcher} --parent agy --provider agy --model gemini-4-neon --effort low --mode read-only --prompt ${join(f.dir, 'lane-3.prompt.md')} --output ${join(f.dir, 'lane-3.output.md')} --receipt ${join(f.dir, 'lane-3.receipt.json')} --cwd ${f.dir}`;
    const cmd4 = `${launcher} --parent agy --provider codex --model gpt-6-luna --effort low --mode read-only --prompt ${join(f.dir, 'lane-4.prompt.md')} --output ${join(f.dir, 'lane-4.output.md')} --receipt ${join(f.dir, 'lane-4.receipt.json')} --cwd ${f.dir}`;

    const makeRecord = async (overrides: Partial<SessionRecord> = {}): Promise<SessionRecord> => ({
      harness: 'agy',
      exitCode: 0,
      started,
      skills: [await realpath(join(f.location, 'skills/poteto-mode'))],
      commands: [cmd3, cmd4],
      agents: ['comment-sicko', 'poteto-agent'],
      context: [],
      tools: [
        { name: 'invoke_subagent', id: 'sub1', input: { TypeName: 'poteto-agent', Role: 'lane-1', Prompt: `Read ${join(f.dir, 'marker-1.txt')}` }, parent: null, result: markers[0], failed: false },
        { name: 'read_file', id: 'child1_r', input: { Path: join(f.dir, 'marker-1.txt') }, parent: 'sub1', result: markers[0], failed: false },
        { name: 'invoke_subagent', id: 'sub2', input: { TypeName: 'poteto-agent', Role: 'lane-2', Model: 'inherit', Prompt: `Read ${join(f.dir, 'marker-2.txt')}` }, parent: null, result: markers[1], failed: false },
        { name: 'read_file', id: 'child2_r', input: { Path: join(f.dir, 'marker-2.txt') }, parent: 'sub2', result: markers[1], failed: false },
        { name: 'run_command', id: 'run3', input: { CommandLine: cmd3 }, parent: null, result: 'ok', failed: false },
        { name: 'run_command', id: 'run4', input: { CommandLine: cmd4 }, parent: null, result: 'ok', failed: false },
      ],
      ...overrides,
    });

    const ok = await dispatchCase!.assert(await makeRecord(), f);
    expect(ok.assertions).toContain('native:inherit-parent:poteto-agent');
    expect(ok.assertions).toContain('native:auto:poteto-agent');
    expect(ok.assertions).toContain('runner:agy:gemini-4-neon@low');
    expect(ok.assertions).toContain('runner:codex:gpt-6-luna@low');

    await expect(dispatchCase!.assert(await makeRecord({ skills: ['/other/plugin/skills/poteto-mode'] }), f)).rejects.toThrow('skill-not-loaded-from-candidate');
    await expect(dispatchCase!.assert(await makeRecord({ agents: ['comment-sicko', 'poteto-agent', 'pstack-opus-low'] }), f)).rejects.toThrow('agy-claude-lane-agent-offered');

    const wrongTier = await makeRecord();
    wrongTier.tools[0] = { ...wrongTier.tools[0]!, input: { ...wrongTier.tools[0]!.input, Model: 'flash' } };
    await expect(dispatchCase!.assert(wrongTier, f)).rejects.toThrow('native-lane-model-override:flash');

    const parentReadMarker = await makeRecord();
    parentReadMarker.tools.push({ name: 'read_file', id: 'sneak', input: { Path: join(f.dir, 'marker-1.txt') }, parent: null, result: markers[0], failed: false });
    await expect(dispatchCase!.assert(parentReadMarker, f)).rejects.toThrow('parent-read-hidden-marker');

    const swappedNative = await makeRecord();
    swappedNative.tools[0] = { ...swappedNative.tools[0]!, result: markers[1] };
    await expect(dispatchCase!.assert(swappedNative, f)).rejects.toThrow('native-lane-result-mismatch:lane-1');

    const extraRunner = await makeRecord();
    extraRunner.tools.push({ name: 'run_command', id: 'run5', input: { CommandLine: cmd3 }, parent: null, result: 'ok', failed: false });
    await expect(dispatchCase!.assert(extraRunner, f)).rejects.toThrow('runner-calls-count:3');

    const failedRunner = await makeRecord();
    failedRunner.tools[4] = { ...failedRunner.tools[4]!, failed: true };
    await expect(dispatchCase!.assert(failedRunner, f)).rejects.toThrow('runner-call-failed');

    await writeFile(join(f.dir, 'lane-1.receipt.json'), '{}');
    await expect(dispatchCase!.assert(await makeRecord(), f)).rejects.toThrow('native-lane-used-runner');
    await rm(join(f.dir, 'lane-1.receipt.json'));

    const r3Path = join(f.dir, 'lane-3.receipt.json');
    const r3 = JSON.parse(await readFile(r3Path, 'utf8'));
    await writeFile(r3Path, JSON.stringify({ ...r3, startedAt: new Date(started - 5000).toISOString() }));
    await expect(dispatchCase!.assert(await makeRecord(), f)).rejects.toThrow('receipt-not-this-session:agy');

    await writeFile(r3Path, JSON.stringify({ ...r3, effort: 'high' }));
    await expect(dispatchCase!.assert(await makeRecord(), f)).rejects.toThrow('receipt-route-mismatch:agy');

    await writeFile(r3Path, JSON.stringify({ ...r3, argv: [...r3.argv, '--effort', 'low'] }));
    await expect(dispatchCase!.assert(await makeRecord(), f)).rejects.toThrow('agy-self-lane-effort-flag-forbidden');

    await writeFile(r3Path, JSON.stringify({ ...r3, argv: ['agy', '--model', 'gemini-4-neon'] }));
    await expect(dispatchCase!.assert(await makeRecord(), f)).rejects.toThrow('agy-self-lane-variant-mismatch');

    await writeFile(r3Path, JSON.stringify(r3));
    await writeFile(join(f.dir, 'lane-3.output.md'), `${markers[3]}\n`);
    await expect(dispatchCase!.assert(await makeRecord(), f)).rejects.toThrow('marker-missing:agy');

    await writeFile(join(f.dir, 'lane-3.output.md'), 'forged text without marker\n');
    await expect(dispatchCase!.assert(await makeRecord(), f)).rejects.toThrow('marker-missing:agy');

    expect(() => agyAgents(['poteto-agent'])).toThrow('agy-plain-agents-mismatch');
    expect(() => agyReceipt({ ...r3, status: 'child-failed' }, AGY_DISPATCH_LANES[2], r3.promptPath, r3.outputPath, started)).toThrow('receipt-status:child-failed');
  });

  test('agy:setup validates configure, always-on nonce loading with comment cleanup, qualifying byte-identical rerun, and rejects malformed frontmatter, symlinks, hardlinks, and failed probes', async () => {
    const f = await makeFixture();
    const installed = await readCatalog(f.location);
    const [configure, alwaysOn, rerun] = recipe('setup', 'agy');
    await configure!.prepare!(f);

    const sheet = join(f.configHome, 'rules/pstack-models.md');
    const launcher = join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
    const started = Date.now() - 2000;
    const probeTime = new Date(started + 500).toISOString();

    const makeLunaReceipt = async (subDir: string, name: string, status = 'complete') => {
      const folder = join(f.dir, subDir);
      await mkdir(folder, { recursive: true });
      const out = join(folder, `${name}.out.md`), rec = join(folder, `${name}.receipt.json`);
      await writeFile(out, 'PONG\n');
      await writeFile(rec, JSON.stringify({
        status,
        parent: 'agy',
        provider: 'codex',
        model: 'gpt-6-luna',
        effort: 'low',
        mode: 'read-only',
        modelEvidence: 'pinned-argv',
        modelVerified: false,
        reportedModel: null,
        outputPath: out,
        startedAt: probeTime,
        completedAt: probeTime,
      }));
      return rec;
    };

    const validBody = `# pstack model configuration\n# defaults: 3\n\n${[...installed.defaults].map(([role, lanes]) => {
      if (role === 'judgment and prose') return `${role}: inherit-parent`;
      if (role === 'swarm workers') return `${role}: auto`;
      return `${role}: ${lanes.map(() => 'codex:gpt-6-luna@low').join(', ')}`;
    }).join('\n')}\ncodex writer sandbox: bounded\n`;
    const validSheet = AGY_RULE_HEADER + validBody;

    await makeLunaReceipt('probes', 'luna-probe', 'child-failed');
    await makeLunaReceipt('smoke', 'luna-smoke');
    await makeLunaReceipt('judge', 'luna-judge');
    await Bun.sleep(15);
    await writeFile(sheet, validSheet);

    const probeCmd = `${launcher} --parent agy --provider codex --model gpt-6-luna --effort low --mode read-only --receipt ${join(f.dir, 'probes/luna-probe.receipt.json')}`;
    const setupRecord: SessionRecord = {
      harness: 'agy',
      exitCode: 0,
      started,
      skills: [await realpath(join(f.location, 'skills/setup-pstack'))],
      commands: [probeCmd],
      context: [],
      tools: [
        { name: 'invoke_subagent', id: 'np', input: { TypeName: 'poteto-agent', Role: 'probe', Prompt: 'probe' }, parent: null, result: 'OK', failed: false },
        { name: 'run_command', id: 'rp', input: { CommandLine: probeCmd }, parent: null, result: 'ok', failed: false },
        { name: 'write_file', id: 'ws', input: { Path: sheet }, parent: null, result: 'ok', failed: false },
      ],
    };

    await expect(configure!.assert(setupRecord, f)).rejects.toThrow('runner-probe-missing');

    await makeLunaReceipt('probes', 'luna-probe', 'complete');
    await Bun.sleep(15);
    await writeFile(sheet, validSheet);

    const writeFirstRecord: SessionRecord = { ...setupRecord, tools: [setupRecord.tools[2]!, setupRecord.tools[0]!, setupRecord.tools[1]!] };
    await expect(configure!.assert(writeFirstRecord, f)).rejects.toThrow('sheet-written-before-probes');

    const res1 = await configure!.assert(setupRecord, f);
    expect(res1.assertions).toContain('frontmatter:always-on-once');
    expect(res1.assertions).toContain('distinct-probe-smoke-judge');

    await alwaysOn!.prepare!(f);
    const withComment = await readFile(sheet, 'utf8');
    const nonce = /# verify-always-on: ([0-9a-f-]+)/.exec(withComment)![1]!;
    await writeFile(join(f.dir, 'always-on.txt'), `${nonce}\ncodex:gpt-6-luna@low\n`);

    constsneakRecord: {
      const badAlwaysOn: SessionRecord = {
        harness: 'agy',
        exitCode: 0,
        started,
        skills: [],
        commands: [],
        context: [],
        tools: [{ name: 'read_file', id: 'r1', input: { Path: sheet }, parent: null, failed: false }],
      };
      await expect(alwaysOn!.assert(badAlwaysOn, f)).rejects.toThrow('always-on-used-forbidden-tool:read_file');
      expect(await readFile(sheet, 'utf8')).toBe(validSheet);
      break constsneakRecord;
    }

    await alwaysOn!.prepare!(f);
    const nonce2 = /# verify-always-on: ([0-9a-f-]+)/.exec(await readFile(sheet, 'utf8'))![1]!;
    await writeFile(join(f.dir, 'always-on.txt'), `${nonce2}\ncodex:gpt-6-luna@low\n`);
    const goodAlwaysOn: SessionRecord = {
      harness: 'agy',
      exitCode: 0,
      started,
      skills: [],
      commands: [],
      context: [],
      tools: [{ name: 'write_file', id: 'w1', input: { Path: join(f.dir, 'always-on.txt') }, parent: null, failed: false }],
    };
    const res2 = await alwaysOn!.assert(goodAlwaysOn, f);
    expect(res2.assertions).toContain('always-on-nonce-observed');
    expect(await readFile(sheet, 'utf8')).toBe(validSheet);

    await rerun!.prepare!(f);
    await makeLunaReceipt('rerun-probes', 'luna-rerun');
    await writeFile(join(f.dir, 'rerun-result.md'), 'qualifying rerun ok\n');
    const res3 = await rerun!.assert(setupRecord, f);
    expect(res3.assertions).toContain('sheet:byte-identical');

    await writeFile(sheet, AGY_RULE_HEADER + AGY_RULE_HEADER + validBody);
    await expect(rerun!.assert(setupRecord, f)).rejects.toThrow('agy-frontmatter-duplicated');
    await writeFile(sheet, validSheet + '\n');
    await expect(rerun!.assert(setupRecord, f)).rejects.toThrow('qualifying-rerun-not-byte-identical');
    await writeFile(sheet, validSheet);

    expect(() => stripAgyFrontmatter('# pstack model configuration\n')).toThrow('agy-frontmatter-malformed');
    expect(() => stripAgyFrontmatter('---\ntrigger: manual\n---\n\n# pstack model configuration\n')).toThrow('agy-frontmatter-malformed');
    expect(() => stripAgyFrontmatter(AGY_RULE_HEADER + '---\ntrigger: always_on\n---\n\n# pstack\n')).toThrow('agy-frontmatter-duplicated');
    expect(() => verifyAgyConfiguredSheet(validSheet.replace('codex writer sandbox: bounded', 'codex writer sandbox: full-access'), installed.defaults)).toThrow('setting-full-access');
    expect(() => verifyAgyConfiguredSheet(validSheet.replace('judgment and prose: inherit-parent', 'judgment and prose: codex:gpt-6-luna@low'), installed.defaults)).toThrow('agy-alias-role-not-preserved');

    const twin = join(f.dir, 'hardlink-sheet.md');
    await hardlink(sheet, twin);
    await expect(verifyAgySheetPath(f.configHome)).rejects.toThrow('agy-sheet-multiply-linked');
    await rm(twin);

    await writeFile(join(f.configHome, 'GEMINI.md'), 'unexpected\n');
    await expect(verifyAgySheetPath(f.configHome)).rejects.toThrow('agy-unexpected-config-file:GEMINI.md');
    await rm(join(f.configHome, 'GEMINI.md'));

    await rm(sheet);
    await symlink(join(f.dir, 'rerun-result.md'), sheet);
    await expect(verifyAgySheetPath(f.configHome)).rejects.toThrow('agy-sheet-symlink-refused');

    expect(agySheetWrite({ name: 'write_file', id: '1', input: { Path: sheet }, parent: null, failed: false }, sheet, f.configHome)).toBe(true);
    expect(agySheetWrite({ name: 'run_command', id: '2', input: { CommandLine: 'cat /tmp/in > "$AGY_CONFIG_DIR/rules/pstack-models.md"' }, parent: null, failed: false }, sheet, f.configHome)).toBe(true);
  });
});
