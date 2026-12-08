# 模块:YARN 应用监控(yarn)

## 1. 职责

YARN 应用列表/概览/队列、应用详情、以及 Flink/Spark 自建 UI 弹窗(替代 iframe 原生页)。

## 2. 涉及文件

| 层 | 文件 | 说明 |
|---|---|---|
| 视图 | `src/views/yarn/YarnView.vue` | 入口:分组工具栏(RM/筛选/搜索 + 显示/刷新偏好)、表格↔卡片切换 |
| 视图 | `src/views/yarn/AppsTable.vue` / `AppsCardView.vue` | 列表/卡片;展开行按钮:追踪UI / 资源管理器 / 终止应用 |
| 视图 | `src/views/yarn/YarnOverview.vue` | 总资源概览卡(CPU/内存/进度条)+ 队列资源 |
| 视图 | `UrlFrameDialog`(通用) | **资源管理器 iframe 弹窗**:打开 RM 原生 `/cluster/app/{appId}`(经 `/yarniframe` 同构代理,子页面/静态资源可跟随) |
| 视图 | `src/views/yarn/AppInfoLine.vue` | 单元格渲染(状态色/进度条) |
| API | `src/api/yarn.ts` | fetchApps 等,带 `X-Resource-Manager` 头 |
| Store | `src/store/yarn.ts` | 应用列表/筛选/RM 选择(`rm` 为完整 URL) |
| 网关 | `server/routes/yarn-proxy.js` `/yarniframe`(同构代理 → RM,支持 `/proxy/{appId}/` 与 `/cluster/app/{appId}`)、`/api/iframe-proxy`(动态 HTML 代理)、`/hadoopapi`(动态 RM 转发)、`/sparkhistory/*`(固定 Spark History Server 直代理) |

## 3. 数据流

```
YarnView → store.fetchApps(GET /api/yarn/apps, 带 X-Resource-Manager)
  → RM ws/v1/cluster/apps(网关转发)
展开行 → 追踪UI:   UrlFrameDialog(/yarniframe/proxy/{appId}/)
         资源管理器: UrlFrameDialog(/yarniframe/cluster/app/{appId} → RM 原生页)
```

## 4. 核心机制

- **SparkDoctor 报告目录入口**:History Server 中 `/history/{appId}/sparkdoctor/files/` 目录根路径重定向到对应的 `/history/{appId}/sparkdoctor/report/` 完整报告页，解决目录没有索引文件时的 404；具体文件仍由 History Server 直接提供。
- **iframe 同构代理**:`/yarniframe/*` → RM 原样转发,页面内绝对根路径链接重写为 `/yarniframe/xxx`,子页面与静态资源可跟随;资源管理器/追踪UI 共用 `UrlFrameDialog`
- **Spark History Server 直代理**:`/sparkhistory/*` 固定指向 `http://hadoop-task-2.bigdata.shiqiao.com:18081/*`;例如门户 `/sparkhistory/history/application_.../1/sparkdoctor/` 对应上游 `/history/application_.../1/sparkdoctor/`。History UI 脚本会生成根路径 `/history/{appId}/...` 应用链接，门户也将 `/history/*` 原样固定转发到该上游，避免请求落入 SPA fallback 并显示门户首页。History UI 的 `/api/v1/*`、`/static/historypage.js` 与 `/static/historypage-template.html` 也固定直转发到该上游;`/api/v1/applications` 的 `limit=-1` 改为 `2147483647`，因为 History Server 对负 limit 返回空数组；其余 HTML 根路径资源改写至 `/sparkhistory/*`，资源响应流式透传。History 路由不经过登录或模块权限门禁,上游地址不可由请求参数覆盖,不做前端入口.
- **刷新生命周期**:入口接收 `active`(默认 true)，模块切出或浏览器页面隐藏时暂停自动刷新；恢复可见后刷新一次。定时刷新在上一轮指标/队列/列表请求完成后再计时，避免慢请求重叠。关闭模块清理定时器、监听与在途应用列表请求。
- **筛选请求**:状态/类型/用户/队列的连续变化按 200ms 合并，应用名/ID 仍然在本地即时过滤；URL query 筛选语义不变。切换 RM 立即请求新 RM，不等待旧 RM 完成；指标、队列及应用列表均检查请求序号和 RM 身份，避免旧响应覆盖。新的应用列表请求取消旧请求并保留请求序号防竞态；刷新失败保留已有列表并显示错误提示，可通过工具栏刷新重试。
- **状态色**:运行中使用 Vben 品牌蓝 `#006be6`、成功绿、失败红(StatusBadge 通用)
- **视觉层级**:页面标题、筛选工具栏、资源概览和应用列表按四层纵向组织;集群总览为四张独立轻量指标卡;应用表格使用弱化的横向行分隔而非密集竖向网格线。≤760px 时筛选控件两列折行，RM 与搜索跨满行，偏好操作可横向滚动。桌面端主页面统一使用蓝灰主题面板、层级化指标卡和明确的列表容器边界,不改变表格内容尺寸。
- **标题策略**:主页面不重复展示模块标题,侧栏与 Tab 负责导航标识,将操作提示放在筛选器、状态卡和空状态中。
- **滚动策略**:页面根节点不滚动;队列明细、应用表格视图分别由自身 body 内滚动,卡片视图由卡片网格内滚动,分页和筛选工具栏固定在内容区。
- **应用 ID 点击复制**:表格/卡片共用 `AppInfoLine`,ID 列悬停下划线 + `copy` 光标,点击复制到剪贴板(带成功提示)。复制走 src/utils/clipboard.ts 的 copyText(优先 navigator.clipboard,非安全上下文 HTTP 下自动降级 execCommand)
- **展开行状态跨刷新保持**(2026-08):轮询/刷新整体替换行对象,el-table 按对象身份记忆的展开态会全部塌缩;`AppsTable` 改为按 `appId` 记录展开集合(`expandedIds`),数据更新后 `nextTick` 对仍在本页的行强制恢复展开(与队列树 expandedQueues 同思路)
- 终止应用是真实操作,前端有确认;开发验证用假 appId

## 5. 历史演进(重要)

- 曾实现 **YarnResourceDialog(重建 RM UI 弹窗)+ FlinkUiDialog(5 tab)+ SparkUiDialog(4 tab)** 自建 UI,依赖 `/api/yarn-resource/{proxy,logs,log-content}` REST 转发接口
- **2026-08 已回滚移除**:自建 UI 对复杂 JS 路由页(RM 原生/Spark 时间线)重写脆弱,恢复资源管理器为 **iframe 直开 RM 原生页**;`/api/yarn-resource/*` 三个后端接口与三个组件文件一并删除(git 历史可查)

## 6. 配置依赖

- `config.local.json`: `yarnRmList`(多 RM)、`yarnProxyAllowHosts`
- 部署:客户机需能访问 RM/NM 内网
