# Open Pstack × Antigravity CLI (`agy`) Parent Harness — Catch-Up 复盘文档

> 写作日期：2026-12-15（终版更新：2026-12-17）
> 关联前序审计：`pstack-r1-*`、`pstack-in-orca-*`（同目录）
> 目的：隔一段时间回来复习或跟进上游 PR `#325` 时，3 分钟接上完整脉络、设计取舍、瘦身与 bot 门禁修复记录以及后续操作。

---

## 1. 一页速览（TL;DR）

- **做了什么**：为 `ericlitman/open-pstack` 实现并实测验证了**独立 Antigravity CLI（`agy`）父级 Harness 支持**（对齐 Grok PR #284，单套共享技能树，未改其余 64 个 skill）。
- **上游 PR**：https://github.com/ericlitman/open-pstack/pull/325 （正文已同步到终版）
- **关联 Issue**：https://github.com/ericlitman/open-pstack/issues/316 （已发关联说明：https://github.com/ericlitman/open-pstack/issues/316#issuecomment-7746042252 ）
- **Fork 与分支**：`StrivingLee/open-pstack` 分支 `feat/agy-parent-harness`，基于上游 v1.22.0 (`30383d5`) 整理为 **3 个语义 commit**（最终 head `cd0e71e`，tree `a4bae2d4f949`；本地工作区 `/Users/lee/orca/workspaces/open-pstack/agy-parent-harness`）：
  1. `da83ecd` · `feat(agy): add Antigravity CLI parent runner and plugin packaging`
  2. `a0533b2` · `docs(agy): add Antigravity CLI mapping, setup-pstack trim, and static invariants`
  3. `cd0e71e` · `feat(verify): add isolated agy ACP transport and dispatch/setup recipes`
- **Mergify 实时状态**：**`🟠 1 of 2 protections blocking · waiting on 🤖 CI`**
  - **`🟢 Auto-queue` 已满足**（`-files~=^\.github/` ✅、`base = main` ✅），无 `Unfret on risky paths`，无 `waiting on you`；
  - 仅剩外部 fork PR 固有的维护者侧检查（`verify` 等维护者批准跑 CI，`live-gate` 等维护者搬到同仓分支跑 10 个 session）。
- **验证状态（精确对齐 tree `a4bae2d4f949` / `cd0e71e`）**：
  - 本地静态与插件校验全绿：`bun run typecheck`、`bun run static`（277/277 verifier 单测 + strict tsc + 16 项静态不变量）、`render.ts --check`、`claude plugin validate`（plugin + marketplace）、`agy plugin validate plugins/pstack --json`（0 error，仅 1 条预期的 `hooks/hooks.json` warning，66 skills / 2 agents / 0 hooks）；`.github/`、`hooks/`、`.codex-plugin/` 相对 `upstream/main` 均为零 diff。
  - 本地 `bun run test`：501/504 通过，3 个失败均为 `runner/run.test.ts` 的 `runLane` deadline/signal 基线问题（在旧基线复现相同失败，与本次改动无关）；历史 fork GitHub Actions 双绿记录在旧 SHA `8884cef`（[CI / verify](https://github.com/StrivingLee/open-pstack/actions/runs/49617355787)、[Windows hooks](https://github.com/StrivingLee/open-pstack/actions/runs/49617355792)）。
  - 本机干净克隆隔离 Mac Live 实测全绿（`MacDriver` 跑真实 `agy 1.5.30`）：`agy:dispatch`（4 lane，8 assertions）、`agy:setup`（`configure` + `always-on`，13 assertions），最终隔离 `rules/pstack-models.md` 与保留副本逐字节一致。
  - 主机安全核验：`~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md`、`~/.gemini/config/GEMINI.md` 软链未动，`~/agent-guidance/global.md` SHA-256 保持 `46ed652570d89713abd39f48041143e69d5f8265489c61be468e5f0af8c17309`。

---

## 2. 范围决策：为什么只做 Standalone `agy`，与 `#316` 拆分

上游 `#316` 原本要解决的是 **T3 Code 内部以 Antigravity / Grok 作为父运行时**。拆分原因：
1. **T3 Antigravity runtime 有上游硬阻塞**：T3 将每个 Antigravity provider 实例隔离在 `~/.t3/userdata/providers/antigravity/<hash>/`，没有暴露 `<hash>` 给会话，也无法在不复制 OAuth 凭证（`AGENTS.md` 明确禁止）的前提下跑通 `t3 serve --base-dir` 验证。
2. **Standalone `agy` CLI（`#316` 中 `joethong` 的诉求）完全可闭环**：
   - 有统一配置根目录（`~/.gemini/config`）和无凭证复制的隔离 ACP 启动参数（`agy acp --gemini-dir <run-owned> --app-data-dir antigravity-cli --stdio` + 安装用隔离 `HOME`、运行时用真实 `HOME` 读 macOS Keychain）；
   - 本 PR 提供的 `--parent agy` 直接交付了 `#316` 的 Acceptance Criterion 2，为后续 T3 支持打好基础而不混入未解决的 T3 阻塞项。

---

## 3. 核心架构与 6 个实测踩坑（复盘重点）

所有设计均基于 `agy` 1.5.30 在 macOS 上的实测结果：

1. **为什么把 25 个 Claude lane agent 迁到 `plugins/pstack/claude-agents/`**
   - `agy` 忽略 `.antigravity-plugin/plugin.json` 中的 `"agents"` 字段，无条件扫描 `plugins/pstack/agents/*.md`，且只接受 `inherit | flash_lite | flash | pro` 四档 tier，见到 Claude 模型名直接报错跳过。
   - 解法：`agents/` 只留 2 个模型无关 agent（`poteto-agent.md`、`comment-sicko.md`）；25 个生成的 `pstack-*.md` 迁至 `claude-agents/`；`runner/registry/render.ts` 自动把全部 27 个显式路径写入 `.claude-plugin/plugin.json` 的 `"agents"`（因为 Claude manifest 一旦声明 `"agents"` 就会覆盖自动扫描，所以必须写全 27 个）。
2. **为什么最终保留 `plugins/pstack/hooks/hooks.json` 原路径（撤回 `claude-hooks.json` 重命名）**
   - 早期为了追求 `agy plugin validate --strict` 零警告，曾将 `hooks/hooks.json` 改名为 `hooks/claude-hooks.json` 并修改 `.github/workflows/windows-hooks.yml` 1 行；但这直接踩中 `.mergify.yml` 的 `-files~=^\.github/`，导致 Mergify `Auto-queue` 报红并额外触发 `Unfret on risky paths` 阻塞。
   - 核实 `agy 1.5.30` 二进制与官方文档确认：**只要存在 `.antigravity-plugin/plugin.json`，原生 `agy` 只读插件根目录的 `hooks.json`，运行时本就忽略嵌套的 `hooks/hooks.json`**（0 hooks）。
   - 终版解法：保持 `hooks/hooks.json`、`.codex-plugin/plugin.json` 和 `.github/workflows/windows-hooks.yml` 与 `upstream/main` 逐字节一致；`tests/skill-collision-repro.sh` 禁止根 `hooks.json` 并要求两份 manifest 不写 `hooks` 覆盖；文档说明 `agy plugin validate plugins/pstack` 以 0 error + 1 条预期 warning（`hooks/hooks.json: never loaded`）通过。这样 `.github/**` 改动彻底归零，Mergify `Auto-queue` 立刻变绿。
3. **为什么裁剪 `setup-pstack/SKILL.md` 到 21.2 KB 并移除软链/多硬链拒绝条款**
   - `agy` 会在 24,000 bytes 处截断 `SKILL.md` 正文（原正文 25,323 bytes，会导致 Step 10–11 被截掉）。
   - 解法：去重 Step 5 中与 `provider-dispatch.md#host-and-parent-prerequisites` 重复的叙述，保留所有 `#120` 断言原句，并在 `tests/skill-collision-repro.sh` 加入全量 skill `< 24000` 字节静态检查。
   - 同时移除早期加进 `codex-tools.md:31` 和 `setup-pstack/SKILL.md:112` 的“拒绝路径软链/多硬链”条款，避免误伤用 dotfiles 软链管理 `~/.gemini/config` 的用户（仍保留 metadata 头回读校验）。
4. **为什么模型表写在 `<config-home>/rules/pstack-models.md` 且必须带 `trigger: always_on`**
   - 实测发现：全局 `GEMINI.md` 里的 `@./pstack-models.md` 不会展开；无 frontmatter 的 `rules/*.md` 会被 `agy` 静默忽略；**带 `---\ntrigger: always_on\n---` 的 `rules/pstack-models.md` 会在每个新会话自动注入 `<user_rules>`**。
   - 好处：完全不用碰 `GEMINI.md` 或 `AGENTS.md`，对本机软链到 `~/agent-guidance/global.md` 的配置 100% 安全。
   - 配置目录约定：`${AGY_CONFIG_DIR:-$HOME/.gemini/config}`（`AGY_CONFIG_DIR` 只是 pstack 约定，本身不重定位 `agy`，自动化/验证须与 `--gemini-dir <root>` 配套导出）。
5. **为什么按前缀清洗 `ANTIGRAVITY_*` 环境变量**
   - 真实 `agy` 会话会注入 11 个 `ANTIGRAVITY_*` 变量，包含父语言服务器的 `ANTIGRAVITY_CSRF_TOKEN` 和 `ANTIGRAVITY_LS_ADDRESS`。
   - `PARENTS.agy` 使用 `identityPrefixes: ["ANTIGRAVITY_"]`，在 `childEnvironment()` 中对所有子进程（包括 `inherit` 策略的 Claude/Codex）统一剥离，防止凭证泄漏与子 `agy` 误连父会话。
6. **Live 实测抓出的 `agy` 1.5.30 协议细节（已全部沉淀进 `verify-open-pstack`）**
   - `agy acp --help` / `agy plugin --help` 写到 **stderr**；
   - 后台 `run_command`（`WaitMsBeforeAsync: 500`）在 `transcript_full.jsonl` 里永久保持 `status: "RUNNING"`，完成靠后续 `SYSTEM_MESSAGE`（`sender=<main>/task-<N>`）与 ACP `tool_call_update`；
   - `.system_generated/messages/` 包含 `read.json` 索引与 `<main>/task-*` 通知；
   - 子 agent 的 `transcript_full.jsonl` step 0 是 `type: "SYSTEM_MESSAGE"`（非 `USER_INPUT`），且 `transcript.jsonl` 会截断 `SYSTEM_MESSAGE` 至 120 字符，因此验证器必须优先读 `transcript_full.jsonl`；
   - `agy` 的 `read_file` 硬编码拦截解析到 `$HOME/.agents/` 的路径，因此 Reflect 在 `agy` 上仅支持项目级 `.agents/skills/<skill>/`，用户级目录改为手工操作。

---

## 4. 工程复盘：Over-Design 瘦身与 Bot 门禁二次审计

初版 PR 提交后（`8884cef`，`+6,820 / -288`），我们做了两轮关键收敛，最终把 PR 压到 **`+3,008 / -284`（3 个干净 commit）**：

1. **Verifier 瘦身（净删 ~3,960 行）**：
   - 初版因在首次 live 实测前先打了 5 轮纯合成静态对抗审稿，导致 `.claude/skills/verify-open-pstack/` 膨胀至 `+6,189` 行（是 Grok 同构 verifier 的 12.2 倍）。
   - 精简措施：`agy:setup` 从 5 阶段状态机压成 `configure` + `always-on` 2 阶段；去掉手搓全量 shell tokenizer、自家 `receipt.argv` 连写短参解析、合成冲突 ID 防御和私有 `/tmp` 冗余 sheet 备份；改用原生 `transcript.jsonl` `step_index` 校验落定顺序；保留真实宿主指令文件的 `exists + symlinkTarget + sha256 + mode` 指纹保护。
   - **后续同类 PR 护栏**：Real-Trace First（先录真实样本、尽早跑首次 live 再静态审稿）、Peer Complexity Budget（对照同构模块设 2x–3x 预算）、Threat-Model Triage（对脱离威胁模型的审稿意见敢于 waive）、触碰 `.github/**` 前先评估 Mergify 成本。
2. **Bot 门禁审计与收尾修复（Astra 审计 → Carbon/Opus/Astra 锁方案 → Opus 实现 → Astra `APPROVED`）**：
   - 撤回 `hooks/claude-hooks.json` 与 `.github/workflows/windows-hooks.yml` 改动，彻底恢复 Mergify `Auto-queue` 绿灯；
   - 对齐 `setup-pstack/SKILL.md:112` 与 `codex-tools.md:31` 的软链策略；
   - 在 `recipes.ts` 用共享的受限词法扫描器 `shellSegments` + 单遍 `runnerCommand` + `setupInspection` 替换原始 regex，同时修掉含 `&`/`'`/`#` 的合法继承 `TMPDIR` 误拒和 `env` 过宽放行；
   - 补齐 `README.md`、`docs/reference.md`、`UPSTREAM.md`、`CHANGES.md`、`V/SKILL.md`、`V/features/{README,isolation}.md` 准确性并压缩历史为 3 个清晰 commit。

---

## 5. 关键文件改动地图（终版 `cd0e71e`）

| 领域 | 核心文件 |
|---|---|
| Runner & 注册表 | `plugins/pstack/skills/poteto-mode/scripts/runner/{types.ts,run.ts,cli.ts,providers/agy.ts,registry/render.ts}` + `model-catalog.md` + `*.test.ts` |
| 插件清单与布局 | `plugins/pstack/.antigravity-plugin/plugin.json`、`plugins/pstack/.claude-plugin/plugin.json`、`plugins/pstack/claude-agents/pstack-*.md`（`hooks/hooks.json`、`.codex-plugin/plugin.json`、`.github/` 均零改动） |
| 共享映射边界 | `plugins/pstack/skills/poteto-mode/{SKILL.md,references/codex-tools.md,references/provider-dispatch.md}`、`plugins/pstack/skills/setup-pstack/SKILL.md` |
| 静态校验与文档 | `package.json`、`tests/skill-collision-repro.sh`、`AGENTS.md`、`README.md`、`docs/reference.md`、`UPSTREAM.md`、`CHANGES.md`、`NOTICE.md` |
| Live Verifier | `.claude/skills/verify-open-pstack/scripts/{agy.ts,agy.test.ts,doctor.ts,harness.ts,io.ts,isolation.ts,core.ts,cli.ts,types.ts}`、`features/{recipes.ts,registry.json,agy.md,README.md,isolation.md,setup.md}` |

---

## 6. 后续如何跟进 PR `#325`

### 当前状态（2026-12-17 快照）
- PR `#325` 处于 `OPEN` / `BLOCKED`，**你这边所有可操作项已 100% 就绪**：
  - `🟢 Auto-queue` 已通过，无风险路径阻塞，无需手动勾选队列；
  - 仅待上游维护者：（1）批准外部 fork PR 的 GitHub Actions `verify` 运行；（2）按仓库惯例保署名搬到同仓分支跑 10-session `live-gate` 并合并（合并后 `#325` 可能会被关闭并留言 `Landed in #XXX`）。

### 常用检查命令
```bash
# 1. 看 PR 整体状态、维护者评论与评审
gh pr view 325 --repo ericlitman/open-pstack --comments

# 2. 看 CI / live-gate / Mergify 状态
gh pr checks 325 --repo ericlitman/open-pstack

# 3. 看 #316 上有没有新回复
gh issue view 316 --repo ericlitman/open-pstack --comments

# 4. 浏览器直达
gh pr view 325 --repo ericlitman/open-pstack --web
```

### 如果维护者有反馈，常见分支预案
- **反馈要求先开独立 issue 再关联 `Closes #<n>`**：补开 issue 并把 PR `#325` body 首行改为 `Closes #<n>\nRefs #316`。
- **Unfret 或维护者提出代码/单测修改意见**：在本地 `/Users/lee/orca/workspaces/open-pstack/agy-parent-harness` 的 `feat/agy-parent-harness` 分支修复 -> 跑静态/单测/本地 live -> 推回 `origin feat/agy-parent-harness` 即可自动更新 PR `#325`。
