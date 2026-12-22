# RAG TODO(v193 起的单一真值清单)

> 维护规则:本文件是 RAG 线待办的唯一清单。每项完成后移入文末"已结案"并附裁决证据;
> 被否决的方向留在"已否决"永不删除 —— 它们是挡未来重复提案的判例。
> 所有数字均为实测(评测台/重放台产出),引用时不需要复测。

## 定位判决(2026-08-12 设计复查定稿)

RAG 分三层,三层的正解不同:

| 层 | 语料性质 | 判决 |
|---|---|---|
| **wiki** | 小(61 页/4.2KB 均)、事实型、编译 WHY | 检索已到顶(gold 100% 进 top-20),停止调参;投入转向**返回粒度与全量化** |
| **memos** | 大(150 篇/最大 55KB)、讨论型、RAW | 检索优化主战场:33.3pp headroom(18.5 排序 + 14.8 候选) |
| **运行时记录**(新) | 结构化、高重复模板 | **不用向量**。结构化台账 + 字段查询;词法只管自由文本字段 |

---

## T2|运行时记录库 —— ✅ 已落地为 records.db 的投影(2026-12-22),余一项

**裁决:不建 JSONL 台账。** 原案(2026-08-12)是 `agent_end` 时把各店 join 成一份 append-only JSONL;
此后记录面收口,records.db 自 v232 起是唯一记账真值,原案点名的来源也已变(evaluation-verdicts 退役,
session-trace 并入 records)。再落一份「终态汇编」就是第二真值:要么与 records.db 漂移,要么得写对账。
故 T2 的意图全部以**只读投影**实现,现算不落盘;代价是每次查询要扫一遍 run 事件(合成库 5000 合约约 0.3 s,
按真实规模复核)。落地内容见「已结案」。

- [ ] **记录面还没有来源的字段**(投影里没有这些列,不编):token 用量、provider fallback 过程、E-code、
      检索降级标记、交付物清单(现只有 `collected` 与期望核对数)、automation 轮次。
      要哪项就在对应生命周期时刻的事件 payload 里加键(范式:`collected` 的 model/provider),投影加一列即可。

## T3|memos rerank —— ✅ 空间已认证(2026-08-12),待生产化选型

**RAG 线首个统计认证改进**:n=76 配对,基线 r@1 26.3/@10 68.4/MRR 0.4030 → rerank(qwen3:8b
离线 oracle)r@1 **57.9**/@10 80.3/MRR **0.6503**。ΔMRR +0.2472 = 2×MDE(0.127),
Wilcoxon p<1e-4,池内救回 10/14、lost 1。6/84 例判官无法产出合法排序被排除(按能力非按结果)。
- [ ] **生产化(待用户拍板,新依赖决策)**:qwen3:8b 单次 1-3.5min 只能当 oracle;内联需
      gte-multilingual-reranker-base(0.3B ONNX 纯 Node,CMTEB-R 74.08 > bge 72.16 > Qwen3-R 71.31),
      要引 @huggingface/transformers + onnxruntime。
- [x] indexPath 前置(4edaab6)| 测量台 + 实跑加固(54acf61, b0d180d)

## T4|IDF 词法腿 —— ✅ 已接线并启用(2026-08-12,判断型切换)

接线 d45129d:代码默认 existence 逐字节等价(parity 18 例冻结锚点);**运行时已翻
`watchdog.wikiRag.lexicalScoring="idf"`**(openclaw.json,不进 git,换机需手工同步;回滚=删键)。
证据等级(固化在代码注释):方向为正/机制成立/**统计未认证**(memos Δ+0.040 p=0.089、
wiki Δ+0.056 p=0.125,MDE 均大于效应;分级降 sd 路线已证伪)。差分验证:idf 与 existence
输出不同、auto 跟随配置、词法分带小数。踩坑记录:探针传字符串曾静默落到读配置 → 已加字符串速记。

## T5|headingPrefix × 同源上限 —— 网格已测(2026-08-12),组合正向但未认证,ship 待拍板

影子索引网格(memos 84 例,同语料快照内部对比):基线(off/N=0)r@1 25.6/@10 67.1/kwCov 66.5/dup 22.9%
→ **组合格(on/N=1)r@1 29.3/@10 75.6/kwCov 70.1/dup 1.4%/S-Rec 0.483**。
互补机制被完整兑现:面包屑单独用 dup +9.8pp(预言的副作用),cap 单独用 kwCov −3.1,组合互抵。
代价:ghost 0.73→0.82(面包屑同样帮过时页)。配对检验 Δ+0.037 < MDE 0.105,p=0.176 →
证据等级与 T4 同:方向为正/机制成立/统计未认证。
- [ ] **ship 待拍板**:要生产化需 per-KB chunking 配置(T6)+ 生产重嵌 + 作废重放缓存;
      `result-diversity.js` 因此有了消费者(chunkctx 驱动),wire-or-delete 判 keep。

## T6|结构债(小、明确)

- [ ] 休眠开关 wire-or-delete:`result-diversity.js` 绑 T5 裁决;`rag-graded-eval.js`/`rag-stats.js`
      归评测工具面(尺子,合法保留)。
- [ ] `mid` 片 12 题(备忘录 41-80)补对抗审查后入集。
      **阻塞(2026-12-22 核)**:语料 `use guide/` 不在本仓(未入 git),对抗审查没有原文可对;
      要在持有备忘录原文的机器上做。

## 评测规矩(现行,T7 定,2026-12-22 落进代码)

- **评测集分两种角色**,写在 fixture 的 `role` 字段:`ruler`(memos 84 例)可作 A/B 裁决;
  `regression_guard`(wiki 24 例)只抓退步 —— gold 覆盖 100%,McNemar 最小 p=0.5,测不出任何改进。
- **证据分级**由 `rag-stats.classifyEvidence` 判,评测脚本统一用 `formatEvidence` 打印,不各写各的措辞:
  `certified`(|Δ| ≥ MDE 且主检验显著)/ `directional`(其余有方向的情形:报方向 + MDE,
  **采纳须附机制论证并原样标注等级**)/ `none` / `guard_only`。p 显著但 |Δ| < MDE 不升格为认证。
- **ghostHitRate 是健康度监控量,不是门**:看同一评测集上的走势(`inspect.knowledge_health`,
  `kb-eval.js` 每跑一次记一个点),升高 = 过时页正变得更容易被检回。

## 已否决(判例,附实测/来源;新提案先对表)

扩宽候选集(实测全线负,k=60/wide=40 是一对)| MMR(同源核 AUC 0.66,cap 等效省 3 倍)|
向量库迁移(4094×1024 毫秒级,算术)| GraphRAG/知识图谱(账单在人侧)| 语义/LLM 切分(三方复现否)|
LLM 自由改写(FiQA −9.0%)| LLM 生成 gold(rerank+评测同模型 τ=−0.40)| 自动记忆巩固
(效用跌破无记忆基线;write-once+人工编译正是文献推荐配置)| late chunking(qwen3 last-token
pooling 物理封死)| contextual retrieval(违反本地跑;官方数字无独立复现)| 照 MTEB 换嵌入模型
(榜单已烂;自测 +37.5pp 比榜单可信)| jieba(bigram 与分词效果相当,零依赖不换)

## 已结案

- v183 切分器四缺陷 + 摄入侧脱敏 | v184 memos 评测集建立 | v186 检索 FC 工具全 agent 派发 +
  memos 降级出 grounding | v187/188 sourcePath 统一 | v192 测量基础设施(重放台/统计尺/MDE)
- 分级相关性路线:**已证伪归档**(降 sd 同时降效应,净变差)—— 标注保留(65 例)供 nDCG 视角,
  但不再作为"解锁 IDF 认证"的路径。
- **T6 wiki 双入口收敛**(2026-12-22):`searchWiki`/`searchWikiVector` 删除,检索唯一入口
  `searchKb("wiki")`,建库唯一入口 `buildKbIndex("wiki")`(开机 reindex 与 `apply.wiki_reindex` 都改走它)。
  证据:`tests/wiki-single-entry.test.js` —— 检索消费者逐个断言 + 源扫描(`lib/knowledge` 之外零直调)。
- **T6 种子 spec 死字段**(2026-12-22):`sources:["wiki"]` 删除;概览面 `sources` 仍输出数组(wiki 为空)。
- **T1 wiki 全量工具化**(用户 2026-08-12 拍板;2026-12-22 实施)
  - `search_knowledge` 对 wiki 命中返回**整页全文**(`content`),多个命中块同属一页只算一条,次序 = 首个命中块的名次;
    用户库维持 500 字摘录(`excerpt`)。零重嵌、零新索引。归并后页数可少于 topK,**刻意不回填**
    (加宽有害,见下条 A5 副产物)。索引陈旧(页已删)时退回该块摘录。
  - 整页直取入口 = 新 FC 工具 `read_wiki`:不带 path 列页,带 path 取整页。越界防护是**白名单精确匹配**
    (path 只与枚举出的页表做全等比较,从不参与拼路径),整页出口与索引同样脱敏。
  - 顺带修:planner 的角色白名单漏列知识工具 —— `tools.allow` 点了名却每次被 before_tool_call 拦下,
    "所有角色可用"此前不成立。
  - 证据:`tests/wiki-pages.test.js`(`..`/绝对路径/其它盘符/UNC/目录链/反斜杠/NUL 全部取不到)、
    `tests/knowledge-toolface.test.js`。**待测**:整页返回对答案引用/kwCov 的实际增益需 ollama + 真 agent,
    本机未测;依据仍是下条的 2026-08-12 数据。
  - **换机/存量部署需手工**:`openclaw.json`(不进 git)各 agent 的 `tools.allow` 加 `read_wiki`,模板已带。
- **A5 裁决**(2026-08-12,72 调用实测):fullwiki 引用@1 75.0→83.3(+8.3pp)、kwCov +10.4、
  零"说不足",但 **n=24 的 MDE=0.33 是效应的 4 倍(测不出)且成本 88×**(46,099 vs 522 tok/次)
  → **不切,wiki 检索线保留,grounding 维持 top-4**。副产物(有价值的负结果):
  retrieval12 全面差于 retrieval4(引用命中 66.7 vs 79.2)—— grounding 加宽有害,与扩池实测同构。
  依据:wiki 页均 4.2KB/最大 10KB(2026-08-12 实测);chunk 过碎病因是缺语境(独立复现:命题化
  切分差 15-27%),整页返回直接治;检索本身零 headroom,不值得再动。
- **T7 评测规矩修正**(2026-12-22):规矩正文见上文「评测规矩(现行)」。
  - wiki 24 例退役为守卫:fixture 声明 `role`,`kb-replay paired`/`kb-rerank-ab`/`kb-longctx-probe` 对它只打印
    「不作裁决」;召回地板(recall@10≥0.85 / @5≥0.65 / MRR≥0.5)照旧守门。
  - 证据分级规则复现了本文件既有三次人工判级(T3 认证、T4/T5 方向性),锁在 `tests/rag-stats.test.js`。
  - `ghostHitRate` 健康度:`lib/knowledge/knowledge-health.js` 由运行历史派生走势(降级 run、标注数不同的 run 不可比,剔除);
    运行历史改为**每评测集**各保留 100 条(原为全局 100 条,一轮 memos A/B 就能冲掉 wiki 的走势)。
    wiki 集此前 0 条 ghost 标注 = 监控恒为 null,现标 2 条,依据是被标页页首自述已被取代(测试锁住该依据)。
  - **待测**:wiki 的 ghostHitRate 首个基线点需 ollama,本机未测(`node scripts/kb-eval.js wiki` 即记点)。
    2 条标注粒度很粗(一次变动 = 50pp),页面被取代时应随手补标。
- **T2 运行时记录库**(2026-12-22):裁决与余项见上文 T2。
  - **前置边界**:自述只走既有 `submit_output`(加可选 quality/fidelity 1-5 分、assumptions/blockers/deviations),
    不另开协议;只进 `declared` 事件,**不写进 `submittedOutput`**,判定面看不见 —— 系统观察,不听自述。
    `closed` 事件补 `source` 与期望核对数,「系统实测」这一侧才有数可比。
  - **投影** `lib/record-plane/run-ledger.js`:一行 = 一个 (runId, contractId),字段表带版本,每字段标
    `system` / `agent` / `derived`。测试合成的合约整份剔除。
  - **查询面** `inspect.run_ledger`:过滤 / 排序 / 分组分位数 / 可复现的分层抽样(各层等额,稀有层抽得到,
    层大小一并返回)。写错字段名、类型一律抛错:这里的指标是过滤正确性,不是召回。
  - **健康指标** `inspect.run_health`:自评与实测的偏差按 agent 累积。只在平台真的量过的轮次比
    (期望核对命中率;交付物核对不过 = 0);「有非空产物就算完成」不算测量,没量过报 n=0,不当成零偏差。
    周快照同函数按 agent × ISO 周现算,不持久化(records.db 只增不删,历史周随时重算得出)。
  - **自由文本库** `run-notes`:`apply.run_notes_reindex` 导出 → 首跑登记为普通用户库(scope:agent 绑 operator,
    temporal,metadataRules 提 runId/agentId/time)→ 建索引。新增 KB 参数 `lexicalOnly`(不嵌入、检索不走向量、
    不算降级),其它库默认关。**不跑就不存在**;跑过之后它会进 operator 的 grounding 预注入(与 wiki 名次交错、
    分走 top-4 的位置),且内容是各 agent 的自由文本 —— 上线前先看这两点能否接受,不接受就删库只用按 kbId 检索。
  - 为什么不用向量:运行记录是同表单高重复模板,嵌入空间塌缩(wiki 仅「兄弟 section 相似」dupSlotRate 已 48.8%);
    提问九成是过滤 / 聚合 / 抽样,结构化查询的过滤正确性由类型保证。
  - **待测**:真实 agent 会不会填自评、填得准不准,需上线后看 `inspect.run_health` 的 `calibration.selfReported`。
    旧合约没有 `source` / 自评,相应列为 null。
