# 模块：db-permissions — 数据库访问权限矩阵（P3）

## 定位

在门户网关层维护**登录用户/角色 → 数据源（库）**授权矩阵。数据库查询 API Token 不使用这张矩阵：

| 能力 | 粒度 | 说明 |
|---|---|---|
| EXEC_GATES（`server/middleware/exec-gate.js`） | 模块级 | 登录用户的 admin/dev/viewer + modules 白名单，拦「执行类操作」 |
| db-proxy `allowedDbs` | 兼容字段 | 只在 `/acl` 响应中回显，不参与查询或数据源列表过滤 |
| 数据源 `readOnly` | 数据源配置 | 当前 db-proxy 对 Impala 查询显式执行只读拦截；不能视为所有引擎的通用写保护 |
| 数据库账号与引擎配置 | 数据源/引擎级 | 实际连接身份及各引擎自身配置决定数据库端能力 |
| **db-permissions 矩阵（本模块）** | **登录用户/角色→库级** | **按门户登录主体区分可访问库，网关层校验** |
| ~~写解锁 `X-Spark-Token`~~ | 已移除 | 门户写操作解锁已移除；各路由仍执行对应的 SQL 形状、用户权限与引擎约束 |

设计原则：矩阵只控制门户登录用户/角色的库、表和引擎访问；API Token 的可用范围由 Token 专用路由白名单及各引擎 SQL 形状校验决定。表规则中 `tables: null` 表示全部表，`tables: []` 表示不允许任何表。

## 存储

`server/data/db-permissions.json`（**仅文件不存在(ENOENT)**时视为无规则、不拦截；其他读取失败按损坏处理 fail-closed）：```json
{
  "version": 2,
  "userRules": [ { "user": "alice", "engineRules": [ { "engine": "*", "db": "*", "tables": null, "read": true, "write": false } ], "spark": { "read": true, "write": true }, "flink": { "enabled": true } } ],
  "roleRules": [ { "role": "dev", "engineRules": [ { "engine": "mysql", "db": "accounting", "tables": null, "read": true, "write": true } ] } ]
}
```

- **v2 规则形状**:`{user|role, engineRules[], spark?, flink?}`;`engineRules` 每条 `{engine: 'mysql'|'oracle'|'impala'|'*', db, tables: string[]|null, read, write}`。
- **`db: "*"` = 所有库**(2026-08):执行校验(`checkDbAccess`)与 ACL 库下拉过滤(`allowedDbsFor`)均识别通配;旧 `dbs:["*"]`/`dbs:[...]`(v1)加载时自动迁移为 v2(全部引擎读写 + spark/flink 全开)。
- 匹配规则：**先查 userRules（精确用户名），命中即用（覆盖角色规则，不再回退）**；未命中再用 roleRules（该用户的角色）。**匹配规则后**，若请求的 db 不在其 dbs/engineRules → 403。
- **defaultDeny 开关**（2026-08）：规则文件 `"defaultDeny": true` 时，未配置规则的**门户登录用户/角色**一律拒绝（DB/Spark/Flink 403、ACL 下拉为空）；false/缺省则无规则放行。管理页头部可切换（开启有确认弹窗）。数据库查询 API Token 不受该开关影响。
- 未配置任何规则 / 用户与角色均无规则 → 按 defaultDeny 决定登录用户放行或拒绝；admin 一律放行。数据库查询 API Token 绕过本矩阵。
- **规则文件损坏（JSON 解析失败 / 非 ENOENT 的读取失败）/ 结构非法 → fail-closed**：非 admin 登录用户一律 403（提示联系管理员修复），避免矩阵静默失效。2026-11 前 EACCES/EISDIR 等读取异常会被当成"无规则"而放行所有人。
- **表级白名单 fail-closed（2026-11）**：规则的 `tables` 为数组时，SQL 表引用提取失败（`extractTables` 返回 `null`，如 `FROM (--c ...)` 这类无法可靠识别）→ 403，不再像以前那样把 `[]` 当"没有表引用"跳过校验。
- **引擎未知 fail-closed（2026-11）**：`dbEngine()` 未命中数据源映射时返回 `null`；命中规则但引擎未知 → 403（此前退化为"任意引擎规则都匹配"）。网关会先惰性拉 `/api/db/acl` 建映射，仍失败则拒绝受限登录用户（admin 不受影响）。
- **元数据接口与表级规则（2026-11）**：配置 `tables` 白名单的登录用户调用 `/api/db/owners`、`/api/db/tables`、`/api/db/schema`（整库/schema 枚举）直接 403；`/fields`、`/ddl` 带 `table` 时按该表校验，缺 `table` 时 fail-closed；`/explain` 对登录用户做表级校验。
- **`/api/db/dbs`（2026-11）**：普通登录用户按 `allowedDbsFor` 过滤；admin 与数据库查询 API Token 返回 db-proxy 配置的数据源名列表。db-proxy 的 `allowedDbs` 只是 `/acl` 的兼容回显字段，不是生效的查询白名单。
- **Flink 读写分离（2026-11）**：登录用户的 `flink` 规则支持显式 `read`/`write`；写 SQL（多语句脚本中任一条写也算）需 `write` 权限。旧规则仅 `{enabled:true}` 视为读写均开放（兼容）。
- **异步任务归属（2026-11）**：登录用户的数据库/Spark/Flink 异步任务状态、取消与日志按提交者隔离；API Token 只开放其路由范围内的自有数据库、Spark 和 Flink SQL 查询任务状态/取消（见 `server/utils/job-ownership.js`）。
- **admin 角色一律放行**（管理特权，规则只约束普通登录用户）。

## 校验点（网关 `server/middleware/exec-gate.js` + 各 `server/routes/*.js` / `db-permissions.js`）

以下矩阵校验适用于门户登录用户；数据库查询 API Token 使用独立路由白名单与 SQL 形状校验，不调用用户/角色矩阵：

| 接口 | db 参数位置 | 登录用户的权限校验 |
|---|---|---|
| `POST /api/dbquery/query` | body | 路由内显式调用 `checkDbAccess` |
| `POST /api/db/jobs`（提交） | body | 路由内显式调用 `checkDbAccess`（状态/取消另做任务归属校验） |
| `POST /api/db/explain` | body | 路由内显式调用 `checkDbAccess` |
| `GET /api/db/owners`、`/tables`、`/fields`、`/ddl`、`/schema` | query | `app.use('/api/db', ...)` 前置中间件；owners 与整库表/Schema 枚举要求整库读取权限 |
| `GET /api/db/search/tables` | query.keyword | 返回结果按登录用户允许的数据库过滤 |
| `GET /api/db/dbs` | — | 普通登录用户按 `allowedDbsFor` 过滤，admin 全量 |
| `GET /api/spark/schema/*`、`/api/spark/{logs,status,stages}` | — | 统一 `checkSparkAccess` 读校验 |
| `/api/flink/{status,connectors,jobs,prejob/*}` | — | 登录用户统一 `checkFlinkAccess` 读校验 |

登录用户的 Spark/Flink 常规权限继续使用各自规则；Spark 可选 `writeDbs: string[]` 限制登录用户的写入目标库。数据库查询 API Token 绕过这些规则，其 Spark 写入仍受单条、限定目标库且与请求 `db` 一致的 `INSERT INTO/OVERWRITE` SQL 形状限制。字段缺省保持旧规则行为（有写权限即不限制库），显式空数组表示禁止登录用户 Spark 写库。

### 数据库查询 API Token

- 唯一 Token 密钥放在门户服务端 `config.local.json` 的 `dbQueryApiToken`；密钥只认证调用主体，不映射 admin/dev/viewer，也不转发给 db-proxy。
- Token 不使用权限矩阵：无需 `db-query-api` 虚拟角色，也不按引擎、数据源或表过滤。旧 `db-query-api` 角色规则保留在规则文件中但不再生效，管理界面不再显示或编辑该角色。
- Token 查询路由覆盖门户已集成且当前代码支持的 SQL 引擎：MySQL、Oracle、Doris、Impala、SparkSQL、SparkSession 与 Flink SQL。`GET /api/db/acl` 与 `GET /api/db/dbs` 返回 db-proxy 当前配置的数据源清单；db-proxy 的 `allowedDbs` 只是兼容回显字段，不是有效过滤条件。数据源连接配置、账号权限及引擎自身约束仍适用。
- Token 可使用关系库的只读查询、异步查询及相应元数据/执行计划接口；Spark 允许只读 SQL，以及目标库显式限定且与请求 `db` 一致的单条 `INSERT INTO/OVERWRITE`，不再受 `writeDbs` 库名单限制；Flink 只开放单条只读 SQL 查询。
- Token 仍受精确 API 路由白名单限制；异步数据库、Spark 与 Flink SQL 任务的状态/取消仅限该 Token 自己提交的任务。Flink PreJob、全局任务管理、Spark 导出、脚本管理和权限管理路由不开放给 Token。db-proxy 资源护栏继续生效；其 `readOnly` 配置目前由 Impala 查询路径显式执行，其他引擎仍以 SQL 路由策略、引擎配置和数据库账号能力为准。
- 普通登录用户/角色的数据权限、表级规则、Spark `writeDbs`、Flink 读写规则及 `defaultDeny` 仍按本矩阵执行。

## 管理 API（admin only）

- `GET /api/db-perms` → `{ code: 0, data: { userRules, roleRules } }`
- `PUT /api/db-perms` body `{ userRules, roleRules }` → 全量覆盖保存（原子写：`.tmp` + `renameSync`，文件 `0600`；每条规则校验 `{user|role: 非空字符串}` + `dbs`(v1,字符串数组) 或 `engineRules`(v2,数组且每条 db 非空) 之一，非法 400。2026-08 修复:v2 规则曾被 v1 校验误拒导致保存失败）
- 权限规则编辑器的数据库选项通过管理员专用 `GET /api/db-config/datasources` 加载，使用完整受管理数据源清单；`GET /api/db/acl` 按当前调用者权限过滤，供查询工作台等运行时选择，不用作管理员配置数据源权限的选项来源。连接清单加载失败时应显示错误，不能伪装成“无匹配数据”。

## 前端

- `src/api/db.ts`：`getDbPerms()` / `saveDbPerms(rules)`（含 `defaultDeny`）
- `src/views/admin/DbPermView.vue`（内嵌「用户管理」页「数据权限」tab，对标 `UserManageView.vue`）：
  - 两个 tab：用户规则 / 角色规则
  - **角色规则表预设角色全量展示**（2026-08）：未配置的角色也列出（带「未配置」标记），点编辑即创建；已配置但不在预设中的自定义角色追加在后
  - 规则编辑：`DbRuleEditor`（引擎/库/表/读写 + Spark 读写库范围 + Flink；库支持「所有库」`*`）；`db-query-api` 虚拟角色不再显示或编辑，旧规则保留但不生效
  - 数据源选项通过管理员专用 `GET /api/db-config/datasources` 读取；`/api/db/acl` 按当前登录用户筛选，仅用于运行时查询，不作为权限配置候选清单。连接清单请求失败时在页面显示具体错误，避免空列表被误认为没有匹配数据。
  - 头部「默认拒绝」开关（defaultDeny，开启需确认）；顶部说明匹配顺序与当前模式

## 文档与代码冲突

代码优先，但必须回写本文件与 `docs/ARCHITECTURE.md` 权限节。
