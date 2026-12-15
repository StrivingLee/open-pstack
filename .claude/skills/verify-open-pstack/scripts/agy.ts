import { copyFile, lstat, open, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { agyInstallEnv, command, interruption, track, treeHash, type Command } from './io.ts';
import type { SessionRecord } from './types.ts';

export const AGY_DEFAULT_MODEL = 'gemini-4-neon-low';
export const AGY_PLAIN_AGENTS = ['comment-sicko', 'poteto-agent'] as const;
const DEPENDENCIES = ['skills/poteto-mode/scripts/node_modules'];

type Message = Record<string, any>;

export interface AgyPermissionCall {
  toolCallId: string;
  name: string;
  rawInput: Record<string, any>;
  kind?: string;
  title?: string;
}

export type AgyPermissionPredicate = (call: AgyPermissionCall) => boolean;

export type AgyProbe = (options: {
  geminiDir: string;
  cwd: string;
  env: Record<string, string>;
  transcript: string;
  stderr: string;
  signal?: AbortSignal;
  launch?: string[];
}) => Promise<void>;

export function agyLaunch(geminiDir: string): string[] {
  return ['agy', 'acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli', '--stdio'];
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validUsage(usage: unknown): boolean {
  if (!isPlainObject(usage)) return false;
  return ['inputTokens', 'outputTokens', 'totalTokens'].some(key => typeof usage[key] === 'number' && Number.isFinite(usage[key]) && usage[key] >= 0);
}

export function agyPermissionAnswer(
  params: Message,
  seen: ReadonlyMap<string, { name: string; input: Record<string, any> }>,
  allow?: AgyPermissionPredicate,
): { optionId: string; denied: boolean } {
  const raw = isPlainObject(params.toolCall) ? params.toolCall : {};
  const toolCallId = typeof raw.toolCallId === 'string' ? raw.toolCallId : '';
  const prior = seen.get(toolCallId);
  const name = typeof raw.name === 'string' && raw.name
    ? raw.name
    : typeof raw._meta?.name === 'string' && raw._meta.name
      ? raw._meta.name
      : prior?.name ?? (typeof raw.title === 'string' ? raw.title : '');
  const baseInput = isPlainObject(raw.rawInput)
    ? raw.rawInput
    : isPlainObject(raw.args)
      ? raw.args
      : prior?.input ?? {};
  const locationPath = Array.isArray(raw.locations) && typeof raw.locations[0]?.path === 'string' ? raw.locations[0].path : undefined;
  const rawInput = locationPath && baseInput.Path === undefined ? { Path: locationPath, ...baseInput } : baseInput;
  const permitted = Boolean(toolCallId && name && allow?.({
    toolCallId,
    name,
    rawInput,
    kind: typeof raw.kind === 'string' ? raw.kind : undefined,
    title: typeof raw.title === 'string' ? raw.title : undefined,
  }));
  const kind = permitted ? 'allow_once' : 'reject_once';
  const options = Array.isArray(params.options) ? params.options as Message[] : [];
  const option = options.find(entry => entry?.kind === kind && typeof entry.optionId === 'string');
  if (!option) throw new Error(`agy-permission-option-missing:${kind}`);
  return { optionId: option.optionId as string, denied: !permitted };
}

export async function agyInstallation(
  output: string,
  installHome: string,
  expectedVersion: string,
  expectedTree: string,
  expectedSkills = 66,
): Promise<{ location: string; agents: string[] }> {
  let parsed: unknown;
  try { parsed = JSON.parse(output); }
  catch { throw new Error('agy-plugin-list-malformed'); }
  if (!Array.isArray(parsed)) throw new Error('agy-plugin-list-malformed');
  const pstack = parsed.filter((entry): entry is Message => isPlainObject(entry) && entry.name === 'pstack');
  if (pstack.length !== 1 || pstack[0]!.enabled !== true || typeof pstack[0]!.path !== 'string') {
    throw new Error('agy-candidate-not-loaded');
  }
  const expectedLocation = join(await realpath(installHome), '.gemini/config/plugins/pstack');
  const location = await realpath(pstack[0]!.path);
  if (location !== expectedLocation) throw new Error('agy-installation-path-mismatch');
  if (pstack[0]!.version !== expectedVersion) throw new Error(`agy-plugin-version-mismatch:${String(pstack[0]!.version)}`);
  const skills = pstack[0]!.skills;
  if (!Array.isArray(skills) || skills.length !== expectedSkills || new Set(skills).size !== expectedSkills || skills.some(s => typeof s !== 'string' || !s)) {
    throw new Error(`agy-plugin-skills-mismatch:${Array.isArray(skills) ? skills.length : 'invalid'}`);
  }
  const agents = pstack[0]!.agents;
  if (!Array.isArray(agents) || !Bun.deepEquals([...agents].sort(), [...AGY_PLAIN_AGENTS])) {
    throw new Error('agy-plugin-agents-mismatch');
  }
  if (await treeHash(location, DEPENDENCIES) !== expectedTree) throw new Error('agy-candidate-tree-mismatch');
  return { location, agents: [...agents] as string[] };
}

interface AcpConnectionOptions {
  geminiDir: string;
  cwd: string;
  env: Record<string, string>;
  transcript: string;
  stderr: string;
  allowPermission?: AgyPermissionPredicate;
  signal?: AbortSignal;
  launch?: string[];
}

interface AcpDriver {
  request(method: string, params: Record<string, unknown>): Promise<Message>;
  setSession(sessionId: string): void;
}

async function withAgyAcp<T>(options: AcpConnectionOptions, drive: (acp: AcpDriver) => Promise<T>): Promise<{ exitCode: number; value: T }> {
  const signal = options.signal ?? interruption.signal;
  signal.throwIfAborted();
  const transcriptHandle = await open(options.transcript, 'wx', 0o600);
  let stderrHandle: Awaited<ReturnType<typeof open>>;
  try {
    stderrHandle = await open(options.stderr, 'wx', 0o600);
  } catch (error) {
    await transcriptHandle.close();
    throw error;
  }
  try {
    signal.throwIfAborted();
    const child = Bun.spawn(options.launch ?? agyLaunch(options.geminiDir), {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: stderrHandle.fd,
    });
    const untrack = track(child.pid, child.exited);
    const pending = new Map<number, { method: string; resolve: (result: Message) => void; reject: (error: Error) => void }>();
    const seenTools = new Map<string, { name: string; input: Record<string, any> }>();
    let nextId = 0;
    let activeSessionId: string | undefined;
    let streamFailure: Error | undefined;
    let closedByClient = false;
    let writeChain = Promise.resolve();

    const killGroup = (sig: NodeJS.Signals): void => {
      if (child.exitCode !== null) return;
      try {
        process.kill(-child.pid, sig);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') return;
        if (code === 'EPERM') {
          try { child.kill(sig); } catch {}
          return;
        }
        throw error;
      }
    };
    const abortError = (): Error => signal.reason instanceof Error ? signal.reason : new Error('Interrupted');
    const failStream = (error: Error): void => {
      streamFailure ??= error;
      for (const waiter of pending.values()) waiter.reject(streamFailure);
      pending.clear();
      killGroup('SIGTERM');
    };
    const onAbort = (): void => {
      const error = abortError();
      streamFailure ??= error;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      killGroup('SIGKILL');
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    const logEntry = (entry: Record<string, unknown>): Promise<void> => {
      const line = JSON.stringify(entry) + '\n';
      writeChain = writeChain.then(() => transcriptHandle.write(line).then(() => {}));
      return writeChain;
    };
    const send = async (message: Record<string, unknown>): Promise<void> => {
      await logEntry({ from: 'client', message });
      child.stdin.write(JSON.stringify(message) + '\n');
      await child.stdin.flush();
    };
    const request = (method: string, params: Record<string, unknown>): Promise<Message> => new Promise((resolveRequest, rejectRequest) => {
      if (signal.aborted) { rejectRequest(abortError()); return; }
      if (streamFailure) { rejectRequest(streamFailure); return; }
      const id = ++nextId;
      pending.set(id, {
        method,
        resolve: (result) => {
          if (signal.aborted) rejectRequest(abortError());
          else if (streamFailure) rejectRequest(streamFailure);
          else resolveRequest(result);
        },
        reject: rejectRequest,
      });
      send({ jsonrpc: '2.0', id, method, params }).catch((error) => {
        pending.delete(id);
        rejectRequest(error instanceof Error ? error : new Error(String(error)));
      });
    });

    const reader = (async () => {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let buffer = '';
      const handleLine = async (line: string): Promise<void> => {
        let parsed: unknown;
        try { parsed = JSON.parse(line); }
        catch { throw new Error('agy-acp-malformed-json'); }
        if (!isPlainObject(parsed)) throw new Error('agy-acp-malformed-json');
        if (parsed.jsonrpc !== '2.0') throw new Error('agy-acp-invalid-jsonrpc');
        await logEntry({ from: 'agent', message: parsed });
        if (parsed.method === undefined) {
          if (typeof parsed.id !== 'number' && typeof parsed.id !== 'string') throw new Error('agy-acp-invalid-response-id');
          if (signal.aborted) return;
          const waiter = typeof parsed.id === 'number' ? pending.get(parsed.id) : undefined;
          if (!waiter || typeof parsed.id !== 'number') throw new Error(`agy-acp-unexpected-response-id:${String(parsed.id)}`);
          pending.delete(parsed.id);
          if (parsed.error !== undefined) {
            const detail = typeof parsed.error?.message === 'string' ? parsed.error.message : JSON.stringify(parsed.error);
            waiter.reject(new Error(`agy-acp:${waiter.method}:${detail}`));
          } else if (!isPlainObject(parsed.result)) {
            waiter.reject(new Error(`agy-acp:${waiter.method}:invalid-result`));
          } else {
            waiter.resolve(parsed.result);
          }
          return;
        }
        if (typeof parsed.method === 'string' && parsed.id !== undefined && parsed.id !== null) {
          if (typeof parsed.id !== 'string' && typeof parsed.id !== 'number') throw new Error('agy-acp-invalid-request-id');
          if (parsed.method === 'session/request_permission') {
            if (activeSessionId !== undefined && parsed.params?.sessionId !== activeSessionId) {
              throw new Error(`agy-acp-wrong-session:${String(parsed.params?.sessionId)}`);
            }
            const { optionId } = agyPermissionAnswer(isPlainObject(parsed.params) ? parsed.params : {}, seenTools, options.allowPermission);
            await send({ jsonrpc: '2.0', id: parsed.id, result: { outcome: { outcome: 'selected', optionId } } });
          } else {
            await send({ jsonrpc: '2.0', id: parsed.id, error: { code: -32601, message: 'Method not found' } });
          }
          return;
        }
        if (typeof parsed.method === 'string' && parsed.id === undefined) {
          if (parsed.method === 'session/update') {
            if (activeSessionId !== undefined && parsed.params?.sessionId !== activeSessionId) {
              throw new Error(`agy-acp-wrong-session:${String(parsed.params?.sessionId)}`);
            }
            const update = parsed.params?.update;
            if (isPlainObject(update) && typeof update.toolCallId === 'string') {
              const existing = seenTools.get(update.toolCallId);
              const name = typeof update.name === 'string' && update.name
                ? update.name
                : existing?.name ?? (typeof update.title === 'string' ? update.title : '');
              const input = isPlainObject(update.rawInput)
                ? update.rawInput
                : isPlainObject(update.args)
                  ? update.args
                  : existing?.input ?? {};
              if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
                seenTools.set(update.toolCallId, { name, input });
              }
            }
          }
          return;
        }
        throw new Error('agy-acp-invalid-message');
      };

      for await (const chunk of child.stdout) {
        try { buffer += decoder.decode(chunk, { stream: true }); }
        catch { throw new Error('agy-acp-invalid-utf8'); }
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
          const line = buffer.slice(0, end).replace(/\r$/, '');
          buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          await handleLine(line);
        }
      }
      try { buffer += decoder.decode(); }
      catch { throw new Error('agy-acp-invalid-utf8'); }
      if (buffer.trim()) throw new Error('agy-acp-truncated-frame');
    })().catch((error: unknown) => {
      failStream(error instanceof Error ? error : new Error(String(error)));
    }).finally(() => {
      if (!closedByClient && pending.size) {
        const error = streamFailure ?? (signal.aborted ? abortError() : new Error('agy-exited-before-response'));
        for (const waiter of pending.values()) waiter.reject(error);
        pending.clear();
      }
    });

    try {
      const value = await drive({ request, setSession: (sessionId) => { activeSessionId = sessionId; } });
      closedByClient = true;
      child.stdin.end();
      const exitCode = await child.exited;
      await reader;
      await writeChain;
      signal.throwIfAborted();
      if (streamFailure) throw streamFailure;
      return { exitCode, value };
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (child.exitCode === null) {
        killGroup(signal.aborted ? 'SIGKILL' : 'SIGTERM');
        await child.exited;
      }
      await reader;
      await writeChain.catch(() => {});
      untrack();
    }
  } finally {
    await stderrHandle.close();
    await transcriptHandle.close();
  }
}

export const agyLoginProbe: AgyProbe = async (options) => {
  const { exitCode } = await withAgyAcp(options, async ({ request, setSession }) => {
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (init.protocolVersion !== 1) throw new Error(`agy-acp-protocol-mismatch:${String(init.protocolVersion)}`);
    const opened = await request('session/new', { cwd: options.cwd, mcpServers: [] });
    if (typeof opened.sessionId !== 'string' || !opened.sessionId.trim()) throw new Error('agy-session-id-missing');
    setSession(opened.sessionId);
  });
  if (exitCode !== 0) throw new Error(`agy-acp-exit:${exitCode}`);
};

export interface AgySessionOptions extends AcpConnectionOptions {
  location: string;
  tree: string;
  prompt: string;
  prefix: string;
  model?: string;
  expectedVersion?: string;
  expectedSkills?: number;
  run?: Command;
}

export interface AgySubagentBundle {
  subagents: { meta: Message; transcript: string | null }[];
  messages: Message[];
}

export async function agySession(options: AgySessionOptions): Promise<{ exitCode: number; files: string[] }> {
  const signal = options.signal ?? interruption.signal;
  signal.throwIfAborted();
  const installHome = dirname(options.geminiDir);
  const run = options.run ?? command;
  const manifest = JSON.parse(await readFile(join(options.location, '.antigravity-plugin/plugin.json'), 'utf8')) as Message;
  const listedRaw = await run(['agy', 'plugin', 'list', '--json'], { env: agyInstallEnv(installHome), cwd: installHome });
  await agyInstallation(listedRaw, installHome, options.expectedVersion ?? String(manifest.version ?? ''), options.tree, options.expectedSkills ?? 66);
  const pluginsFile = `${options.prefix}.plugins.json`;
  await writeFile(pluginsFile, JSON.stringify(JSON.parse(listedRaw), null, 2) + '\n', { mode: 0o600 });

  const modelId = options.model ?? (process.env.PSTACK_VERIFY_AGY_MODEL?.trim() || AGY_DEFAULT_MODEL);
  const { exitCode, value: sessionId } = await withAgyAcp(options, async ({ request, setSession }) => {
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (init.protocolVersion !== 1) throw new Error(`agy-acp-protocol-mismatch:${String(init.protocolVersion)}`);
    const opened = await request('session/new', { cwd: options.cwd, mcpServers: [] });
    const id = opened.sessionId;
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('agy-session-id-missing');
    setSession(id);
    await request('session/set_model', { sessionId: id, modelId });
    const turn = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: options.prompt }] });
    if (turn.stopReason !== 'end_turn') throw new Error(`agy-stop-reason:${String(turn.stopReason)}`);
    if (!validUsage(turn.usage)) throw new Error('agy-missing-usage');
    return id;
  });

  const files = [pluginsFile];
  const brainRoot = join(options.geminiDir, 'antigravity-cli/brain');
  const parentTranscriptSrc = join(brainRoot, sessionId, '.system_generated/logs/transcript.jsonl');
  const parentInfo = await lstat(parentTranscriptSrc).catch(() => undefined);
  if (!parentInfo?.isFile()) throw new Error('agy-native-transcript-missing');
  const nativeTranscriptFile = `${options.prefix}.transcript.jsonl`;
  await copyFile(parentTranscriptSrc, nativeTranscriptFile);
  files.push(nativeTranscriptFile);

  const subagentsDir = join(brainRoot, sessionId, '.system_generated/subagents');
  const messagesDir = join(brainRoot, sessionId, '.system_generated/messages');
  const subagentNames = (await readdir(subagentsDir).catch(() => [])).filter(name => name.endsWith('.json')).sort();
  const messageNames = (await readdir(messagesDir).catch(() => [])).filter(name => name.endsWith('.json')).sort();

  const subagents: AgySubagentBundle['subagents'] = [];
  for (const name of subagentNames) {
    const meta = JSON.parse(await readFile(join(subagentsDir, name), 'utf8')) as Message;
    const childId = typeof meta.conversationId === 'string' ? meta.conversationId : '';
    if (!childId) throw new Error('agy-subagent-id-missing');
    const childSrc = join(brainRoot, childId, '.system_generated/logs/transcript.jsonl');
    const childInfo = await lstat(childSrc).catch(() => undefined);
    if (childInfo?.isFile()) {
      const childCopy = `${options.prefix}.child-${childId}.jsonl`;
      await copyFile(childSrc, childCopy);
      files.push(childCopy);
      subagents.push({ meta, transcript: await readFile(childCopy, 'utf8') });
    } else {
      subagents.push({ meta, transcript: null });
    }
  }
  const messages: Message[] = [];
  for (const name of messageNames) {
    messages.push(JSON.parse(await readFile(join(messagesDir, name), 'utf8')) as Message);
  }
  const subagentsFile = `${options.prefix}.subagents.json`;
  await writeFile(subagentsFile, JSON.stringify({ subagents, messages }, null, 2) + '\n', { mode: 0o600 });
  files.push(subagentsFile);
  return { exitCode, files };
}

function decodeArgValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); }
  catch { return value; }
}

function normalizeStepArgs(args: unknown): Record<string, any> {
  if (!isPlainObject(args)) return {};
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, decodeArgValue(value)]));
}

function parseJsonLines(text: string, label: string): Message[] {
  const lines = text.split('\n').filter(line => line.trim());
  if (!lines.length) throw new Error(`${label}-empty`);
  return lines.map((line) => {
    let parsed: unknown;
    try { parsed = JSON.parse(line); }
    catch { throw new Error(`${label}-malformed`); }
    if (!isPlainObject(parsed)) throw new Error(`${label}-malformed`);
    return parsed;
  });
}

function extractMessageText(message: Message): string {
  for (const key of ['message', 'Message', 'content', 'body', 'text']) {
    if (typeof message[key] === 'string' && message[key].trim()) return message[key] as string;
  }
  return '';
}

function messageFromChild(message: Message, childId: string): boolean {
  for (const key of ['sender', 'senderId', 'senderConversationId', 'from', 'sourceConversationId', 'conversationId']) {
    if (message[key] === childId) return true;
  }
  return false;
}

function referencedTranscriptSkills(steps: Message[], promptText: string): string[] {
  const withoutPrompt = (content: string): string => promptText ? content.replaceAll(promptText, '') : content;
  const found: string[] = [];
  for (const step of steps) {
    if (step.type !== 'USER_INPUT' || typeof step.content !== 'string') continue;
    const cleaned = withoutPrompt(step.content);
    for (const match of cleaned.matchAll(/<skill\b[^>]*\bpath="([^"]+\/SKILL\.md)"/g)) {
      found.push(dirname(resolve(match[1]!)));
    }
  }
  return found;
}

export function parseAgy(
  acpText: string,
  exitCode: number,
  started: number,
  pluginsJson: string,
  nativeTranscript: string,
  subagentsJson: string,
  promptText = '',
): SessionRecord {
  if (exitCode !== 0) throw new Error(`exit:${exitCode}`);
  const entries = parseJsonLines(acpText, 'agy-acp');
  for (const entry of entries) {
    if ((entry.from !== 'client' && entry.from !== 'agent') || !isPlainObject(entry.message) || entry.message.jsonrpc !== '2.0') {
      throw new Error('agy-acp-malformed');
    }
  }
  const client = entries.filter(e => e.from === 'client').map(e => e.message as Message);
  const agent = entries.filter(e => e.from === 'agent').map(e => e.message as Message);

  for (const message of agent) {
    if (message.method === undefined && message.error !== undefined) {
      const detail = typeof message.error?.message === 'string' ? message.error.message : JSON.stringify(message.error);
      throw new Error(`agy-acp-error:${detail}`);
    }
  }

  const newReq = client.find(m => m.method === 'session/new');
  const newRes = newReq ? agent.find(m => m.method === undefined && m.id === newReq.id) : undefined;
  const main = newRes?.result?.sessionId;
  if (typeof main !== 'string' || !/^[0-9a-f-]{36}$/i.test(main)) throw new Error('agy-session-id-missing');

  const modelReq = client.find(m => m.method === 'session/set_model');
  const modelRes = modelReq ? agent.find(m => m.method === undefined && m.id === modelReq.id) : undefined;
  if (!modelReq || modelReq.params?.sessionId !== main || typeof modelReq.params?.modelId !== 'string' || !modelReq.params.modelId || !isPlainObject(modelRes?.result)) {
    throw new Error('agy-model-not-set');
  }

  const promptReq = client.find(m => m.method === 'session/prompt');
  const promptRes = promptReq ? agent.find(m => m.method === undefined && m.id === promptReq.id) : undefined;
  if (!promptReq || promptReq.params?.sessionId !== main || !isPlainObject(promptRes?.result)) {
    throw new Error('agy-prompt-response-missing');
  }
  if (promptRes.result.stopReason !== 'end_turn') throw new Error(`agy-stop-reason:${String(promptRes.result.stopReason)}`);

  for (const message of agent) {
    if (message.method !== 'session/update') continue;
    if (message.params?.sessionId !== main) throw new Error(`agy-acp-wrong-session:${String(message.params?.sessionId)}`);
    const update = message.params?.update;
    if (isPlainObject(update) && update.sessionUpdate === 'agent_message_chunk') {
      const chunk = typeof update.content?.text === 'string' ? update.content.text : typeof update.text === 'string' ? update.text : '';
      if (chunk.includes('\u26a0')) throw new Error('agy-provider-error');
    }
  }
  if (!validUsage(promptRes.result.usage)) throw new Error('agy-missing-usage');

  const idKey = (id: unknown): string => `${typeof id}:${String(id)}`;
  const asked = new Map<string, { toolCallId: string; options: Message[] }>();
  for (const message of agent) {
    if (message.method !== 'session/request_permission') continue;
    if (message.params?.sessionId !== main) throw new Error(`agy-acp-wrong-session:${String(message.params?.sessionId)}`);
    const toolCallId = typeof message.params?.toolCall?.toolCallId === 'string' ? message.params.toolCall.toolCallId : '';
    const options = Array.isArray(message.params?.options) ? message.params.options as Message[] : [];
    asked.set(idKey(message.id), { toolCallId, options });
  }
  const denied = new Set<string>();
  for (const [key, req] of asked) {
    const reply = client.find(m => m.method === undefined && idKey(m.id) === key);
    const selectedId = reply?.result?.outcome?.outcome === 'selected' ? reply.result.outcome.optionId : undefined;
    const chosen = req.options.find(o => o?.optionId === selectedId);
    if (!chosen || chosen.kind !== 'allow_once') denied.add(req.toolCallId || key);
  }

  const calls = new Map<string, { name: string; input: Record<string, any>; status?: string; output?: unknown }>();
  for (const message of agent) {
    if (message.method !== 'session/update') continue;
    if (message.params?.sessionId !== main) throw new Error(`agy-acp-wrong-session:${String(message.params?.sessionId)}`);
    const update = message.params?.update;
    if (!isPlainObject(update)) continue;
    if (update.sessionUpdate === 'agent_message_chunk') {
      const chunk = typeof update.content?.text === 'string' ? update.content.text : typeof update.text === 'string' ? update.text : '';
      if (chunk.includes('\u26a0')) throw new Error('agy-provider-error');
    } else if (update.sessionUpdate === 'tool_call' && typeof update.toolCallId === 'string') {
      const existing = calls.get(update.toolCallId);
      const name = typeof update.name === 'string' && update.name ? update.name : existing?.name ?? (typeof update.title === 'string' ? update.title : '');
      const input = isPlainObject(update.rawInput) ? update.rawInput : isPlainObject(update.args) ? update.args : existing?.input ?? {};
      const status = existing?.status === 'completed' || existing?.status === 'failed'
        ? existing.status
        : typeof update.status === 'string' ? update.status : existing?.status;
      calls.set(update.toolCallId, { name, input, status, output: existing?.output });
    } else if (update.sessionUpdate === 'tool_call_update' && typeof update.toolCallId === 'string') {
      const existing = calls.get(update.toolCallId);
      const name = typeof update.name === 'string' && update.name ? update.name : existing?.name ?? '';
      const input = isPlainObject(update.rawInput) ? update.rawInput : existing?.input ?? {};
      const status = typeof update.status === 'string' ? update.status : existing?.status;
      const output = update.rawOutput !== undefined && update.rawOutput !== null ? update.rawOutput : existing?.output;
      calls.set(update.toolCallId, { name, input, status, output });
    }
  }

  if (denied.size > 0) {
    const first = [...denied][0]!;
    throw new Error(`agy-tool-denied:${calls.get(first)?.name || first}`);
  }
  for (const [id, call] of calls) {
    if (!call.name) throw new Error(`agy-tool-unnamed:${id}`);
    if (call.status === 'failed') throw new Error(`agy-tool-failed:${call.name}`);
    if (call.status !== 'completed') throw new Error(`agy-tool-pending:${call.name}`);
  }

  const parentSteps = parseJsonLines(nativeTranscript, 'agy-native-transcript');
  for (const step of parentSteps) {
    if (step.status !== 'DONE') throw new Error(`agy-transcript-step-not-done:${String(step.status)}`);
  }

  let bundle: AgySubagentBundle;
  try { bundle = JSON.parse(subagentsJson) as AgySubagentBundle; }
  catch { throw new Error('agy-subagents-malformed'); }
  if (!isPlainObject(bundle) || !Array.isArray(bundle.subagents) || !Array.isArray(bundle.messages)) {
    throw new Error('agy-subagents-malformed');
  }

  const invokeCalls = [...calls.entries()].filter(([, call]) => call.name === 'invoke_subagent');
  if (bundle.subagents.length < invokeCalls.length) throw new Error('agy-children-pending');
  if (bundle.subagents.length > invokeCalls.length) throw new Error('agy-child-unmatched');

  const usedInvokeIds = new Set<string>();
  const childReplies = new Map<string, string>();
  const childTools: SessionRecord['tools'] = [];

  const orderedSubagents = [...bundle.subagents].sort((a, b) => Number(a.meta?.spawnStepIndex ?? 0) - Number(b.meta?.spawnStepIndex ?? 0));
  for (const entry of orderedSubagents) {
    const meta = entry.meta;
    const childId = typeof meta?.conversationId === 'string' ? meta.conversationId : '';
    if (!childId) throw new Error('agy-subagent-id-missing');
    const state = typeof meta.state === 'string' ? meta.state : '';
    if (!state || /^(?:running|working|in_progress|pending|starting|failed|error|errored|cancelled|canceled|killed)$/i.test(state)) {
      throw new Error(`agy-children-pending:${state || childId}`);
    }
    if (typeof entry.transcript !== 'string' || !entry.transcript.trim()) {
      throw new Error(`agy-child-transcript-missing:${childId}`);
    }
    const childSteps = parseJsonLines(entry.transcript, 'agy-child-transcript');
    for (const step of childSteps) {
      if (step.status !== 'DONE') throw new Error(`agy-children-pending:${childId}`);
    }
    const opening = String(childSteps.find(s => s.type === 'USER_INPUT')?.content ?? '');
    const typeName = meta.subagentDescriptor?.typeName;
    const role = meta.subagentDescriptor?.role;

    const remaining = invokeCalls.filter(([id]) => !usedInvokeIds.has(id));
    const byOutput = remaining.find(([, call]) => JSON.stringify(call.output ?? '').includes(childId));
    const byPrompt = remaining.find(([, call]) =>
      call.input.TypeName === typeName && typeof call.input.Prompt === 'string' && call.input.Prompt.trim().length > 0 && opening.includes(call.input.Prompt.trim()));
    const byRole = remaining.find(([, call]) => call.input.TypeName === typeName && call.input.Role === role);
    const matched = byOutput ?? byPrompt ?? byRole;
    if (!matched) throw new Error(`agy-child-unmatched:${childId}`);
    const [invokeId] = matched;
    usedInvokeIds.add(invokeId);

    const stepByIndex = new Map<number, Message>();
    for (const step of childSteps) {
      if (typeof step.step_index === 'number') stepByIndex.set(step.step_index, step);
    }
    const sentMessages: string[] = [];
    for (const step of childSteps) {
      if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;
      const baseIndex = typeof step.step_index === 'number' ? step.step_index : -1;
      for (const [index, rawCall] of (step.tool_calls as Message[]).entries()) {
        if (!isPlainObject(rawCall) || typeof rawCall.name !== 'string') continue;
        const input = normalizeStepArgs(rawCall.args);
        const generic = baseIndex >= 0 ? stepByIndex.get(baseIndex + 1 + index) : undefined;
        const result = generic?.type === 'GENERIC' && typeof generic.content === 'string' ? generic.content : undefined;
        const failed = generic?.type === 'GENERIC' && typeof generic.exit_code === 'number' && generic.exit_code !== 0;
        childTools.push({ name: rawCall.name, id: `${childId}:${baseIndex}:${index}`, input, parent: invokeId, result, failed });
        if (rawCall.name === 'send_message' && !failed) {
          const text = extractMessageText(input);
          if (text) sentMessages.push(text);
        }
      }
    }
    const inboxMessages = bundle.messages.filter(m => isPlainObject(m) && messageFromChild(m, childId)).map(extractMessageText).filter(Boolean);
    const combinedReply = [...inboxMessages, ...sentMessages].join('\n').trim();
    if (!combinedReply) throw new Error(`agy-child-reply-missing:${childId}`);
    childReplies.set(invokeId, combinedReply);
  }

  const parentTools: SessionRecord['tools'] = [...calls.entries()].map(([id, call]) => {
    const rawOut = call.output;
    const exitFailed = call.name === 'run_command' && isPlainObject(rawOut) && typeof rawOut.exit_code === 'number' && rawOut.exit_code !== 0;
    const result = childReplies.get(id) ?? (rawOut === undefined
      ? undefined
      : typeof rawOut === 'string'
        ? rawOut
        : isPlainObject(rawOut) && typeof rawOut.output === 'string'
          ? rawOut.output
          : JSON.stringify(rawOut));
    return { name: call.name, id, input: call.input, parent: null, result, failed: exitFailed };
  });

  const readSkills = parentTools
    .filter(tool => (tool.name === 'read_file' || tool.name === 'view_file') && !tool.failed)
    .map(tool => tool.input.Path ?? tool.input.AbsolutePath ?? tool.input.target_file)
    .filter((path): path is string => typeof path === 'string' && path.endsWith('/SKILL.md'))
    .map(path => dirname(resolve(path)));
  const skills = [...new Set([...readSkills, ...referencedTranscriptSkills(parentSteps, promptText)])];

  let pluginsParsed: unknown;
  try { pluginsParsed = JSON.parse(pluginsJson); }
  catch { throw new Error('agy-plugin-list-malformed'); }
  const pstackEntries = Array.isArray(pluginsParsed)
    ? pluginsParsed.filter((entry): entry is Message => isPlainObject(entry) && entry.name === 'pstack' && entry.enabled === true)
    : [];
  if (pstackEntries.length !== 1 || !Array.isArray(pstackEntries[0]!.agents)) throw new Error('agy-candidate-not-loaded');
  const agents = pstackEntries[0]!.agents.filter((a: unknown): a is string => typeof a === 'string');

  const commands = parentTools
    .filter(tool => tool.name === 'run_command' && !tool.failed && typeof tool.input.CommandLine === 'string')
    .map(tool => tool.input.CommandLine as string);

  return {
    harness: 'agy',
    exitCode,
    started,
    skills,
    commands,
    tools: [...parentTools, ...childTools],
    context: [],
    agents,
  };
}
