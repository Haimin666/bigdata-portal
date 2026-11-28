// Spark SQL 查询路由:门户网关执行数据权限检查,db-proxy 按执行模式转发。
import { randomBytes, timingSafeEqual } from 'node:crypto'
import config from '../config.js'
import { isSparkWriteSql, isSparkExportSql } from '../utils/sql-write-detect.js'
import { isSparkApiSqlShapeAllowed } from '../utils/db-query-api-policy.js'
import { dbQueryApiJobs } from '../db-query-api-jobs.js'
import { checkSparkAccess } from '../db-permissions.js'
import { clampTimeoutMs } from '../utils/timeout.js'
import { sendUpstreamError } from '../utils/upstream-error.js'
import { jobOwnership } from '../utils/job-ownership.js'
import {
  query as sparkQuery, readLogs as sparkReadLogs, status as sparkStatus,
  cancel as sparkCancel, submitJob as sparkSubmitJob,
  jobStatus as sparkJobStatus, cancelJob as sparkCancelJob, stages as sparkStages,
  schemaDatabases as sparkSchemaDatabases, schemaTables as sparkSchemaTables, schemaFields as sparkSchemaFields
} from '../spark-gateway.js'

const SPARK_WRITE_TOKEN_TTL = 12 * 60 * 60 * 1000 // 12h
// token -> { username, expiresAt }:绑定签发用户,防跨用户复用(XSS 窃取的 token 仅本人会话可用)
const sparkTokens = new Map()

function issueSparkToken(username) {
  const token = randomBytes(24).toString('hex')
  sparkTokens.set(token, { username: username || null, expiresAt: Date.now() + SPARK_WRITE_TOKEN_TTL })
  return token
}

function sparkTokenValid(token, req) {
  const rec = sparkTokens.get(token)
  if (!rec) return false
  if (Date.now() > rec.expiresAt) {
    sparkTokens.delete(token)
    return false
  }
  // 绑定签发用户:认证开启时仅签发者本人可用,他人复用一律无效并删除(防重放)
  if (rec.username != null) {
    const cur = req?.user?.username || null
    if (cur !== rec.username) {
      sparkTokens.delete(token)
      return false
    }
  }
  return true
}

export function setupSpark(app) {
  if (config.dbProxyUrl) {
    // 暴力破解防护:每 IP 失败 5 次锁 10 分钟
    const authFails = new Map() // ip -> { count, lockUntil }
    function authLocked(ip) {
      const rec = authFails.get(ip)
      if (!rec) return false
      if (rec.lockUntil > Date.now()) return true
      authFails.delete(ip)
      return false
    }
    function authFail(ip) {
      const rec = authFails.get(ip) || { count: 0, lockUntil: 0 }
      rec.count += 1
      if (rec.count >= 5) {
        rec.lockUntil = Date.now() + 10 * 60 * 1000
        rec.count = 0
      }
      authFails.set(ip, rec)
    }

    // 写操作解锁:密码换取 token(类似 Jupyter 登录)
    app.post('/api/spark/auth', (req, res) => {
      const { password } = req.body || {}
      if (!config.sparkWritePassword) {
        return res.status(403).json({ code: 403, msg: 'Spark 写操作未开放(服务器未配置 SPARK_WRITE_PASSWORD)' })
      }
      const ip = req.ip || req.socket?.remoteAddress || 'unknown'
      if (authLocked(ip)) {
        return res.status(429).json({ code: 429, msg: '尝试次数过多,请 10 分钟后再试' })
      }
      const ok = typeof password === 'string' &&
        password.length === config.sparkWritePassword.length &&
        timingSafeEqual(Buffer.from(password), Buffer.from(config.sparkWritePassword))
      if (!ok) {
        authFail(ip)
        return res.status(401).json({ code: 401, msg: '密码错误' })
      }
      authFails.delete(ip)
      res.json({ code: 0, data: { token: issueSparkToken(req.user?.username), expiresIn: SPARK_WRITE_TOKEN_TTL } })
    })

    app.post('/api/spark/query', async (req, res) => {
      try {
        const { sql, kind, code } = req.body || {}
        if ((kind && kind !== 'sql') || code != null) {
          return res.status(400).json({ code: 400, msg: 'Spark 工作台仅支持 SparkSQL' })
        }
        if (!sql || !String(sql).trim()) {
          return res.status(400).json({ code: 400, msg: 'sql is required' })
        }
        if (req.dbQueryApiPrincipal && !isSparkApiSqlShapeAllowed(sql, req.body?.db)) {
          return res.status(403).json({ code: 403, msg: 'API Token 仅允许 Spark 只读 SQL，或配置库内的 INSERT 写入' })
        }
        // 写 SQL 与只读 SQL 使用门户的数据权限矩阵区分。
        const isWrite = isSparkWriteSql(sql)
        checkSparkAccess(req, isWrite, req.body?.db)
        // 写操作由门户数据权限矩阵放行;db-proxy 本身不做 SQL 写权限判断。
        const writeUnlocked = isWrite
        const timeoutMs = clampTimeoutMs(req.body?.timeoutMs, 120000, 1000, 600000)
        const result = await sparkQuery(String(sql), {
          kind: 'sql', writeUnlocked, timeoutMs, executionMode: req.body?.executionMode,
          schedulerPool: req.body?.schedulerPool, requestId: req.body?.requestId
        })
        res.json({ code: 0, data: result })
      } catch (e) {
        if (e?.statusCode === 403) {
          return res.status(403).json({ code: 403, msg: e.message })
        }
        const msg = e instanceof Error ? e.message : String(e)
        console.error('[spark/query]', msg)
        sendUpstreamError(res, e, { prefix: 'spark 查询失败' })
      }
    })

    // ── Spark 元数据(表结构树/补全;只读 SHOW/DESC,db-proxy 侧 TTL 缓存)──
    const sparkSchemaHandler =
      (fn) =>
      async (req, res) => {
        try {
          // 元数据也是数据可见面:统一走 Spark 读权限(admin 放行;无规则用户不受影响)
          checkSparkAccess(req, false)
          const data = await fn(req)
          res.json({ code: 0, data })
        } catch (e) {
          if (e?.statusCode === 403) {
            return res.status(403).json({ code: 403, msg: e.message })
          }
          const msg = e instanceof Error ? e.message : String(e)
          console.error('[spark/schema]', msg)
          sendUpstreamError(res, e, { prefix: 'spark 元数据获取失败' })
        }
      }
    app.get('/api/spark/schema/databases', sparkSchemaHandler((req) => sparkSchemaDatabases(req.query.executionMode)))
    app.get('/api/spark/schema/tables', sparkSchemaHandler((req) => sparkSchemaTables(String(req.query.db || ''), req.query.executionMode)))
    app.get('/api/spark/schema/fields', sparkSchemaHandler((req) => sparkSchemaFields(String(req.query.db || ''), String(req.query.table || ''), req.query.executionMode)))

    // ── Spark 异步任务(大查询/长任务,规避公司网关 60s 超时)────────
    // 写权限与 /api/spark/query 一致:由门户数据权限矩阵判定。
    app.post('/api/spark/jobs', async (req, res) => {
      try {
        const { sql, code, kind } = req.body || {}
        if ((kind && kind !== 'sql') || code != null) {
          return res.status(400).json({ code: 400, msg: 'Spark 工作台仅支持 SparkSQL' })
        }
        const body = String(sql || '')
        if (!body.trim()) return res.status(400).json({ code: 400, msg: 'sql is required' })
        if (req.dbQueryApiPrincipal && !isSparkApiSqlShapeAllowed(body, req.body?.db)) {
          return res.status(403).json({ code: 403, msg: 'API Token 仅允许 Spark 只读 SQL，或配置库内的 INSERT 写入' })
        }
        // 写 SQL 与只读 SQL 使用门户的数据权限矩阵区分。
        const isWrite = isSparkWriteSql(body)
        checkSparkAccess(req, isWrite, req.body?.db)
        // 写操作由门户数据权限矩阵放行;db-proxy 本身不做 SQL 写权限判断。
        const writeUnlocked = isWrite
        const timeoutMs = clampTimeoutMs(req.body?.timeoutMs, 600000, 1000, 7200000)
        const data = await sparkSubmitJob(body, {
          kind: 'sql', writeUnlocked, timeoutMs, executionMode: req.body?.executionMode,
          schedulerPool: req.body?.schedulerPool
        })
        if (data?.jobId) {
          jobOwnership.register(req, 'spark', data.jobId, { database: String(req.body?.db || '') })
          if (req.dbQueryApiPrincipal) dbQueryApiJobs.register('spark', data.jobId, req.body?.db || '')
        }
        res.json({ code: 0, data })
      } catch (e) {
        if (e?.statusCode === 403) {
          return res.status(403).json({ code: 403, msg: e.message })
        }
        const msg = e instanceof Error ? e.message : String(e)
        console.error('[spark/jobs]', msg)
        sendUpstreamError(res, e, { prefix: 'spark 提交失败' })
      }
    })

    app.post('/api/spark/export/jobs', async (req, res) => {
      try {
        const sql = String(req.body?.sql || '')
        if (!isSparkExportSql(sql)) {
          return res.status(400).json({ code: 400, msg: 'HDFS 导出仅支持单条只读 SELECT/WITH SQL' })
        }
        if (req.dbQueryApiPrincipal && !isSparkApiSqlShapeAllowed(sql, req.body?.db)) {
          return res.status(403).json({ code: 403, msg: 'API Token 无权导出该 Spark SQL' })
        }
        checkSparkAccess(req, false, req.body?.db)
        const timeoutMs = clampTimeoutMs(req.body?.timeoutMs, 7200000, 1000, 7200000)
        const data = await sparkSubmitJob(sql, {
          kind: 'export', timeoutMs, executionMode: req.body?.executionMode,
          schedulerPool: req.body?.schedulerPool
        })
        if (data?.jobId) {
          jobOwnership.register(req, 'spark', data.jobId, { database: String(req.body?.db || '') })
          if (req.dbQueryApiPrincipal) dbQueryApiJobs.register('spark', data.jobId, req.body?.db || '')
        }
        res.json({ code: 0, data })
      } catch (e) {
        if (e?.statusCode === 403) {
          return res.status(403).json({ code: 403, msg: e.message })
        }
        const msg = e instanceof Error ? e.message : String(e)
        console.error('[spark/export]', msg)
        sendUpstreamError(res, e, { prefix: 'Spark HDFS 导出提交失败' })
      }
    })

    app.get('/api/spark/jobs/:jobId', async (req, res) => {
      try {
        // 归属校验:仅提交者本人(或 admin)可查询;未知 job 一律 fail-closed
        if (!jobOwnership.allows(req, 'spark', req.params.jobId)) {
          return res.status(403).json({ code: 403, msg: '无权访问该 Spark 任务(非提交者或已过期)' })
        }
        const data = await sparkJobStatus(String(req.params.jobId), 30000, req.query.executionMode)
        res.json({ code: 0, data })
      } catch (e) {
        console.error('[spark/jobs/:id]', e instanceof Error ? e.message : e)
        sendUpstreamError(res, e, { prefix: 'Spark 任务状态获取失败' })
      }
    })

    app.post('/api/spark/jobs/:jobId/cancel', async (req, res) => {
      try {
        if (!jobOwnership.allows(req, 'spark', req.params.jobId)) {
          return res.status(403).json({ code: 403, msg: '无权访问该 Spark 任务(非提交者或已过期)' })
        }
        const data = await sparkCancelJob(String(req.params.jobId), 30000, req.body?.executionMode)
        res.json({ code: 0, data })
      } catch (e) {
        console.error('[spark/jobs/cancel]', e instanceof Error ? e.message : e)
        sendUpstreamError(res, e, { prefix: 'Spark 任务取消失败' })
      }
    })

    // Spark driver 日志透传(增量),供前端查询页日志面板展示
    app.get('/api/spark/logs', async (req, res) => {
      try {
        checkSparkAccess(req, false)
        // 前端按 jvm/audit 两个文件各传增量 offset;必须原样透传,
        // 否则固定从 0 读整个文件 → 日志面板每次都显示全部历史(叠加)
        const data = await sparkReadLogs({ jvm: Number(req.query.jvm) || 0, audit: Number(req.query.audit) || 0 }, req.query.executionMode)
        res.json({ code: 0, data })
      } catch (e) {
        if (e?.statusCode === 403) {
          return res.status(403).json({ code: 403, msg: e.message })
        }
        console.error('[spark/logs]', e instanceof Error ? e.message : e)
        sendUpstreamError(res, e, { prefix: 'spark 日志读取失败' })
      }
    })

    // Spark 引擎状态(会话/appId/配置快照)
    app.get('/api/spark/status', async (req, res) => {
      try {
        checkSparkAccess(req, false)
        const data = await sparkStatus(req.query.executionMode)
        res.json({ code: 0, data })
      } catch (e) {
        if (e?.statusCode === 403) {
          return res.status(403).json({ code: 403, msg: e.message })
        }
        console.error('[spark/status]', e instanceof Error ? e.message : e)
        sendUpstreamError(res, e, { prefix: 'spark 状态获取失败' })
      }
    })

    app.get('/api/spark/stages', async (req, res) => {
      try {
        checkSparkAccess(req, false)
        const data = await sparkStages(req.query.executionMode)
        res.json({ code: 0, data })
      } catch (e) {
        if (e?.statusCode === 403) {
          return res.status(403).json({ code: 403, msg: e.message })
        }
        console.error('[spark/stages]', e instanceof Error ? e.message : e)
        sendUpstreamError(res, e, { prefix: 'spark Stage 状态获取失败' })
      }
    })

    // 停止当前执行的 spark 查询/代码(前端"停止"按钮;无需写 token,随时可停)
    app.post('/api/spark/cancel', async (req, res) => {
      try {
        const data = await sparkCancel(req.body?.executionMode, req.body?.requestId)
        res.json({ code: 0, data })
      } catch (e) {
        console.error('[spark/cancel]', e instanceof Error ? e.message : e)
        sendUpstreamError(res, e, { prefix: 'spark 停止失败' })
      }
    })
    // 周期清理过期 spark token 与解锁失败计数,防止内存无限增长(G2)
    setInterval(() => {
      const now = Date.now()
      for (const [tk, rec] of sparkTokens) if (rec.expiresAt < now) sparkTokens.delete(tk)
      for (const [ip, rec] of authFails) if (rec.lockUntil > 0 && rec.lockUntil < now) authFails.delete(ip)
    }, 30 * 60 * 1000).unref()
  } else {
    app.post('/api/spark/auth', (req, res) =>
      res.status(503).json({ code: 503, msg: 'db-proxy not configured (DB_PROXY_URL 为空)' })
    )
    app.post('/api/spark/query', (req, res) =>
      res.status(503).json({ code: 503, msg: 'db-proxy not configured (DB_PROXY_URL 为空)' })
    )
    app.get('/api/spark/logs', (req, res) =>
      res.status(503).json({ code: 503, msg: 'db-proxy not configured (DB_PROXY_URL 为空)' })
    )
    app.get('/api/spark/status', (req, res) =>
      res.status(503).json({ code: 503, msg: 'db-proxy not configured (DB_PROXY_URL 为空)' })
    )
    app.get('/api/spark/stages', (req, res) =>
      res.status(503).json({ code: 503, msg: 'db-proxy not configured (DB_PROXY_URL 为空)' })
    )
    app.post('/api/spark/cancel', (req, res) =>
      res.status(503).json({ code: 503, msg: 'db-proxy not configured (DB_PROXY_URL 为空)' })
    )
  }
}
