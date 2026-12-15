import { lstatSync, realpathSync } from 'node:fs';
import { copyFile, lstat, open, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { agyInstallEnv, command, interruption, track, treeHash, type Command } from './io.ts';
import type { SessionRecord, SessionTool } from './types.ts';

export const AGY_DEFAULT_MODEL = 'gemini-4-neon-low';
export const AGY_PLAIN_AGENTS = ['comment-sicko', 'poteto-agent'] as const;
export const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEPENDENCIES = ['skills/poteto-mode/scripts/node_modules'];
const SETTLED_SUBAGENT_STATES = new Set(['SUBAGENT_STATE_COMPLETED', 'SUBAGENT_STATE_DONE']);
const ALIVE_SUBAGENT_STATE = 'SUBAGENT_STATE_ALIVE';
const FILE_TOOL_NAMES = new Set(['read_file', 'view_file', 'write_file', 'edit_file', 'Write', 'Edit', 'MultiEdit']);
const FILE_PATH_KEYS = ['Path', 'AbsolutePath', 'target_file', 'file_path', 'DirectoryPath'] as const;
const SENDER_KEYS = ['sender', 'senderConversationId', 'sender_conversation_id', 'senderId', 'from'] as const;
const RECIPIENT_KEYS = ['recipient', 'recipientConversationId', 'recipient_conversation_id', 'recipientId', 'to'] as const;
const DELIVERY_TIMESTAMP_KEYS = ['delivered_at', 'deliveredAt', 'completed_at', 'completedAt', 'timestamp'] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type Message = Record<string, any>;

export interface CompletedAgyTool {
  toolCallId: string;
  name: string;
  rawInput: Record<string, any>;
  rawOutput?: unknown;
}

export interface AgyPermissionCall {
  toolCallId: string;
  name: string;
  rawInput: Record<string, any>;
  locations?: readonly string[];
  kind?: string;
  title?: string;
  sessionId?: string;
  completedTools?: readonly CompletedAgyTool[];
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

export function canonicalOperandPath(
  candidate: unknown,
  options: { allowDirectory?: boolean; mustExist?: boolean; allowSymlinkLeaf?: boolean } = {},
): string | null {
  if (typeof candidate !== 'string' || !candidate || !isAbsolute(candidate) || candidate.includes('\0') || candidate.includes('//')) {
    return null;
  }
  const hasTrailingSlash = candidate.length > 1 && candidate.endsWith('/');
  if (hasTrailingSlash && !options.allowDirectory) return null;
  const trimmed = hasTrailingSlash ? candidate.slice(0, -1) : candidate;
  if (trimmed === '/') return options.allowDirectory ? '/' : null;
  const segments = trimmed.split('/').slice(1);
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) return null;

  let current = trimmed;
  const remaining: string[] = [];
  for (;;) {
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (options.mustExist && remaining.length === 0) return null;
        const parent = dirname(current);
        if (parent === current) return null;
        remaining.unshift(basename(current));
        current = parent;
        continue;
      }
      return null;
    }

    if (info.isSymbolicLink()) {
      if (remaining.length === 0 && options.allowSymlinkLeaf) {
        const parent = dirname(current);
        let realParent: string;
        try { realParent = realpathSync(parent); }
        catch { return null; }
        if (realParent !== parent) return null;
        return join(realParent, basename(current));
      }
      return null;
    }

    if (remaining.length > 0) {
      if (!info.isDirectory()) return null;
    } else if (options.allowDirectory) {
      if (!info.isFile() && !info.isDirectory()) return null;
      if (info.isFile() && info.nlink > 1) return null;
    } else {
      if (!info.isFile() || info.nlink > 1) return null;
    }

    let realCurrent: string;
    try {
      realCurrent = realpathSync(current);
    } catch {
      return null;
    }
    if (realCurrent !== current) return null;
    return remaining.length > 0 ? join(realCurrent, ...remaining) : realCurrent;
  }
}

export function resolveValidatedFileToolPath(call: Pick<AgyPermissionCall, 'name' | 'rawInput' | 'locations'>): string | null {
  const candidates: unknown[] = [];
  for (const key of FILE_PATH_KEYS) {
    if (call.rawInput[key] !== undefined) candidates.push(call.rawInput[key]);
  }
  if (call.locations !== undefined) {
    if (!call.locations.length) return null;
    for (const loc of call.locations) candidates.push(loc);
  }
  if (!candidates.length) return null;

  let canonical: string | null = null;
  for (const raw of candidates) {
    const resolved = canonicalOperandPath(raw, { allowDirectory: false });
    if (!resolved) return null;
    if (canonical === null) canonical = resolved;
    else if (canonical !== resolved) return null;
  }
  return canonical;
}

function mergeNonConflictingInputs(
  prior: Record<string, any> | undefined,
  explicit: Record<string, any> | undefined,
): Record<string, any> | null {
  if (!prior) return explicit ? { ...explicit } : {};
  if (!explicit) return { ...prior };
  for (const [key, value] of Object.entries(explicit)) {
    if (value !== undefined && prior[key] !== undefined && !Bun.deepEquals(prior[key], value)) {
      return null;
    }
  }
  return { ...prior, ...explicit };
}

export function agyPermissionAnswer(
  params: Message,
  seen: ReadonlyMap<string, { name: string; input: Record<string, any> }>,
  allow?: AgyPermissionPredicate,
  context: { sessionId?: string; completedTools?: readonly CompletedAgyTool[] } = {},
): { optionId: string; denied: boolean } {
  const raw = isPlainObject(params.toolCall) ? params.toolCall : {};
  const toolCallId = typeof raw.toolCallId === 'string' ? raw.toolCallId : '';
  const prior = seen.get(toolCallId);
  const explicitName = typeof raw.name === 'string' && raw.name
    ? raw.name
    : typeof raw._meta?.name === 'string' && raw._meta.name
      ? raw._meta.name
      : undefined;
  const nameConflict = Boolean(explicitName && prior?.name && explicitName !== prior.name);
  const name = explicitName ?? prior?.name ?? (typeof raw.title === 'string' ? raw.title : '');

  const rawInputObj = isPlainObject(raw.rawInput) ? raw.rawInput : undefined;
  const argsObj = isPlainObject(raw.args) ? raw.args : undefined;
  const combinedExplicit = rawInputObj && argsObj ? mergeNonConflictingInputs(argsObj, rawInputObj) : (rawInputObj ?? argsObj);
  const mergedInput = combinedExplicit === null ? null : mergeNonConflictingInputs(prior?.input, combinedExplicit);

  let locations: string[] | undefined;
  let locationsValid = true;
  if (raw.locations !== undefined) {
    if (!Array.isArray(raw.locations) || !raw.locations.length) {
      locationsValid = false;
    } else {
      locations = [];
      for (const entry of raw.locations) {
        if (!isPlainObject(entry) || typeof entry.path !== 'string' || !entry.path) {
          locationsValid = false;
          break;
        }
        locations.push(entry.path);
      }
    }
  }

  let rawInput: Record<string, any> | null = mergedInput;
  if (rawInput && locationsValid && locations && FILE_PATH_KEYS.every(key => rawInput![key] === undefined)) {
    rawInput = { Path: locations[0], ...rawInput };
  }

  let fileToolValid = true;
  if (rawInput && locationsValid && FILE_TOOL_NAMES.has(name)) {
    const canonical = resolveValidatedFileToolPath({ name, rawInput, locations });
    if (!canonical) fileToolValid = false;
  }

  const permitted = Boolean(
    !nameConflict &&
    locationsValid &&
    fileToolValid &&
    rawInput !== null &&
    toolCallId &&
    name &&
    allow?.({
      toolCallId,
      name,
      rawInput,
      ...(locations !== undefined ? { locations } : {}),
      kind: typeof raw.kind === 'string' ? raw.kind : undefined,
      title: typeof raw.title === 'string' ? raw.title : undefined,
      ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
      ...(context.completedTools !== undefined ? { completedTools: context.completedTools } : {}),
    }),
  );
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
  hasProviderWarning(): boolean;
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
    const stdoutReader = child.stdout.getReader();
    const pending = new Map<number, { method: string; resolve: (result: Message) => void; reject: (error: Error) => void }>();
    const seenTools = new Map<string, { name: string; input: Record<string, any>; output?: unknown; completed?: boolean }>();
    const completedTools: CompletedAgyTool[] = [];
    let nextId = 0;
    let activeSessionId: string | undefined;
    let streamFailure: Error | undefined;
    let providerWarning = false;
    let closedByClient = false;
    let abnormalExit = true;
    let readerSettled = false;
    let reaping: Promise<void> | undefined;
    let writeChain = Promise.resolve();

    const signalGroup = (sig: NodeJS.Signals | 0): boolean => {
      try {
        process.kill(-child.pid, sig);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') return false;
        if (code === 'EPERM') {
          if (sig !== 0 && child.exitCode === null) {
            try { child.kill(sig); } catch {}
          }
          return child.exitCode === null;
        }
        throw error;
      }
    };

    const reapGroup = (immediateKill: boolean): Promise<void> => {
      reaping ??= (async () => {
        try { child.stdin.end(); } catch {}
        if (immediateKill || signal.aborted) {
          signalGroup('SIGKILL');
        } else if (signalGroup(0) || child.exitCode === null) {
          signalGroup('SIGTERM');
          const deadline = Date.now() + 150;
          while (!signal.aborted && Date.now() < deadline && (signalGroup(0) || child.exitCode === null)) {
            await Bun.sleep(15);
          }
          if (signalGroup(0) || child.exitCode === null) {
            signalGroup('SIGKILL');
          }
        }
        const killDeadline = Date.now() + 100;
        while (Date.now() < killDeadline && signalGroup(0)) {
          await Bun.sleep(10);
        }
        await stdoutReader.cancel().catch(() => {});
        await child.exited.catch(() => {});
      })();
      return reaping;
    };

    const abortError = (): Error => signal.reason instanceof Error ? signal.reason : new Error('Interrupted');
    const failStream = (error: Error): void => {
      streamFailure ??= error;
      for (const waiter of pending.values()) waiter.reject(streamFailure);
      pending.clear();
      void reapGroup(false);
    };
    const onAbort = (): void => {
      const error = abortError();
      streamFailure ??= error;
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      signalGroup('SIGKILL');
      void stdoutReader.cancel().catch(() => {});
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    const logEntry = (entry: Record<string, unknown>): Promise<void> => {
      const line = JSON.stringify({ ts: Date.now(), ...entry }) + '\n';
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
          if (typeof parsed.id !== 'string' && (typeof parsed.id !== 'number' || !Number.isFinite(parsed.id))) {
            throw new Error('agy-acp-invalid-request-id');
          }
          if (parsed.method === 'session/request_permission') {
            if (activeSessionId !== undefined && parsed.params?.sessionId !== activeSessionId) {
              throw new Error(`agy-acp-wrong-session:${String(parsed.params?.sessionId)}`);
            }
            const { optionId } = agyPermissionAnswer(
              isPlainObject(parsed.params) ? parsed.params : {},
              seenTools,
              options.allowPermission,
              { sessionId: activeSessionId, completedTools },
            );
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
            if (isPlainObject(update) && update.sessionUpdate === 'agent_message_chunk') {
              const chunk = typeof update.content?.text === 'string'
                ? update.content.text
                : typeof update.text === 'string'
                  ? update.text
                  : '';
              if (chunk.includes('\u26a0')) providerWarning = true;
            }
            if (isPlainObject(update) && typeof update.toolCallId === 'string') {
              const existing = seenTools.get(update.toolCallId);
              const name = typeof update.name === 'string' && update.name
                ? update.name
                : existing?.name ?? (typeof update.title === 'string' ? update.title : '');
              const input = isPlainObject(update.rawInput)
                ? { ...(existing?.input ?? {}), ...update.rawInput }
                : isPlainObject(update.args)
                  ? { ...(existing?.input ?? {}), ...update.args }
                  : existing?.input ?? {};
              const output = update.rawOutput !== undefined && update.rawOutput !== null ? update.rawOutput : existing?.output;
              const isCompleted = update.status === 'completed' || existing?.completed === true;
              if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
                seenTools.set(update.toolCallId, { name, input, output, completed: isCompleted });
                if (update.status === 'completed' && !existing?.completed) {
                  completedTools.push({ toolCallId: update.toolCallId, name, rawInput: input, rawOutput: output });
                }
              }
            }
          }
          return;
        }
        throw new Error('agy-acp-invalid-message');
      };

      for (;;) {
        const { value: chunk, done } = await stdoutReader.read();
        if (done) break;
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
      readerSettled = true;
      try { stdoutReader.releaseLock(); } catch {}
      if (!closedByClient && pending.size) {
        const error = streamFailure ?? (signal.aborted ? abortError() : new Error('agy-exited-before-response'));
        for (const waiter of pending.values()) waiter.reject(error);
        pending.clear();
      }
    });

    const exitMonitor = child.exited.then(async () => {
      for (let i = 0; i < 5 && !readerSettled; i++) await Bun.sleep(10);
      if (!readerSettled) {
        if (!closedByClient) {
          const error = streamFailure ?? (signal.aborted ? abortError() : new Error('agy-exited-before-response'));
          streamFailure ??= error;
          for (const waiter of pending.values()) waiter.reject(error);
          pending.clear();
        }
        await reapGroup(signal.aborted);
      }
    });

    try {
      const value = await drive({
        request,
        setSession: (sessionId) => { activeSessionId = sessionId; },
        hasProviderWarning: () => providerWarning,
      });
      closedByClient = true;
      child.stdin.end();
      const exitCode = await child.exited;
      await exitMonitor;
      await reader;
      await writeChain;
      signal.throwIfAborted();
      if (streamFailure) throw streamFailure;
      abnormalExit = exitCode !== 0;
      return { exitCode, value };
    } finally {
      try {
        try { child.stdin.end(); } catch {}
        if (abnormalExit || signal.aborted || child.exitCode === null || signalGroup(0)) {
          await reapGroup(signal.aborted);
        }
        await exitMonitor.catch(() => {});
        await reader;
        await writeChain.catch(() => {});
      } finally {
        signal.removeEventListener('abort', onAbort);
        untrack();
      }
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
  const { exitCode, value: sessionId } = await withAgyAcp(options, async ({ request, setSession, hasProviderWarning }) => {
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (init.protocolVersion !== 1) throw new Error(`agy-acp-protocol-mismatch:${String(init.protocolVersion)}`);
    const opened = await request('session/new', { cwd: options.cwd, mcpServers: [] });
    const id = opened.sessionId;
    if (typeof id !== 'string' || !UUID_ID.test(id)) throw new Error('agy-session-id-missing');
    setSession(id);
    await request('session/set_model', { sessionId: id, modelId });
    const turn = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text: options.prompt }] });
    if (hasProviderWarning()) throw new Error('agy-provider-error');
    if (turn.stopReason !== 'end_turn') throw new Error(`agy-stop-reason:${String(turn.stopReason)}`);
    if (!validUsage(turn.usage)) throw new Error('agy-missing-usage');
    return id;
  });

  const files = [pluginsFile];
  const brainRoot = join(options.geminiDir, 'antigravity-cli/brain');
  const pickTranscript = async (convId: string): Promise<string | undefined> => {
    for (const file of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = join(brainRoot, convId, '.system_generated/logs', file);
      const info = await lstat(candidate).catch(() => undefined);
      if (info && !info.isSymbolicLink() && info.isFile()) return candidate;
    }
    return undefined;
  };
  const parentTranscriptSrc = await pickTranscript(sessionId);
  if (!parentTranscriptSrc) throw new Error('agy-native-transcript-missing');
  const nativeTranscriptFile = `${options.prefix}.transcript.jsonl`;
  await copyFile(parentTranscriptSrc, nativeTranscriptFile);
  files.push(nativeTranscriptFile);

  const subagentsDir = join(brainRoot, sessionId, '.system_generated/subagents');
  const messagesDir = join(brainRoot, sessionId, '.system_generated/messages');
  const subagentNames = (await readdir(subagentsDir).catch(() => [])).filter(name => name.endsWith('.json')).sort();
  const messageNames = (await readdir(messagesDir).catch(() => [])).filter(name => name.endsWith('.json') && name !== 'read.json').sort();

  const seenChildIds = new Set<string>();
  const subagents: AgySubagentBundle['subagents'] = [];
  for (const name of subagentNames) {
    const meta = JSON.parse(await readFile(join(subagentsDir, name), 'utf8')) as Message;
    const childId = typeof meta.conversationId === 'string' ? meta.conversationId : '';
    if (!childId) throw new Error('agy-subagent-id-missing');
    if (!SAFE_CONVERSATION_ID.test(childId)) throw new Error(`agy-subagent-id-invalid:${childId}`);
    if (seenChildIds.has(childId)) throw new Error(`agy-subagent-id-duplicate:${childId}`);
    seenChildIds.add(childId);
    const childSrc = await pickTranscript(childId);
    if (childSrc) {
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
    if (typeof message[key] === 'string' && message[key].trim()) return (message[key] as string).trim();
  }
  return '';
}

function parseTimestampValue(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractDeliveryTimestampMs(obj: unknown): number | undefined {
  if (!isPlainObject(obj)) return undefined;
  const delivery: number[] = [];
  for (const key of DELIVERY_TIMESTAMP_KEYS) {
    const parsed = parseTimestampValue(obj[key]);
    if (parsed !== undefined) delivery.push(parsed);
  }
  return delivery.length > 0 ? Math.max(...delivery) : undefined;
}

function extractStepStartTimestampMs(obj: unknown): number | undefined {
  if (!isPlainObject(obj)) return undefined;
  return extractDeliveryTimestampMs(obj) ?? parseTimestampValue(obj.created_at) ?? parseTimestampValue(obj.createdAt);
}

function unwrapUserRequest(content: string): string {
  const match = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(content);
  return (match ? match[1]! : content).trim();
}

function extractSpawnedChildId(output: unknown): string | undefined {
  if (isPlainObject(output)) {
    const found = new Set<string>();
    for (const key of ['conversationId', 'conversation_id', 'subagentId', 'id']) {
      if (typeof output[key] === 'string' && SAFE_CONVERSATION_ID.test(output[key])) {
        found.add(output[key] as string);
      }
    }
    if (found.size > 1) throw new Error('agy-conflicting-spawn-id');
    return [...found][0];
  }
  if (typeof output === 'string' && output.trim()) {
    let parsed: unknown;
    let isJson = false;
    try {
      parsed = JSON.parse(output);
      isJson = true;
    } catch {}
    if (isJson) return extractSpawnedChildId(parsed);
    const found = new Set<string>();
    for (const match of output.matchAll(/\b(?:conversationId|conversation_id|subagentId)["':=\s]+([A-Za-z0-9][A-Za-z0-9_-]{0,127})\b/g)) {
      if (match[1]) found.add(match[1]);
    }
    if (found.size > 1) throw new Error('agy-conflicting-spawn-id');
    return [...found][0];
  }
  return undefined;
}

interface ValidatedInboxMessage {
  sender: string;
  text: string;
  deliveredAtMs?: number;
  afterSeq?: number;
}

function unwrapChildOpeningPrompt(steps: Message[], mainSessionId: string): string {
  const userStep = steps.find(s => s.type === 'USER_INPUT' && typeof s.content === 'string');
  if (userStep) return unwrapUserRequest(userStep.content as string);
  const firstStep = steps[0];
  if (firstStep && firstStep.type === 'SYSTEM_MESSAGE' && typeof firstStep.content === 'string') {
    const content = firstStep.content as string;
    const blockMatch = /<SYSTEM_MESSAGE>\r?\n?([\s\S]*?)\r?\n?<\/SYSTEM_MESSAGE>/.exec(content);
    const block = blockMatch ? blockMatch[1]! : '';
    const senderPattern = new RegExp(`(?:^|\\s)sender=${escapeRegExp(mainSessionId)}(?=$|\\s)`);
    if (senderPattern.test(block)) {
      const contentMatch = /\bcontent=([\s\S]*)$/.exec(block);
      if (contentMatch && contentMatch[1]!.trim()) return contentMatch[1]!.trim();
    }
  }
  return '';
}

function validateInboxMessages(messages: unknown[], mainSessionId: string, knownChildren: ReadonlySet<string>): ValidatedInboxMessage[] {
  const validated: ValidatedInboxMessage[] = [];
  const taskSenderPattern = new RegExp(`^${escapeRegExp(mainSessionId)}/task-[A-Za-z0-9_-]+$`);
  for (const raw of messages) {
    if (!isPlainObject(raw)) throw new Error('agy-subagents-malformed');
    const senders = new Set<string>();
    for (const key of SENDER_KEYS) {
      if (raw[key] !== undefined) {
        if (typeof raw[key] !== 'string' || !raw[key].trim()) throw new Error('agy-inbox-invalid-sender');
        senders.add(raw[key].trim());
      }
    }
    if (senders.size === 0) throw new Error('agy-inbox-sender-missing');
    if (senders.size > 1) throw new Error('agy-inbox-contradictory-sender');
    const [sender] = [...senders];
    for (const key of RECIPIENT_KEYS) {
      if (raw[key] !== undefined) {
        if (typeof raw[key] !== 'string' || raw[key] !== mainSessionId) {
          throw new Error(`agy-inbox-contradictory-recipient:${String(raw[key])}`);
        }
      }
    }
    if (sender && taskSenderPattern.test(sender)) continue;
    if (!sender || !knownChildren.has(sender)) throw new Error(`agy-inbox-unknown-sender:${String(sender)}`);
    const text = extractMessageText(raw);
    if (!text) throw new Error(`agy-inbox-empty:${sender}`);
    const afterSeq = typeof raw.afterSeq === 'number' && Number.isFinite(raw.afterSeq) ? raw.afterSeq : undefined;
    validated.push({ sender, text, deliveredAtMs: extractDeliveryTimestampMs(raw), afterSeq });
  }
  return validated;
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

function typedRpcId(id: unknown, kind: 'request' | 'response'): string {
  if (typeof id === 'string' && id.length > 0) return `string:${id}`;
  if (typeof id === 'number' && Number.isFinite(id)) return `number:${String(id)}`;
  throw new Error(`agy-acp-invalid-${kind}-id`);
}

function commandOutputIndicatesFailure(rawOut: unknown): boolean {
  if (isPlainObject(rawOut)) {
    if (typeof rawOut.exit_code === 'number' && rawOut.exit_code !== 0) return true;
    if (rawOut.exit_code === undefined && typeof rawOut.output === 'string' && /^Command exited with code (?!0\b)\d+/m.test(rawOut.output)) {
      return true;
    }
    return false;
  }
  if (typeof rawOut === 'string' && /^Command exited with code (?!0\b)\d+/m.test(rawOut)) return true;
  return false;
}

interface TrackedParentCall {
  name: string;
  input: Record<string, any>;
  status?: string;
  terminal?: 'completed' | 'failed';
  denied?: boolean;
  exitFailed?: boolean;
  explicitChildId?: string;
  parentStepIndex?: number;
  output?: unknown;
  startedSeq: number;
  completedSeq?: number;
  startedAtMs?: number;
  completedAtMs?: number;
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

  const inFlightClient = new Map<string, { method: string; params: Message; seq: number }>();
  const inFlightAgent = new Map<string, { method: string; sessionId?: unknown; toolCallId: string; options: Message[]; seq: number }>();
  const completedClient = new Map<string, { params: Message; result: Message }>();
  const observedSessionIds: unknown[] = [];
  const denied = new Set<string>();
  const calls = new Map<string, TrackedParentCall>();
  let sawProviderWarning = false;

  for (const [idx, entry] of entries.entries()) {
    const seq = (idx + 1) * 2;
    const entryTs = typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : undefined;
    const msg = entry.message as Message;

    if (entry.from === 'client') {
      if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
        const key = typedRpcId(msg.id, 'request');
        if (inFlightClient.has(key)) throw new Error(`agy-acp-duplicate-client-id:${key}`);
        inFlightClient.set(key, { method: msg.method, params: isPlainObject(msg.params) ? msg.params : {}, seq });
      } else if (msg.method === undefined) {
        const key = typedRpcId(msg.id, 'response');
        const req = inFlightAgent.get(key);
        if (!req) throw new Error(`agy-acp-unmatched-permission-response:${key}`);
        inFlightAgent.delete(key);
        if (req.method === 'session/request_permission') {
          const selectedId = msg.error === undefined && msg.result?.outcome?.outcome === 'selected'
            ? msg.result.outcome.optionId
            : undefined;
          const chosen = req.options.find(o => o?.optionId === selectedId);
          if (!chosen || chosen.kind !== 'allow_once') {
            const targetId = req.toolCallId || key;
            if (req.toolCallId) {
              const tracked = calls.get(req.toolCallId);
              if (tracked?.terminal === 'completed') throw new Error(`agy-conflicting-tool-terminal:${req.toolCallId}`);
              if (tracked) tracked.denied = true;
            }
            denied.add(targetId);
          }
        }
      } else {
        throw new Error('agy-acp-malformed');
      }
      continue;
    }

    if (msg.method === undefined) {
      const key = typedRpcId(msg.id, 'response');
      if (msg.error !== undefined) {
        const detail = typeof msg.error?.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
        throw new Error(`agy-acp-error:${detail}`);
      }
      const req = inFlightClient.get(key);
      if (!req) throw new Error(`agy-acp-unexpected-response-id:${String(msg.id)}`);
      inFlightClient.delete(key);
      if (!isPlainObject(msg.result)) throw new Error(`agy-acp-invalid-result:${req.method}`);
      completedClient.set(req.method, { params: req.params, result: msg.result });
      continue;
    }

    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      const key = typedRpcId(msg.id, 'request');
      if (inFlightAgent.has(key)) throw new Error(`agy-acp-duplicate-inflight-id:${key}`);
      if (msg.method === 'session/request_permission') {
        observedSessionIds.push(msg.params?.sessionId);
        const rawTool = isPlainObject(msg.params?.toolCall) ? msg.params.toolCall : {};
        const toolCallId = typeof rawTool.toolCallId === 'string' ? rawTool.toolCallId : '';
        const options = Array.isArray(msg.params?.options) ? msg.params.options as Message[] : [];
        if (toolCallId) {
          const existing = calls.get(toolCallId);
          const name = typeof rawTool.name === 'string' && rawTool.name
            ? rawTool.name
            : existing?.name ?? (typeof rawTool.title === 'string' ? rawTool.title : '');
          const input = isPlainObject(rawTool.rawInput)
            ? { ...(existing?.input ?? {}), ...rawTool.rawInput }
            : isPlainObject(rawTool.args)
              ? { ...(existing?.input ?? {}), ...rawTool.args }
              : existing?.input ?? {};
          calls.set(toolCallId, {
            name,
            input,
            status: existing?.status,
            terminal: existing?.terminal,
            denied: existing?.denied,
            exitFailed: existing?.exitFailed,
            explicitChildId: existing?.explicitChildId,
            parentStepIndex: existing?.parentStepIndex,
            output: existing?.output,
            startedSeq: existing?.startedSeq ?? seq,
            completedSeq: existing?.completedSeq,
            startedAtMs: existing?.startedAtMs ?? entryTs,
            completedAtMs: existing?.completedAtMs,
          });
        }
        inFlightAgent.set(key, { method: msg.method, sessionId: msg.params?.sessionId, toolCallId, options, seq });
      } else {
        inFlightAgent.set(key, { method: msg.method, toolCallId: '', options: [], seq });
      }
      continue;
    }

    if (typeof msg.method === 'string' && msg.id === undefined) {
      if (msg.method === 'session/update') {
        observedSessionIds.push(msg.params?.sessionId);
        const update = msg.params?.update;
        if (isPlainObject(update)) {
          if (update.sessionUpdate === 'agent_message_chunk') {
            const chunk = typeof update.content?.text === 'string'
              ? update.content.text
              : typeof update.text === 'string'
                ? update.text
                : '';
            if (chunk.includes('\u26a0')) sawProviderWarning = true;
          } else if ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && typeof update.toolCallId === 'string') {
            const toolId = update.toolCallId;
            const existing = calls.get(toolId);
            const name = typeof update.name === 'string' && update.name
              ? update.name
              : existing?.name ?? (update.sessionUpdate === 'tool_call' && typeof update.title === 'string' ? update.title : '');
            const input = isPlainObject(update.rawInput)
              ? { ...(existing?.input ?? {}), ...update.rawInput }
              : isPlainObject(update.args)
                ? { ...(existing?.input ?? {}), ...update.args }
                : existing?.input ?? {};
            const hasRawOutput = update.rawOutput !== undefined && update.rawOutput !== null;
            const incomingExitFailed = name === 'run_command' && hasRawOutput && commandOutputIndicatesFailure(update.rawOutput);
            const incomingExitZero = name === 'run_command' && hasRawOutput && !incomingExitFailed;
            if (existing?.exitFailed && incomingExitZero) {
              throw new Error(`agy-conflicting-tool-terminal:${toolId}`);
            }
            if (existing?.terminal === 'completed' && !existing.exitFailed && incomingExitFailed) {
              throw new Error(`agy-conflicting-tool-terminal:${toolId}`);
            }
            const exitFailed = Boolean(existing?.exitFailed || incomingExitFailed);
            const incomingChildId = name === 'invoke_subagent' && hasRawOutput
              ? extractSpawnedChildId(update.rawOutput)
              : undefined;
            if (incomingChildId && existing?.explicitChildId && existing.explicitChildId !== incomingChildId) {
              throw new Error(`agy-conflicting-spawn-id:${toolId}`);
            }
            const explicitChildId = existing?.explicitChildId ?? incomingChildId;
            const output = hasRawOutput ? update.rawOutput : existing?.output;
            const incomingStatus = typeof update.status === 'string' ? update.status : undefined;

            let terminal = existing?.terminal;
            let status = existing?.status;
            let completedSeq = existing?.completedSeq;
            let completedAtMs = existing?.completedAtMs;

            if (incomingStatus === 'completed') {
              if (existing?.terminal === 'failed' || existing?.denied || (existing?.exitFailed && !incomingExitFailed)) {
                throw new Error(`agy-conflicting-tool-terminal:${toolId}`);
              }
              terminal = exitFailed ? 'failed' : 'completed';
              status = 'completed';
              completedSeq ??= seq;
              completedAtMs ??= entryTs;
            } else if (incomingStatus === 'failed') {
              if (existing?.terminal === 'completed' && !existing.exitFailed) {
                throw new Error(`agy-conflicting-tool-terminal:${toolId}`);
              }
              terminal = 'failed';
              status = 'failed';
            } else if (incomingStatus !== undefined) {
              status = terminal ?? incomingStatus;
            }

            calls.set(toolId, {
              name,
              input,
              status,
              terminal,
              denied: existing?.denied,
              exitFailed,
              explicitChildId,
              parentStepIndex: existing?.parentStepIndex,
              output,
              startedSeq: existing?.startedSeq ?? seq,
              completedSeq,
              startedAtMs: existing?.startedAtMs ?? entryTs,
              completedAtMs,
            });
          }
        }
      }
      continue;
    }

    throw new Error('agy-acp-malformed');
  }

  const newSession = completedClient.get('session/new');
  const main = newSession?.result?.sessionId;
  if (typeof main !== 'string' || !UUID_ID.test(main)) throw new Error('agy-session-id-missing');

  const setModel = completedClient.get('session/set_model');
  if (!setModel || setModel.params.sessionId !== main || typeof setModel.params.modelId !== 'string' || !setModel.params.modelId) {
    throw new Error('agy-model-not-set');
  }

  const promptTurn = completedClient.get('session/prompt');
  if (!promptTurn || promptTurn.params.sessionId !== main) {
    throw new Error('agy-prompt-response-missing');
  }
  if (promptTurn.result.stopReason !== 'end_turn') throw new Error(`agy-stop-reason:${String(promptTurn.result.stopReason)}`);

  for (const sid of observedSessionIds) {
    if (sid !== main) throw new Error(`agy-acp-wrong-session:${String(sid)}`);
  }
  if (sawProviderWarning) throw new Error('agy-provider-error');
  if (!validUsage(promptTurn.result.usage)) throw new Error('agy-missing-usage');

  if (inFlightAgent.size > 0) {
    throw new Error(`agy-acp-unanswered-permission:${[...inFlightAgent.keys()][0]}`);
  }
  if (inFlightClient.size > 0) {
    throw new Error(`agy-acp-unanswered-request:${[...inFlightClient.keys()][0]}`);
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
  const bgTaskPattern = new RegExp(`Tool is running as a background task with task id:\\s*(${escapeRegExp(main)}/task-[A-Za-z0-9_-]+)`);
  for (const [idx, step] of parentSteps.entries()) {
    if (step.status === 'DONE') continue;
    const taskMatch = step.type === 'GENERIC' && step.status === 'RUNNING' && typeof step.content === 'string'
      ? bgTaskPattern.exec(step.content)
      : null;
    if (taskMatch) {
      const taskId = taskMatch[1]!;
      const taskSenderPattern = new RegExp(`(?:^|\\s)sender=${escapeRegExp(taskId)}(?=$|\\s)`);
      const completedLater = parentSteps.slice(idx + 1).some(later =>
        later.status === 'DONE' &&
        later.type === 'SYSTEM_MESSAGE' &&
        typeof later.content === 'string' &&
        later.content.includes('<SYSTEM_MESSAGE>') &&
        taskSenderPattern.test(later.content));
      if (completedLater) continue;
    }
    throw new Error(`agy-transcript-step-not-done:${String(step.status)}`);
  }

  let bundle: AgySubagentBundle;
  try { bundle = JSON.parse(subagentsJson) as AgySubagentBundle; }
  catch { throw new Error('agy-subagents-malformed'); }
  if (!isPlainObject(bundle) || !Array.isArray(bundle.subagents) || !Array.isArray(bundle.messages)) {
    throw new Error('agy-subagents-malformed');
  }

  const seenChildIds = new Set<string>();
  for (const entry of bundle.subagents) {
    if (!isPlainObject(entry) || !isPlainObject(entry.meta)) throw new Error('agy-subagents-malformed');
    const childId = typeof entry.meta.conversationId === 'string' ? entry.meta.conversationId : '';
    if (!childId) throw new Error('agy-subagent-id-missing');
    if (!SAFE_CONVERSATION_ID.test(childId)) throw new Error(`agy-subagent-id-invalid:${childId}`);
    if (seenChildIds.has(childId)) throw new Error(`agy-subagent-id-duplicate:${childId}`);
    seenChildIds.add(childId);
  }

  const invokeCalls = [...calls.entries()].filter(([, call]) => call.name === 'invoke_subagent');
  if (bundle.subagents.length < invokeCalls.length) throw new Error('agy-children-pending');
  if (bundle.subagents.length > invokeCalls.length) throw new Error('agy-child-unmatched');

  const validatedInbox = validateInboxMessages(bundle.messages, main, seenChildIds);

  const orderedParentCalls = [...calls.entries()].sort((a, b) => a[1].startedSeq - b[1].startedSeq);
  let parentCallCursor = 0;
  const parentStepMaxCompletedSeq = new Map<number, number>();
  for (const [idx, step] of parentSteps.entries()) {
    const stepIdx = typeof step.step_index === 'number' ? step.step_index : idx;
    if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
      let maxSeq = 0;
      for (const rawTool of step.tool_calls as Message[]) {
        if (!isPlainObject(rawTool) || typeof rawTool.name !== 'string') continue;
        const matchIdx = orderedParentCalls.findIndex(([, c], i) => i >= parentCallCursor && c.name === rawTool.name);
        if (matchIdx >= 0) {
          const [, matchedCall] = orderedParentCalls[matchIdx]!;
          matchedCall.parentStepIndex = stepIdx;
          const stepTs = extractStepStartTimestampMs(step);
          if (stepTs !== undefined) matchedCall.startedAtMs ??= stepTs;
          maxSeq = Math.max(maxSeq, matchedCall.completedSeq ?? matchedCall.startedSeq);
          parentCallCursor = matchIdx + 1;
        }
      }
      if (maxSeq > 0) parentStepMaxCompletedSeq.set(stepIdx, maxSeq);
    }
  }

  const usedInvokeIds = new Set<string>();
  const childReplies = new Map<string, string>();
  const childSettled = new Map<string, { settledSeq?: number; settledAtMs?: number }>();
  const childTools: SessionTool[] = [];

  const orderedSubagents = [...bundle.subagents].sort((a, b) => Number(a.meta?.spawnStepIndex ?? 0) - Number(b.meta?.spawnStepIndex ?? 0));
  for (const entry of orderedSubagents) {
    const meta = entry.meta;
    const childId = meta.conversationId as string;
    const state = typeof meta.state === 'string' ? meta.state : '';
    const childInbox = validatedInbox.filter(m => m.sender === childId);
    const settledState = SETTLED_SUBAGENT_STATES.has(state) || (state === ALIVE_SUBAGENT_STATE && childInbox.length > 0);
    if (!settledState) {
      throw new Error(`agy-children-pending:${state || childId}`);
    }
    if (typeof entry.transcript !== 'string' || !entry.transcript.trim()) {
      throw new Error(`agy-child-transcript-missing:${childId}`);
    }
    const childSteps = parseJsonLines(entry.transcript, 'agy-child-transcript');
    for (const step of childSteps) {
      if (step.status !== 'DONE') throw new Error(`agy-children-pending:${childId}`);
    }
    const openingPrompt = unwrapChildOpeningPrompt(childSteps, main);
    if (!openingPrompt) throw new Error(`agy-child-opening-missing:${childId}`);

    const typeName = typeof meta.subagentDescriptor?.typeName === 'string' ? meta.subagentDescriptor.typeName.trim() : '';
    const role = typeof meta.subagentDescriptor?.role === 'string' ? meta.subagentDescriptor.role.trim() : '';

    const remaining = invokeCalls.filter(([id]) => !usedInvokeIds.has(id));
    const byId = remaining.filter(([, call]) => call.explicitChildId === childId);
    let matched: [string, TrackedParentCall] | undefined;
    if (byId.length > 1) throw new Error(`agy-child-ambiguous:${childId}`);
    if (byId.length === 1) {
      const candidate = byId[0]!;
      if (typeName && candidate[1].input.TypeName !== typeName) throw new Error(`agy-child-descriptor-mismatch:${childId}`);
      if (role && typeof candidate[1].input.Role === 'string' && candidate[1].input.Role && candidate[1].input.Role !== role) {
        throw new Error(`agy-child-descriptor-mismatch:${childId}`);
      }
      matched = candidate;
    } else {
      if (!typeName || !role) throw new Error(`agy-child-descriptor-incomplete:${childId}`);
      const byTuple = remaining.filter(([, call]) =>
        call.explicitChildId === undefined &&
        typeof call.input.TypeName === 'string' && call.input.TypeName.trim() === typeName &&
        typeof call.input.Role === 'string' && call.input.Role.trim() === role &&
        typeof call.input.Prompt === 'string' && call.input.Prompt.trim().length > 0 &&
        call.input.Prompt.trim() === openingPrompt);
      if (byTuple.length === 0) throw new Error(`agy-child-unmatched:${childId}`);
      if (byTuple.length > 1) throw new Error(`agy-child-ambiguous:${childId}`);
      matched = byTuple[0]!;
    }
    const [invokeId, invokeCall] = matched;
    usedInvokeIds.add(invokeId);

    const stepByIndex = new Map<number, Message>();
    for (const [idx, step] of childSteps.entries()) {
      const sIdx = typeof step.step_index === 'number' ? step.step_index : idx;
      stepByIndex.set(sIdx, step);
    }
    const sentMessages: string[] = [];
    const sendTimestamps: number[] = [];
    for (const [idx, step] of childSteps.entries()) {
      if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.tool_calls)) continue;
      const baseIndex = typeof step.step_index === 'number' ? step.step_index : idx;
      for (const [index, rawCall] of (step.tool_calls as Message[]).entries()) {
        if (!isPlainObject(rawCall) || typeof rawCall.name !== 'string' || !rawCall.name) {
          throw new Error(`agy-child-tool-malformed:${childId}`);
        }
        const input = normalizeStepArgs(rawCall.args);
        const generic = stepByIndex.get(baseIndex + 1 + index);
        if (!generic || generic.type !== 'GENERIC' || generic.status !== 'DONE' || typeof generic.content !== 'string') {
          throw new Error(`agy-child-tool-incomplete:${childId}:${rawCall.name}`);
        }
        const failed = (typeof generic.exit_code === 'number' && generic.exit_code !== 0) ||
          generic.is_error === true ||
          Boolean(generic.error);
        childTools.push({
          name: rawCall.name,
          id: `${childId}:${baseIndex}:${index}`,
          input,
          parent: invokeId,
          result: generic.content,
          failed,
        });
        if (rawCall.name === 'send_message') {
          const recipient = input.Recipient ?? input.recipient;
          if (typeof recipient !== 'string' || recipient !== main) {
            throw new Error(`agy-child-wrong-recipient:${childId}`);
          }
          if (failed || !generic.content.trim()) {
            throw new Error(`agy-child-send-failed:${childId}`);
          }
          const text = extractMessageText(input);
          if (!text) throw new Error(`agy-child-send-empty:${childId}`);
          sentMessages.push(text);
          const sendTs = extractDeliveryTimestampMs(generic) ?? extractDeliveryTimestampMs(step);
          if (sendTs !== undefined) sendTimestamps.push(sendTs);
        }
      }
    }

    if (childInbox.length === 0) throw new Error(`agy-child-reply-missing:${childId}`);
    if (sentMessages.length === 0) throw new Error(`agy-child-send-missing:${childId}`);
    for (const msg of childInbox) {
      if (!sentMessages.includes(msg.text)) {
        throw new Error(`agy-child-inbox-mismatch:${childId}`);
      }
    }
    childReplies.set(invokeId, childInbox.map(m => m.text).join('\n'));

    const candidateTimes = [
      ...sendTimestamps,
      ...childInbox.map(m => m.deliveredAtMs).filter((t): t is number => t !== undefined),
    ];
    const wakeupTimes: number[] = [];
    const senderTokenPattern = new RegExp(`(?:^|\\s)sender=${escapeRegExp(childId)}(?=$|\\s)`);
    let wakeupStepIndex: number | undefined;
    for (const [idx, step] of parentSteps.entries()) {
      const sIdx = typeof step.step_index === 'number' ? step.step_index : idx;
      if (sIdx <= 0) continue;
      const isSystemStep = step.type === 'SYSTEM_MESSAGE' ||
        (step.source === 'SYSTEM' && step.type !== 'USER_INPUT' && step.type !== 'PLANNER_RESPONSE');
      if (!isSystemStep) continue;
      const content = extractMessageText(step);
      if (!content || !childInbox.some(m => content.includes(m.text))) continue;
      const exactStructuredSender = step.sender === childId || step.senderConversationId === childId;
      const exactSystemMessage = content.includes('<SYSTEM_MESSAGE>') && senderTokenPattern.test(content);
      if (exactStructuredSender || exactSystemMessage) {
        wakeupStepIndex = wakeupStepIndex === undefined ? sIdx : Math.max(wakeupStepIndex, sIdx);
        const wakeupTs = extractDeliveryTimestampMs(step) ??
          (step.type === 'SYSTEM_MESSAGE' && step.source === 'SYSTEM'
            ? (parseTimestampValue(step.created_at) ?? parseTimestampValue(step.createdAt))
            : undefined);
        if (wakeupTs !== undefined) wakeupTimes.push(wakeupTs);
      }
    }
    const hasAfterSeq = childInbox.some(m => m.afterSeq !== undefined);
    const hasWakeupOrderProof = wakeupStepIndex !== undefined &&
      [...parentStepMaxCompletedSeq.keys()].some(stepIdx => stepIdx > wakeupStepIndex!);
    if (hasWakeupOrderProof) candidateTimes.push(...wakeupTimes);
    const settledAtMs = candidateTimes.length > 0 ? Math.max(...candidateTimes) : undefined;
    const hasOrderProof = hasAfterSeq || hasWakeupOrderProof || settledAtMs !== undefined;

    let settledSeq: number | undefined;
    if (hasOrderProof) {
      settledSeq = invokeCall.completedSeq ?? invokeCall.startedSeq;
      for (const msg of childInbox) {
        if (msg.afterSeq !== undefined) settledSeq = Math.max(settledSeq, msg.afterSeq + 1);
      }
      if (wakeupStepIndex !== undefined && hasWakeupOrderProof) {
        for (const [stepIdx, maxCompleted] of parentStepMaxCompletedSeq) {
          if (stepIdx < wakeupStepIndex) settledSeq = Math.max(settledSeq, maxCompleted + 1);
        }
        for (const [otherId, otherCall] of calls) {
          if (otherId === invokeId) continue;
          if (otherCall.parentStepIndex === undefined || otherCall.parentStepIndex <= wakeupStepIndex) {
            settledSeq = Math.max(settledSeq, (otherCall.completedSeq ?? otherCall.startedSeq) + 1);
          }
        }
      }
      if (settledAtMs !== undefined) {
        for (const [otherId, otherCall] of calls) {
          if (otherId === invokeId) continue;
          const otherStarted = otherCall.startedAtMs;
          const otherCompleted = otherCall.completedAtMs;
          if (otherCompleted !== undefined && otherCompleted < settledAtMs) {
            settledSeq = Math.max(settledSeq, (otherCall.completedSeq ?? otherCall.startedSeq) + 1);
          } else if (otherStarted !== undefined && otherStarted < settledAtMs) {
            settledSeq = Math.max(settledSeq, otherCall.startedSeq + 1);
          }
        }
      }
    }
    childSettled.set(invokeId, { settledSeq, settledAtMs });
  }

  const parentTools: SessionTool[] = [...calls.entries()].map(([id, call]) => {
    const rawOut = call.output;
    const exitFailed = Boolean(call.exitFailed) || (call.name === 'run_command' && commandOutputIndicatesFailure(rawOut));
    const result = childReplies.get(id) ?? (rawOut === undefined
      ? undefined
      : typeof rawOut === 'string'
        ? rawOut
        : isPlainObject(rawOut) && typeof rawOut.output === 'string'
          ? rawOut.output
          : JSON.stringify(rawOut));
    const subSettled = childSettled.get(id);
    const isSubagent = call.name === 'invoke_subagent';
    const completedSeq = call.completedSeq ?? call.startedSeq;
    const settledSeq = isSubagent ? subSettled?.settledSeq : completedSeq;
    const settledAtMs = isSubagent ? subSettled?.settledAtMs : call.completedAtMs;
    return {
      name: call.name,
      id,
      input: call.input,
      parent: null,
      result,
      failed: exitFailed,
      startedSeq: call.startedSeq,
      completedSeq,
      ...(settledSeq !== undefined ? { settledSeq } : {}),
      ...(call.startedAtMs !== undefined ? { startedAtMs: call.startedAtMs } : {}),
      ...(settledAtMs !== undefined ? { settledAtMs } : {}),
    };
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
    sessionId: main,
    skills,
    commands,
    tools: [...parentTools, ...childTools],
    context: [],
    agents,
  };
}
