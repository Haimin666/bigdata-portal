<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, Delete, EditPen } from '@element-plus/icons-vue'
import { getDbPerms, saveDbPerms, type DbUserRule, type DbRoleRule } from '@/api/db'
import { listDbConnections } from '@/api/db-connections'
import { userApi, type RolesDef } from '@/api/auth'
import DbRuleEditor, { type DbRuleV2 } from './DbRuleEditor.vue'
import TableToolbar from '@/components/TableToolbar.vue'

defineOptions({ name: 'DbPermView' })

type RuleKind = 'user' | 'role'

const activeTab = ref<RuleKind>('user')
const userRules = ref<DbUserRule[]>([])
const roleRules = ref<DbRoleRule[]>([])
const users = ref<string[]>([])
const roleOptions = ref<{ key: string; title: string }[]>([])
const dbOptions = ref<string[]>([])
/** 默认拒绝:开启后未配置规则的用户/角色无法访问数据库模块(admin 不受限) */
const defaultDeny = ref(false)

const loading = ref(false)
const saving = ref(false)
const loadFailed = ref(false)
const datasourceLoadError = ref('')
const tableDensity = ref<'large' | 'default' | 'small'>('small')
const DB_QUERY_API_ROLE = 'db-query-api'

// ── 加载 ─────────────────────────────────────────────────
async function load() {
  loading.value = true
  loadFailed.value = false
  datasourceLoadError.value = ''
  try {
    const [perms, sources] = await Promise.all([
      getDbPerms(),
      listDbConnections().catch((error) => {
        datasourceLoadError.value = error instanceof Error ? error.message : String(error)
        return null
      })
    ])
    userRules.value = perms.userRules
    roleRules.value = perms.roleRules
    defaultDeny.value = perms.defaultDeny === true
    dbOptions.value = (sources?.datasources || []).map((source) => source.name).filter(Boolean)
    await loadUsersAndRoles()
  } catch (e) {
    loadFailed.value = true
    ElMessage.error(`加载权限规则失败:${e instanceof Error ? e.message : e}`)
  } finally {
    loading.value = false
  }
}

async function loadUsersAndRoles() {
  roleOptions.value = []
  try {
    const data = await userApi.list()
    users.value = data.users.map((u) => u.username)
    // 角色下拉:动态取用户体系角色定义(admin 不受限,不参与规则配置)
    const defs: RolesDef = data.roles || {}
    roleOptions.value = Object.entries(defs)
      .filter(([k]) => k !== 'admin')
      .map(([k, v]) => ({ key: k, title: v.title || k }))
  } catch {
    // 用户/角色列表不可用:仍保留 API Token 虚拟角色,其他角色可手动输入
  }
  roleOptions.value = roleOptions.value.filter((option) => option.key !== DB_QUERY_API_ROLE)
  roleOptions.value.push({ key: DB_QUERY_API_ROLE, title: '数据库查询 API Token' })
}

onMounted(load)

// ── 规则编辑(DbRuleEditor:引擎/库/表/读写 + Spark + Flink)──────
const showEditor = ref(false)
const editingKind = ref<RuleKind>('user')
const editingSubject = ref('')
const editingInitial = ref<DbRuleV2 | null>(null)

function openCreate(kind: RuleKind) {
  editingKind.value = kind
  editingSubject.value = ''
  editingInitial.value = null
  showEditor.value = true
}

/** 新增时可选择主体:已配置规则的主体不再重复提供 */
const subjectOptions = computed(() => {
  if (editingKind.value === 'user') {
    const taken = new Set(userRules.value.map((r) => r.user))
    return users.value.filter((u) => !taken.has(u)).map((u) => ({ value: u, label: u }))
  }
  const taken = new Set(roleRules.value.map((r) => r.role))
  return roleOptions.value
    .filter((r) => !taken.has(r.key))
    .map((r) => ({ value: r.key, label: `${r.title}(${r.key})` }))
})

function openEdit(kind: RuleKind, rule: DbUserRule | DbRoleRule) {
  editingKind.value = kind
  editingSubject.value = kind === 'user' ? (rule as DbUserRule).user : (rule as DbRoleRule).role
  editingInitial.value = {
    engineRules: (rule.engineRules || []).map((er) => ({ ...er, tables: er.tables ? [...er.tables] : null })),
    spark: rule.spark
      ? {
          read: rule.spark.read === true,
          write: rule.spark.write === true,
          ...(Array.isArray(rule.spark.writeDbs) ? { writeDbs: [...rule.spark.writeDbs] } : {})
        }
      : null,
    flink: rule.flink ? { enabled: rule.flink.enabled === true } : null
  }
  showEditor.value = true
}

function onSaveRule(subject: string, rule: DbRuleV2) {
  if (editingKind.value === 'user') {
    const idx = userRules.value.findIndex((r) => r.user === subject)
    if (idx >= 0) userRules.value[idx] = { user: subject, ...rule }
    else userRules.value.push({ user: subject, ...rule })
  } else {
    const idx = roleRules.value.findIndex((r) => r.role === subject)
    if (idx >= 0) roleRules.value[idx] = { role: subject, ...rule }
    else roleRules.value.push({ role: subject, ...rule })
  }
  showEditor.value = false
  void persist()
}

/** 全量保存(规则编辑器保存后调用) */
async function persist() {
  saving.value = true
  try {
    await saveDbPerms({ userRules: [...userRules.value], roleRules: [...roleRules.value], defaultDeny: defaultDeny.value })
    ElMessage.success('已保存')
  } catch (e) {
    ElMessage.error(`保存失败:${e instanceof Error ? e.message : e}`)
  } finally {
    saving.value = false
  }
}

/** 切换默认拒绝开关(即时保存;开启前确认,避免把所有未配规则的人锁在门外) */
async function onToggleDefaultDeny(v: boolean | string | number) {
  const on = v === true
  if (on) {
    try {
      await ElMessageBox.confirm(
        '开启后,所有未配置规则的用户/角色将无法访问数据库模块(admin 不受限)。确定开启?',
        '默认拒绝',
        { type: 'warning' }
      )
    } catch {
      defaultDeny.value = false
      return
    }
  }
  defaultDeny.value = on
  await persist()
}

/**
 * 角色规则表行:预设角色全量展示(未配置的也可直接编辑),
 * 已配置但不在预设里的自定义角色追加在后。
 */
const roleRows = computed(() => {
  const rows = roleOptions.value.map((o) => {
    const rule = roleRules.value.find((r) => r.role === o.key)
    return { ...(rule || { role: o.key }), _configured: !!rule, _title: o.title }
  })
  for (const r of roleRules.value) {
    if (!roleOptions.value.some((o) => o.key === r.role)) rows.push({ ...r, _configured: true, _title: r.role })
  }
  return rows
})

/** 引擎规则摘要(展示用) */
function engDesc(rule: DbUserRule | DbRoleRule): string {
  const ers = rule.engineRules || []
  if (!ers.length) return '未配置'
  return ers
    .map((er) => {
      const eng = er.engine === '*' ? '全部引擎' : er.engine
      const tbl = er.tables && er.tables.length ? `(${er.tables.length}表)` : ''
      return `${eng}:${er.db}${tbl} ${er.read ? '读' : ''}${er.write ? '写' : ''}`
    })
    .join('; ')
}

function sparkDesc(rule: DbUserRule | DbRoleRule): string {
  if (!rule.spark) return '未启用'
  const writeDbs = rule.spark.writeDbs
  const dbs = Array.isArray(writeDbs) ? `(${writeDbs.length}个可写库)` : ''
  return `读${rule.spark.read ? '✓' : '✗'} 写${rule.spark.write ? '✓' : '✗'}${dbs}`
}

function flinkDesc(rule: DbUserRule | DbRoleRule): string {
  return rule.flink?.enabled ? '已启用' : '未启用'
}

// ── 删除 ─────────────────────────────────────────────────
async function removeRule(kind: RuleKind, rule: DbUserRule | DbRoleRule) {
  const label = subjectOf(rule)
  try {
    await ElMessageBox.confirm(`确定删除「${label}」的数据库访问规则?`, '删除规则', { type: 'warning' })
  } catch {
    return
  }
  if (kind === 'user') {
    const idx = userRules.value.findIndex((r) => r.user === label)
    if (idx >= 0) userRules.value.splice(idx, 1)
  } else {
    const idx = roleRules.value.findIndex((r) => r.role === label)
    if (idx >= 0) roleRules.value.splice(idx, 1)
  }
  await persist()
}

// ── 展示辅助 ─────────────────────────────────────────────
/** 提取规则主体(用户规则取 user,角色规则取 role) */
function subjectOf(rule: DbUserRule | DbRoleRule): string {
  return (rule as DbUserRule).user ?? (rule as DbRoleRule).role
}
</script>

<template>
  <div class="db-perm">
    <TableToolbar
      :loading="loading"
      density="small"
      storage-key="db-permissions"
      @update:density="tableDensity = $event"
      @refresh="load"
    >
      <template #filters>
        <span class="toolbar-title">数据权限矩阵</span>
        <el-tooltip content="开启后,未配置任何规则的用户/角色将被拒绝访问数据库模块(admin 不受限);关闭则未配置者放行(仅受 db-proxy 全局白名单兜底)" placement="bottom">
          <span class="deny-switch">
            默认拒绝
            <el-switch :model-value="defaultDeny" size="small" @change="onToggleDefaultDeny" />
          </span>
        </el-tooltip>
      </template>
      <template #actions>
        <el-button type="primary" :icon="Plus" @click="openCreate(activeTab)">
          新增{{ activeTab === 'user' ? '用户' : '角色' }}规则
        </el-button>
      </template>
    </TableToolbar>

    <el-alert type="info" :closable="false" show-icon class="hint">
      匹配顺序:用户规则优先 —— 命中用户规则的用户不再回退到其角色规则;未命中再用角色规则。admin 不受限。{{ defaultDeny ? '当前为默认拒绝模式:未配置规则的用户/角色一律禁止。' : '当前未配置规则的用户/角色一律放行(建议把预设角色全部配置后开启「默认拒绝」)。' }}
    </el-alert>
    <el-alert v-if="loadFailed" type="error" :closable="false" show-icon class="hint">
      权限规则加载失败,请确认网关服务可用后重试。
    </el-alert>
    <el-alert v-if="datasourceLoadError" type="error" :closable="false" show-icon class="hint">
      数据库连接列表加载失败，权限规则中的数据库选项不可用：{{ datasourceLoadError }}
    </el-alert>

    <el-tabs v-model="activeTab" class="perm-tabs">
      <!-- 用户规则 -->
      <el-tab-pane label="用户规则" name="user">
        <el-table v-loading="loading" :data="userRules" :size="tableDensity" border height="100%" class="perm-table" empty-text="暂无用户规则,点击「新增用户规则」配置">
          <el-table-column prop="user" label="用户名" min-width="140" />
          <el-table-column label="引擎规则" min-width="280">
            <template #default="{ row }">
              <span class="rule-summary" :title="engDesc(row)">{{ engDesc(row) }}</span>
            </template>
          </el-table-column>
          <el-table-column label="Spark" width="130" align="center">
            <template #default="{ row }">
              <el-tag size="small" :type="row.spark ? (row.spark.write ? 'warning' : 'primary') : 'info'">{{ sparkDesc(row) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="Flink" width="100" align="center">
            <template #default="{ row }">
              <el-tag size="small" :type="row.flink?.enabled ? 'success' : 'info'">{{ flinkDesc(row) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="200" align="center">
            <template #default="{ row }">
              <el-button size="small" text type="primary" :icon="EditPen" @click="openEdit('user', row)">编辑</el-button>
              <el-button size="small" text type="danger" :icon="Delete" @click="removeRule('user', row)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
      </el-tab-pane>

      <!-- 角色规则(预设角色全量展示:未配置的也可直接编辑;已配置的自定义角色追加在后) -->
      <el-tab-pane label="角色规则" name="role">
        <el-table v-loading="loading" :data="roleRows" :size="tableDensity" border height="100%" class="perm-table" empty-text="暂无预设角色">
          <el-table-column label="角色名" min-width="160">
            <template #default="{ row }">
              <span>{{ row._title }}({{ row.role }})</span>
              <el-tag v-if="!row._configured" size="small" type="info" class="unconfigured-tag">未配置</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="引擎规则" min-width="280">
            <template #default="{ row }">
              <span class="rule-summary" :title="engDesc(row)">{{ engDesc(row) }}</span>
            </template>
          </el-table-column>
          <el-table-column label="Spark" width="130" align="center">
            <template #default="{ row }">
              <el-tag size="small" :type="row.spark ? (row.spark.write ? 'warning' : 'primary') : 'info'">{{ sparkDesc(row) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="Flink" width="100" align="center">
            <template #default="{ row }">
              <el-tag size="small" :type="row.flink?.enabled ? 'success' : 'info'">{{ flinkDesc(row) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="200" align="center">
            <template #default="{ row }">
              <el-button size="small" text type="primary" :icon="EditPen" @click="openEdit('role', row)">编辑</el-button>
              <el-button v-if="row._configured" size="small" text type="danger" :icon="Delete" @click="removeRule('role', row)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
      </el-tab-pane>
    </el-tabs>

    <!-- 规则编辑器(引擎/库/表/读写 + Spark + Flink) -->
    <DbRuleEditor
      v-model="showEditor"
      :subject="editingSubject"
      :subject-kind="editingKind"
      :initial="editingInitial"
      :db-options="dbOptions"
      :subject-options="subjectOptions"
      @save="onSaveRule"
    />
  </div>
</template>

<style scoped>
.db-perm {
  padding: 16px;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.toolbar-title {
  font-size: 16px;
  font-weight: 600;
  color: $text;
  white-space: nowrap;
}
.deny-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  margin-right: 10px;
  white-space: nowrap;
}
.unconfigured-tag {
  margin-left: 6px;
}
.hint {
  margin-bottom: 12px;
}
.db-tag {
  margin-right: 4px;
}
.form-hint {
  margin-left: 8px;
  font-size: 12px;
  color: $muted;
}
.muted {
  color: $muted;
}
.perm-tabs {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.perm-tabs :deep(.el-tabs__content) {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.perm-tabs :deep(.el-tab-pane) {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.perm-table {
  flex: 1;
  min-height: 0;
}
</style>
