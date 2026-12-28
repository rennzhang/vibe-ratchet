# Vibe Ratchet

[English](README.md) · 简体中文

**Vibe Ratchet 帮助 AI 在日常开发中逐步改善代码质量。每次加功能、修 Bug，AI 都有机会顺手消除重复，让相关代码更容易维护。**

比如，你让 AI 给订单页加一个「支付状态」筛选项。它在查询列表和导出订单时各写了一遍相同的筛选逻辑，把原本 950 行的文件写到了 980 行。

启用 Agent Hook 后，Vibe Ratchet 会在任务结束前检查本轮改动。如果能确认文件超限是这轮编辑造成的，它就会要求同一个 AI **返工一次**。在这个例子里，AI 可以把两处重复的逻辑合并成一个共用函数。下次调整筛选规则时，**只改一处，列表和导出就能保持一致**。

## 如何让改进积累下来？

默认的积极模式 `refactor` 将单文件上限设为 **800 行**，允许已经超限的老文件逐步缩小。上面的订单页这次只需回到 950 行以内。如果 AI 复用已有代码后把文件精简到了 920 行，等这次提交成为下次检查的基准，上限就跟着降到 920 行。文件缩到 800 行以内后，统一按 800 行检查。

| 文件变化 | 积极模式 `refactor`（默认） | 稳健模式 `safe` |
| --- | --- | --- |
| 新文件超过 800 行，包括从大文件拆出的新文件 | 拦截 | 拦截 |
| 原有文件从 800 行增长到 801 行 | 拦截 | 拦截 |
| 原有文件从 950 行增长到 951 行 | 拦截 | 提醒 |
| 原有文件保持 950 行或缩短 | 通过 | 通过 |
| 已识别的生成物超限或继续增长 | 提醒 | 提醒 |

两种模式的区别在于如何处理**原本就超限的文件继续增长**。从 0.1.0 升级时，默认沿用原有的拦截规则。显式配置的模式优先。

你也可以手动运行检查，或在 Git 提交前和 CI 中拦截超限改动。这些检查只报告结果，代码由你或 AI 修改。

## 快速开始

Vibe Ratchet 直接读取 Git 历史，无需维护基准文件，也无需账号、模型或运行时 npm 依赖。命令行需要 Git 和 Node.js 22.20 及以上版本，也支持提供 `path.matchesGlob` 的新版 Bun。安装 Hook 需要 Node.js 22.20 及以上版本和 POSIX Shell。

在 Git 仓库中试用 npm 上的稳定版：

```sh
npx vibe-ratchet
```

使用 Bun 时可以运行 `bunx --bun vibe-ratchet`。

**本文对应源码中的开发版。** 要在发布前试用本文的 Agent Hook、模式切换和统计功能，先在 Vibe Ratchet 源码目录中打包：

```sh
npm ci
npm pack
```

记下生成的 `.tgz` 文件路径。在目标 Git 仓库根目录中安装这个包，以下命令中的路径请替换为实际路径：

```sh
npm install -D /path/to/vibe-ratchet-0.3.0-dev.11.tgz
npx --no-install vibe-ratchet
```

下文统一用 `vibe-ratchet` 表示已安装的命令。仅在项目内安装时，可以在命令前加 `npx --no-install`。直接运行检查会包含工作区里已有的改动，安装 Hook 则需要另行执行 `init`。

## 每种检查会看哪些文件？

| 命令 | 比较范围 | 项目规则来源 |
| --- | --- | --- |
| `vibe-ratchet` | 当前工作区与 HEAD，含未被忽略的未跟踪文件 | 工作区 |
| `vibe-ratchet --files src/a.ts src/b.ts` | 只比较指定工作区文件与 HEAD | 工作区 |
| `vibe-ratchet --staged` | Git 暂存区与 HEAD，适合提交前检查 | HEAD |
| `vibe-ratchet --base origin/main` | 已提交的 HEAD 与它和 `origin/main` 的共同祖先 | 共同祖先 |

首次提交前，本地检查以空目录树为基准。部分暂存时，`--staged` 只看即将提交的内容。分支检查关注从共同祖先到 HEAD 的净变化。修改团队规则时，请先把规则单独提交到基准分支。

- 用 `--cwd <目录>` 检查其他仓库。文件路径相对于指定目录或当前目录，按字面匹配。文件名以短横线开头时写作 `--files -- -name.ts`。
- 在工作区检查中用 `--limit 600` 临时覆盖所有文件的上限。暂存区和分支检查使用已提交的规则。
- 用 `--json` 或 `--format json` 查看基准提交、各文件允许的行数等结构化结果。

例如，原有 950 行的文件在暂存区增长到了 980 行，检查会显示需要至少减少 30 行：

```text
vibe-ratchet FAIL (index, refactor, 1 changed paths, default limit 800)
  "src/orders.ts": 950 → 980 lines, allowed 950. Reduce by at least 30.
```

退出码 `0` 表示通过或只有提醒，`1` 表示存在阻断项，`2` 表示检查无法执行。

## 配置模式和文件范围

### 大多数项目用同一种模式，个别项目例外

默认已经是 `refactor`。只想让当前仓库在本机使用稳健模式，运行：

```sh
vibe-ratchet config mode safe
```

如果大多数项目都需要稳健模式，可以把个人全局默认值设为 `safe`，再在适合积极重构的仓库里单独设置 `refactor`：

```sh
vibe-ratchet config --global mode safe
vibe-ratchet config mode refactor
```

| 命令 | 用途 |
| --- | --- |
| `vibe-ratchet config` | 查看生效的配置及模式来源 |
| `vibe-ratchet config mode` | 查看当前模式及来源 |
| `vibe-ratchet config --unset mode` | 取消当前仓库的个人设置，恢复继承 |
| `vibe-ratchet config --global --unset mode` | 取消个人全局模式 |

本地检查按以下顺序选择模式，越靠前优先级越高：

1. 当前仓库的个人设置，保存在 Git 本地配置 `vibe-ratchet.mode` 中，同一仓库的关联工作树共享。
2. 团队项目配置，先看根目录的 `.ratchet.json`，再看 `package.json` 的 `ratchet` 字段。
3. 个人全局配置 `~/.config/vibe-ratchet/config.json`，支持 `XDG_CONFIG_HOME`。
4. 内置默认值 `refactor`。

工作区检查和 Agent Stop 读取工作区里的项目规则。提交前检查和 `--staged` 读取 HEAD 中的项目规则。两者都按上面的顺序应用个人设置。**CI 的 `--base` 只使用共同祖先中的项目规则和内置默认值。** 如果团队希望在 CI 中也使用稳健模式，请把 `"mode": "safe"` 写入项目配置并先合入基准分支。

### 团队共用的文件规则

以下配置可放在仓库根目录的 `.ratchet.json` 中，也可作为 `package.json` 里的 `ratchet` 对象。两个位置都配置时，同名字段以 `.ratchet.json` 为准，数组整体替换。

```json
{
  "limit": 800,
  "overrides": [
    { "files": ["**/*.test.ts", "**/*.spec.ts"], "limit": 1200 },
    { "files": ["**/*.css"], "limit": 1000 }
  ],
  "exclude": ["**/generated/**", "**/vendor/**"]
}
```

只设行数上限时，模式继续继承。只改模式时，原有上限和文件规则继续生效。项目定义了文件规则后，采用项目的文件筛选条件，避免个人排除项漏掉团队要求检查的文件。

- 通配符匹配使用正斜线分隔的仓库相对路径。多条 `overrides` 同时命中时，以最后一条为准。
- `extensions` 替换默认扩展名列表。`excludeDirs` 追加排除的目录名。`excludePaths` 追加精确路径或以斜线结尾的目录前缀。详见[默认扩展名和排除规则](src/config.ts)。
- 空行和注释都计入行数，文件末尾的换行符不会额外算一行。只检查普通文件。
- Git 识别出一对一重命名时，原有大文件可以沿用此前的行数额度。工作区检查会借助临时索引识别移动到未跟踪路径的文件，保留真实暂存区。大幅改写后的移动可能被 Git 识别为新文件。复制件和拆分出来的新文件各自计算上限。

## 全局安装 Hook

希望本机多个仓库都生效时，把 CLI 安装在稳定的位置。全局 Hook 会保存运行时和包的绝对路径。需要迁移它们时，先运行 `vibe-ratchet uninstall --global` 移除全局接入。

```sh
npm install -g /path/to/vibe-ratchet-0.3.0-dev.11.tgz
vibe-ratchet init --global
vibe-ratchet doctor --global
```

全局安装默认只从 `PATH` 检测并安装可用的 Agent。需要同时注册全局 Git 具名 pre-commit Hook 时，请显式加 `--git` 或 `--all`。也可以用 `--agents`、`--agent claude,agy` 或 `--git` 只选择需要的部分。CI 仅支持项目内配置。

| Agent | 用户主目录下的全局配置 |
| --- | --- |
| Codex | `.codex/hooks.json` |
| Claude Code | `.claude/settings.json` |
| Antigravity（`agy`） | `.gemini/config/hooks.json` |
| OMP | `.omp/agent/extensions/vibe-ratchet-global.ts` |

同一入口同时安装了全局和项目级 Hook 时，全局 Hook 会让已接入的项目优先处理。请保留项目本地安装包，并在 Agent 中确认 Hook 信任。全局 Agent Hook 在 Git 工作树之外会跳过检查。

**全局 Git Hook 需要 Git 2.54 及以上版本。** 它使用 `hook.vibe-ratchet.event` 和 `hook.vibe-ratchet.command`，可以和已有 Hook 共存。使用旧版 Git 时可在项目内运行 `vibe-ratchet init --git`。显式指定全局 `--git` 或 `--all` 而在旧版 Git 上运行时会在安装前报错。Agent Hook 可独立安装。

具名 Hook 先于传统 Hook 文件执行。如果后续 Hook 会改写暂存区，建议使用项目级接入，让检查覆盖最终提交的内容。

由于顶层全局 Git Hook 会作用于本机所有仓库（包括测试临时仓），建议用 Git 原生 `includeIf`（如 `[includeIf "gitdir:~/projects/"]`）把 Hook 限定在常用工作目录下；单仓关闭可执行 `git config hook.vibe-ratchet.enabled false`，自动化测试夹具建议设置 `GIT_CONFIG_GLOBAL=/dev/null` 和 `GIT_CONFIG_NOSYSTEM=1`。`doctor --global` 会识别有效的 `includeIf` 目标文件（并在命令路径过期或与顶层重复定义时标记为 `drift`）；`init --global --git` 与 `uninstall --global` 不会覆盖或删改用户手写的 `includeIf` 配置。

## 项目级安装 Hook 和 CI

在目标仓库根目录安装本地包后，运行 `npx --no-install vibe-ratchet init` 交互选择，或直接指定阶段。对应版本在 npm 发布后，也可用 `npm install --save-dev --save-exact vibe-ratchet` 安装。

| 命令 | 作用 |
| --- | --- |
| `vibe-ratchet init --all` | 检测可执行的 Agent、接入 Git，并根据 origin 或已有配置检测 CI |
| `vibe-ratchet init --agent codex,claude,antigravity,omp` | 接入列出的 Agent，可任选其中几个 |
| `vibe-ratchet init --agent agy --git --ci gitlab` | 同时接入 Antigravity、提交前检查和 GitLab CI |
| `vibe-ratchet init --ci github` | 生成 GitHub Actions 工作流 |
| `vibe-ratchet doctor` | 检查接入配置、本地运行版本和最近触发记录 |
| `vibe-ratchet uninstall --git` | 移除受管理的提交前检查 |
| `vibe-ratchet uninstall` | 移除所有受管理的项目接入，保留安装包和项目规则 |

`doctor` 也支持指定阶段，例如 `doctor --agent codex --git`。旧版项目 Git Hook 可用 `init --git` 升级以记录触发来源。重新执行 CI 安装可更新完整模板中的版本号。安装器会保留其他 Hook，统一 JSON 格式，遇到用户改过的受管理条目时会停止覆盖。交互安装可提示用 npm 添加匹配版本，非交互安装本地 Hook 前需先装好对应版本。

### Agent 结束本轮任务时

| Agent | 项目级入口 | 如何识别本轮编辑 |
| --- | --- | --- |
| Codex | `.codex/hooks.json` | Stop 事件中按本轮 ID 过滤已完成的文件变更 |
| Claude Code | `.claude/settings.json` | Stop 时读取最近一次用户输入后成功的 Write、Edit 和 MultiEdit 结果 |
| Antigravity（`agy`） | `.agents/hooks.json` | 空闲 Stop 时读取最近一次用户输入后完成的写入、编辑步骤 |
| OMP | `.omp/extensions/vibe-ratchet.ts` | 在 session_stop 时检查本轮直接调用和 eval 嵌套调用的 write、edit 结果 |

安装后检查项目配置，在 Codex 的 `/hooks` 中确认信任，并新开 Agent 会话加载接入。部分宿主使用独立配置目录，需核对实际启动的 CLI 加载了哪份配置。

OMP 通过 `tool_result` 的 `parentToolCallId` 关联嵌套调用和当前会话的 `eval`。写入内容只在本轮内存中保留，结束时与磁盘内容核对。OMP 裁剪编辑快照时，适配器会从 Git 基线按顺序重放带行号的差异，核对旧行、上下文和最终文件。证据不完整或存在无法解释的改动时，跳过自动返工。宿主缺少关联信息、脚本直接操作文件系统等情况由提交前检查和 CI 兜底。

每个文件使用它所属 Git 工作树的 HEAD 和规则。启动目录决定由哪个 Hook 接管，跨仓编辑也会按目标仓库分别检查，再合并为一次返工请求。跨仓文件在提示中使用绝对路径，在目标仓库的日志中使用相对路径。一次返工涉及两种模式时，统一按 `safe` 的较小范围给出建议。

agy 批量编辑会核对替换次数，并从 Git 基线重放。参数被裁剪时，只有同目录的 `transcript_full.jsonl` 能对上步骤、时间、路径、内容前缀和字节数，才会采用完整参数。必要时会用同一文件最近最多 8 次历史编辑还原本轮起点。只有重放结果与磁盘一致，且本轮开始时文件仍在预算内，才要求返工。

Hook 从原生事件或本地会话记录的最后 16 MiB 提取路径，按工作区规则逐个与 HEAD 对比。识别重命名时，Git 可能扩大差异查询范围来查找原路径。

确认本轮引入超限后，Hook 会列出每个文件的上限、当前行数和超出量。新文件和首次超限的文件优先简化新增逻辑、消除重复。历史大文件继续增长时，`refactor` 会建议在改动附近寻找小而安全的改进，`safe` 只在标准错误输出和日志里提醒。

Agent 应先核实疑似生成物的构建来源，把生成的文件交给生成器维护。手写代码优先保留可读性，避免拼行、删注释或机械拆文件。拆分前核对调用方和打包方式，最后一次修改后运行相关测试。若重构风险超过收益，保留易读的实现并说明原因。申请例外或调整项目规则前应先征得用户同意。

如果缺少本轮证据、文件快照不一致或违规早已存在，Hook 会跳过自动返工。仅凭行数变化无法识别所有并发编辑。例如，OMP 的写入结果只提供目标路径和提交的内容，写入未跟踪文件也可能覆盖已有内容。多个 Agent 同时修改同一文件时，建议使用独立的 Git 工作树。通过 Shell 写入、其他 Agent 的改动或不完整的会话记录都可能导致漏检，提交前和 CI 检查可进一步覆盖这些情况。

### Git 提交和 CI

项目级 pre-commit 会在已有 Shell Hook 成功后用 `--staged` 检查最终暂存区。支持仓库内的 Hook 和 Husky 的 `.husky/_` 布局。使用共享 Hook 目录或其他语言编写的 Hook 时，可在现有流程中调用 `npx --no-install vibe-ratchet --staged`。

在合并提交（存在 `MERGE_HEAD`）期间，`--staged` 会跳过从合并父提交原样带入的文件，其余文件按 `max(HEAD, MERGE_HEAD)` 计算额度。若 Git 生成了 `AUTO_MERGE` 树，且暂存文件与 `AUTO_MERGE` 逐字节一致且不含冲突标记，则超限的纯三方自动合并会降级为提醒而不阻断合并提交，方便在后续独立提交中重构；手改膨胀的冲突解决与夹带的新增超限文件仍会阻断。

GitHub Actions 使用 PR 的源提交和目标分支基准 SHA。GitLab 使用 MR 的差异基准和源分支提交，也支持合并结果流水线。两者都需要能读取比较所需的历史，缺少基准时会报错。

生成的 CI 任务在临时目录中运行固定版本的 npm 包。**运行器使用的包仓库必须提供该版本。** 发布前可在检出源分支提交的工作区中，用本地打包的 CLI 执行 `--base <ref>` 验证。

### 只放行这一次提交检查

工作区、Agent Stop、Git 和 CI 都会检查文件内容。文件头明确标注生成器和禁止手改（例如 `// Code generated by catalog. DO NOT EDIT.`），或 JavaScript 同时包含可识别的 esbuild 运行时和模块初始化代码时，超限只提醒。已有文件的基准版本也要有生成证据。日志和 JSON 用 `generated` 标明识别依据（`header` 或 `bundle`）。检查器只读取对应版本的内容，由开发者或 Agent 核实生成过程。

例如，随仓发布的 `scripts/cli.js` 缺少这些标记，仍可能被拦截。Agent 应核对构建来源和暂存差异，说明增长原因，保持暂存并停下来询问。请保留正常的生成格式和 Git Hooks。若同意本次例外，由用户在交互式终端运行以下命令，再正常提交。

```sh
vibe-ratchet allow-once -- scripts/cli.js
```

按仓库根目录列出一个或多个被拦截的精确路径。终端会显示工作树、基准提交、行数和暂存内容 ID。回车默认取消。输入 `y` 会替换该工作树上一次待用的授权。终端确认用于避免误操作，无法验证操作者身份。

- 授权有效期为 10 分钟，由下次执行的 Vibe Ratchet 受管 pre-commit 消耗。即使其他文件导致检查失败，重试也需重新确认。只有工作树、HEAD、路径、暂存内容和允许行数都匹配的文件才能放行。
- 其他文件和 Git Hooks 照常检查。手动 `--staged`、Agent Stop 和 CI `--base` 均独立判断。长期稳定的构建产物可经团队同意后用 `excludePaths` 精确排除。
- 本机状态目录只为待用授权保存摘要及过期时间。启用日志时，`logs` 可查看批准和实际应用的文件，`stats --json` 的 `approvedFiles` 和 `exemptedFiles` 分别统计两者的文件次数。应用例外只说明该次检查已放行指定文件，最终提交仍可能失败。

## 查看运行情况

| 命令 | 查看内容 |
| --- | --- |
| `vibe-ratchet doctor` | 当前工作树各项目级 Hook 的安装状态和最近一次运行结果 |
| `vibe-ratchet doctor --global` | 各全局 Hook 在所有工作树中最近一次运行的结果 |
| `vibe-ratchet stats` | 含今天在内最近 7 个 UTC 日期的统计，可用 `--days 1` 至 `--days 30` 调整 |
| `vibe-ratchet logs` | 按时间从新到旧显示最近 20 条记录，可用 `--limit 1` 至 `--limit 500` 调整 |

`stats` 和 `logs` 都支持 `--cwd .` 限定当前工作树，也支持 `--json` 输出结构化数据。

`doctor` 查看最近 30 个 UTC 日期内的记录。手动运行 `--staged` 会记为 CLI 检查。安装成功却没有触发记录时，可检查最近是否实际使用、是否信任 Hook、宿主是否加载了其他配置目录，以及本地日志是否开启。

一次 Stop 涉及多个工作树时，每个工作树单独记录。`stats --json` 的 `coverage` 统计每次检查去重后的路径数（`paths`）、实际计量文件数（`checked`）、跨仓路径、跳过及归属失败原因，复检单独计数。默认统计与全局 `doctor` 排除系统临时目录下的仓库，指定 `stats --cwd .` 可查看该临时仓库的统计。旧记录缺少目录分类，仍计入总数并单列为 `unclassifiedEvents`，其中可能包含测试。查看确认位于临时目录外的记录数可用 `workspaceEvents`。

`stats` 按事件计数，包括未发现编辑的 Stop、按文件计算的提醒、Git Hook 拦截和错误。耗时中位数和 P95 只覆盖检查器内部执行时间，进程启动和 Agent 返工耗时另计。验收时设置 `VIBE_RATCHET_VERIFICATION=1`，可将验收事件排除在日常统计之外。验收事件和缺少版本及入口信息的旧记录仍可在 `logs` 中查看。

每条 `repair-requested` 计为一次返工请求。复检会根据工作树、全局或项目级入口、Agent、会话哈希和原生轮次证据，匹配当日或前一日的请求，再按请求 ID 核对原文件的行数上限。Codex 同一轮的初检和复检可以由不同入口接管。

| 结果 | 判定依据 |
| --- | --- |
| `fixed` | 所有原违规文件都有匹配的编辑证据，均满足原上限，复检也没有其他阻断项 |
| `unresolved` | 确认仍有文件超限，或原文件通过后发现新的阻断项 |
| `unknown` | 缺少后续复检、轮次不明确、文件覆盖不全、路径移动或证据被截断等 |

`fixed` 只说明行数检查通过。`stats --json` 的 `fixedFiles` 按这些请求中的文件分别计数。同一次返工可以同时包含以下几种结果。

- `formatOnlySuspected` 表示去掉所有空白后内容相同，疑似仅调整排版。
- `contentChanged` 表示非空白内容有变化。是否改善了代码、行为是否一致，还需要结合差异和测试判断。
- `unknown` 表示缺少可比较的指纹或复检证据，例如升级前的记录。

`logs --json` 在单个文件的复检记录中用 `formatOnlySuspected` 表示比较结果。值为 `true` 表示疑似仅调整排版，`false` 表示非空白内容有变化，无法比较时省略该字段。缩进和字符串中的空格可能影响行为，因此这个信号仅供复盘。Agent 最多返工一次，Git 和 CI 继续按原有行数规则检查。

复检记录中的 `addedLongLines` 统计同一文件在返工中新出现的超长行。去掉行尾空白后，超过 120 个 Unicode 码点算一行。按内容逐次抵扣原有长行，移动旧行不计，改写或多复制一行会计入。`fixedFiles.longLines` 汇总可比较文件数（`comparedFiles`）、出现新长行的文件数（`affectedFiles`）和新增长行总数（`added`）。缺少指纹或任一版本超过 256 条长行时跳过该文件的长行比较。这项统计仅供复盘。

### 日志和隐私

默认日志路径为 `~/.local/state/vibe-ratchet/events-YYYY-MM-DD.jsonl`，支持 `XDG_STATE_HOME`，按 UTC 日期轮转并保留最近 30 天。记录包含项目名、仓库根路径哈希、版本、耗时、入口、阶段、模式及其来源、标识符哈希、结果、跳过原因、变更路径数，以及最多 20 条发现的相对文件路径、行数上限和复检信息。

日志仅保存在本机，包含项目名和相对路径，请妥善保管。首次请求返工时，日志会为列出的返工文件记录去除空白后的 SHA-256 指纹，另存每条超长行的截短指纹，两者都加入本次请求的随机 ID。源码、提示词、完整会话内容和原始会话 ID 均不写入日志。设置 `VIBE_RATCHET_LOG=0` 可关闭记录。日志可用性不影响 Hook 是否要求返工。直接调用检查库时不会写入这些日志。

在 Git 关联工作树中，即使当前目录没有配置受管理的 Hook，Codex 也可能继承主仓库的项目命令。工作树能加载本地包时，先到的入口会在本机状态目录的 `codex-stops/` 下创建一个以哈希命名的空文件，30 秒内对同一轮的重复触发去重。关闭事件日志后仍会去重。初检和复检各用一个标记，过期标记在下次此类检查时清理。

## 作为库使用

```js
import { changedFiles, lineRatchet, resolveRepoRoot } from "vibe-ratchet";

const root = resolveRepoRoot(process.cwd());
const scope = changedFiles(undefined, root);
const result = lineRatchet(scope, root);
console.log(result.violations);
```

使用 `selectedFiles(["src/a.ts"], root)` 选择仓库相对路径，`changedFiles(undefined, root, true)` 读取暂存区，`changedFiles("origin/main", root)` 比较分支。包内附带 TypeScript 类型声明。

## 开发

在源码目录运行 `npm ci`，然后运行 `npm test`。测试使用临时 Git 仓库。项目采用 [MIT 许可证](LICENSE)。
