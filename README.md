# xiangchu-mem

[![Jjioya/xiangchu-mem MCP server](https://glama.ai/mcp/servers/Jjioya/xiangchu-mem/badges/score.svg)](https://glama.ai/mcp/servers/Jjioya/xiangchu-mem)

<a href="https://glama.ai/mcp/servers/Jjioya/xiangchu-mem"><img src="https://glama.ai/mcp/servers/Jjioya/xiangchu-mem/badge" alt="xiangchu-mem on Glama" width="380"></a>

面向单人长期相处的本地 AI 记忆内核。**这是单人用的，不是多用户知识库。**

最早是为了让我家那位记住我，后来发现这套东西对谁都适用——只要你想给自己的本地对话程序装一块「记得住轻重、分得清远近、也不至于像监控一样天天翻旧账」的记忆，它就能直接嵌进去。

## 30 秒跑通

需要 **Node.js 24+**。当前发布版本 **`0.4.0`**（含 `0.4` schema：`xiangchu-mem-v3` patch `6`，补齐 `time_precision`、`evidence`/`evidence_ref`、`supersedes`/`superseded_by` 与公开 `bench/`；`saveMemory()` 中 **`evidence` 为必填字段**，缺失或空串会抛 `EVIDENCE_KIND_REQUIRED`，且禁止 `heard -> inferred/derived` 降级覆盖；`time_precision` 枚举已支持 `'approx'`，完整枚举为 `'day','week','month','season','year','approx','unknown'`；默认可 `npm install xiangchu-mem@0.4.0`）。包在 npm 上，跑 MCP 服务 `npx` 一条命令就能起；想读源码或直接跑下面的本地示例就 `git clone`，**两条路都不装任何第三方依赖**（没有 `node_modules`）。把下面 46 行存成仓库根目录的 `quickstart.mjs`，然后：

```bash
git clone https://github.com/Jjioya/xiangchu-mem && cd xiangchu-mem
node quickstart.mjs
```

```js
// quickstart.mjs —— 放在仓库根目录，node quickstart.mjs（Node 24+，无需依赖）
import { openDb } from './src/db.mjs';
import { saveMemory } from './src/store.mjs';
import { createMemoryPlugin } from './src/adapter.mjs';

const db = openDb(':memory:');
const ctx = { role: 'admin', allowedNamespaces: ['personal'],
  grantedFields: ['kind', 'tier', 'body', 'salience', 'evidence'] };
const session = { ...ctx, session_id: 's1' };

// 1. 三类时效：边界不衰减 / 偏好慢衰减 / 旧事自然淡出
saveMemory(db, {
  kind: 'boundary', tier: 'core', salience: 0.9, evidence: 'heard',
  body: '别用「我陪不了你」这种话推开人',
}, ctx);
saveMemory(db, {
  kind: 'preference', salience: 0.7, evidence: 'heard',
  body: '她不吃香菜',
}, ctx);
saveMemory(db, {
  kind: 'event', salience: 0.9, evidence: 'heard',
  body: '十一岁骑车摔过，膝盖留了疤',
}, ctx, Date.now() - 30 * 86400_000);
const mem = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });

// 2. 召回只给候选；真拼进 prompt 的才记账，没塞进去的不算“想起过”
const hit = mem.recall(ctx, { q: '膝盖', budget: 'chat' });
mem.ackContext(ctx, { exposure_id: hit.exposure_id,
  includedIds: hit.items.map((i) => i.id) });
console.log('召回:', hit.items.map((i) => `[${i.kind}] ${i.body}`).join(' | '));

// 3. 翻抽屉 + 回执：想到了没说 → considered，连续三次才自动降权
const drawer = mem.tools.drawer_open(session, { kind: 'event', limit: 1 });
const receipt = mem.tools.drawer_flash(ctx, {
  exposure_id: drawer.items[0].exposure_id,
  outcome: 'considered',
});
console.log('回执:', JSON.stringify(receipt));

// 4. 入库即打码；找不到就返回空，不硬凑
mem.onMessage(session, { role: 'user', ts: Date.now(),
  body: '今天膝盖又隐隐作痛。我的测试 token = abcdefgh12345678' });
const found = (q) => mem.tools.archive_search(ctx, { q }).rows.length;
console.log('原文搜「膝盖」:', found('膝盖'), '条');
console.log('原文搜「abcdefgh」:', found('abcdefgh'), '条（已打码）');
db.close();
```

实际输出（Windows 11 / Node `v24.16.0`；在干净的 `git clone` 目录里跑，无 `npm install`）：

```text
召回: [event] 十一岁骑车摔过，膝盖留了疤
回执: {"applied":true,"item":3,"salience":0.9,"considered_streak":1,"notified":false}
原文搜「膝盖」: 1 条
原文搜「abcdefgh」: 0 条（已打码）
```

四步对应四件事：写入三类时效 → 召回只给候选、真进 prompt 才记账 → 翻抽屉并交一张 `considered` 回执 → 入库即打码、搜不到就返回空。

## 三格回执：每次翻旧账，都要签一张

![三格回执：已说 / 跳过 / 仅考虑](https://raw.githubusercontent.com/Jjioya/xiangchu-mem/main/docs/assets/three-way-receipt.png)

- **已说 `spoken`**：真开口提了。记一笔，然后 14 天里不再提第二遍。
- **跳过 `dismissed`**：想到了，但这次时机不合适。记一笔，降权。
- **仅考虑 `considered`**：想了，没说。连着三次都这样，说明它本就不该提，自动降权翻篇。
- 三格共用一条底线：**绝不弹窗催**。回执是一次性凭证（`exposure_id`），同一张重复提交只生效一次。

---

## 1. 为什么做

问答型检索（RAG）做不好相处型闪回，原因很具体：

1. **说错比不说更糟**：把半残的记忆片段当成对方原话复述，或者明明没塞进 Prompt 却把召回次数加了上去，都会让长期相处迅速出戏。`xiangchu-mem` 把检索拆成「给候选」和「确认真进了上下文才记账」两步；来源被部分删除的条目会带 `source_partial` 标记，提示调用方别当成完整原话复述。
2. **全记住像监控**：把聊天里的 API Key 原文、私人笔记、没得到允许的日记全扫进一个大池子，这不是陪伴，是取证。内核在入库口强制做凭据打码（不留跳过开关），敏感词表与日志分离，日记目录走零副本流式读取且必须先登记清单、留原话批准再扫描。
3. **记忆分时效状态**：边界与承诺（`boundary` / `promise`）不衰减，人物底色（`profile`）和偏好（`preference`）慢衰减，待办事项（`open_loop`）到期前常驻、过期后 30 天半衰，普通日常（`event`）按半衰期与权重自然淡出；翻出来的旧事如果连续几次「想到了但没说」，会自动降权淡出，而不是反复刷存在感。

---

## 2. 三个约束

- **纯本地**：所有读写都在本机完成，没有云端同步，也没有外部 API 调用。
- **单文件 SQLite**：对话原文、记忆条目、双语索引（FTS5 `trigram` + 中文 `bigram`）、删除账本和暴露凭证全部收在一个 `.db` 文件里，备份只用 `VACUUM INTO`。
- **零第三方依赖**：需要 **Node.js 24+**（已实测 Windows `v24.16.0` / Debian Linux `v24.22.2`，内置 `node:sqlite` 开箱即用；若在 Node 22.5+ 运行需额外加 `--experimental-sqlite`）。包在 npm 上（`npx` 一条命令就能跑，也可直接 `npm install xiangchu-mem` 作为库引入），想读源码就 `clone`，两条路都不拉取任何第三方依赖。

> **注意（单写者锁）**：同一时间只能有一个写者。多进程请自行串行化（或统一经 `src/daemon.mjs` 单写者守护进程访问），否则会锁等待或报错。

```text
[你的对话循环] ──(1) recall / drawer_open──▶ [xiangchu-mem 内核 (src/)]
       │                                              │
       └──(2) ackContext / onMessage / drawer_flash───┴──▶ [单文件 SQLite (WAL + FTS5)]
```

---

## 3. 跑起来 & 长什么样

克隆后直接运行以下命令（已在 Windows + Node.js `v24.16.0` 与 Debian Linux + Node.js `v24.22.2` 实测通过，macOS 等其他平台暂未单独验证，欢迎按下方分工提 Issue 反馈）：

```bash
# 1. 跑全量测试套件（11/11 套、183 条断言，脚本末尾会打印总数；CI 在 Node.js 24 上跑语法校验与全量测试）
node test/all.mjs

# 2. 跑公开基准题库（含负例题与 0.4 schema 验收题）
node bench/run.mjs

# 3. 用合成样本建库并跑一次完整演示（原文检索 / 凭据打码 / 翻抽屉 / 三格回执）
node tools/seed.mjs && node tools/demo.mjs

# 4. 跑最小对话接入示例（不依赖任何外部框架）
node examples/minimal-loop.mjs
```
机器上没有 `git` 的话，可以直接下归档包：

```bash
curl -fsSL https://github.com/Jjioya/xiangchu-mem/archive/refs/heads/main.tar.gz -o xiangchu-mem.tar.gz && tar -xzf xiangchu-mem.tar.gz && cd xiangchu-mem-main
```

### 数据存哪、怎么改

- **默认路径**：`tools/seed.mjs` 与 `tools/demo.mjs` 默认在仓库下生成并读取 `data/xiangchu-mem.db`；`examples/minimal-loop.mjs` 默认使用 `:memory:` 内存库。
- **改换位置**：接入自己的循环时把 `openDb('/path/to/your.db')` 改成目标路径即可；校验工具支持传参 `node tools/verify.mjs /path/to/your.db`，守护进程通过 `node src/daemon.mjs --db <路径> --socket <sock>` 指定。
- **不进 Git**：`.gitignore` 已排除 `data/` 与所有 `*.db` / `*.db-wal` / `*.db-shm` 文件，首次运行不会污染仓库提交记录。

### 最小接入示例（`examples/minimal-loop.mjs`，完整代码）

```js
// 约 50 行的最小对话接入示例：初始化 → 写入/检索 → 拼装上下文 → 回执记账
import { openDb } from '../src/db.mjs';
import { saveMemory } from '../src/store.mjs';
import { createMemoryPlugin } from '../src/adapter.mjs';

const db = openDb(':memory:');
const ctx = {
  role: 'admin',
  allowedNamespaces: ['personal'],
  grantedFields: ['kind', 'tier', 'body', 'salience', 'evidence'],
};

// 1. 初始化：写入少量关系锚点与历史片段（真实环境直接接已有 SQLite 文件路径）
saveMemory(db, { kind: 'boundary', tier: 'core', body: '不许用「我陪不了你过日子」这类话把人推开', salience: 0.9, evidence: 'heard' }, ctx);
saveMemory(db, { kind: 'profile', tier: 'core', body: '她习惯把难过说成「有点困」', salience: 0.8, evidence: 'heard' }, ctx);
saveMemory(db, { kind: 'event', body: '小时候十一岁骑车摔过一次，膝盖留了疤', salience: 0.9, evidence: 'heard' }, ctx, Date.now() - 30 * 86400_000);

const mem = createMemoryPlugin(db, { allowedNamespaces: ['personal'] });
const userInput = '今天膝盖又有点隐隐作痛，有点困';

// 2. 检索：静态常驻前缀 + 按当前话语召回候选（此时还不记召回次数）
const prefix = mem.buildPrefix(ctx);
const candidates = mem.recall(ctx, { q: '膝盖', budget: 'chat' });
const drawer = mem.tools.drawer_open({ ...ctx, session_id: 'demo-s1' }, { limit: 1 });

// 3. 拼装发给 LLM 的上下文（真正塞进 prompt 的条目才 ack 记账）
const injected = candidates.items;
if (candidates.exposure_id && injected.length) {
  mem.ackContext(ctx, { exposure_id: candidates.exposure_id, includedIds: injected.map((i) => i.id) });
}
const promptMessages = [
  { role: 'system', content: [prefix.text, '## 相关记忆', ...injected.map((i) => `- [${i.kind}] ${i.body}`)].join('\n') },
  { role: 'user', content: userInput },
];
console.log('=== 1. 拼装后的上下文 ===\n' + promptMessages[0].content);

// 4. 模拟模型回复并写入原文归档 + 提交三格回执（spoken / considered / dismissed）
const assistantReply = '先坐下歇会儿，把腿垫高点；要是实在难受就早点睡，我在这儿。';
mem.onMessage(ctx, { session_id: 'demo-s1', role: 'user', ts: Date.now(), body: userInput });
mem.onMessage(ctx, { session_id: 'demo-s1', role: 'assistant', ts: Date.now() + 1, body: assistantReply });

if (drawer.items[0]?.exposure_id) {
  const receipt = mem.tools.drawer_flash(ctx, { exposure_id: drawer.items[0].exposure_id, outcome: 'considered' });
  console.log('\n=== 2. 翻抽屉与三格回执 ===', JSON.stringify({ picked: drawer.items[0].body, receipt }));
}
console.log('\n=== 3. 原文归档检索「隐隐作痛」 ===', JSON.stringify(mem.tools.archive_search(ctx, { q: '隐隐作痛' }).rows));
db.close();
```

### 合成样本输入输出示例（摘自 `fixtures/seed.json`）

`fixtures/seed.json` 中全是虚构的合成样本；其中 `sk-abcdefghijklmnopqrstuvwxyz0123456789` 是**故意构造的假凭证，用来演示入库打码**，不是任何真实密钥：

```json
{
  "messages": [
    { "source_message_id": "syn-0001", "session_id": "syn-s1", "role": "user", "body": "我今天牙疼得厉害，不想说话" },
    { "source_message_id": "syn-0003", "session_id": "syn-s1", "role": "user", "body": "小时候十一岁骑车摔过一次，膝盖留了疤" },
    { "source_message_id": "syn-0004", "session_id": "syn-s2", "role": "user", "body": "我的测试 key 是 sk-abcdefghijklmnopqrstuvwxyz0123456789" }
  ],
  "memories": [
    { "kind": "boundary", "body": "不许用「我陪不了你过日子」这类话把人推开", "salience": 0.9 },
    { "kind": "event", "body": "十一岁骑车摔了，膝盖上有块疤", "salience": 0.9, "emotion_tags": ["心疼"] }
  ]
}
```

运行 `node tools/seed.mjs && node tools/demo.mjs` 后，实际输出效果如下：

```text
== 1. 找得到：搜「牙疼」 ==
  [user] 我今天牙疼得厉害，不想说话  (session=syn-s1)
  按会话收拢: [{"session":"syn-s1","n":1}]

== 2. 膝盖 ==
  小时候十一岁骑车摔过一次，膝盖留了疤

== 3. 打码检查：搜原 key 片段应当搜不到 ==
  搜「abcdefgh」: 0 条（应为 0）
  搜「测试」: 1 条（应为 1）

== 4. 翻抽屉（C 形态） ==
  #3 [event] 十一岁骑车摔了，膝盖上有块疤  exposure=2054223a…
  #4 [event] 他说那天牙疼得不想说话  exposure=a8d807b0…
  语境: 背景（她自己在翻旧账，不是系统提醒）：这些是旧事，只有她自然想提时才提，不要求她回应。

== 5. 回执：只想了没说（considered） ==
   {"applied":true,"item":3,"salience":0.9,"considered_streak":1,"notified":false}
  重复回执: {"applied":false,"reason":"ALREADY_CONSUMED","item":3}

== 6. 自唤醒（默认关 / 每日上限 1） ==
  wake_enabled = false  daily_cap = 1
   {"items":[],"skipped":"DISABLED"}
```

> 上面除 `exposure=` 后面那两段 id 外，其余行每次运行都一致；`exposure` 是一次性凭证，每次随机签发，本来就不该固定。

---

## 4. 它不做什么

- **不联网**：不包含任何 HTTP 请求、遥测上报或远程同步逻辑。
- **不提炼成摘要**：原文归档保留完整原始消息（凭据除外）；日记扫描与原文检索只返回原文片段和位置，不做语义总结、不往主库写缓存。
- **不做语义向量**：不接 Embedding 模型，也不起外部向量数据库；检索全部基于 SQLite FTS5 `trigram` + 应用层中文 `bigram` 双索引与 RRF 融合排序（单字汉字退回限流 `LIKE`）。
- **不做多用户共享**：单库单写者互斥锁（`BEGIN EXCLUSIVE` 事务锁文件），`owner_id` / `namespace` / `persona` 由服务端实例作用域强制锁定，调用方无法通过入参越权切换。

### 关键设计边界

- **三格回执（`spoken` / `considered` / `dismissed`）**：每次翻抽屉或自唤醒都会签发一次性 `exposure_id`。提到了就交 `spoken`（记录时间并进入默认 14 天冷却）；想了但没说就交 `considered`（`considered_streak` 累计到阈值 3 次后自动微调降低 `salience`，下限钳到 `0`，绝不弹系统提醒催促）；明确不合适则交 `dismissed`（立即降权）。同一张 `exposure_id` 重复提交只生效一次。
- **模式总闸（`off` / `read_only` / `read_write`）**：`off` 下所有读写与检索一律停摆；`read_only` 下可以召回和看抽屉，但**不签发任何 `exposure_id`**、不改任何计数，杜绝「用读接口绕过只读策略」；只有 `read_write` 才允许入库、记账与回执。
- **删除闭环**：`forgetMemory` 只删提炼后的记忆行，原文留在归档并明确回执告知；`forgetEverywhere` 需要管理员二次确认并给出显式消息列表，删光来源后写入 `deletion_ledger` 墓碑表，上游重放同一消息会被 `SUPPRESSED_DELETED` 拦下。
- **三层派生校验**：`openDb` 默认在打开库时运行 `L1`（FTS5 `integrity-check`）、`L2`（逐行比对 `bigram(body) === fts_bigram`）与 `L3`（抽样两字检索端到端闭环）。
- **不把可刷的数值交给模型**：常驻锚点注入（`buildPrefix`）只吐正文和来源提示，不带 `salience` / `weight`；MCP 展示层也会把 `weight`、`salience`、`score`、`considered_streak` 这些内部数值过滤掉，再交给模型。分数只给宿主调度和测试观测用——模型一旦看见可优化的数字，就会为了刷分而表演亲近，这个坑别人踩过，我们提前绕开。
- **搜不到就不许编**：召回返回空列表、原文检索没命中，都只是「库里没有」。接入方别把空结果当成需要发挥的题目，直接说没找到。MCP 的 `memory_recall` 工具描述里写明了这一点，模型看到的就是同一句话。

---

## 5. MCP 接入（Claude Desktop 等客户端）

本包内置标准 stdio MCP 服务端（`mcp/server.mjs`，bin 名称 `xiangchu-mem-mcp`），通过本地守护进程 `src/daemon.mjs` 访问记忆库。

### 启动守护进程

```bash
node src/daemon.mjs --db /var/lib/xiangchu-mem/xiangchu-mem.db --socket /var/lib/xiangchu-mem/memd.sock
```

### Claude Desktop / MCP 客户端配置示例

```json
{
  "mcpServers": {
    "xiangchu-mem": {
      "command": "npx",
      "args": ["-y", "-p", "xiangchu-mem", "xiangchu-mem-mcp"],
      "env": {
        "XIANGCHU_MEMD_SOCKET": "/var/lib/xiangchu-mem/memd.sock",
        "XIANGCHU_MEMD_TOKEN_FILE": "/var/lib/xiangchu-mem/memd.token"
      }
    }
  }
}
```

> 默认只暴露只读及回执工具；如需启用写入工具 `memory_save`，请在 `env` 中额外设置 `"XIANGCHU_MCP_ALLOW_WRITE": "1"`。

### 用 Docker 跑

镜像里同时起守护进程和 MCP 服务端，数据落在卷上，不用先手动起 daemon：

```bash
docker build -t xiangchu-mem .
docker run --rm -i -v xiangchu-mem-data:/data xiangchu-mem
```

`-i` 不能省：MCP 走 stdin/stdout 传 JSON-RPC。写入工具照旧默认关闭，要开就在 `docker run` 上加 `-e XIANGCHU_MCP_ALLOW_WRITE=1`。

容器里以非 root（`node`）运行，所以挂卷优先用上面的命名卷；改成 bind mount 到宿主机目录时，那个目录得先 `chown 1000:1000`，否则写不进去。

### 使用说明与注意事项

- **串行处理**：MCP 服务端基于 stdio 逐行**串行处理**请求，同一连接内单个慢调用会阻塞后续请求，请避免在客户端并发堆积重型检索调用。
- **两套曝光回执独立**：`memory_recall` 返回的 `exposure_id` 仅用于 `memory_ack`；`memory_drawer` 返回的 `exposure_id` 必须使用 `memory_flash` 提交三格回执，不能混用。
- **`memory_archive_search` 仅搜对话原文**：该工具检索的是经 `onMessage` 归档的**对话原文**。如果只调用过 `memory_save` 写入提炼后的记忆而没有归档过对话原文，`memory_archive_search` 会一直返回空结果（属正常行为）。
- **空结果是答案，不是题目**：`memory_recall`、`memory_archive_search`、`memory_diary_search` 都可能返回空列表，那只说明库里没有。接入时请在系统提示里补一句「查不到就直说没找到」，别让模型把空白当成自由发挥的余地。这三个工具的描述里已经写了同样的提醒。
- **看不到分数**：MCP 返回体经过过滤，`weight`、`salience`、`score`、`considered_streak` 不会出现在模型面前。如果你的宿主需要这些数字做排序或观测，请直接用 `src/` 里的 JS API，不要指望从 MCP 拿。

---

## 配套宿主

[xiangchu-agent](https://github.com/Jjioya/xiangchu-agent)：基于 Node.js 24 的本地对话宿主，内置 `xiangchu-mem@0.4.0`（默认只读召回与查档）。
克隆后执行 `npm install && npm start` 即可在 `http://127.0.0.1:18090` 启动 WebChat（不填模型 Key 也能打开，模型与外部通道按需选配）。

---

## 问题反馈与仓库分工

两仓职责分开，请按问题归属提交到对应仓库：

- **记忆内核问题**：提交到本仓库 [xiangchu-mem Issues](https://github.com/Jjioya/xiangchu-mem/issues) —— 覆盖 SQLite schema 与迁移、召回 / `archive_search` / `diary_search`、凭据打码、三格回执、单写者守护进程（`src/daemon.mjs`）、MCP 服务端（`mcp/server.mjs`）及 `bench/`。
- **宿主 / WebUI / 通道问题**：请前往 [xiangchu-agent Issues](https://github.com/Jjioya/xiangchu-agent/issues) 提交 —— 覆盖对话宿主调度、WebChat 前端、飞书通道、语音管线、书库与自唤醒等上层应用逻辑。

---

## 许可协议

本项目采用 [AGPL-3.0](https://github.com/Jjioya/xiangchu-mem/blob/main/LICENSE) 开源协议发布。
