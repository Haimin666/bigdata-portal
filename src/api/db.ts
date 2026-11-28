// 数据库查询 API:经网关 /api/db/* 代理到客户机 db-proxy
// (鉴权 X-DB-Token 由网关注入,前端不感知)

export interface DbDataSource {
  name: string
  /** 显示别名(缺省回退 name) */
  label?: string
  type: 'mysql' | 'oracle' | 'impala' | 'sparksql' | 'sparksession' | 'flinksql'
  /** MySQL database/schema used by the connection. */
  database?: string
  /** Underlying source type when a compatible protocol alias is exposed. */
  sourceType?: string
  host: string
  port: number
  user: string
  /** Oracle Service Name (connection attribute; not the stable datasource name). */
  serviceName?: string
  /** Oracle default session schema, optional. */
  owner?: string
  /** Optional metadata and sync owner allowlist; empty means all visible schemas. */
  owners?: string[]
  rowLimit?: string
}

export interface DbQueryResult {
  columns: string[]
  rows: Record<string, unknown>[]
  costMs: number
  truncated: boolean
  hdfsPath?: string
}

/** 门户模块显隐配置(服务端 config.local.json 的 enabledModules) */
export async function getEnabledModules(): Promise<string[]> {
  try {
    const res = await fetch('/api/config/modules')
    if (!res.ok) return []
    const body = (await res.json()) as { code?: number; data?: { enabledModules?: string[] } }
    if (body.code !== undefined && body.code !== 0) return []
    const list = body.data?.enabledModules
    return Array.isArray(list) ? list : []
  } catch {
    // 配置接口不可用时按"全部展示"处理
    return []
  }
}

interface ApiResponse<T> {
  code?: number
  data?: T
  detail?: string
  msg?: string
  ok?: boolean
}

/** 元数据/普通接口默认超时:30s;getSchema 45s;表/字段/DDL 等元数据 20s */
const REQUEST_TIMEOUT_MS = 30_000
const SCHEMA_TIMEOUT_MS = 45_000
const METADATA_TIMEOUT_MS = 20_000

/** 可区分的超时错误:error.name === 'TimeoutError' 且 error.code === 'TIMEOUT' */
function createTimeoutError(timeoutMs: number): Error {
  const error = new Error(`请求超时(${Math.round(timeoutMs / 1000)}s)`) as Error & { code?: string }
  error.name = 'TimeoutError'
  error.code = 'TIMEOUT'
  return error
}

/** 带超时的 fetch:超时抛 TimeoutError;外部 AbortSignal 仍可取消 */
async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit | undefined, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const external = init?.signal
  const onExternalAbort = () => controller.abort(external?.reason)
  if (external) {
    if (external.aborted) controller.abort(external.reason)
    else external.addEventListener('abort', onExternalAbort, { once: true })
  }
  // 用全局 setTimeout(而非 window.*):Node 测试环境/Worker 下同样可用
  const timer = setTimeout(() => controller.abort(createTimeoutError(timeoutMs)), timeoutMs)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } catch (error) {
    if (controller.signal.aborted && !external?.aborted) throw createTimeoutError(timeoutMs)
    throw error
  } finally {
    clearTimeout(timer)
    external?.removeEventListener('abort', onExternalAbort)
  }
}

async function request<T>(path: string, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const res = await fetchWithTimeout(`/api/db${path}`, init, timeoutMs)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    const error = new Error(msg) as Error & { status?: number }
    error.status = res.status
    throw error
  }
  const body = (await res.json()) as ApiResponse<T>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as T
}

/** 跨库表搜索(mysql information_schema / oracle all_tables / Impala SHOW TABLES;按实例去重 + 30s 缓存) */
export async function searchTables(keyword: string, signal?: AbortSignal): Promise<TableSearchHit[]> {
  return request<TableSearchHit[]>(`/search/tables?keyword=${encodeURIComponent(keyword)}`, { signal }, METADATA_TIMEOUT_MS)
}

export interface TableSearchHit {
  engine: 'mysql' | 'oracle' | 'impala'
  db: string
  table: string
  schema?: string
  owner?: string
}

/** 拉取数据源列表(带类型,来自 /acl) */
export async function listDataSources(): Promise<DbDataSource[]> {
  const data = await request<{ datasources?: DbDataSource[] }>('/acl')
  return data.datasources || []
}

/** 执行查询(mysql/oracle 同步通道;Impala 等通过通用异步任务执行) */
export async function queryDb(db: string, sql: string, schemaName?: string): Promise<DbQueryResult> {
  const res = await fetch('/api/dbquery/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ db, sql, ...(schemaName !== undefined ? { schemaName } : {}) })
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<DbQueryResult>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as DbQueryResult
}

// ── MySQL/Oracle/Impala 异步任务(慢查询/大查询,规避公司网关 60s 超时)──
/** 异步提交数据库查询:立即返回 jobId(不阻塞等结果); aiFix 仅用于 Impala。
 *  写 SQL 需 X-Spark-Token 解锁(网关 /api/db/jobs 校验,与 /api/dbquery/query 同防线) */
export async function submitDbJob(
  db: string,
  sql: string,
  timeoutMs = 3600000,
  writeToken?: string,
  aiFix?: boolean,
  schemaName?: string
): Promise<{ jobId: string }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (writeToken) headers['X-Spark-Token'] = writeToken
  const res = await fetch('/api/db/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      db,
      sql,
      timeoutMs,
      ...(aiFix !== undefined ? { aiFix } : {}),
      ...(schemaName !== undefined ? { schemaName } : {})
    })
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略 */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{ jobId: string }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '提交失败')
  return body.data as { jobId: string }
}

/** 查询 mysql/oracle 异步任务状态 */
export async function getDbJob(jobId: string): Promise<SparkJobInfo> {
  const res = await fetch(`/api/db/jobs/${encodeURIComponent(jobId)}`)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略 */
    }
    const error = new Error(msg) as Error & { status?: number }
    error.status = res.status
    throw error
  }
  const body = (await res.json()) as ApiResponse<SparkJobInfo>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '查询失败')
  return body.data as SparkJobInfo
}

/** 取消 mysql/oracle 异步任务(手动停止) */
export async function cancelDbJob(jobId: string): Promise<{ cancelled: boolean }> {
  const res = await fetch(`/api/db/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略 */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{ cancelled: boolean }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '取消失败')
  return body.data as { cancelled: boolean }
}

export type SparkExecutionMode = 'thrift' | 'session'

let sparkRequestSequence = 0

function createSparkRequestId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  if (cryptoApi?.getRandomValues) {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  sparkRequestSequence += 1
  return `spark-${Date.now().toString(36)}-${sparkRequestSequence.toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** Spark SQL 查询(经网关 /api/spark/query 按执行模式路由)
 *  timeoutMs:前端侧 AbortSignal 超时 + 透传后端统一超时,默认 120s。
 *  超时后自动请求 cancelSpark 清理后端挂起的 job,避免查询无限等待占锁。 */
export async function querySpark(
  sql: string,
  writeToken?: string,
  timeoutMs = 120000,
  executionMode: SparkExecutionMode = 'thrift',
  schedulerPool?: string
): Promise<DbQueryResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (writeToken) headers['X-Spark-Token'] = writeToken
  const createRequestId = createSparkRequestId
  let requestId = createRequestId()
  const run = (t: number, id: string) =>
    fetch('/api/spark/query', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sql, kind: 'sql', timeoutMs: t, executionMode, schedulerPool, requestId: id }),
      signal: AbortSignal.timeout(t)
    })
  let res: Response
  try {
    res = await run(timeoutMs, requestId)
  } catch (e) {
    // 前端/网关超时:按 requestId 取消对应后端查询,避免误杀其它并发查询
    try {
      await cancelSpark(executionMode, requestId)
    } catch {
      /* 忽略取消失败 */
    }
    throw new Error(`执行超时(${Math.round(timeoutMs / 1000)}s),已自动取消后端任务,请缩小数据量或简化 SQL 后重试`)
  }
  // 504 冷启动补偿:网关/代理超时(nginx 60s)但 db-proxy 可能仍在执行(session 冷启动),
  // 自动重试一次 —— 第二次 session 已就绪,通常秒回;重试超时给更长(180s)
  if (res.status === 504) {
    try {
      await cancelSpark(executionMode, requestId)
    } catch {
      /* 忽略 */
    }
    requestId = createRequestId()
    try {
      res = await run(Math.max(timeoutMs, 180000), requestId)
    } catch (e) {
      try {
        await cancelSpark(executionMode, requestId)
      } catch {
        /* 忽略 */
      }
      throw new Error(`执行超时,已自动取消后端任务,请缩小数据量或简化 SQL 后重试`)
    }
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<DbQueryResult>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as DbQueryResult
}

/** 停止当前执行的 Spark 查询(前端"停止"按钮) */
export async function cancelSpark(executionMode: SparkExecutionMode = 'thrift', requestId?: string): Promise<{ cancelled: boolean }> {
  const res = await fetch('/api/spark/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ executionMode, requestId }) })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{ cancelled: boolean }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as { cancelled: boolean }
}

// ── Spark 异步任务(大查询/长任务,规避公司网关 60s 超时)────────
export interface SparkJobInfo {
  executionMode?: SparkExecutionMode
  id: string
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  sql?: string
  kind?: string
  createdAt?: number
  startedAt?: number
  finishedAt?: number
  result?: DbQueryResult & { hdfsPath?: string }
  error?: string
  logs?: string[]
  executedSql?: string
}

/** 异步提交 Spark SQL 任务,立即返回 jobId(不阻塞等结果) */
export async function submitSparkJob(
  sql: string,
  writeToken?: string,
  timeoutMs = 600000,
  executionMode: SparkExecutionMode = 'thrift',
  schedulerPool?: string
): Promise<{ jobId: string }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (writeToken) headers['X-Spark-Token'] = writeToken
  const payload = { kind: 'sql', sql, timeoutMs, executionMode, schedulerPool }
  const res = await fetch('/api/spark/jobs', { method: 'POST', headers, body: JSON.stringify(payload) })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略 */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{ jobId: string }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '提交失败')
  return body.data as { jobId: string }
}

/** 提交 Spark SQL 全量结果 HDFS CSV 导出任务。 */
export async function submitSparkExportJob(
  db: string,
  sql: string,
  timeoutMs = 7200000,
  executionMode: SparkExecutionMode = 'thrift',
  schedulerPool?: string
): Promise<{ jobId: string }> {
  const res = await fetch('/api/spark/export/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ db, sql, timeoutMs, executionMode, schedulerPool })
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略 */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{ jobId: string }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '导出任务提交失败')
  return body.data as { jobId: string }
}

/** 查询异步任务状态 */
export async function getSparkJob(jobId: string, executionMode: SparkExecutionMode = 'thrift'): Promise<SparkJobInfo> {
  const res = await fetch(`/api/spark/jobs/${encodeURIComponent(jobId)}?executionMode=${executionMode}`)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略 */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<SparkJobInfo>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '查询失败')
  return body.data as SparkJobInfo
}

/** 取消异步任务(大查询中途停止) */
export async function cancelSparkJob(jobId: string, executionMode: SparkExecutionMode = 'thrift'): Promise<{ cancelled: boolean }> {
  const res = await fetch(`/api/spark/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ executionMode }) })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略 */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{ cancelled: boolean }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '取消失败')
  return body.data as { cancelled: boolean }
}

/** Flink 专用请求:走网关 /api/flink/*(不经 /api/db 透传,网关统一鉴权) */
async function flinkRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/flink${path}`, init)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<T>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as T
}

/** FlinkSQL 查询(经网关 /api/flink/query;所有 flink 任务需 X-Spark-Token 解锁,与 Spark 共用密码) */
export async function queryFlink(sql: string, mode: 'batch' | 'stream' = 'batch', writeToken?: string): Promise<DbQueryResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (writeToken) headers['X-Spark-Token'] = writeToken
  return flinkRequest<DbQueryResult>('/query', {
    method: 'POST',
    headers,
    body: JSON.stringify({ sql, mode })
  })
}

/** Flink 连接器定义列表(密码已脱敏) */
export async function flinkConnectors(): Promise<FlinkConnector[]> {
  const res = await flinkRequest<{ connectors: FlinkConnector[] }>('/connectors')
  return res.connectors
}

/** Flink 连接器字段探测(仅 mysql-cdc) */
export async function flinkProbeSchema(connector: string, params: Record<string, string>): Promise<{
  fields: FlinkField[]
  primaryKeys: string[]
  source: string
}> {
  return flinkRequest('/connectors/' + connector + '/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ params })
  })
}

/** 生成 CREATE TABLE DDL */
export async function flinkGenerateDdl(tableName: string, connector: string, params: Record<string, string>, fields: FlinkField[]): Promise<{ ddl: string }> {
  return flinkRequest('/ddl/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tableName, connector, params, fields })
  })
}

/** Flink 流式任务列表 */
export async function flinkJobs(): Promise<FlinkJob[]> {
  const res = await flinkRequest<{ jobs: FlinkJob[] }>('/jobs')
  return res.jobs
}

/** Flink 流式任务状态 */
export async function flinkJobStatus(jobId: string): Promise<FlinkJob> {
  return flinkRequest<FlinkJob>('/jobs/' + jobId)
}

/** 停止 Flink 流式任务 */
export async function flinkJobStop(jobId: string): Promise<{ stopped: boolean }> {
  return flinkRequest('/jobs/' + jobId + '/stop', { method: 'POST' })
}

// ── Flink 异步任务通道(流式 SELECT / 大结果,避免网关 60s 超时 504)──
export interface FlinkAsyncJob {
  id: string
  state: 'queued' | 'running' | 'done' | 'failed'
  sql?: string
  mode?: string
  createdAt?: number
  startedAt?: number | null
  finishedAt?: number | null
  result?: DbQueryResult | null
  error?: string | null
}

/** 异步提交 Flink SQL(提交即返回 jobId) */
export async function flinkAsyncSubmit(sql: string, mode: 'batch' | 'stream' = 'batch'): Promise<{ jobId: string }> {
  return flinkRequest('/async', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }, // 必须显式声明,否则 fetch 默认 text/plain → 网关不解析 body
    body: JSON.stringify({ sql, mode, timeoutMs: 600000 })
  })
}

/** 查询异步任务状态(结果在 state=done 时返回) */
export async function flinkAsyncStatus(jobId: string): Promise<FlinkAsyncJob> {
  return flinkRequest('/async/' + jobId)
}

/** 取消异步任务 */
export async function flinkAsyncCancel(jobId: string): Promise<{ cancelled: boolean }> {
  return flinkRequest('/async/' + jobId + '/cancel', { method: 'POST' })
}

/** Flink 引擎状态 */
export async function flinkStatus(): Promise<Record<string, unknown>> {
  return flinkRequest('/status')
}

// ── Flink PreJob(yarn-per-job 独立作业)──────────────────
export interface FlinkPreJob {
  jobId: string
  name: string
  appId: string
  status: string
  finalStatus: string
  trackingUrl: string
  queue: string
  resources: Record<string, string | number>
  enabled: boolean
  submittedAt: string
  updatedAt: string
  error: string
  sql?: string
}

/** PreJob 资源配置 */
export interface FlinkPreJobResources {
  parallelism?: number
  jobManagerMemory?: string
  taskManagerMemory?: string
  slotsPerTaskManager?: number
}

/** 提交 Flink PreJob(需解锁;会真实向 YARN 提交独立作业) */
export async function flinkPrejobSubmit(
  name: string,
  sql: string,
  writeToken?: string,
  queue?: string,
  resources?: FlinkPreJobResources
): Promise<FlinkPreJob> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (writeToken) headers['X-Spark-Token'] = writeToken
  return flinkRequest<FlinkPreJob>('/prejob/jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name, sql, ...(queue ? { queue } : {}), ...(resources ? { resources } : {}) })
  })
}

/** PreJob 作业列表 */
export async function flinkPrejobJobs(): Promise<FlinkPreJob[]> {
  const res = await flinkRequest<{ jobs: FlinkPreJob[] }>('/prejob/jobs')
  return res.jobs
}

/** PreJob 作业详情 */
export async function flinkPrejobStatus(jobId: string): Promise<FlinkPreJob> {
  return flinkRequest<FlinkPreJob>('/prejob/jobs/' + jobId)
}

/** PreJob 作业日志(尾部) */
export async function flinkPrejobLogs(jobId: string, tail = 200): Promise<{ appId: string; logs: string; error: string }> {
  return flinkRequest('/prejob/jobs/' + jobId + '/logs?tail=' + tail)
}

/** 停止 PreJob 作业 */
export async function flinkPrejobCancel(jobId: string): Promise<{ cancelled: boolean }> {
  return flinkRequest('/prejob/jobs/' + jobId + '/cancel', { method: 'POST' })
}

/** 下线 PreJob(停止运行 + 标记停用) */
export async function flinkPrejobDisable(jobId: string): Promise<{ disabled: boolean }> {
  return flinkRequest('/prejob/jobs/' + jobId + '/disable', { method: 'POST' })
}

/** 上线 PreJob(按定义重新提交 + 标记启用) */
export async function flinkPrejobEnable(jobId: string): Promise<FlinkPreJob> {
  return flinkRequest('/prejob/jobs/' + jobId + '/enable', { method: 'POST' })
}

/** 编辑 PreJob 定义(改 sql/name/queue/resources,持久化) */
export async function flinkPrejobUpdate(
  jobId: string,
  patch: { name?: string; sql?: string; queue?: string; resources?: FlinkPreJobResources }
): Promise<FlinkPreJob> {
  return flinkRequest('/prejob/jobs/' + jobId, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  })
}

/** PreJob 配置快照 */
export async function flinkPrejobConfig(): Promise<Record<string, unknown>> {
  return flinkRequest('/prejob/config')
}

export interface FlinkConnector {
  name: string
  label: string
  type: string
  defaults: Record<string, string>
  dynamicFields: { key: string; label: string; placeholder?: string }[]
  probe: boolean
}

export interface FlinkField {
  name: string
  type: string
  primaryKey?: boolean
  comment?: string
}

export interface FlinkJob {
  jobId: string
  sql: string
  status: string
  submittedAt: string
  mode: string
}

/** 停止当前执行的 Flink 查询 */
export async function cancelFlink(): Promise<{ cancelled: boolean }> {
  const res = await fetch('/api/flink/cancel', { method: 'POST' })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{ cancelled: boolean }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as { cancelled: boolean }
}

/** 所选 Spark 通道日志增量读取(经网关透传 db-proxy;per-file offset 防漂移) */
export async function sparkLogs(offsets: { jvm?: number; audit?: number } = {}, executionMode: SparkExecutionMode = 'thrift'): Promise<{
  content: string
  offsets: { jvm: number; audit: number }
  files: { jvm: number; audit: number }
}> {
  const q = new URLSearchParams({
    jvm: String(offsets.jvm || 0),
    audit: String(offsets.audit || 0),
    executionMode
  })
  const res = await fetch(`/api/spark/logs?${q}`)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{
    content: string
    offsets: { jvm: number; audit: number }
    files: { jvm: number; audit: number }
  }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as {
    content: string
    offsets: { jvm: number; audit: number }
    files: { jvm: number; audit: number }
  }
}

/** 所选 Spark 通道状态,供左侧表目录探测可用性 */
export async function sparkStatus(executionMode: SparkExecutionMode = 'thrift'): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/spark/status?executionMode=${executionMode}`)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<Record<string, unknown>>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as Record<string, unknown>
}

export interface SparkStageSnapshot {
  activeJobs: Array<{ jobId: number; status: string; stageIds: number[] }>
  stages: Array<{ stageId: number; name: string; status: string; numTasks: number; completedTasks: number }>
  numActiveJobs: number
  numActiveStages: number
  error?: string
}

/** Session 最近一次 SQL 的 Stage 快照;Thrift 返回空状态。 */
export async function sparkStages(executionMode: SparkExecutionMode = 'thrift'): Promise<SparkStageSnapshot> {
  const res = await fetch(`/api/spark/stages?executionMode=${executionMode}`)
  const body = (await res.json()) as ApiResponse<SparkStageSnapshot>
  if (!res.ok || (body.code !== undefined && body.code !== 0)) {
    throw new Error(body.detail || body.msg || `HTTP ${res.status}`)
  }
  return body.data as SparkStageSnapshot
}

/** Spark 元数据(SHOW/DESC 只读;db-proxy 侧 TTL 缓存,不重复打集群) */
async function sparkSchemaRequest<T>(path: string, executionMode: SparkExecutionMode): Promise<T> {
  const res = await fetchWithTimeout(
    `/api/spark/schema/${path}${path.includes('?') ? '&' : '?'}executionMode=${executionMode}`,
    undefined,
    METADATA_TIMEOUT_MS
  )
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<T>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as T
}

/** Spark 库列表(SHOW DATABASES) */
export async function listSparkDatabases(executionMode: SparkExecutionMode = 'thrift'): Promise<string[]> {
  return sparkSchemaRequest<string[]>('databases', executionMode)
}

/** Spark 库下表列表(SHOW TABLES IN) */
export async function listSparkTables(db: string, executionMode: SparkExecutionMode = 'thrift'): Promise<string[]> {
  return sparkSchemaRequest<string[]>(`tables?db=${encodeURIComponent(db)}`, executionMode)
}

/** Spark 表字段列表(DESC,含类型/注释) */
export async function listSparkFields(db: string, table: string, executionMode: SparkExecutionMode = 'thrift'): Promise<TableField[]> {
  const q = `db=${encodeURIComponent(db)}&table=${encodeURIComponent(table)}`
  return sparkSchemaRequest<TableField[]>(`fields?${q}`, executionMode)
}

/** Spark 写操作解锁:密码换取 token(类似 Jupyter 登录) */
export async function sparkAuth(password: string): Promise<{ token: string; expiresIn: number }> {
  const res = await fetch('/api/spark/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<{ token: string; expiresIn: number }>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as { token: string; expiresIn: number }
}

// ── 脚本存储(我的目录:平台本地 data/scripts/,经 /api/scripts)──
export interface ScriptNode {
  id: string
  name: string
  type: 'dir' | 'file'
  children?: ScriptNode[]
}

export interface ScriptTree {
  my: ScriptNode[]
}

async function scriptRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/scripts${path}`, init)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as ApiResponse<unknown>
      msg = body.detail || body.msg || msg
    } catch {
      /* 忽略非 JSON */
    }
    throw new Error(msg)
  }
  const body = (await res.json()) as ApiResponse<T>
  if (body.code !== undefined && body.code !== 0) throw new Error(body.detail || body.msg || '请求失败')
  return body.data as T
}

export async function listScriptTree(): Promise<ScriptTree> {
  return scriptRequest<ScriptTree>('/tree')
}

export async function createScriptNode(parentId: string | null, name: string, kind: 'dir' | 'file'): Promise<ScriptNode> {
  return scriptRequest<ScriptNode>('/new', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId, name, kind })
  })
}

export async function renameScriptNode(id: string, name: string): Promise<ScriptNode> {
  return scriptRequest<ScriptNode>('/rename', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, name })
  })
}

export async function deleteScriptNode(id: string): Promise<void> {
  await scriptRequest<never>('/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id })
  })
}

export async function moveScriptNode(id: string, targetParentId: string | null): Promise<ScriptNode> {
  return scriptRequest<ScriptNode>('/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, targetParentId })
  })
}

export async function saveScriptContent(id: string, content: string): Promise<void> {
  await scriptRequest<never>('/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, content })
  })
}

export async function getScriptContent(id: string): Promise<{ id: string; content: string }> {
  return scriptRequest<{ id: string; content: string }>(`/get?id=${encodeURIComponent(id)}`)
}

// ── 表目录(库→表→字段)────────────────────────────────────────
export interface TableField {
  name: string
  type: string
  owner?: string
}

/** 表元数据(detail=1,含注释) */
export interface TableMeta {
  name: string
  owner?: string
  qualifiedName?: string
  comment?: string
}

/** 字段完整元数据(detail=1:注释/可空/键) */
export interface TableFieldDetail extends TableField {
  owner?: string
  comment?: string
  nullable?: boolean
  key?: string
  default?: unknown
}

/** 建表 DDL(需账号有 SHOW VIEW / EXECUTE_CATALOG_ROLE 权限) */
export interface TableDDL {
  name: string
  ddl: string
}

/** Oracle owner 清单;使用当前账号可见的 ALL_TABLES 并应用数据源 owners allowlist */
export async function listOwners(db: string): Promise<string[]> {
  return request<string[]>(`/owners?db=${encodeURIComponent(db)}`, undefined, METADATA_TIMEOUT_MS)
}

/** 表列表;detail=true 时返回 [{name, owner, comment}],否则 string[];Oracle 可指定 schemaName */
export async function listTables(db: string, detail = false, schemaName?: string): Promise<string[] | TableMeta[]> {
  const q = new URLSearchParams({ db })
  if (detail) q.set('detail', '1')
  if (schemaName !== undefined) q.set('schemaName', schemaName)
  return request<string[] | TableMeta[]>(`/tables?${q.toString()}`, undefined, METADATA_TIMEOUT_MS)
}

/** 字段列表;detail=true 时返回完整元数据(注释/可空/键),Oracle 可指定 schemaName */
export async function listFields(db: string, table: string, detail = false, schemaName?: string): Promise<TableField[] | TableFieldDetail[]> {
  const q = new URLSearchParams({ db, table })
  if (detail) q.set('detail', '1')
  if (schemaName !== undefined) q.set('schemaName', schemaName)
  return request<TableField[] | TableFieldDetail[]>(`/fields?${q.toString()}`, undefined, METADATA_TIMEOUT_MS)
}

/** 生成建表 DDL */
export async function getTableDDL(db: string, table: string, schemaName?: string): Promise<TableDDL> {
  const q = new URLSearchParams({ db, table })
  if (schemaName !== undefined) q.set('schemaName', schemaName)
  return request<TableDDL>(`/ddl?${q.toString()}`, undefined, METADATA_TIMEOUT_MS)
}

// ── Schema 元数据补全 / EXPLAIN(经网关 /api/db/schema、/api/db/explain)────────

/** 单表元数据(供 SQL 编辑器补全) */
export interface DbSchemaTable {
  name: string
  owner?: string
  qualifiedName?: string
  comment?: string
  columns: Array<{ name: string; type?: string }>
}

/** 数据源全部表+字段(一次性拉取;表数超限时 truncated=true) */
export interface DbSchema {
  tables: DbSchemaTable[]
  truncated?: boolean
  engine?: string
}

/** 拉取数据源 schema(表+字段,供编辑器补全;GET /api/db/schema 经网关透传 db-proxy /schema) */
export async function getSchema(db: string, schemaName?: string): Promise<DbSchema> {
  const q = new URLSearchParams({ db })
  if (schemaName !== undefined) q.set('schemaName', schemaName)
  return request<DbSchema>(`/schema?${q.toString()}`, undefined, SCHEMA_TIMEOUT_MS)
}

/** EXPLAIN 树节点(root 展开;MySQL/Oracle 字段略有差异) */
export interface ExplainNode {
  operation?: string
  name?: string
  access_type?: string
  object_name?: string
  rows?: number | string
  filtered?: number | string
  cost?: number | string
  extra?: string
  children?: ExplainNode[]
}

/** EXPLAIN 响应:tree(结构化执行计划树)或 table(普通 EXPLAIN 行) */
export type ExplainResult =
  | { kind: 'tree'; root: ExplainNode | null }
  | { kind: 'table'; columns?: string[]; rows?: unknown[] }

/** 获取执行计划(只读 SQL;POST /api/db/explain,网关有专用路由) */
export async function explainSql(params: { db: string; sql: string; schemaName?: string }): Promise<ExplainResult> {
  return request<ExplainResult>('/explain', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      db: params.db,
      sql: params.sql,
      ...(params.schemaName !== undefined ? { schemaName: params.schemaName } : {})
    })
  })
}

// ── 数据权限矩阵(admin only;网关 /api/db-perms,契约见 docs/modules/db-permissions.md)──
/** v2 规则:引擎级(库/表/读写) + Spark + Flink(与 server/db-permissions.js 一致) */
export interface DbEngRule {
  engine: string
  db: string
  tables: string[] | null
  read: boolean
  write: boolean
}
export interface DbUserRule {
  user: string
  engineRules?: DbEngRule[]
  spark?: { read: boolean; write: boolean; writeDbs?: string[] } | null
  flink?: { enabled: boolean } | null
}

export interface DbRoleRule {
  role: string
  engineRules?: DbEngRule[]
  spark?: { read: boolean; write: boolean; writeDbs?: string[] } | null
  flink?: { enabled: boolean } | null
}

export interface DbPerms {
  userRules: DbUserRule[]
  roleRules: DbRoleRule[]
  /** 默认拒绝:开启后未配置规则的用户/角色无法访问数据库模块(admin 不受限) */
  defaultDeny?: boolean
}

/** /api/db-perms 专用请求(独立于本文件 /api/db 前缀的 request;非 2xx 或业务 code 非 0 抛错) */
async function permsRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/db-perms${path}`, init)
  let body: ApiResponse<T> | null = null
  try {
    body = (await res.json()) as ApiResponse<T>
  } catch {
    /* 忽略非 JSON */
  }
  if (!res.ok) {
    throw new Error(body?.detail || body?.msg || `HTTP ${res.status}`)
  }
  if (body && body.code !== undefined && body.code !== 0) {
    throw new Error(body.detail || body.msg || '请求失败')
  }
  return (body?.data ?? {}) as T
}

/** 读取数据权限矩阵规则(GET /api/db-perms) */
export async function getDbPerms(): Promise<DbPerms> {
  const data = await permsRequest<Partial<DbPerms>>('')
  return {
    userRules: Array.isArray(data.userRules) ? data.userRules : [],
    roleRules: Array.isArray(data.roleRules) ? data.roleRules : [],
    defaultDeny: data.defaultDeny === true
  }
}

/** 全量覆盖保存数据权限矩阵规则(PUT /api/db-perms,body { userRules, roleRules, defaultDeny }) */
export async function saveDbPerms(rules: DbPerms): Promise<unknown> {
  return permsRequest<unknown>('', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userRules: rules.userRules, roleRules: rules.roleRules, defaultDeny: rules.defaultDeny === true })
  })
}
