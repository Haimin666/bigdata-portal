import test from 'node:test'
import assert from 'node:assert/strict'
import {
  dbQueryApiRouteScope,
  isDbQueryApiReadSql,
  sparkWriteTargetDatabase,
  isSparkApiSqlShapeAllowed,
  createDbQueryApiJobRegistry
} from '../utils/db-query-api-policy.js'
import {
  checkDbAccess,
  checkSparkAccess,
  checkFlinkAccess,
  checkSparkRuleAccess
} from '../db-permissions.js'

test('route policy grants query, metadata, and owned job surfaces only', () => {
  assert.equal(dbQueryApiRouteScope('GET', '/api/db/acl'), 'database-acl')
  assert.equal(dbQueryApiRouteScope('GET', '/api/db/dbs'), 'database-dbs')
  assert.equal(dbQueryApiRouteScope('GET', '/api/db/owners'), 'database-metadata')
  assert.equal(dbQueryApiRouteScope('GET', '/api/db/search/tables'), 'database-metadata')
  assert.equal(dbQueryApiRouteScope('POST', '/api/db/jobs'), 'database-job-submit')
  assert.equal(dbQueryApiRouteScope('GET', '/api/db/jobs/job-1'), 'database-job')
  assert.equal(dbQueryApiRouteScope('POST', '/api/db/jobs/job-1/cancel'), 'database-job')
  assert.equal(dbQueryApiRouteScope('GET', '/api/db/schema'), 'database-metadata')
  assert.equal(dbQueryApiRouteScope('POST', '/api/spark/query'), 'spark-query')
  assert.equal(dbQueryApiRouteScope('POST', '/api/spark/jobs'), 'spark-query')
  assert.equal(dbQueryApiRouteScope('GET', '/api/spark/schema/databases'), 'spark-schema')
  assert.equal(dbQueryApiRouteScope('GET', '/api/spark/jobs/job-1'), 'spark-job')
  assert.equal(dbQueryApiRouteScope('POST', '/api/spark/jobs/job-1/cancel'), 'spark-job')
  assert.equal(dbQueryApiRouteScope('POST', '/api/dbquery/query'), 'relational-query')
  assert.equal(dbQueryApiRouteScope('POST', '/api/db/explain'), 'database-explain')
  assert.equal(dbQueryApiRouteScope('POST', '/api/flink/query'), 'flink-query')
  assert.equal(dbQueryApiRouteScope('POST', '/api/flink/async'), 'flink-query')
  assert.equal(dbQueryApiRouteScope('GET', '/api/flink/async/job-1'), 'flink-job')
  assert.equal(dbQueryApiRouteScope('POST', '/api/flink/async/job-1/cancel'), 'flink-job')
  assert.equal(dbQueryApiRouteScope('POST', '/api/flink/cancel'), null)
  assert.equal(dbQueryApiRouteScope('GET', '/api/spark/status'), null)
  assert.equal(dbQueryApiRouteScope('POST', '/api/db/jobs/job-1'), null)
  assert.equal(dbQueryApiRouteScope('PUT', '/api/db/jobs'), null)
  assert.equal(dbQueryApiRouteScope('GET', '/api/db-perms'), null)
})

test('read-only token accepts read statements and fails closed on writes or session changes', () => {
  assert.equal(isDbQueryApiReadSql('select * from sales.orders'), true)
  assert.equal(isDbQueryApiReadSql('WITH t AS (SELECT 1) SELECT * FROM t'), true)
  assert.equal(isDbQueryApiReadSql('show tables'), true)
  assert.equal(isDbQueryApiReadSql('use sales'), false)
  assert.equal(isDbQueryApiReadSql('set spark.sql.shuffle.partitions=2'), false)
  assert.equal(isDbQueryApiReadSql('delete from sales.orders'), false)
  assert.equal(isDbQueryApiReadSql('WITH t AS (SELECT 1) DELETE FROM sales.orders'), false)
  assert.equal(isDbQueryApiReadSql('SELECT * FROM sales.orders FOR UPDATE'), false)
  assert.equal(isDbQueryApiReadSql('select 1; drop table sales.orders'), false)
})

test('Spark write token requires a qualified INSERT target and matching configured database', () => {
  const sql = 'INSERT OVERWRITE TABLE `spark_stage`.`daily` SELECT * FROM source'
  assert.equal(sparkWriteTargetDatabase(sql), 'spark_stage')
  assert.equal(isSparkApiSqlShapeAllowed(sql, 'spark_stage'), true)
  assert.equal(isSparkApiSqlShapeAllowed(sql, 'other_db'), false)
  assert.equal(isSparkApiSqlShapeAllowed('INSERT INTO daily SELECT 1', 'spark_stage'), false)
  assert.equal(isSparkApiSqlShapeAllowed('CREATE TABLE spark_stage.daily AS SELECT 1', 'spark_stage'), false)
  assert.equal(isSparkApiSqlShapeAllowed('INSERT INTO spark_stage.daily SELECT 1; SELECT 2', 'spark_stage'), false)
})

test('async job access is limited to registered engine jobs and expires', () => {
  let now = 1000
  const registry = createDbQueryApiJobRegistry({ ttlMs: 50, now: () => now })
  registry.register('impala', 'impala-job-1', 'impala_ro')

  assert.equal(registry.has('impala', 'impala-job-1'), true)
  assert.equal(registry.has('spark', 'impala-job-1'), false)
  now += 51
  assert.equal(registry.has('impala', 'impala-job-1'), false)
})

test('API principal database permissions bypass the user and role matrix', () => {
  const req = { dbQueryApiPrincipal: { id: 'database-query-api' }, user: { role: 'viewer' } }
  assert.doesNotThrow(() => checkDbAccess(req, 'unlisted-doris', { engine: 'doris', write: true }))
  assert.doesNotThrow(() => checkSparkAccess(req, true, 'unlisted_spark_db'))
  assert.doesNotThrow(() => checkFlinkAccess(req, true))
})

test('Spark writeDbs remains a login-user restriction while API principal bypasses it', () => {
  const rule = { spark: { read: true, write: true, writeDbs: ['spark_stage'] } }
  assert.doesNotThrow(() => checkSparkRuleAccess(rule, true, 'spark_stage'))
  assert.throws(() => checkSparkRuleAccess(rule, true, 'other_db'), { statusCode: 403 })
  assert.doesNotThrow(() => checkSparkAccess({ dbQueryApiPrincipal: { id: 'database-query-api' } }, true, 'other_db'))
})
