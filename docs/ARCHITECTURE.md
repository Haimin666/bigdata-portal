# bigdata-portal 总体架构

> 本文档是项目的**活架构**(authoritative)。任何模块结构/数据流/API 变更,必须先更新本文档再改代码。

## 1. 总览:三层架构

```
┌────────────┐   HTTP/HTTPS    ┌──────────────────────────────┐
│  浏览器     │ ──────────────▶ │  Node 网关(Express, :3000)   │
│  Vue3 SPA  │                 │  server/ 装配器+中间件+路由模块  │
└────────────┘                 └──────┬─────────────┬─────────┘
                                      │ API 转发     │ 反向代理
                     ┌────────────────▼───┐   ┌─────▼──────────────┐
                     │ db-proxy(FastAPI   │   │ 集群/子应用直连      │
                     │  :8756, 客户机)    │   │ RM/NM/DS/StreamX/    │
                     │ MySQL/Oracle/Impala│   │ Jupyter/OMD/Stingray │
                     │  Spark/Flink 引擎  │   └─────────────────────┘
                     └────────────────────┘
```

- **前端**:Vue3 SPA(编译产物 `dist/`,由网关 serve,`docker` 多阶段构建)
- **网关**:Node Express,聚合三类能力 —— ① 本平台 API(auth/theme/users/db/scripts/ds-deps/spark/flink)② 反向代理(子应用 iframe、YARN 页面重写代理)③ 静态托管(dist)
- **数据服务 db-proxy**:Python FastAPI,部署在能直连数据库的客户机(`hadoop-task-3`),Spark SQL 支持 Beeline/HiveServer2 Spark Thrift 与历史 YARN client PySpark `SparkSession` 两种通道,Flink 保留内嵌引擎;门户不直接连库

## 2. 前端架构

### 2.1 目录结构

```
src/
├── main.ts             # 入口:主题初始化 + 加载管理端主题覆盖
├── App.vue             # 根组件
├── router/index.ts     # 路由:原生页面同步占位路由 + 菜单驱动的 subapp 占位路由
├── layouts/            # 门户壳
│   ├── MainLayout.vue      # 侧栏 + TabStage
│   └── components/
│       ├── SideBar.vue     # 菜单(enabledModules 白名单 + 角色过滤)
│       ├── TabStage.vue    # 多 tab 常驻池(v-show 保状态,关闭才销毁)
│       └── SubAppView.vue  # 子应用 iframe 池
├── views/              # 业务视图(见模块文档)
│   ├── credit-dictionary/ # 征信接口模型与代码字典(静态只读)
├── store/              # Pinia:auth.ts(会话/角色)、yarn.ts(应用列表/RM 选择)
├── api/                # 后端封装:auth/db/ds/dsDeps/hdfs/yarn
├── utils/theme.ts      # 深浅主题 + 管理端主题覆盖注入
├── styles/             # variables.scss(双主题 CSS 变量)/ index.scss(全局)
├── components/         # 通用:PageHeader/TableToolbar/StateView/StatusBadge 等
├── config/menu.ts      # 静态菜单表(驱动侧栏 + subapp 路由 + 角色过滤)
├── data/credit-dictionary.json # 征信工作簿导出的静态数据快照
└── types/              # TS 类型
```

### 2.2 关键机制

- **tab 常驻池**:`TabStage` 用 `v-show` 保留所有打开过 tab 的组件状态(iframe 池保留子应用滚动/登录态),关闭才销毁;原生路由使用同步空壳立即完成导航，实际视图由 `TabStage` 从 `nativeViews.ts` 的 `defineAsyncComponent` 加载，菜单 hover 预热同一 chunk，超过 200ms 未加载时显示 `ViewLoading` 骨架。这样 Vue Router 不会提前等待同一页面 chunk，静态引入也不会把 G6/Monaco 等重依赖拖进首屏。tab 支持拖拽排序(顺序随 `sessionStorage` 持久化),右键菜单动作经 `TabStage` 透传给 `MainLayout`
- **tab 交互**:`SubappTabs` 提供刷新、关闭当前、关闭左右侧/其他 tab 的上下文操作;操作只改变内存中的常驻池,不改变页面内容区尺寸
- **列表状态**:`StateView` 统一加载完成后的空数据、错误和重试反馈;保留表格的 loading 遮罩,不改变内容区高度
- **表格工具栏**:`TableToolbar` 统一刷新、表格密度和筛选/操作插槽;密度偏好按页面保存在 localStorage,列显隐仍由业务页面维护
- **自建页面滚动契约**:原生页面根节点固定在 `TabStage` 内容区内并使用 `min-height:0; overflow:hidden`;表格、结果集、文件列表、消息流等长内容由自身容器 `flex:1; overflow:auto` 承担滚动,工具栏和分页不随数据行数下移
- **tab 刷新策略**:标签页上下文刷新只递增当前 tab 的 `refreshKey`;常驻池继续使用 `v-show`,不会因为切换丢失页面状态。打开 tab 路径按用户写入 `sessionStorage`,浏览器刷新后恢复顺序,不同用户使用不同键
- **业务页规范**:YARN、工作流、HDFS、数据库查询和数据同步页面不重复展示模块标题,业务操作保持原有内容区,通过 `TableToolbar`、状态卡和结果面板统一交互反馈;Web 开发助手复用门户同源 `/agent?user_id=1030437`,Android 使用原生移动对话界面,固定普通用户选择其被分配的 `operations-agent`,并经现有门户白名单代理调用 Datadeck 会话与 SSE Run API
- **危险操作反馈**:工作流实例、任务节点、YARN 应用和同步生成等异步操作必须在目标按钮上显示 loading,成功后刷新或展示结果,失败保留可重试入口;不得用全局遮罩阻塞无关页面操作
- **桌面端视觉层**:桌面壳采用低饱和蓝灰中性色、系统无衬线字体和语义主题变量;侧栏/标签页统一使用轻量层级和明确 hover/active/focus 状态,不改变业务页面的宽表格、SQL 画布和内容区尺寸。侧栏折叠入口固定在顶部壳层左侧,使用 `Fold/Expand` 图标切换 220px/64px 宽度;深浅主题入口固定在顶部操作区,切换状态持久化到 `localStorage` 并同步 `html.dark`
- **主题体系**:`variables.scss` 定义 `:root`(浅色)/`html.dark`(深色)两套 CSS 变量(`--bd-*`);`theme.ts` 负责切换、`readCssVarSet` 读真实默认、管理端覆盖注入 `data/theme.json`;`applyTheme` 派发 `portal-theme-change` 事件,SQL 画布等局部区域据此跟随全局主题(不再维护第二套深浅色开关)
- **菜单**:`SideBar` 按 `enabledModules`(配置白名单,空=全部)+ 用户角色过滤;`userManage`/`theme` 仅 admin;**路由守卫同样校验模块白名单**(URL 直达受限页面重定向回首页,后端执行门禁兜底)。征信数据字典 `creditDictionary` 为原生只读模块，静态加载 `src/data/credit-dictionary.json`，不访问网关 API
- **字体**:全局系统无衬线字体栈 `--bd-font`;SQL/日志等数据组件按需使用等宽字体,管理端可覆盖

## 3. 网关架构(server/)

### 3.1 模块清单

> 2026-08 重构:网关从单文件 `index.js` 拆分为「装配器 + 中间件 + 工具 + 路由模块」,
> 各路由模块内部保持与拆分前相同的注册顺序与路径(行为等价)。`index.js` 只负责顺序装配。

| 文件 | 职责 |
|---|---|
| `index.js` | **Express 装配器**:中间件顺序、各路由模块挂载、SPA fallback、listen(业务逻辑已按模块拆出) |
| `middleware/auth-gate.js` | 登录门禁:PROTECTED_PREFIXES 内未登录一律 401(未初始化 503) |
| `middleware/exec-gate.js` | 执行类操作门禁(EXEC_GATES):viewer 禁执行 + 角色/模块白名单 |
| `middleware/error-handler.js` | 统一错误出口(jsonNotFound + errorHandler):未匹配路由 JSON 404、body 解析失败 400、next(err) 兜底 500,维持全站 `{code,msg}` 契约 |
| `utils/proxy-utils.js` | 子应用代理工具:cookie/Location 重写、onProxyRes、iframeProxy 工厂 |
| `utils/sql-write-detect.js` | SQL 写检测三件套:isSparkWriteSql / splitSqlStatements / extractTables(Spark/Flink/dbquery/权限矩阵共用) |
| `engine-map.js` | 库→引擎映射共享状态(`/api/db/acl` 刷新,dbquery/权限矩阵校验引擎级规则用) |
| `routes/yarn-proxy.js` | YARN 三套代理:hadoopapi(按 X-Resource-Manager 动态)、yarniframe(HTML 重写)、iframe-proxy(NM 日志等白名单主机) |
| `routes/subapps-proxy.js` | 子应用 iframe 代理:HDFS(/apps/hdfs、/static、/webhdfs)、DS Web、Jupyter、DolphinScheduler、Stingray(HTML 注入) |
| `routes/db.js` | DB 访问:/api/db 权限校验 + acl + jobs + explain + 透传,以及 /api/db-perms 管理 API(admin) |
| `routes/db-config.js` | 管理员专用数据源配置代理:`/api/db-config/datasources` 等接口,不受当前用户或 API Token 的 ACL 数据源过滤 |
| `routes/spark.js` | Spark SQL:query/jobs/logs/status/cancel；用户访问由模块与数据权限矩阵控制 |
| `routes/flink.js` | Flink SQL:交互查询/async/连接器/DDL 生成/jobs/PreJob 全套路由 |
| `routes/dbquery.js` | MySQL/Oracle 同步查询 `/api/dbquery/query`(写检测 + 权限矩阵) |
| `routes/assistant.js` | 开发助手:/api/assistant 项目路由(接 assistant-projects.js)+ 8787 Reasonix 代理;Datadeck Web `/agent` 页面代理与 APK `/api/mobile/assistant/*` 固定用户/白名单 API+SSE 流代理 |
| `routes/portal.js` | 门户配置下发:`/api/config/modules` + `/api/config`(白名单字段,不泄露敏感配置) |
| `routes/ws-proxy.js` | WebSocket 代理(stingray/jupyter)+ upgrade 登录鉴权 |
| `auth.js` | 认证:会话 cookie(12h)、登录/登出/me/init、角色守卫、登录限速 |
| `users.js` | 用户存储:`data/users.json`(scrypt 加盐)、角色(admin/dev/viewer)、CRUD |
| `config.js` | 配置统一来源:`server/config.local.json`(gitignore),缺省回退环境变量/默认;配置 JSON 非法则启动即报错(fail-fast) |
| `db-permissions.js` | 数据权限矩阵读写与校验(loadPerms/savePerms/checkDbAccess/checkSparkAccess/checkFlinkAccess/allowedDbsFor) |
| `ds-deps.js` | 海豚调度依赖:项目/工作流/实例列表、依赖树缓存(`data/ds-deps.json`) |
| `db-scripts.js` | 本地 SQL 脚本存储(`data/scripts`) |
| `assistant-projects.js` | 开发助手项目元数据 + workspace 目录操作(被 routes/assistant.js 调用) |
| `spark-gateway.js` | Spark 网关纯转发:`/api/spark/*` → db-proxy,注入 X-DB-Token(安全逻辑在 routes/spark.js) |
| `flink-gateway.js` | Flink 网关纯转发:`/api/flink/*` → db-proxy(交互 + prejob) |

### 3.2 代理体系

- **SparkDoctor 报告目录入口**:History Server 中 `/history/{appId}/sparkdoctor/files/` 目录根路径重定向到对应的 `/history/{appId}/sparkdoctor/report/` 完整报告页；具体文件仍由 History Server 直接提供。
- **子应用 iframe 代理**:`/apps/*`(DS Web)、`/apps/jupyter`、`/dolphinscheduler`、`/apps/streamx` 等 —— HTML 内绝对路径重写 + cookie 域名重写,保证 iframe 内链路完整
- **YARN 页面代理**:`/yarniframe`(同构代理 → RM,`/cluster/app/{appId}` 与 `/proxy/{appId}/` 均支持,URL 重写)、`/api/iframe-proxy?url=`(动态,host 白名单 `yarnProxyAllowHosts`)
- **Spark History Server 直代理**:`/sparkhistory/*` 固定转发到 `http://hadoop-task-2.bigdata.shiqiao.com:18081/*`;History UI 的脚本会生成根路径 `/history/{appId}/...` 应用链接，因此门户也将 `/history/*` 固定直转发到同一上游，避免命中 SPA fallback 回到门户首页。History UI 的 `/api/v1/*`、`/static/historypage.js` 与 `/static/historypage-template.html` 也固定直转发到该上游;`/api/v1/applications` 的 `limit=-1` 改为 `2147483647`(上游对负值返回空数组);其余 HTML 根路径资源重写到 `/sparkhistory/*`,静态资源流式转发;History 路由不经过登录或模块权限门禁,不接受客户端指定上游
- 白名单默认 `.bigdata.shiqiao.com` 全域名

### 3.3 认证与写操作防线

- 会话:`portal_session` cookie(httpOnly),`requireAuth`/`requireAdmin` 守卫;`PROTECTED_PREFIXES` 内未登录一律 401
- **WebSocket 鉴权**:upgrade 请求不经过 Express 中间件,网关在 `server.on('upgrade')` 手动解析 `portal_session` cookie 并校验 Stingray/Jupyter 模块权限；未登录、未授权或未初始化一律断开。
- **写操作权限**:独立 `X-Spark-Token` 解锁已移除；门户登录用户的写操作由模块权限与数据权限矩阵等网关规则控制，db-proxy 与数据库账号提供各自引擎约束。db-proxy 当前仅对 Impala 显式执行数据源 `readOnly` 拦截，不能视为所有引擎的通用写保护。
- **数据库查询 API Token**:独立于数据同步 token，使用专用主体与精确接口白名单，不映射 admin、不透传 Token 给 db-proxy。Token 可通过门户已集成的 MySQL、Oracle、Doris、Impala、SparkSQL、SparkSession、Flink SQL 查询路由访问所有已配置数据源，不读取 `db-query-api` 虚拟角色，也不按引擎/库/表权限矩阵过滤。Token 仍受各路由的单条 SQL 形状限制、异步任务归属与 db-proxy 资源护栏约束；关系库与 Flink 只读，Spark 只额外允许限定目标库且与请求 `db` 一致的单条 INSERT。Flink PreJob、全局任务管理及其他未列入白名单的接口不开放给 Token。`allowedDbs` 只在 db-proxy `/acl` 中作为兼容字段回显，不限制查询。Impala 与 Oracle 共用 `dbQueryApiToken` / `DB_QUERY_API_TOKEN`。
- **数据库查询防线**:普通登录用户仍由数据权限矩阵按引擎/库/表校验；Token 查询绕过该矩阵与 `defaultDeny`，`/api/db/acl`、`/api/db/dbs` 返回 db-proxy 已配置数据源清单。数据库账号权限、引擎自身配置与 db-proxy 资源护栏继续生效；异步状态与取消仍仅限该 Token 自己提交的任务。
- **数据权限矩阵(用户/角色→库)**:`server/data/db-permissions.json` 继续限制普通登录用户；API Token 查询不使用该矩阵或 `defaultDeny`。管理 API `GET/PUT /api/db-perms` 仍仅 admin 可用。权限编辑器仍通过管理员专用 `GET /api/db-config/datasources` 获取完整数据源选项，普通运行时 `/api/db/acl` 按登录用户权限过滤。详见 `docs/modules/db-permissions.md`

## 4. db-proxy(数据服务,Python FastAPI)

部署在客户机 `hadoop-task-3`,端口 `8756`,鉴权头 `X-DB-Token`。

| 文件 | 职责 |
|---|---|
| `main.py` | FastAPI 入口:数据源加载、路由、鉴权、护栏(限流/并发信号量) |
| `impala_engine.py` | Impala SQL 类型检查/修复;元数据读取通过本地 JSON 缓存复用,类型检查与表目录共用 |
| `spark_thrift_engine.py` | Spark SQL Thrift 通道:每条 SQL 用独立 Beeline / HiveServer2 会话执行;各会话进程与取消状态隔离、总并发有界、输出日志增量回显、有限结果解析及 Thrift SQL HDFS CSV 导出 |
| `spark_session_engine.py` | Spark SQL Session 适配器:复用 `spark_engine.SparkEngine` 的历史 YARN client 生命周期,执行 Spark SQL 与 HDFS 导出;不是 `spark-sql` shell |
| `spark_engine.py` | Spark 共享任务管理与历史 SparkSession 生命周期实现;`SparkJobManager` 按执行模式和引擎并发上限调度异步任务（Thrift 取 `maxConcurrentJobs`，SparkSession 固定串行）并路由到对应适配器 |
| `flink_engine.py` | Flink SQL 引擎:流/批双模式,支持 connector jar(paimon/mysql-cdc/kafka/hbase) |
| `flink_prejob.py` | Flink PreJob 通道:pyflink 脚本生成 + `yarn-per-job` 提交 + YARN 状态/日志/cancel |
| `flink_connectors.py` | Flink 连接器元数据:批量建表/DDL 生成/表探测 |
| `selfcheck_guards.py` | 护栏自检(12 例) |

- **数据源**:`datasources.json` 是 db-proxy 唯一运行时配置。MySQL/Oracle/Doris/Impala 可在门户「用户管理 → 数据库连接」中按 Oracle、MySQL、Doris、Impala 四个 Tab 查看，并增删改和测试连接；首次成功加载连接清单后逐个执行一次只读连接检查，失败的数据源标红并显示脱敏原因；后续刷新及增删改不重新检测。管理员请求经 Express 服务端转发到 db-proxy 独立管理 API。db-proxy 先验证候选配置，再以临时文件 + 原子替换持久化并热重载内存数据源，失败时保留上一份有效配置。Impala 管理表单支持最多 8 个主机并逐主机执行只读连接探测；根级 Impala 认证配置仍由原配置保留，常规查询仍沿用 Impala 引擎当前主机选择行为。管理界面不覆盖 JSON 根级配置或 Spark/Flink 项。Oracle 服务名必须明确配置；Oracle `owner` 是可选默认会话 schema，`owners` 是可选读取范围 allowlist；管理页通过 `ALL_TABLES` 探查可见 owner 并允许全选/多选，未配置 allowlist 时元数据按 Oracle 账号可见的 `ALL_TABLES` owner 范围读取，旧配置缺省 `owner` 仍回退数据源 `name`；门户 `/api/db/owners` 走整库权限校验；Doris 使用 `type: "mysql"` 与 `sourceType: "doris"`。`bi_hosts_databases.csv` 与 `sync_datasources.py` 仅用于首次导入或显式迁移；`manage.sh start/restart/check-datasources` 不再从 CSV 覆盖 JSON。旧式字段与 `connectionProfiles` 仍兼容。`allowedDbs` 只供旧版 `/acl` 回显；网关按 `db-permissions` 规则过滤列表和校验查询，无匹配规则时由 `defaultDeny` 决定是否放行
- **db-proxy 运维**:Linux 部署通过 `services/db-proxy/manage.sh` 管理 start/stop/restart/status/logs/check-datasources/import-csv；连接检查读取当前 JSON 并使用只读探测 SQL，失败时返回逐库脱敏原因；CSV 导入仅在显式调用 `import-csv` 时运行。PID 与日志落在服务目录，Spark/Python/检查并发与超时可通过 `DB_PROXY_*` 覆盖
- **查询结果行数限制**:MySQL/Oracle/Doris/Impala、SparkSQL、SparkSession、FlinkSQL 默认最多返回 1000 行;硬上限统一为 500,000 行。无显式限制时采用默认值,用户显式限制不得超过硬上限。Impala 无顶层 `FROM` 的简单常量查询不改写 SQL 追加 `LIMIT`，由 `fetchmany` 限制结果读取。
- **数据库查询资源隔离**:网关从已认证会话/API Token 提取主体，以 `dbProxyIdentitySecret`（未配置时兼容回退 `dbProxyToken`）签发短时 HMAC 身份头；db-proxy 验签后同时实施全局 `maxConcurrent`/`maxQps` 与主体级 `maxConcurrentPerSubject`（默认 2）/`maxQpsPerSubject`（默认 3）。用户隔离键为 `user:<username>`，外部 API Token 为 `token:<id>`；无有效签名的 MySQL/Oracle/Impala 查询拒绝执行。全局上限仍是总资源硬上限；配额计数在单个 db-proxy 进程内，不跨多实例共享。
- **Spark 查询结果限制**:SparkSQL 与 SparkSession 保持相同结果结构与行数上限。SparkSQL/Thrift 在 SQL 层追加/收紧 LIMIT 并解析 Beeline 有界输出;SparkSession 通过相同限行规则有界收集;达到上限时标记 truncated。HDFS 导出由对应引擎执行。
- **Spark 引擎选择**:工作台将 `SparkSQL`(Thrift) 与 `SparkSession`(历史 YARN client PySpark Session)列为两个独立引擎，不提供混在 SparkSQL 下的执行模式下拉。底层 API 继续使用 `executionMode: "thrift" | "session"`;旧调用缺省为 `thrift` 以保持兼容。SparkSession 不是 `spark-sql` 命令行。Thrift 使用 `spark` 配置段的 JDBC/Beeline 字段;session 使用同段已有的 `master`、YARN `queue`、executor 与 `sparkConf` 等字段。
- **Spark Thrift 生命周期**:db-proxy 为每条同步或异步 SQL 启动独立 Beeline/JDBC 会话；请求可传 `schedulerPool`，执行器通过 Beeline `--hiveconf spark.sql.thriftserver.scheduler.pool=<pool>` 将资源池传入该会话，再执行原 SQL，由 Thrift Server 将该操作分配到 Spark Fair Scheduler 对应资源池。`spark.maxConcurrentJobs` 约束所有 Thrift 会话的同时执行数，默认 2；SparkSession 异步任务仍单任务串行。同步查询的取消请求携带 `requestId`，定位到对应 Beeline 进程，避免并行时误取消其他查询。连接配置默认 `jdbc:hive2://127.0.0.1:10001/default` 与用户 `root`，失败不切换或重试另一模式。
- **Spark 取消与日志**:任务状态、取消、日志/Stage 状态、Schema 补全及 HDFS 导出均按请求的 `executionMode` 路由;两种模式共享门户权限检查与响应结构。失败请求不会重试另一模式。
- **引擎路由**:`/dbs`、`/query`(MySQL/Oracle/Doris/Impala)、`/acl`、`/spark/*`、`/flink/*`、`/prejob/*`、`/flink/status` 等;异步 query job 状态按 `queued → running → done/failed/cancelled` 更新;Impala 使用该通道,工作台提供 AI 自动修复开关并随异步 job 传至 db-proxy;db-proxy 执行服务端类型检查及可选 AI SQL 修复,连接/校验/SQL 执行/结果读取进度日志随 job 状态返回;数据库任务失败时按错误类别返回中文排查提示并保留脱敏后的驱动详情;SparkSQL 与 SparkSession 是两个门户引擎，分别走 Spark Thrift 和历史 PySpark Session 适配器；Thrift `/api/spark/jobs` 支持 `schedulerPool`，多个独立 job 并发上限由 `spark.maxConcurrentJobs` 控制
- **元数据与补全**:`/owners`、`/tables`、`/fields`(detail=1 注释/可空/键)、`/ddl`、`/schema`(全量表+字段扁平元数据,供前端补全)支持可选 `schemaName`;owner 列表从 `ALL_TABLES` 获取；元数据请求显式传空 `schemaName` 时读取配置 allowlist 或账号可见的全部 owner，省略参数时兼容默认 `owner`；`/api/db/owners` 与整库枚举遵循网关整库读取权限；`/explain`(MySQL EXPLAIN FORMAT=JSON / Oracle EXPLAIN PLAN+DBMS_XPLAN);Oracle Service Name 独立用于连接；`/acl` 暴露 `serviceName`、可选默认 `owner` 与 `owners` allowlist，工作台按连接 ID 路由并按 schema 读取，但授权仍使用唯一数据源 `name`；Impala 表清单/字段结构持久化在 db-proxy 本地 `data/impala-schema-cache.json`,服务重启后复用,字段/表引用错误触发相关表结构刷新
- **写审计**:MySQL/Oracle/Doris 写 SQL(INSERT/UPDATE/DELETE/DDL)执行后追加 `audit/audit-db.log`(JSON Lines:时间/数据源/sql 截断 500/影响行数/耗时/来源);只读拦截的写尝试同样记录

## 5. 典型数据流:数据库查询(SQL)

```
QueryView.vue
  └─ api/db.ts queryDb/querySpark/queryFlink
       └─ GET/POST /api/db/*、/api/spark/*、/api/flink/*(网关)
            ├─ 写检测(isSparkWriteSql + 数据权限矩阵)
            └─ spark-gateway / flink-gateway
                 └─ db-proxy /query | /spark/* | /flink/query
                      └─ 引擎执行→ {columns, rows, costMs, truncated}
                           └─ 超过有效行数限制:只收集限制值 + 1 行并标记 truncated
```

SparkSQL 与 SparkSession 在门户工作台中是独立引擎入口；分别固定向 `/api/spark/*` 与 db-proxy `/spark/*` 透传 `executionMode=thrift` 和 `executionMode=session`，覆盖查询、异步任务、状态/取消、日志、Stage、Schema 补全和导出。两者沿用相同门户模块/数据权限与写 SQL 校验。部署 session 通道需重启 db-proxy；发布独立引擎选项需重建门户镜像。

### 数据同步代码生成流

`SyncCodeView.vue` 先从经权限过滤的 ACL 选择源库路径：MySQL 以连接返回的真实 `database/service` 作为库，Oracle 先选 Service Name 与连接，再可选指定 owner/schema；owner 留空时按该账号可见范围列出 owner 限定的 `OWNER.TABLE`。选择表后用稳定数据源 ID 调 `/api/db/tables`。页面向门户 `POST /api/sync/db2hive` 发送 `datasource_id`、源表 `table_name`，并携带 Oracle 的 `service_name` 与可选 `owner`；`db_name` 使用所选或表自身 owner 作为 Hive 目标名前缀。网关执行 sync 模块认证后保留这些字段转发到 db-proxy `POST /sync/db2hive`。db-proxy 按 `datasource_id` 查找连接，校验 Service Name 与 owner allowlist；旧 `{db_name, table_name}` 请求仍兼容。Oracle owner 独立于服务名。db-proxy 复用已加载的数据源连接生成 Hive SQL 与 DataX JSON，默认从 `dataSync.hiveMetastore` 对齐 Hive 字段；DataX reader `username/password` 取所选数据库连接的 `user/password`，Oracle JDBC URL 使用连接的 Service Name；生成 JSON 时 reader `password` 按 `lion#code_` 可逆变换格式编码（非密码学加密）。`dataSync.hadoopConfig/defaultFs` 仍用于配置 HDFS writer。门户响应为 `{code, data: {sqlContent, jsonContent, typeWarnings?}}`；类型不匹配时生成结果照常返回，页面显示核对提示。旧 `dbaSyncUrl` 不再参与门户数据同步。

## 6. 配置体系

唯一来源 `server/config.local.json`(不入 git,样例 `config.local.example.json`),`config.js` 缺省回退环境变量。**配置文件 JSON 非法(如布尔误写 `True`/`False`)时启动即报错退出**,避免配置静默失效。

- 服务:`port`(默认 3000)、`enabledModules`(空=全量)
- 开发助手:`assistantUrl`/`assistantToken`/`assistantWorkspace`(Reasonix);`datadeckUrl`(Datadeck Agent,默认 Docker 宿主机映射 `http://host.docker.internal:8000`)
- 集群:`yarnRmList`/`yarnProxyAllowHosts`、`hdfsUrl`、`dsWebUrl`/`dsToken`、`omdUrl`、`stingrayUrl`、`streamxUrl`、`jupyterUrl`
- 数据:`dbProxyUrl`/`dbProxyToken`/`dbProxyIdentitySecret`(查询与身份声明)、`dbProxyAdminToken`(独立数据源管理凭证)、`dbScriptsDir`、`dsDepsCacheFile`
- 安全:`auth.enabled`/`auth.sessionHours`、`sparkWritePassword`、`dbQueryApiToken`、`trustProxy`(反代层数,直连部署保持 0);~~loginTlsInsecure/accounts.*~~ 已随子应用自动登录移除(2026-08,多用户体系)

## 7. 部署拓扑

```
生产门户 cn1-prod-data-bigdata-pongo01
  docker compose(bigdata-portal:latest, 多阶段构建 dist 入镜像)
  └─ 9910:9910(node server,config.local.json)
  同宿主机:jupyter 容器(8888,base_url=/apps/jupyter)

客户机 hadoop-task-3(能直连数据库)
  db-proxy:Python FastAPI + `$SPARK_HOME/bin/beeline` → `jdbc:hive2://127.0.0.1:10001/default`

集群:YARN RM hadoop-nn-1:8088 / NM hadoop-dn-*:8042
     Hive metastore hadoop-nn-1/2:9083
     DS Web olds.bigdata.shiqiao.com/dolphinscheduler
     Flink 1.17.2(StreamX)/ Spark 4.2(hadoop-task-3)
```

## 8. Android 移动端

仓库新增独立 `mobile/` 子工程（Vue 3 + Ionic Vue + Capacitor）。移动端复用 Express 网关的认证、模块权限和 YARN/DolphinScheduler API，不直连集群，也不持有 `dsToken`、`dbProxyToken` 等服务凭证。

- YARN、离线开发、开发助手使用专门的移动页面；离线开发原生覆盖项目、工作流/详情、近两天工作流/任务实例及常用受控操作，开发助手原生呈现会话列表、消息流与输入操作，通过门户同源 API 代理复用 Datadeck Web 后端和流式 Run SSE，不嵌入桌面页面。
- 完整“离线开发”继续通过网关的 `/apps/dsweb/ui/#/home` 代理入口访问，在 Android 全屏 WebView 容器中运行。
- 本地开发由移动 Vite 服务代理到网关并沿用 `portal_session` Cookie。生产 Android 在企业 VPN/零信任网络内加载 `https://bigdata-portal.corp.shiqiao.com/mobile/`；网关从独立 `mobile/dist/` 托管该路径，桌面 Web 仍使用根路径 `/` 和 `dist/`。两端共享 HTTPS 域名、`portal_session` Cookie、API 与权限体系。
- 移动端危险操作继续由网关角色/模块门禁兜底，前端必须增加目标确认与重复提交保护；DolphinScheduler 门禁覆盖工作流发布/启动、定时上下线和实例执行类接口。

详细边界见 `docs/modules/mobile.md`。

### 页面性能与生命周期（2026-10-29）

原生页面由 TabStage 按需加载，超过 200ms 显示共享 StateView 加载骨架；路由只负责地址与权限导航。任务监控的路由和业务代码保持原实现。恢复会话先恢复标签，首次激活才挂载页面；已访问页面继续常驻，关闭时释放挂载记录。YARN/HDFS 在模块隐藏或浏览器页面不可见时暂停自动刷新，恢复可见时刷新一次；数据库运行中任务继续独立跟踪。生产包体积、LCP/INP 需在服务器构建部署后测量，开发模式数据不代表生产指标。验证与基准见根目录 PERF.md。

YARN/HDFS 初始化使用首次激活时捕获的 URL query 快照，避免异步组件加载期间快速切页读取其他模块参数；刷新标签时使用最新快照。
