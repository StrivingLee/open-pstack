# Open Pstack × Antigravity CLI (`agy`) Parent Harness — Catch-Up 复盘文档

> 写作日期：2026-12-15
> 关联前序审计：`pstack-r1-*`、`pstack-in-orca-*`（同目录）
> 目的：隔一段时间回来复习或跟进上游 PR `#325` 时，3 分钟接上完整脉络、设计取舍与后续操作。

---

## 1. 一页速览（TL;DR）

- **做了什么**：为 `ericlitman/open-pstack` 实现并实测验证了**独立 Antigravity CLI（`agy`）父级 Harness 支持**（对齐 Grok PR #284，单套共享技能树，未改其余 64 个 skill）。
- **上游 PR**：https://github.com/ericlitman/open-pstack/pull/325
- **关联 Issue**：https://github.com/ericlitman/open-pstack/issues/316 （已发关联说明：https://github.com/ericlitman/open-pstack/issues/316#issuecomment-7746042252 ）
- **Fork 与分支**：`StrivingLee/open-pstack` 分支 `feat/agy-parent-harness`（head `8884cef`，基于上游 v1.22.0 `30383d5` 共 12 个本地 commit；本地工作区 `/Users/lee/orca/workspaces/open-pstack/agy-parent-harness`）。
- **验证状态**：
  - Fork 真实 GitHub Actions 双绿：[CI / verify (`ubuntu-latest`)](https://github.com/StrivingLee/open-pstack/actions/runs/49617355787)、[Windows hooks (`windows-latest`)](https://github.com/StrivingLee/open-pstack/actions/runs/49617355792)。
  - 本机真实三端 Live 测试全绿：`agy:dispatch`（4 lane）、`agy:setup`（5 阶段）、`claude` 回归（`hook:startup` / `agent-preload:poteto-agent` / `catalog`）、`codex` 回归（隔离安装 + `hook:startup`）。
  - 主机安全核验：`~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`、`~/.gemini/config/GEMINI.md` 软链未动，`~/agent-guidance/global.md` SHA-256 保持 `46ed652570d89713abd39f48041143e69d5f8265489c61be468e5f0af8c17309`。

---

## 2. 范围决策：为什么只做 Standalone `agy`，与 `#316` 拆分

上游 `#316` 原本要解决的是 **T3 Code 内部以 Antigravity / Grok 作为父运行时**。拆分原因：
1. **T3 Antigravity runtime 有上游硬阻塞**：T3 将每个 Antigravity provider 实例隔离在 `~/.t3/userdata/providers/antigravity/<hash>/`，没有暴露 `<hash>` 给会话，也无法在不复制 OAuth 凭证（`AGENTS.md` 明确禁止）的前提下跑通 `t3 serve --base-dir` 验证。
2. **Standalone `agy` CLI（`#316` 中 `joethong` 的诉求）完全可闭环**：
   - 有统一配置根目录（`~/.gemini/config`）和无凭证复制的隔离 ACP 启动参数（`agy acp --gemini-dir <run-owned> --app-data-dir antigravity-cli --stdio` + 真实 `HOME` 读 macOS Keychain）；
   - 本 PR 提供的 `--parent agy` 直接交付了 `#316` 的 Acceptance Criterion 2，为后续 T3 支持打好基础而不混入未解决的 T3 阻塞项。

---

## 3. 核心架构与 6 个实测踩坑（复盘重点）

所有设计均基于 `agy` 1.5.30 在 macOS 上的实测结果：

1. **为什么把 25 个 Claude lane agent 迁到 `plugins/pstack/claude-agents/`**
   - `agy` 忽略 `.antigravity-plugin/plugin.json` 中的 `"agents"` 字段，无条件扫描 `plugins/pstack/agents/*.md`，且只接受 `inherit | flash_lite | flash | pro` 四档 tier，见到 Claude 模型名直接报错跳过。
   - 解法：`agents/` 只留 2 个模型无关 agent（`poteto-agent.md`、`comment-sicko.md`）；25 个生成的 `pstack-*.md` 迁至 `claude-agents/`；`runner/registry/render.ts` 自动把全部 27 个显式路径写入 `.claude-plugin/plugin.json` 的 `"agents"`（因为 Claude manifest 一旦声明 `"agents"` 就会覆盖自动扫描，所以必须写全 27 个）。
2. **为什么把 `hooks/hooks.json` 改名为 `hooks/claude-hooks.json`**
   - `agy` 不允许像 Claude 那样在外部 runner 子进程里关闭用户插件 hooks，因此不能给 `agy` 启 `SessionStart` hook（与 Grok 一致，避免每个外部 `agy` lane 子进程都被注入 orchestrator mandate）。
   - 但只要 `plugins/pstack/hooks/hooks.json` 存在，`agy plugin validate --strict` 就会报 warning（退出码 1）。改名为 `claude-hooks.json` 并在 `.claude-plugin/plugin.json`、`.codex-plugin/plugin.json` 及 `.github/workflows/windows-hooks.yml` 显式声明后：`agy plugin validate --strict` 退出码 0（66 skills / 2 agents / 0 hooks / 0 errors / 0 warnings），且 Claude、Codex（含 Windows CI）启动 hook 全部正常触发。
   - *若维护者不希望动 `.github/workflows/windows-hooks.yml`*：备选方案（Option 3B）是保留 `hooks/hooks.json`，仅在静态测试中允许这一条已知 warning。
3. **为什么裁剪 `setup-pstack/SKILL.md` 到 21.3 KB**
   - `agy` 会在 24,000 bytes 处截断 `SKILL.md` 正文（原正文 25,323 bytes，会导致 Step 10–11 被截掉且 `--strict` 报 warning）。
   - 解法：去重 Step 5 中与 `provider-dispatch.md#host-and-parent-prerequisites` 重复的叙述，保留所有 `#120` 断言原句，正文压到 21,327 bytes，并在 `tests/skill-collision-repro.sh` 加入全量 skill `< 24000` 字节静态检查。
4. **为什么模型表写在 `<config-home>/rules/pstack-models.md` 且必须带 `trigger: always_on`**
   - 实测发现：全局 `GEMINI.md` 里的 `@./pstack-models.md` 不会展开；无 frontmatter 的 `rules/*.md` 会被 `agy` 静默忽略；**带 `---\ntrigger: always_on\n---` 的 `rules/pstack-models.md` 会在每个新会话自动注入 `<user_rules>`**。
   - 好处：完全不用碰 `GEMINI.md` 或 `AGENTS.md`，对本机软链到 `~/agent-guidance/global.md` 的配置 100% 安全。
   - 配置目录约定：`${AGY_CONFIG_DIR:-$HOME/.gemini/config}`（自动化/验证用 `--gemini-dir <dir>` 启动 ACP 时同步导出 `AGY_CONFIG_DIR=<dir>/config`）。
5. **为什么按前缀清洗 `ANTIGRAVITY_*` 环境变量**
   - 真实 `agy` 会话会注入 11 个 `ANTIGRAVITY_*` 变量，包含父语言服务器的 `ANTIGRAVITY_CSRF_TOKEN` 和 `ANTIGRAVITY_LS_ADDRESS`。
   - `PARENTS.agy` 使用 `identityPrefixes: ["ANTIGRAVITY_"]`，在 `childEnvironment()` 中对所有子进程（包括 `inherit` 策略的 Claude/Codex）统一剥离，防止凭证泄漏与子 `agy` 误连父会话。
6. **Live 实测抓出的 4 个 `agy` 1.5.30 协议细节（已全部沉淀进 `verify-open-pstack`）**
   - `agy acp --help` / `agy plugin --help` 写到 **stderr**（`agy plugin validate --help` 输出为空）；
   - 后台 `run_command`（`WaitMsBeforeAsync: 500`）在 `transcript_full.jsonl` 里永久保持 `status: "RUNNING"`，完成靠后续 `SYSTEM_MESSAGE`（`sender=<main>/task-<N>`）与 ACP `tool_call_update`；
   - `.system_generated/messages/` 包含 `read.json` 索引与 `<main>/task-*` 通知；
   - 子 agent 的 `transcript_full.jsonl` step 0 是 `type: "SYSTEM_MESSAGE"`（非 `USER_INPUT`），且 `transcript.jsonl` 会截断 `SYSTEM_MESSAGE` 至 120 字符，因此验证器必须优先读 `transcript_full.jsonl`；
   - `agy` 的 `read_file` 硬编码拦截解析到 `$HOME/.agents/` 的路径，因此 Reflect 在 `agy` 上仅支持项目级 `.agents/skills/<skill>/`，用户级目录改为手工操作。

---

## 4. 关键文件改动地图

| 领域 | 核心文件 |
|---|---|
| Runner & 注册表 | `plugins/pstack/skills/poteto-mode/scripts/runner/{types.ts,run.ts,cli.ts,registry/render.ts}` + `model-catalog.md` + `*.test.ts` |
| 插件清单与布局 | `plugins/pstack/.antigravity-plugin/plugin.json`、`plugins/pstack/.claude-plugin/plugin.json`、`plugins/pstack/.codex-plugin/plugin.json`、`plugins/pstack/claude-agents/pstack-*.md`、`plugins/pstack/hooks/claude-hooks.json`、`.github/workflows/windows-hooks.yml` |
| 共享映射边界 | `plugins/pstack/skills/poteto-mode/{SKILL.md,references/codex-tools.md,references/provider-dispatch.md}`、`plugins/pstack/skills/setup-pstack/SKILL.md` |
| 静态校验与文档 | `package.json`、`tests/skill-collision-repro.sh`、`AGENTS.md`、`README.md`、`docs/reference.md`、`UPSTREAM.md`、`CHANGES.md`、`NOTICE.md` |
| Live Verifier | `.claude/skills/verify-open-pstack/scripts/{agy.ts,agy.test.ts,doctor.ts,harness.ts,io.ts,isolation.ts,core.ts}`、`features/{recipes.ts,registry.json,agy.md}` |

---

## 5. 后续如何跟进 PR `#325`

### 当前状态（提交后快照）
- PR `#325` 处于 `OPEN` / `BLOCKED`，等待上游维护者：
  1. 批准首次外部 fork PR 的 GitHub Actions `CI / verify` 运行；
  2. 因改动 `.github/workflows/windows-hooks.yml`，等待 `@unfret-eal/Unfret` 检查 + 维护者手动入 Mergify 队列；
  3. 维护者在同仓分支跑 `verify.sh run` 发布 `live-gate`（`verify.ts` 拒绝直接对 fork PR 发布状态）。

### 常用检查命令
```bash
# 1. 看 PR 整体状态、维护者评论与评审
gh pr view 325 --repo ericlitman/open-pstack --comments

# 2. 看 CI / Unfret / live-gate / Mergify 状态
gh pr checks 325 --repo ericlitman/open-pstack

# 3. 看 #316 上有没有新回复
gh issue view 316 --repo ericlitman/open-pstack --comments

# 4. 浏览器直达
gh pr view 325 --repo ericlitman/open-pstack --web
```

### 如果维护者有反馈，常见分支预案
- **反馈要求不要碰 `.github/workflows/windows-hooks.yml`**：回退 `hooks/claude-hooks.json` -> `hooks/hooks.json`，切到 Option 3B（`agy plugin validate --json` 校验 0 error 且仅允许那 1 条已知 hook warning）。
- **反馈要求先开独立 issue 再关联 `Closes #<n>`**：补开 issue 并把 PR `#325` body 首行改为 `Closes #<n>\nRefs #316`。
- **Unfret 或维护者提出代码/单测修改意见**：在本地 `/Users/lee/orca/workspaces/open-pstack/agy-parent-harness` 的 `feat/agy-parent-harness` 分支修复 -> 跑静态/单测/本地 live -> 推回 `origin feat/agy-parent-harness` 即可自动更新 PR `#325`。
