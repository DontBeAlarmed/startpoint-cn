# 全表列语义字典（master-dictionary）

状态：基座已建成（2026-10-26），418 表全量字典 + 守卫 + 生成器

## 1. 这是什么、解决什么

服务端对客户端内容表曾长期采用"按需裁剪 + 手工转写"，发生过三类失效：

| 失效形态 | 实证案例 |
|---|---|
| **丢列**——转换层静默丢弃列，服务端从不知道存在 | boss_battle_quest 的 viewable_need_quest 前置链（124 列只携带 ~13），跳关缺口由此而来 |
| **手抄值漂移**——键知道、值抄错 | config.json 累计 40 处错值（星碎片/玛纳上限小 10 倍、boss boost 上限 3/10 vs 官方 30/20、疯狂扭蛋上限 999 vs 50、新手倍率 1 vs 1.5） |
| **列义无字典**——位置索引裸奔，无机器可查的列名映射 | 转换器与救援计数里的 row[2]/row[7]/row[11] 魔法下标 |

本基座把客户端**权威列字典**（`wf-cn-client-as3-20261014/scripts/pinball/master/generated/*Values.as`——每表一个，字段声明序=列序，构造器逐列写出解析表达式）全量收割为服务端可查的 JSON 字典，配守卫测试防回归。

字典里的列有两个来源：

- **具名字段**：Values 类的 `public var` 声明，列在字典里按声明序排列；
- **结构字面量列**（列上标 `binding: structure-literal`，并列出全部路径 `paths`）：客户端的动态记录与枚举载荷写成 `"键名": XxxValues.parseAtN(param1)`，由静态函数 `parseAtN` 逐列解析。构造器里的键是行级列，名字即键名（`battle_rank_b_time`）；静态函数里的键是所在列的子列，名字为 `父路径.键名`（`battle_enemy_condition_1.strength`）；同一键名绑到多个列号时追加 `@列号`（`amount@8`、`amount@14`）。这类列的名字与列号都是客户端原文，不经推断。

## 2. 产出物

| 产物 | 位置 |
|---|---|
| 表主清单（418/423 boot 映射 + 三源对照 + 裁剪率） | `tools/master-dictionary/inventory.json` |
| 每表列字典（列号/名称/解析规则/抽样统计/状态标记/权威来源） | `docs/master-dictionary/<table>.json` |
| 生成器（幂等，重跑一字节不差） | `tools/master-dictionary/generate.cjs` |
| 表名别名（服务端↔客户端命名差异，如 mission_regular↔regular_mission） | `tools/master-dictionary/aliases.json` |
| 服务端 bundle 键名别名（含分类标记） | `tools/master-dictionary/bundle-key-aliases.json` |
| config_iosbundled 权威 fixture（APK 解码 CSV + 解码方法） | `tools/master-dictionary/fixtures/` |
| 守卫测试（完备性审计/值漂移/字典完整性/幂等） | `tools/master_dictionary.test.cjs`（quick:runtime） |

## 3. 状态体系（每列必居其一）

- `server-used`：服务端 bundle 携带该字段（按 camelCase/snake 键名，或 `bundle-key-aliases.json` 登记的别名匹配）
- `client-only`：客户端消费、服务端当前不携带——**激活场景的候选清单**
- `always-empty`：CN 1.4.54 全表 (None)/空（如 boss 表 viewable_need_quest_2——本版本未启用第二前置）
- `unknown-semantics`：超出客户端读取上界（param1 最大索引）的尾巴列——客户端也不解析
- `unparsed-fragment`：Values 构造器存在反编译未还原片段，如实标记不猜

bundle 键名分类标记（`bundle-key-aliases.json`）：`__server-derived__`（服务端计算字段，如 availableFromMs、由若干列拼成的容器键 `rewards`）、`__server-only__`（服务端自带、不读客户端列的键：如 support_url；客户端表里没有对应列、服务端为统一结构恒置 0 的键，如塔楼关卡的 rank time；以及 practice_quest 这种手工维护的静态内置资产）、`__cross-table__`（值取自别的表，现只有 character_election 的 keywordIds——取自 encyclopedia 的行键）。

别名的键可以是裸键名，也可以是键路径（`rewards[].id`、`userCost.amount`；数组段记作 `[]`，行主键段不记），路径别名优先于裸键名——`rewards[].id` 与 `costs[].id` 是不同的列族。别名的目标可以是单个列名、列名数组（服务端把 N 个同构槽位归一化成数组键时，如 `rewards[].kind` ↔ `reward1_kind … reward6_kind`），或上列三个分类标记；带 `@列号` 的列名照常可作目标。登记别名的证据是列号相等：服务端转换器读的列号，等于客户端 Values 构造器里读同一列号的那个键或具名字段。行主键（纯数字，或数字用下划线拼成的复合键）与顶层的 `id`/`player_id`/`version`/`_comment` 不审计；嵌套在奖励条目里的 `id` 是携带字段，照常审计。

## 4. 激活工作流（遇到新内容需求时）

1. **查字典**：`docs/master-dictionary/<table>.json` 找目标列（名称/列号/解析规则/抽样值域）；
2. **扩转换器**：在 `src/content/converters/` 增加该列的读取与产出（列号以字典为权威，不再手数下标）；
3. **翻状态**：重跑 `node tools/master-dictionary/generate.cjs`，该列自动从 client-only 变 server-used；服务端若以别名携带该列，先把别名登记进 `bundle-key-aliases.json`；注册表计数与守卫随提交更新。

实证案例：R-G04 领主战参加门即第一次完整走通（查 viewable 列 → 派生 join-gate 表 → 状态翻转）。

## 5. config_iosbundled 解码方法（特例权威）

CDN `orderedmap/config/config.json` 是 3 字节空表——config 真值在 **APK 内置 bundle**：

```
apk/com.leiting.wf.apk
  → assets/bundle.zip
    → production/android_bundle/20/18bd1c45a711780cd9318d786927e8457c5b0  (213B)
      = 4B 小端长度头 + 两个 zlib 流；第二流解压 = 逗号分隔 CSV（52 值）
列序权威 = ConfigValues.as 构造器的 param1[N] 声明序
```

解码结果固化在 `fixtures/config_iosbundled.csv`；值漂移守卫据此对 `assets/config.json` 全键对账（两轮共修 40 处，不得回退）。

## 6. 边界与未覆盖

- 5 表未入清单（合法 unresolved）：gacha_odds 族 4 张是**动态路径模板**（`master/gacha_odds/{oddsId}.orderedmap`，服务端已有专门的动态源定义）、scenario_command 走独立加载器；
- 字典记录的是**客户端如何解析**（列名/类型/规则）；"这列业务上什么意思"仍需结合消费点代码——抽样统计（distinct/int 范围/(None) 占比）是辅助线索；
- wf-assets-cn 视图版本 1.4.54；内容版本升级后重跑生成器即可刷新抽样与 always-empty 判定；
- 补全版源码存在少量 §§ 未还原片段，涉及表标 `unparsed-fragment`；
- 生成器输入按相对路径定位（`../wf-cn-client-as3-20261014`、`../wf-assets-cn/orderedmap`），只有主检出布局下可得：CI 与 `.worktrees/` 下幂等守卫显式跳过，重跑字典与该守卫须在主检出布局执行；
- 完备性审计覆盖清单内全部 83 张有内置资产的表——审计对象按"仓库里有没有 `assets/<表>.json`"得出，新增内置资产自动纳入；另含不在清单内的 config、mail 与三张任务表（mission_regular、mission_daily、mission_event）。其中 57 张登记了键名别名，其余只带行键或键名与字典列一一对应。
- 完备性审计的对象是仓库内提交的 `assets/*.json` 快照；部署时由 content sync 按现行转换器重新生成。快照可能落后于转换器——`treasure_shop.json` 是 2026-07 的产物，比现行输出多一个 `userCost.id`（代价货币的道具 id，属 price 列族，已照此登记）。`practice_quest.json` 不是内容转换器的产物——仓库里没有生成它的代码，它是 2026-06-12 随提交直接加入的静态表（98 行、15 种取值模板），各键都不读客户端列，别名按 `__server-only__` 登记。
- **生成器有一处已知缺陷——具名字段的列号靠推断，会错配；结构字面量列的列号是客户端原文，可直接引用。** 具名字段经局部变量间接绑定时，列号按"字段赋值之前最近一次 `_locN_ … param1[N]`"推断，找不到时退到"赋值块里最小的列号"，两种情形都会错：前者在局部变量被复用时出错（world_story_event_boss_battle_quest 的 battle_enemy_condition_3/4/5 记为 80/82/84，实际是 78/80/82；solo_time_attack_event_quest 的 start_time/end_time 记为 7/8，实际是 6/7），后者把构造器后段的一组字段一并归到字面量区里最小的那个列号（ability 的 trigger 与 awake_kind 都记在 4 列，而 4 列是 `level`；boss_battle_quest 的 is_both_boss、both_boss_hidden、battle_assist_character(_2) 都记在 56 列，而 56 列是 `item_ids`）。补收割字面量列后错配的规模可见：89 个类里都有具名字段落在某个字面量列的列号上，共 200 个；166 张表有多个具名字段共用同一列号（其中一部分是枚举判别列的合法共用）。键名别名按**列名**登记，不受列号错配影响。
