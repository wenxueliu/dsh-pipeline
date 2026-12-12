# dsh-pipeline

[English](README.md) | 简体中文

面向 DeepSeek Harness 的持久化 DAG 编排。带版本的流水线模板中，每个步骤都在独立的新会话中执行；run 状态归属于启动该 run 的 Session。

## 相关项目

dsh-pipeline 是 [harness_framework](https://github.com/wenxueliu/harness_framework) 在 DeepSeek Harness 上的移植：同一套模型——带版本的模板（templates）、实例（runs）与带依赖调度的任务（tasks），每个任务都是一个独立的新会话。

区别在执行方式。harness_framework 通过 ACP 或命令拉起 Codex、Claude Code 并取回结果；这里任务选择一个注册在宿主上的会话 provider：`spawn` 创建纯进程内的新会话，而 `acp`、`codex`、`claude-code` 等 ACP provider 会拉起外部 agent 并取回文本。会话默认继承调用方的模型，任务可以用 `model` 覆盖。

## 安装

这里有两类人，步骤并不相同。**使用插件**不需要 clone 仓库、也不需要 `pnpm install`：在 Web UI 的插件入口点几下，或者一条 `dsh plugin` 命令即可。**开发这个插件**才需要构建本仓库，见[开发](#开发)一节。

两种方式下，bundle patch 都会插入两行：`pipeline`（即 `ctx.pipelines` 服务）和 `pipeline-tools`（两个面向模型的工具）。需要已发布的 `dsh >= 0.2.2-rc.3 < 0.3.0`。

### 使用：从插件入口安装

打开 `dsh web`，在左侧栏点 **Plugins**。**Add plugin**（添加插件）弹出的对话框接受包名、Git 仓库地址或本地目录。

把下面这个 Git 地址贴进去：

```text
https://github.com/wenxueliu/dsh-pipeline
```

然后：

1. 点 **Install**。pnpm 拉取仓库并执行包的 `prepare` 脚本，由它构建出 `lib/`——所以这条路径不需要你手动构建。
2. 如果对话框停在 **“…has install scripts that pnpm did not run”**，点 **Allow these scripts and retry**（允许这些脚本并重试）。pnpm 11 默认拦下构建脚本，等到你放行才执行；这是首次安装的预期一步，不是失败。放行是按那一个 commit 记的，所以**以后装新版本还会再问一次**，到时再放行即可。
3. 点 **Enable now**（立即启用）——装完默认是未启用状态。
4. **重启 `dsh web`**。浏览器 bundle 下次打开页面就会重新加载，但宿主那一半被进程缓存着，所以两个工具和它的宿主路由要等重启后才出现。

然后确认它加载了：对智能体说 **“列出流水线”**，它会用 `pipeline_template` 的 `action: "list"` 查一次，返回空目录。侧栏里也会出现 **Pipelines**（流水线）入口。

> **不要用包名安装。** npm 上的 `dsh-pipeline` 是另一个无关的包（做的是 “deal stages and forecasts”），`pnpm add dsh-pipeline` 装到的是别人的代码。请用 Git 地址或本地目录。

喜欢命令行的话，用启动插件时所用的那个 profile（`dsh web` 用的是 `web`）：

```sh
dsh plugin --profile web add https://github.com/wenxueliu/dsh-pipeline
```

被拦下的构建同样会中止这条命令，pnpm 会打印出该写进 profile `pnpm-workspace.yaml` 中 `allowBuilds` 的确切键。请**原样照抄**——它写的是某个 commit 上那份下载下来的 tarball，形如 `dsh-pipeline@https://codeload.github.com/wenxueliu/dsh-pipeline/tar.gz/<sha>`，所以光写包名、写通配符、或写你输入的 `github:` 地址都匹配不上；每发一个新版本，都需要它自己的键。

### 开发：构建这份 checkout

`lib/` 是构建产物，不纳入版本控制。开发这个插件只需要两条命令（拉取更新后再来一遍）：

```sh
pnpm install
pnpm build
```

再把某个 profile 指过来：

```sh
cd services/deepseek-harness
pnpm dsh plugin --profile <profile> add ../dsh-pipeline
```

这会记成 `link:` 依赖，profile 就地加载这份 checkout，重新构建后重启即生效、无需重装。代价是 `lib/` 必须在 profile 启动之前就存在：跳过 `prepare` 的 Git 安装，或者一份从没构建过的 checkout，留下的包是没有入口文件的，profile 会报找不到模块。

## 怎么用

**界面是只读的。** 没有建模板的表单，也没有启动按钮——创建模板、启动/轮询/中止 run 都通过对话让智能体去做，它自己调用下面两个工具。浏览器端是**查看目录**：流水线页面（模板与实例，都以 DAG 展示）+ 会话内的侧栏面板与头部入口。详见 [Web UI](#web-ui)。

唯一需要你点的是**新模板的批准**：智能体没法自己把模板写进去，`create` 会停下来等你在一张审阅卡片上确认。那张卡片是浏览器里唯一的写操作入口，而且它只是**批准或否决智能体提出的东西**，本身不接受编辑。

### 30 秒上手

在对话里贴这一句就行（已在本机实测跑通，约 5 秒完成）：

> 建一条流水线“demo”：第一步用一句话说明跑通了；第二步把这句话改写一下再输出，依赖第一步。建完马上跑。

智能体会依次做五件事：

1. `pipeline_template`（`preview`）→ 校验草案，不写盘；一条记录都还没建，你就先看到所有 `violations`
2. **弹出一张审阅卡片**，上面是渲染好的草案；你点 **Create** 确认（点 **Keep editing** 则连同你的反馈打回去改）
3. `pipeline_template`（`create`）→ 落盘，得到模板 id，例如 `tpl-3e3fb3566297`
4. `pipeline_run`（`start`）→ 立即返回 `run_id`，任务在后台跑
5. `pipeline_run`（`get`）→ 轮询到 `succeeded` / `failed`，再把每个任务的 `output` 读给你听

![一次创作：preview 只校验、审阅卡片由你确认、create 重新校验后落盘，随后 start 与 get](docs/diagrams/authoring.zh.svg)

同时界面上会出现三处变化：**会话头部右上角出现 `2/2` 这样的进度入口**；右侧栏的“流水线”标签页里，这次 run 以 **DAG** 展示，每个节点带状态，下面还有每个任务的耗时和折叠起来的输出；流水线页面的“实例”里也能看到这次 run，旁边的“模板”里是它的模板。

### 保存与复用

模板不是存在会话里的，是存在**宿主级**的 storage domain 中：

```
~/.dsh/storages/dsh_pipeline_templates.json
```

所以：

- **模板跨会话、跨项目复用**：在 A 会话建的流水线，到 B 会话里说“跑 demo 流水线”就能直接跑，不需要重建。
- **同一次 run 的会话是一家人**：节点数 ≥2 的运行会得到一个容器会话，作为所有任务的父会话，因此在会话树里表现为一个可展开的条目（`pipeline run-xxx · 模板 vN`），任务在它下面。单节点运行不建容器——根会话下只有一个子会话，本来就没有歧义。
- **run 不跨会话**：一次 run 归属于启动它的那个会话，只能在那个会话的会话头部/右栏看到，`listRuns` 也看不到别的会话的 run。想让另一个会话也跑一次，就在那个会话里再 `start` 一次。
- 查看有哪些模板：对话里让智能体“列出流水线模板”，它调 `pipeline_template`（`action: "list"`）。
- **只改名字或描述**时用 `update`，不要 `create`：`update` 原地改元数据、保留 id，所以历史 run 仍然链着同一个模板；用 `create` 改造名字会多出一个版本，而任务图其实没变。
- 追加版本时**不传 `description` 就沿用原有的**，不会清空——加一个版本不应该顺手改掉目录条目。
- **没批准的草案不落任何持久存储**：它只在审阅卡片打开期间按会话暂存，确认过程中重启进程就得让智能体重新 `preview`。

### 模板 = 一个场景的 SOP

上面的「怎么存」会引出一个误读，先把话说清：**一个模板就是某个场景的 SOP**——「写每周技术简报」「审这批合同」「把一篇文章发出去」各是一条模板，属于长期反复使用的那一套步骤。改需求时只有三种情况，**先分清再动手**：

- **输入变了**（换了主题、换了文章、换了这批合同）：这是 `pipeline_run` 的 `params`，模板一个字节都不动，同一个版本反复跑。
- **SOP 变了**（加一步、改依赖、改指令、换 defaults）：这是**同一条模板的下一个版本**，也就是「调整 SOP」。带上原 `template_id` 先 `preview` 再 `create`，追加版本、旧版本保留，run 还能指定 `template_version` 复跑旧版。审阅卡片会写明它将成为哪个版本（`v3`，当前服务的是 `v2`）。
- **换了一个场景**（目标与产物都不同，两条 SOP 之间没有可以互相替代的关系）：这才用**不带 `template_id` 的 `create`** 开一条新模板。

![改动落在哪一层：只换输入就重跑同一版本，改 SOP 就追加版本，换场景才新建模板](docs/diagrams/lifecycle.zh.svg)

所以「不要新建模板」只在**前两种情况**成立：它说的是「别为了换个输入或调一步就复制一条模板」，不是「模板不能改」。把 SOP 的调整塞进 `params`、或者为了改一步而复制出 `tpl-2`，都会让目录失去意义：前者让一条模板的行为取决于调用方传了什么，后者让同一个场景散成几条互不相干的模板，历史 run 也不再能顺着模板找到。


### 复用：子流水线引用

任务可以不写指令，而是引用另一个模板版本：

```json
{ "id": "check", "sub_pipeline": { "template_id": "fact-check", "version": 2 }, "depends_on": ["draft"] }
```

run 启动时，被引用版本的任务会拼进同一张图，id 加实例前缀（`check.extract`），整次运行仍然是一条**扁平流水线**——没有子 run，也没有第二套生命周期。引用的 `depends_on` 接到被引用图的入口任务，引用的下游等它的出口任务；入口任务通过 `input.entry` 拿到实际的上游数据，而拼接图内部的任务仍看到自己模板的上游 id，所以被复用的指令不必知道调用方的图。整张图共享本次 run 的 `params`。

引用上不能写 `retry`、`human`、`owner`、`output` 以及运行时字段——写在被引用模板的任务上。不写 `version` 时，run 启动那一刻解析为目标模板的当前版本并记进 run；run 记录解析后的版本与整份展开结构，所以目标模板之后追加版本，不会改写已完成或已恢复的 run。宿主用 `maxNestedDepth`（3）与 `maxExpandedTasks`（128）给组合设上限；环、已归档目标和缺失版本在 run 启动前就会被拒绝。见 [ADR 0008](docs/adr/0008-a-reference-is-expanded-when-the-run-starts.md)。

### 一个真实例子

建一条三步的文章流水线（一次就够，之后长期复用）：

> 建一条流水线 “tech-article”：先调研「液冷数据中心的现状」，再据此写一篇 800 字文章，最后做一次事实核查。三步依次依赖。

智能体调 `pipeline_template`，`tasks` 是：

```json
[
  { "id": "research", "do": "调研液冷数据中心的现状，输出要点列表", "output": "调研要点" },
  { "id": "draft", "do": "根据调研要点写一篇 800 字文章", "depends_on": ["research"], "output": "文章草稿" },
  { "id": "factcheck", "do": "核查文章中的事实错误", "depends_on": ["draft"], "output": "问题清单" }
]
```

以后每次要出新文章，只跑不建，并把这次的输入作为参数传进去：

> 跑 tech-article 流水线，参数 topic 设为「液冷数据中心」。

### 查看进度的三种方式

| 方式 | 怎么做 | 看到什么 |
|---|---|---|
| 对话里问 | “流水线跑到哪了？” | 智能体读 `pipeline_run` 的 `get`，告诉你每个任务的状态和输出 |
| 会话头部 | 右上角 `2/3` 入口，点一下 | 直接跳到右侧栏面板 |
| 右侧栏面板 | “流水线”标签页，按最新优先 | 每个 run：`模板 vN`、状态、`done/total`、耗时；每个任务：状态图标、标题、耗时、错误文本、折叠的输出 |

想中途停下，说「中止这个 run」；智能体调 `pipeline_run`（`action: "abort"`），剩余任务记为 skipped。

### 几个要点

- 每个任务都在**独立的新会话**里跑，所以任务的 `do` 要写成完整、自包含的指令——子会话看不到你与主智能体的对话历史，只能看到任务 prompt 里的 `do`、`params` 和上游任务的输出。
- 任务之间靠 `depends_on` 串起来；依赖失败时，它的所有下游会被自动跳过，整个 run 记为 `failed`——若该任务带 `retry` 策略，则要等尝试次数用尽才跳。带未完成任务停下的 run 可以**恢复**成一个继承已完成任务的新 run。
- 节点也可以声明 `checks`，变成**校验节点**：一组模型或脚本校验并行判定它读到的产物，通过才放行下游，不通过就按声明的原因退回某个上游节点。它是可选的，按需添加，不要求每个节点都配。
- provider 相关的报错（`PIPELINE_PROVIDER_UNAVAILABLE`、`PIPELINE_CAPABILITY_UNAVAILABLE`）现在**创建时**就会报——`preview` 列出来、`create` 直接拒绝，所以一条永远跑不起来的模板进不了目录。run 启动前还会再查一次，因为 registry 之后可能变，见下一节。

## 配置

配置分三层，先分清“哪一层的值该放哪”，再决定放哪里。

### 流水线自己的配置放在哪

**流水线自身的配置是数据，不是磁盘上的文件。** 模板是版本化的任务图，存在宿主的 `dsh_pipeline_templates` storage domain 里；每个版本带任务列表和一个 `defaults` 块。你通过对话让智能体写（`pipeline_template`），在模板页面的 **配置** 标签页里读。**刻意不提供**流水线 YAML 目录：一个磁盘文件会额外需要自己的加载器、校验、热重载，并在 UI 已经展示的版本化目录之外再造一个事实来源。

**插件自身的开关**是 `cordis.yml` 里 `pipeline` 那一行：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `defaultProvider` | `spawn` | 既没写 `agent` 也没模板默认时使用的会话 provider |
| `maxConcurrentTasks` | `4` | 同时执行的任务数 |
| `taskTimeoutMs` | `7_200_000` | 单次尝试的墙钟上限 |
| `maxTaskAttempts` | `5` | 模板 `retry.max_attempts` 的上限；模板只能写得更少，不能更多 |
| `maxRetryBackoffMs` | `30_000` | 单次重试等待的上限 |

`defaultProvider` 指定一个已注册的会话 provider：`spawn` 是纯新会话后端，ACP provider 会拉起外部 agent（Codex、Claude Code）并交换文本。

**任务子会话的组合**是第三件事，由 DSH 负责：Agent preset 是 Cordis 插件行（`@deepseek-ai/dsh-agent-preset`），通过 bundle patch 声明、用 `plugin_manager` 安装。preset registry 既不扫描目录也不接受 preset 路径——preset 是 profile 里的一条声明，不是文件。任务用 `agentPreset` 引用它。

### 一个任务如何解析配置

每个任务的子会话由四层解析，后一层覆盖前一层：

| 层 | 在哪设置 | 作用范围 |
|---|---|---|
| 1. 插件 | `pipeline` 行的 `defaultProvider` | 本宿主所有任务 |
| 2. 模板 | 该版本的 `defaults` 块 | 该模板该版本的所有任务 |
| 3. 节点 | 节点自己的 `agent`、`model`、`reasoningEffort`、`maxTokens`、`agentPreset` | 该节点 |
| 4. 运行 | `pipeline_run` 的 `agent` | 该次运行的所有任务，仅 provider |

![一个节点的配置从哪来：插件 → 模板 → 节点 → 运行四层依次覆盖，右侧是解析后带着来源标签的生效值](docs/diagrams/cascade.zh.svg)

所以“这条流水线到底该在哪配”的答案通常是**模板的 `defaults` 块**：它是一模板内各节点共享、且与节点一起版本化的那一层。只有当某个节点真的不同时才用节点覆盖——分诊用便宜的模型、成稿用强的。想在不改模板的前提下把整次运行换到另一个 provider，用运行覆盖。

provider 会贯穿全部四层；其余开关只走第 2、3 层。一次运行不能把所有节点换到同一个模型，否则模板刻意做的差异化路由会被悄悄抹掉。

每个解析出的字段都保留来源，模板页面的 **配置** 标签页逐节点展示：生效值 + 由哪一层提供。同一标签页还展示该版本的可复制 JSON——就是 `pipeline_template` 接受的形式。

模板可能指定宿主无法满足的 provider/model/preset 组合；这在**预览和创建**时就会被检查（`PIPELINE_PROVIDER_UNAVAILABLE`、`PIPELINE_CAPABILITY_UNAVAILABLE`），并在任何任务启动前再查一次——因为两者之间 registry 可能已经变了。但它无法预知某个**模型 id** 能否在 provider 的接口形态上被调用——那种失败会落在任务上，其 `error` 现在携带 provider 自己的原文（例如“model X must be called via /provider/v1/messages”）。

## 重试、失败分类与恢复

这三件事共用一套状态模型，所以要放在一起读：

- 一个**任务**可以被*尝试*多次；
- 每次失败的尝试带一个分类好的**失败信封**；
- **恢复**把一次终态 run 以「新 run 继承已完成任务」的方式收尾。

### 重试是可选的策略

默认每个任务只尝试一次。`retry` 接受 `max_attempts`、`backoff_ms`、`max_backoff_ms`，可以写在单个任务上，也可以写在版本的 `defaults` 上供所有节点共享：

```sh
pipeline_template { "action": "preview", "name": "digest",
  "defaults": { "retry": { "max_attempts": 2, "backoff_ms": 2000 } },
  "tasks": [
    { "id": "fetch", "do": "抓取订阅源", "retry": { "max_attempts": 4 } },
    { "id": "write", "do": "写本期摘要", "depends_on": ["fetch"] }
  ] }
```

不写就是一次尝试——这正是重试出现之前写下的模板行为一字不变的原因。插件配置是**上限**而不是默认值（`maxTaskAttempts`、`maxRetryBackoffMs`）：宿主机上的持久模板花不掉超过操作者允许的预算。

每次重试都起一个**全新的子会话**，这是刻意的。接着失败的那个会话继续，会让第二次尝试继承第一次出的问题，也会破坏让任务可复现的规则：一个任务只看到它的指令、运行参数和上游输出，别的什么都看不到。代价是重试无法「就地恢复」已做的工作；需要那样做的节点必须拆成两个任务。

等待从 `backoff_ms` 起指数增长、被 `max_backoff_ms` 封顶，不加抖动——操作者可以预测一个不稳定节点的成本。处于退避等待中的任务仍然占着自己的并发槽，否则一批重试的定时器同时到期后会突破 `maxConcurrentTasks`。下游是在**尝试次数用尽之后**被跳过，而不是第一次失败就跳过。

### 失败是被分类的，不是只存一条字符串

每次失败的尝试都记录一个信封：`kind`、`severity`、`retryable`、`message`、`attempt`、`observedAt`、`causedBy`。只声明四种，因为这四种才是这台宿主真能观测到的（[ADR 0006](docs/adr/0006-classify-only-observable-failures.md)）：

| Kind | 宿主看到了什么 | 可重试 |
|---|---|---|
| `HARD` | provider 不存在或不支持所需运行时；activation 或子会话以错误结束；尝试超时 | 仅对瞬时停止或超时为是——宿主跑不了的运行时永远不重试 |
| `SILENT` | 子会话正常结束但没有任何文本，而该任务声明了 `output` | 是 |
| `CASCADE` | 任务根本没跑：上游失败，或 run 被中止 | 否 |
| `LOOP` | 任务用尽了尝试次数 | 否——这是预算在说话 |

`SILENT` 只对「承诺了产物」的任务成立。以副作用为目的的任务（写文件、发评论）本来就不该说话，把它当失败会让正确的 run 失败。

harness_framework 的 `PARTIAL`、`CONTRADICTION`、`CONTEXT` **没有移植**：这里没有 fan-out、没有第二个输出可比对、也没有上下文窗口闸门，硬搬这些名字只能是猜。重试策略读信封里的 `retryable` 而不是解析消息，所以分类错了是策略 bug，而不是某条正则的措辞 bug。

### 恢复是把 run 收尾成另一个 run

带未完成任务停下的 run——`failed`、`aborted`、或被重启打断的 `interrupted`——已经关闭，它的终态记录是最终的。所以 `resume` 会起一个**新 run**，钉住同一个版本和同一份参数，如实继承每个 `done` 任务记录下来的输出，只派发剩下没完成的：

```sh
pipeline_run { "action": "get", "run_id": "run-abc123" }      # 失败：「draft」失败，「research」已完成
pipeline_run { "action": "resume", "run_id": "run-abc123" }   # 新 run，继承「research」
```

检查点是任务边界，不是任务内部的游标：能跨 run 边界而不改变任务含义的状态，只有它已经发布的输出。被继承的任务记为 `done` 且 `restored: true`，读的人因此能分出「继承来的」和「这次跑的」；新 run 用 `resumedFrom` 指向前一个。

继承的输出取自所属会话的 projection，也就是**未截断**的记录。目录里那份 8000 字符截断只用于展示，永远不作为恢复来源。以下情况会拒绝恢复：run 在本进程里仍存活；run 已经 `succeeded`（那是 `start`）；`params` 或版本不同（输入变了却继承旧输出，等于悄悄让输出失效）；模板期间被归档；任务超出 projection 的保留窗口。**没有任何自动恢复**——重启仍然把 `running` 行收成 `aborted`，要不要再花这笔钱由人决定。

### 人工门：停下来等人，并且可以把工作退回去

模板里的节点可以声明 `human: true`。这个节点照常在独立子会话里执行——人工门不是任务内部的暂停，而是挡在它下游节点前面的一道闸。它做完后运行就停在这里：节点显示**等待你确认**，产出已经记录在案，它之后的节点仍是等待中。

```sh
pipeline_template { "action": "preview", "name": "design-chain", ...
  "tasks": [
    { "id": "architecture", "do": "写架构设计" },
    { "id": "design-review", "do": "评审它", "depends_on": ["architecture"] },
    { "id": "implementation-design", "do": "写实现设计", "depends_on": ["design-review"], "human": true },
    { "id": "implementation", "do": "实现", "depends_on": ["implementation-design"] } ] }
```

这道门通常由对话里的卡片来结算，而不是由模型决定：卡片展示该节点的产出，给出**通过并继续**，或**退回至某个节点**——被它依赖的每个节点各列一项——外加第二个问题写清理由。答复直接落到调度器上；不询问模型，模型也不能替用户决定。

退回会把目标节点**以及它下游的所有节点**重置进一个新的**轮次**：清空产出、尝试次数归零、状态回到等待中。下游的一切都建立在被替换掉的产出之上，留下任何一份都会让过时的工作通过后面的门。重跑会收到理由、轮次，以及那个节点在做决定那一刻的产出：

```json
{ "do": "...", "input": { "params": { }, "upstream": { }, "rework": {
  "round": 2, "sentBackFrom": "implementation-design",
  "feedback": "容量表按的是老的并发模型",
  "finding": "……被评审节点当时的产出……" } }, "output": "..." }
```

轮次不是尝试次数：重试消耗节点的尝试预算，退回完全不碰它。停在门上的运行报告 `awaiting_human`，并在 `gates` 里列出每道门的 `targets`——卡片没能显示时，仍然可以通过工具结算：

```sh
pipeline_run { "action": "approve", "run_id": "run-abc123", "task_id": "implementation-design" }
pipeline_run { "action": "rework", "run_id": "run-abc123", "task_id": "implementation-design",
               "target": "architecture", "feedback": "容量表算错了" }
```

门不占并发槽、不发模型请求、不消耗尝试次数，所以等多久都不花钱；它也能跨重启存活：启动修复不会动停在门上的 run，下一次决定会用运行自己记录的状态在同一个 run id 下重建调度器，已完成的任务原样回放、不重跑。停在门上的 run 不能 resume——它并没有停下。

卡片没能显示时——没有 `userQuestions` 服务、调用方不是 live root agent、面板被关掉——门保持**开着**。任何情况下都不会默认放行。

### 校验节点：可选的自动评审，也能把工作退回

校验节点不生产产物，它评判别人生产的产物。它把「这次产出对不对」交给一组**并行**的校验器，而不是等人。设计记录见 [ADR 0009](docs/adr/0009-a-check-node-runs-its-checks-in-parallel.md)。

```json
{ "id": "verify-implementation", "depends_on": ["implementation"],
  "checks": [
    { "kind": "script", "run": "pnpm test",
      "on_fail": { "target": "implementation", "reason": "the test suite fails" } },
    { "kind": "model", "agent": "anthropic", "model": "claude-…",
      "rubric": "Judge whether the implementation is complete.",
      "causes": [
        { "id": "implementation-bug", "when": "the code itself is wrong", "target": "implementation" },
        { "id": "design-gap", "when": "the design omitted what the code needed", "target": "architecture" } ] } ],
  "max_returns": 2 }
```

- **`model` 校验**在新子会话里跑，只看 rubric、cause 清单、被检产物和上一轮结论。它只负责把失败**分类**到一个已声明的 `cause`，不点名要退回哪个节点——路由是模板作者写的。
- **`script` 校验**通过宿主的 shell 执行器跑命令：退出码 0 通过，非 0 失败。脚本起不来、超时、被沙箱拒绝是**机械失败**，不是否决，因为那不是对产物的证据。
- 一组校验共享一个门：全部通过才释放下游；任一失败就按 target 退回，目标及其下游（**包括校验节点自己**）进入新一轮，重跑必须重新通过中间的每一道校验。
- 多个校验同时失败只做一次回退，退到拓扑序最靠前的目标，所有失败证据一起写进 `input.rework`。
- `max_returns`（默认 2，宿主封顶）用尽、同一失败签名在重跑后原样重复、或某个失败无法归因（`target` 省略），运行停成**人工门**：人可以接受现状，也可以继续退回，人的决定不消耗自动预算。
- **verdict 不进下游上下文。** 下游的数据只来自 `depends_on` 里的生产者；依赖一个校验节点只买排序。因此校验节点不能依赖另一个校验节点——没有产物可看。一个阶段用一个节点装多个校验，还是拆成多个节点，由编排者决定；两种情况下校验都并行执行。

校验是**可选的、问题驱动**的：没有「每个节点必须配 check」这条规则，一个校验只有在某个节点反复出问题、或者错误产物要到很晚才暴露时才值得加。模型校验可以与被检节点同模型——独立性来自全新会话和缺失的上下文，不是模型 id。`script` 校验需要宿主显式开启（`allowScriptChecks`，默认关闭），关闭时预览就拒绝含脚本校验的模板。

## 工具

`pipeline_template` — `preview` / `create` / `list` / `get` / `update` / `archive` / `unarchive`。**创作是两步**：`preview` 只校验、不写盘，一次返回全部 `violations`（带路径，如 `tasks[2].depends_on[0]: unknown task "reserch" (did you mean "research"?)`）、非阻断的 `warnings`，以及渲染好的 `markdown` 摘要；`create` 对同一份参数重新校验，然后**阻塞**等待用户在一张审阅卡片上点 **Create** 才落盘，用户选 **Keep editing** 时把反馈作为错误返回给模型。没有 `userQuestions` 服务、或调用方不是 live root agent 时一律拒绝，而不是放行。不带 `template_id` 的 create 会新建一个模板；带 `template_id` 时则追加一个版本，并保持早先版本不变。校验会拒绝空任务列表、重复 id、未知依赖或自依赖、环，以及这台宿主跑不起来的 provider/preset 组合。

不用离开对话就能管理目录：

- **`list` 支持过滤**：`query` 匹配名称、描述或 id，`include_archived` 把已归档的也带上。流水线页面的搜索框和「显示已归档」开关走的是同两个过滤条件，所以界面和模型对「列出」的理解是一致的。
- **`archive` 是归档，不是删除。** 一条已记录的 run 里写着它的模板，删掉那一行会让这个引用悬空；归档会保留每个版本和每次 run 的可读性，默认从 `list` 里隐藏，并且在恢复之前**既拒绝新的 run、也拒绝追加新版本**。它和 create 一样要过阻塞式确认。`unarchive` 直接恢复、不问任何人——因为恢复访问从来不是危险的方向。
- **`update` 只改元数据**：名称和描述，且保持 id 不变，所以每次 run 都还链着它。传入空字符串 `description` 表示清空该字段。任务图按版本不可变：改任务图不是 update，而是新版本，也就是那条追加路径。

`pipeline_run` — `start` / `get` / `list` / `resume` / `abort` / `delete`。`start` 立即返回 run id；任务在后台继续执行，模型轮询 `get`，直到状态为 `succeeded`、`failed`、`aborted` 或 `interrupted`。任务的 `output` 与 `error` 出现在同一个结果里，同时还带 `attempts` 和它的 `failure` 信封。`resume` 把终态 run 续成新 run（见上文）。

每个任务的 prompt 是如下形状的 JSON，与 harness_framework 一致：

```json
{ "do": "...", "input": { "params": { }, "upstream": { "<taskId>": "<output>" } }, "output": "..." }
```

任务可以带自己的运行时配置——`agent`、`model`、`reasoning_effort`、`max_tokens`、`agent_preset` 与 `retry`；create 还可以带一个 `defaults` 对象，字段相同但不含 `agent`。每个字段都可省略；省略后回退到哪一层，见 [一个任务如何解析配置](#一个任务如何解析配置)。由于每个任务在独立会话中运行，一条模板里的两个节点可以跑在两个不同模型上。

## 状态

模板存放在 `dsh_pipeline_templates` storage domain（`ctx.storageDomain`，格式 v4，仍可读 v1–v3 行）中，落盘为 `$DSH_HOME/storages/dsh_pipeline_templates.json`，因此能跨 Session 存活，并由宿主上的每个 Session 共享。v3 新增了生命周期字段（`archived`、`updatedAt`），v4 新增任务与 defaults 上可选的 `retry` 策略，都是可选的，所以旧行读出来不变。删除这个文件等于清空所有模板——**包括已归档的**，这是归档唯一无法撤销的操作。

一次运行会把自己的**已解析逐任务配置**写进它自己的 `plugin:dsh-pipeline/run` 记录，因此即使模板之后追加了路由不同的新版本，这次运行仍可从它自己的日志复现。**已解析的重试策略**也按同样方式记录：之后调高或删掉策略，改不动这次运行实际做过的事；运行详情里的「重试」列读的就是这条记录，而不是重新推导。没有写策略的任务没有对应条目——重试出现之前记录的行读出来也是这样，两者都表示「只尝试一次」。

run 会以 `plugin:dsh-pipeline/run`、`/task` 和 `/status` 记录追加到所属 Session 的日志，并由 `pipeline` Session projection 重建。一个 run 属于启动它的 Session；`listRuns` 永远看不到其他 Session 的 run。projection 每个 Session 保留最新的 50 个 run。

## Web UI

包同时附带浏览器端（`exports["./client"]`，通过 `dsh.client` 声明），因此 `dsh web` 无需改动 harness 或 profile 的 patch 即可加载。界面分两处：跨会话的**流水线页面**，与单个会话的**侧栏面板 / 头部入口**。

![一次 run 落在哪里、你在哪看：会话内看自己的 run，宿主目录看全部 run，两处都只读](docs/diagrams/surfaces.zh.svg)

### 流水线页面

它是一级主面板（侧栏图标，order 20，与宿主自带的全局面板并列），只读，分两个标签页：

**模板** —— 每个模板一张卡片：名称、id、描述、当前版本、节点数、版本数，以及一小条节点预览。点卡片进入模板详情：

- **版本选择器**，任何曾经提交过的版本都能查看；
- 该版本的三个视图：**DAG**（见下）、**配置** 标签页，以及对比两个版本的 **变更** 标签页；
- 任务表：id、依赖、预期产物，以及每个任务的 provider 或 model；
- 该模板的每一次运行：状态、进度、开始时间、耗时，并可跳到所属会话。

**配置** 标签页回答“这条流水线实际配置成什么样、每个值从哪来”：

- 该版本的可**复制 JSON 文档**——就是 `pipeline_template` 接受的形式，可以改完作为新版本追加；
- **逐节点的生效配置表**：每个节点的每个运行时字段，解析后的值，以及标明来源层的标签（`插件默认`、`模板默认`、`节点覆盖`）；
- **重试策略**：每个节点实际生效的尝试次数与等待、它来自哪一层，以及旁边写明的宿主上限——被截短的策略因此是看得见的，而不是一团谜；
- 写清楚**解析顺序**，让这套级联不是口耳相传的规矩。

页面在客户端重算解析结果，因此从未运行过的版本也能看；运行详情里的配置则读目录中该 run 自己存下的那份。

**变更** 标签页回答“追加这一版到底改了什么”。两个选择器选定版本，结果按新增、删除、修改分组；每个被修改的任务逐字段列出 before → after，未设置的值显式显示为 `∅`。版本级的 `defaults` 块单独对比，因为那里改一处会同时挪动所有节点。比对是纯函数（`src/diff.ts`），不依赖 DOM 就能测，且对从未运行过的版本也成立。

**实例** —— 本宿主上的所有 run，最新优先：run id、会话、模板与版本、状态、`done/total` 与进度条、开始时间、耗时，以及两个操作（打开该 run、打开所属会话）。顶部状态筛选可过滤表格。

点开某个 run：

- 状态、进度、耗时、会话 id；
- **run 的 DAG**，每个节点按其实时状态着色并带符号；
- 任务表：每个任务的**运行时**（它实际启动时用的 provider，以及 model、preset 和各开关）、**重试策略**（这次运行自己解析出来的那份）、依赖、错误，以及折叠起来的输出；尝试过不止一次、或由恢复而来的任务，会在状态旁边直接说明；记录过预算时尝试次数会写明上限（`第 2 次尝试，共 3 次`），没记录就只报次数；
- 在图里选中任一节点后的**任务详情**：状态、尝试次数、耗时与开始时间、执行它的子会话（可点击）、启动时的运行时、来自模板版本的指令与预期产物、作为兄弟任务链接的依赖，以及记录下来的输出或错误；失败的任务还会给出失败类型、是否可重试、以及是谁导致了它——`CASCADE` 指向真正的上游任务，`LOOP` 指向最后一次尝试；
- 该 run 的 `params`（JSON）。

运行时那一列读的是 run 自己记录下的解析结果，因此即使模板之后追加了路由不同的新版本，它仍然是准的。早于解析结果存在的旧记录会回退到目录里保留的字段，哪项没有记录就显示 `—`，而不是编一个值。任务详情遵循同一条规则：目录里从未记录过的字段显示为未设置；当它来源的模板已被删除时，指令会如实报告为不可用。

run 能回到它来自的模板——列表里的模板名和运行详情上的按钮都通向模板；模板也通向它的每一次运行，因此这个目录两个方向都能走。由恢复产生的 run 还会链回它继续的那次 run。

### DAG

模板版本与 run 都画成分层依赖图：

- **分层布局** —— 根节点在第一层，每条边都指向更靠后的层，因此图从左到右（或从上到下）读，同一层内不交叉；扇出与汇合都能画。
- **状态不只靠颜色** —— 每个节点都带符号（`○` 等待、`◐` 执行中、`⏸` 等待你确认、`●` 完成、`✕` 失败、`⤼` 跳过）和本地化文案。指向“执行中”节点的边用流动虚线，表示数据正在流动。被退回重做的节点在角落标出轮次（`第 2 轮`）：分层布局画不了回边，轮次角标就是重做的呈现方式。
- **工具栏** —— 横向/纵向布局切换、放大缩小（35%–180%）、重置、全屏、导出 PNG。
- **实例分组框** —— 被拼接模板的节点画在一个虚线框里，标签是引用路径（`check → fact-check · v2`）。这个框是给"复用"看的阅读辅助，不是调度边界：整次 run 仍然是一条扁平流水线。
- **节点详情** —— 点击节点打开侧栏，显示 id、状态、依赖、指令、输出或错误；在 run 详情里，点节点会同步高亮任务表中的对应行。

![状态不只靠颜色：六种状态各带符号与本地化文案，灰度截图里也读得出](docs/diagrams/states.zh.svg)

布局是纯函数（`src/dag.ts`），宿主程序与 bundle 共用，因此不需要 DOM 就能单测。

### 会话内的两处

- **头部入口**（`conversation.session.header.utilities`）显示最新 run 的 `done/total`，点击打开面板；旁边的第二个按钮跳转到流水线页面。Session 还没有 run 时不渲染任何内容。
- **右侧栏标签页**（"Pipelines"，`sidebarRightTabs` 的 `pipeline` 类型）按最新优先列出本会话的 run。每个 run 展开后是它的 **DAG**，加上一行一个任务：状态符号、标题、耗时、错误，以及折叠的输出。run 运行期间耗时每秒刷新。记录了子会话的任务还带一个 **在图旁打开**：它在同一个右栏里另开一个窗格，加载宿主的 `subagentchat` 资源，于是节点的完整会话和本次 run 的任务图可以一起读。这是「不离开 run 就看见任务会话」的唯一方式——子智能体会话因为 `origin` 的关系被工作区侧栏挡掉了。
- **右侧栏页类型**（“待建流水线”，`sidebarRightTabs` 的 `pipelinePreview` 类型）画的是**等待批准的那份草案**的图。它由审阅卡片上的 **查看任务图** 按钮打开，通过 `/api/dsh-pipeline/preview/{sessionId}` 读取——因为草案是**暂存**的，不归属于任何目录。任务清单用表格读着舒服，但依赖关系只有画成图才看得清，所以卡片和这个标签页用各自合适的形式展示同一份草案。页面挂载期间会轮询，确认结束、草案消失后会明确告诉你。

会话内的数据通过既有的 `pipeline` Session projection 流动，不会有轮询打到服务器；流水线页面通过 HTTP 读取宿主目录；预览标签页是唯一读**易失状态**的表面，而且只在确认打开期间读。

### 宿主路由

所有读路由都挂在一个前缀下，随插件生命周期注册在 Web 载体上：

| 路由 | 内容 |
|---|---|
| `GET /api/dsh-pipeline/templates` | 所有模板及其全部版本 |
| `GET /api/dsh-pipeline/templates/{id}` | 该模板与它的 run |
| `GET /api/dsh-pipeline/runs[?limit=N]` | run 目录，最新优先 |
| `GET /api/dsh-pipeline/runs/{id}` | 该 run，以及（若仍在）它的模板 |
| `GET /api/dsh-pipeline/preview/{sessionId}` | 该会话当前确认中展示的草案；没有则为 `null` |

请求与其他 `/api` 路由一样需要认证，且**没有任何写路由**——连批准也不走 HTTP：审阅卡片把批准交回工具，落盘由工具在拿到答案后自己完成。创建模板、启动/轮询/中止 run 仍然只在智能体工具上，因为工具带着 run 所属的调用方 Agent —— 浏览器界面无法在别人的会话里启动任务。

任务标题取自任务 `do` 的第一行（上限 120 个 code unit），依赖边取自 `depends_on`，都在第一个任务开跑前写下，所以 run 一开始就能画出完整图。早于依赖边字段产生的旧记录会显示为无边的孤立节点。

UI 文案由 locale 管理（`dsh-pipeline` 命名空间，含 `zh` 与 `en`）。

客户端源码位于 `src/client/`（React + TSX）。宿主程序排除该目录；`tsconfig.client.json` 带着 DOM 与 JSX 对它做类型检查，`scripts/build-client.mjs` 用 esbuild 将其打包为单个 `lib/client.js`，再由 web 宿主从插件名下的 `/plugins/` 资源路径提供。`pnpm build` 同时运行 `tsc` 和该脚本；`pnpm typecheck` 检查全部三个 program。

## 与 harness_framework 的能力对照

dsh-pipeline 是 harness_framework 的移植，但**只移植了调度内核，没有移植可靠性层和协作层**。当前实现范围：

| 能力 | harness_framework | dsh-pipeline |
|---|---|---|
| 模板 / 不可变版本 | ✅ | ✅ 追加版本，旧版保留 |
| DAG 依赖调度 | ✅ Aggregator 轮询 | ✅ 内存 DAG，事件驱动 |
| 有界并发 | ✅ | ✅ `maxConcurrentTasks` |
| 任务级执行单元 | ✅ ACP 进程 | ✅ 子会话（spawn / ACP provider） |
| 模板跨会话持久化 | ✅ | ✅ storage domain |
| **模板列表 + 每个模板的 DAG** | ✅ agent_dashboard | ✅ 流水线页面 → 模板，版本选择器 + DAG |
| **实例列表 + 每个实例的 DAG** | ✅ agent_dashboard | ✅ 流水线页面 → 实例，带实时状态的 DAG |
| **run 跨会话可见** | ✅ WebAPI + 看板 | ✅ 宿主目录（`dsh_pipeline_runs`）+ 单个只读 `/api/dsh-pipeline` 前缀 |
| **界面里看任务输出** | ✅ task drawer + 会话时间线 | ✅ run 详情与侧栏面板里的输出折叠块 |
| **在浏览器里创建 / 启动 / 中止** | ✅ control API + 对话框 | ⚠️ 只在智能体工具上；浏览器能在审阅卡片上**批准**创建，但不能创作、启动或中止 |
| **提交前的创作校验** | ✅ schema + DAG 检查 | ✅ 路径化、一次报全的 `preview`，并额外检查 provider 能力（否则要等 run 才失败） |
| **模板生命周期（改名 / 退役）** | ✅ | ✅ 原地改元数据、用归档代替删除（run 仍链着它），已归档的模板拒绝新 run 与新版本 |
| **目录搜索 / 过滤** | ✅ | ✅ 工具与页面都支持 `query` + `include_archived` |
| **持久写入前的人工批准** | ✅ 对话框 | ✅ 阻塞式审阅卡片；没有可用的确认通道即视为拒绝 |
| **模板版本之间的 diff** | ✅ | ❌ 所有版本都能看，但不做 diff |
| **任务级详情页（attempt / 事件 / 产物）** | ✅ | ❌ 每个 run 只有一张 DAG + 一张表 |
| 重试 / Attempt | ✅ Watchdog | ✅ 可选的 `retry`（任务级或 `defaults` 共享）；每次尝试都是全新子会话；受宿主上限约束 |
| 失败分类信封 | ✅ 六类 taxonomy | ⚠️ 只声明宿主能观测的四类：`HARD`、`SILENT`、`CASCADE`、`LOOP`（`PARTIAL` / `CONTRADICTION` / `CONTEXT` 这里没有可观测依据） |
| 恢复策略（PRIMARY/NARROWED/DEGRADED/HUMAN） | ✅ | ⚠️ 有 `HUMAN`（人工门）和校验节点的**自动退回**；没有按剩余预算/降级换路 |
| **校验节点（模型 / 脚本）** | ✅ evaluator service | ✅ 一组 `checks` 并行判定，通过才放行，失败按声明的原因退回；预算用尽转人工 |
| 预算与熔断 | ✅ tokens/cost/tool calls/wall clock | ❌ 只有单任务超时 |
| 检查点 / 断点续跑 | ✅ 版本化 checkpoint | ⚠️ `pipeline_run` 的 `resume` 以“新 run 继承已完成任务”的方式续跑终态 run；进程重启本身仍只是 `interrupted`，要有人显式恢复 |
| 暂停 / 恢复 | ✅ control API | ⚠️ 模板声明的人工门可以无限期停住运行（不占槽、不算超时、能跨重启）；没有临时暂停，其余情况只有 abort |
| Evaluator / 评审循环 | ✅ | ⚠️ 人工门与校验节点都支持退回；校验器是模板声明的，不是独立评审服务 |
| 完成契约 / 产物校验 | ✅ required_artifacts/gates | ⚠️ `output` 仅是提示，不校验；人工门本身也不校验，它只要求人做决定 |
| 幂等 / 补偿任务 | ✅ side-effects ledger | ❌ |
| ChangeSet / 增量失效 | ✅ | ❌ |
| 动态任务提案 | ✅ proposal protocol | ❌ |
| Workspace 隔离 | ✅ worktree / controlled copy | ❌ 用调用方 cwd |
| fan-in / 汇聚模式 | ⚠️ 有限 | ⚠️ 仅由引用展开的多出口产生；没有 fan-in 模式 |

一句话：**当前是带可靠性内核的 DAG 执行器，还不是完整的编排控制平面。** 重试、恢复、失败分类、校验回退共用同一套状态模型：任务拥有多次 attempt，每次 attempt 带一个分类信封；校验节点在同一套轮次与退回语义上增加了自动判定；恢复时把已完成任务的输出继承进一个新 run。仍缺的是 token/成本预算与熔断，以及协作层（提案 / 变更集 / 评审循环）。

## 宿主目录

流水线页面不读会话日志，而是读一份**派生的宿主目录**：调度器写入、通过 HTTP 提供，因此无需打开任何会话就能列出各处启动的工作。

两个存储都在 `$DSH_HOME/storages/`：

```
~/.dsh/storages/dsh_pipeline_templates.json # 模板与版本
~/.dsh/storages/dsh_pipeline_runs.json      # 跨会话 run 目录，保留最新 400 条
```

**目录是派生物，不是事实来源**：run 的完整细节仍在所属会话日志里，目录只保存身份、状态、记录下来的图（每个任务的 `depends_on`、provider）、每个任务的尝试次数与每次尝试的子会话、分类后的 `failure`、输出是否为 `restored`、run 的 `resumedFrom`、本次运行实际解析出的重试策略、每个任务的重做轮次与是否带人工门，以及每个任务的输出或错误（每个任务截断到 8000 字符）。因此：

- 删掉 `dsh_pipeline_runs.json` 只会丢目录，不会丢任何 run 的真实记录；恢复（resume）读的是会话日志，不是目录里那份截断副本；
- 启动时，上个进程留下的 `running` 行会被标记为 `aborted`，未完成任务标为 `skipped`，因为本进程里没有调度器能接手；**唯一例外是停在人工门上的 run**——它不是坏了，而是在等人，所以原样保留，下一次决定会从日志重建它；
- 目录不淘汰任何 run，直到有人显式删除。`pipeline_run` 的 `action: "delete"`（或页面）删除一个 run 并**归档**它的容器与任务会话：它们从会话列表里消失，但记录仍可读。归档用的是 DSH 自己的机制，记录不会被销毁，也可以在应用里取消归档；
- 任务文本在写入时截断，单个失控输出不会把目录撑爆。

### 目录写入的三条实现约束

都是实测发现的，改这块代码时请保留：

1. **进程内 Map 才是写入权威。** 每次改动前从存储重读会丢更新：`put` 是异步的，一串 `in_progress → done` 转换会从同一份陈旧快照出发，后写覆盖先写。现在先在 Map 里折叠，再按 run id 排队持久化，并在队列内部读取该 id 的**当前**值，而不是调用时刻的快照。
2. **只占一个路径前缀、一个路由。** Web 载体按最长前缀分发，而 Connection 传输自己在 `/api` 挂了处理器；再注册一个插件前缀（或两个重叠前缀）会与分发顺序打架——实测集合路由把详情路由挡住，`/runs/{id}` 返回 404。因此插件只声明**一个**前缀 `/api/dsh-pipeline`，其下的所有形状由它自己分发。
3. **`Connection` 的 Fetch 路由路径必须带 `/api` 前缀**，且精确路由按完整 pathname 匹配。路径里带 id 时，`webServer` 的前缀路由才是合适的工具；列表路由也统一挪到同一个前缀上，而不是拆到两个注册表里。

## 已知限制

- 没有 token/成本预算与熔断、暂停/恢复，也没有条件路由。校验节点提供的是**声明式**的输出校验与自动回退，不是通用 evaluator：判定来自模板声明的 rubric 或命令，路由来自作者声明的 cause→target。重试是可选的且有界：模板不写 `retry` 时任务只尝试一次；用尽尝试次数的任务会跳过它的下游传递闭包。与 harness_framework 的完整差距见上面的能力对照。
- 重试的每一次尝试都是**全新的子会话**，因此它无法接着上一次失败尝试做过的事情继续。需要“就地恢复”的节点必须拆成两个任务。
- 模板引用**不接参数**：所有拼接实例共享本次 run 的 `params`。两次使用需要不同输入时，只能让它们依赖不同的上游任务，或拆成两次 run。引用本身也没有整段的 retry 或人工门——被引用的任务保留自己的。
- 展开后的图是**静态**的：任务的指令可以按输入变化，但图本身不能按内容改变形状。
- 任务作为调用方根 Agent 的子会话执行，`delivery: 'caller'`：没有任何完成通知到达模型，进度只能轮询。
- 已归档的模板不在工作集里：在取消归档之前，`pipeline_run` 的 `start` 和 `pipeline_template` 的 `create` 都会以 `PIPELINE_TEMPLATE_ARCHIVED` 失败。归档之前记录下来的 run 保留其历史，仍可读。
- 进程停止时仍在 `running` 的 run，从工具读回来是 `interrupted`，且不会自己续跑；`abort`（以及启动时的目录修复）通过把剩余任务记为 skipped、run 记为 `aborted` 来收尾，这些任务会带一个 `CASCADE` 信封，所以「被停下的 run」和「失败的 run」用的是同一套失败词汇。侧栏面板读的是 projection，本身不含存活信息，因此在 `abort` 写下终态之前它仍显示为运行中。
- 目录类界面是**只读**的：能看 run 与任务输出，但没有中止按钮，也没有改写任务的入口。唯一的例外是审阅卡片上的 **Create** 按钮，它批准的是智能体已经起草好的模板——它没法自己组合出一个模板。
- 任务的子会话**不在工作区侧栏里**，这是 DSH 的规则而不是本插件的取舍：所有子智能体会话都带 `origin: 'subagent'`，工作区侧栏按来源过滤掉它们。要读某个节点的完整对话，用任务详情里的子会话链接（在主面板打开），或用右栏任务行上的 **在图旁打开**——后者在同一个右栏里另开一个窗格，任务图仍在视野里。注意主面板按钮会把右栏切到那个子会话所属的会话，所以「边看图边读会话」要看图就用右栏那个入口。
- 外部 provider（`acp`、`codex`、`claude-code`）的节点**没有本地会话**：任务在宿主机之外执行，不产生子会话记录，因此任务详情里那个链接不会出现。这不是记录漏了，是那种执行方式本来就没有可打开的会话。
- 审阅卡片属于 user-questions 的输入区，不属于本插件：插件只在它旁边加了一个 **查看任务图** 入口，而且遇到别的域发起的审阅时会隐藏。
- DAG 是渲染，不是编辑器：节点不能拖动，布局只由 `depends_on` 算出。页面上选中的模板版本是客户端状态，刷新会回到当前版本。
- 创建确认依赖 `ctx.userQuestions`（`dsh-user-questions` 服务 + 一个已连接的客户端）。无头部署或没有审阅 UI 的 profile 里，`create` 会**直接失败**而不是跳过确认——这是刻意的：模板是宿主级持久数据，静默创建比拒绝更糟。
- 待确认的草案只存在于发起确认的那个进程内存里（按 Session 暂存）。确认期间进程重启，草案就没了，模型需要重新 `preview`；已经落盘的模板不受影响。
- 预览里的 provider/preset 能力检查是**创建时**的快照。之后 profile 卸载了某个 provider，模板仍在目录里，跑到它时才在 `pipeline_run` 的启动检查上失败。
- 流水线页面上显示的任务输出是目录里截断过的那份（8000 字符），完整文本在会话日志里。
- `plugin:` 记录在会话格式迁移中是尽力保留的；run 历史不是可依赖的审计日志。
- 外部 provider（`acp`、`codex`、`claude-code`）这里只收发纯文本。唯一透传的能力选项是任务的 `model`（通过 `agentOptions`），且只给声明了支持的 provider；`outputSchema`、preset 以及其他 agent 选项都没有传。
- 插件位于 `packages/` 之外，因此不受 harness 的覆盖率、快照和文档门禁约束。

## 开发

```sh
pnpm install
pnpm build       # tsc（宿主）+ esbuild（浏览器 bundle）
pnpm typecheck   # 宿主、客户端、测试三个 program
pnpm test        # vitest：调度器、目录、路由、DAG 布局、wire 解析，以及渲染出的页面
```

测试会在 jsdom 里挂载页面并断言 DOM，因此改坏图或文案是测试失败，而不是只有截图才看得出来。`tests/render.spec.tsx` 与 `tests/pages.spec.tsx` 会打桩 UI primitives 包（它引用了 Node 加载不了的 CSS module 与 peer 包），断言结构与本地化文案。

### 文档里的图

`docs/diagrams/` 存的是文档插图，中英各一份（`lifecycle.zh.svg` / `lifecycle.en.svg`），由 `docs/DETAIL.zh.md`、`docs/DETAIL.md` 与两份 README 引用。它们是**提交进仓库的产物**：改文案时直接改对应 SVG 里的 `<text>`，不要指望某个生成脚本——图是手绘的版式，不是渲染出来的数据。几条约定：

- **一个概念一张图**，图里只用简短标签；解释留在正文，否则图会退化成截图里的密集文字。
- **中英分开**，不要在图里堆双语：中文版引用 `.zh.svg`，英文版引用 `.en.svg`。`tests/metadata.spec.ts` 会检查引用的文件存在、且语言对得上，所以把中文文档指向英文图是测试失败。
- **`docs/` 在 `package.json` 的 `files` 里**，整个目录随包发布，子目录不用单独登记；插件详情页通过 `detailImage` 解析相对路径，SVG 在允许的媒体类型里。
- 用系统里有的字体（`Noto Sans` / `Noto Sans CJK SC`）或纯几何图形，不要依赖某个特定字体才有的符号——`⤼` 就是这样被画成路径的。

> ⚠️ **更新宿主侧代码后需要重启 `dsh web`**：进程缓存了插件的 `package.json` exports 解析结果和已加载的宿主模块，而插件是通过 `node_modules` 安装的，HMR 不会重读。浏览器 bundle 会在下次打开页面时重新加载，宿主路由不会。在 profile 里把插件关掉再打开也能重新注册服务，无需整体重启。
