const ADMIN_TOKEN_STORAGE_KEY = 'code_relay_admin_token'
const SELECTED_LAN_IP_KEY = 'code_relay_selected_lan_ip'
const LEGACY_ADMIN_TOKEN_STORAGE_KEYS = ['code_collab_admin_token', 'fe_collab_admin_token']
const LEGACY_SELECTED_LAN_IP_KEYS = ['code_collab_selected_lan_ip', 'fe_collab_selected_lan_ip']

const state = {
  overview: null,
  activeTab: 'http-mcp',
  playgroundMode: 'mcp',
  selectedLanIp:
    localStorage.getItem(SELECTED_LAN_IP_KEY) ||
    LEGACY_SELECTED_LAN_IP_KEYS.map((k) => localStorage.getItem(k)).find(Boolean) ||
    '',
  adminToken:
    sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) ||
    LEGACY_ADMIN_TOKEN_STORAGE_KEYS.map((k) => sessionStorage.getItem(k)).find(Boolean) ||
    '',
  cachedToken: null,
  editingId: null,
  autoRefreshTimer: null,
}

const els = {
  statTotal: document.getElementById('statTotal'),
  statReadyHint: document.getElementById('statReadyHint'),
  statMcp: document.getElementById('statMcp'),
  statMcpHint: document.getElementById('statMcpHint'),
  statA2a: document.getElementById('statA2a'),
  lanIpSelect: document.getElementById('lanIpSelect'),
  statTokenHint: document.getElementById('statTokenHint'),
  callCountBadge: document.getElementById('callCountBadge'),
  projectTableBody: document.getElementById('projectTableBody'),
  tokensTableBody: document.getElementById('tokensTableBody'),
  logsTableBody: document.getElementById('logsTableBody'),
  testProjectSelect: document.getElementById('testProjectSelect'),
  testA2aActionSelect: document.getElementById('testA2aActionSelect'),
  testQueryInput: document.getElementById('testQueryInput'),
  mcpToolSelect: document.getElementById('mcpToolSelect'),
  mcpTemplateProject: document.getElementById('mcpTemplateProject'),
  mcpArgsInput: document.getElementById('mcpArgsInput'),
  mcpTestForm: document.getElementById('mcpTestForm'),
  a2aTestForm: document.getElementById('a2aTestForm'),
  playgroundOutput: document.getElementById('playgroundOutput'),
  snippetCode: document.getElementById('snippetCode'),
  includeRealTokenToggle: document.getElementById('includeRealTokenToggle'),
  logProtocolFilter: document.getElementById('logProtocolFilter'),
  logProjectFilter: document.getElementById('logProjectFilter'),
  logOnlyErrorsToggle: document.getElementById('logOnlyErrorsToggle'),
  logAutoRefreshToggle: document.getElementById('logAutoRefreshToggle'),
  projectModal: document.getElementById('projectModal'),
  modalTitle: document.getElementById('modalTitle'),
  projIdInput: document.getElementById('projIdInput'),
  projNameInput: document.getElementById('projNameInput'),
  projRootInput: document.getElementById('projRootInput'),
  projStackInput: document.getElementById('projStackInput'),
  projDescInput: document.getElementById('projDescInput'),
  projDocsRootsInput: document.getElementById('projDocsRootsInput'),
  projCodeRootsInput: document.getElementById('projCodeRootsInput'),
  projEnableMcp: document.getElementById('projEnableMcp'),
  projEnableA2a: document.getElementById('projEnableA2a'),
  healthModal: document.getElementById('healthModal'),
  healthModalTitle: document.getElementById('healthModalTitle'),
  healthReportOutput: document.getElementById('healthReportOutput'),
  tokenModal: document.getElementById('tokenModal'),
  tokenNameInput: document.getElementById('tokenNameInput'),
  tokenProjectsInput: document.getElementById('tokenProjectsInput'),
  tokenAllowMcp: document.getElementById('tokenAllowMcp'),
  tokenAllowA2a: document.getElementById('tokenAllowA2a'),
  tokenCreatedBanner: document.getElementById('tokenCreatedBanner'),
  tokenPlainOutput: document.getElementById('tokenPlainOutput'),
  adminAuthModal: document.getElementById('adminAuthModal'),
  adminAuthInput: document.getElementById('adminAuthInput'),
  toast: document.getElementById('toast'),
}

function showToast(message) {
  els.toast.textContent = message
  els.toast.hidden = false
  clearTimeout(showToast._timer)
  showToast._timer = setTimeout(() => {
    els.toast.hidden = true
  }, 2800)
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

async function apiJson(url, options = {}) {
  const headers = {
    'content-type': 'application/json',
    ...(state.adminToken ? { 'x-admin-token': state.adminToken } : {}),
    ...(options.headers || {}),
  }
  const res = await fetch(url, { ...options, headers })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401 && data.requireAdminAuth) {
    if (!els.adminAuthModal.open) {
      els.adminAuthInput.value = ''
      els.adminAuthModal.showModal()
    }
    throw new Error(data.error || '请输入管理员口令')
  }
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`)
  }
  return data
}

function getBaseUrl() {
  const ips = state.overview?.lanIps || []
  const ip = (state.selectedLanIp && ips.includes(state.selectedLanIp) ? state.selectedLanIp : ips[0]) || '127.0.0.1'
  const port = state.overview?.port || 3840
  return `http://${ip}:${port}`
}

function buildSnippet(tab, tokenValue) {
  const baseUrl = getBaseUrl()
  const token = tokenValue || '<MCP_AUTH_TOKEN>'

  if (tab === 'http-mcp') {
    return JSON.stringify(
      {
        mcpServers: {
          'code-relay': {
            type: 'streamable-http',
            url: `${baseUrl}/mcp`,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2,
    )
  }

  if (tab === 'codex') {
    return `# 1. 在客户端终端设置协作网关密钥环境变量\nexport CODE_RELAY_TOKEN="${token}"\n\n# 2. 写入 ~/.codex/config.toml\n[mcp_servers.code_relay]\nurl = "${baseUrl}/mcp"\nbearer_token_env_var = "CODE_RELAY_TOKEN"`
  }

  if (tab === 'deepseek') {
    return JSON.stringify(
      {
        mcpServers: {
          'code-relay': {
            command: 'npx',
            args: [
              '-y',
              'mcp-remote',
              `${baseUrl}/mcp`,
              '--header',
              `Authorization:Bearer ${token}`,
            ],
          },
        },
      },
      null,
      2,
    )
  }

  if (tab === 'a2a') {
    return `# 1. 自动发现 CodeRelay Agent Card（无需鉴权）\ncurl ${baseUrl}/.well-known/agent.json\n\n# 2. 发送标准 A2A 任务（message/send 或流式 message/stream）\ncurl -X POST ${baseUrl}/a2a \\\n  -H "Content-Type: application/json" \\\n  -H "Authorization: Bearer ${token}" \\\n  -d '{\n    "jsonrpc": "2.0",\n    "id": "req-1",\n    "method": "message/send",\n    "params": {\n      "message": {\n        "role": "user",\n        "parts": [\n          { "kind": "data", "data": { "action": "inspect_endpoint", "endpoint": "/api/order" } }\n        ]\n      }\n    }\n  }'`
  }

  return `// 在其他 MCP 服务中级联调用 CodeRelay 代码协作网关（附带防循环跳数头）\nimport { Client } from '@modelcontextprotocol/sdk/client/index.js'\nimport { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'\n\nconst transport = new StreamableHTTPClientTransport(new URL('${baseUrl}/mcp'), {\n  requestInit: {\n    headers: {\n      Authorization: 'Bearer ${token}',\n      'X-MCP-Hop': '1'\n    }\n  }\n})\nconst collabClient = new Client({ name: 'service-mcp-bridge', version: '2.0.0' })\nawait collabClient.connect(transport)\nconst res = await collabClient.callTool({\n  name: 'inspect_endpoint',\n  arguments: { endpoint: '/api/order' }\n})`
}

async function renderSnippet() {
  let tokenForPreview = '<MCP_AUTH_TOKEN>'
  if (els.includeRealTokenToggle.checked) {
    if (!state.cachedToken) {
      const res = await apiJson('/api/admin/token/reveal', { method: 'POST', body: '{}' })
      state.cachedToken = res.token
    }
    tokenForPreview = state.cachedToken
  }
  els.snippetCode.textContent = buildSnippet(state.activeTab, tokenForPreview)
}

function renderOverview() {
  const ov = state.overview
  if (!ov) return

  els.statTotal.textContent = `${ov.counts.ready} / ${ov.counts.total}`
  els.statReadyHint.textContent =
    ov.counts.unavailable > 0
      ? `注意：${ov.counts.unavailable} 个项目目录离线降级`
      : '全部受管项目目录就绪（热生效）'
  els.statMcp.textContent = `${ov.counts.mcpEnabled} / ${ov.counts.total}`
  if (els.statMcpHint && Array.isArray(ov.astLanguages)) {
    els.statMcpHint.textContent = `11 工具 · AST 已就绪 ${ov.astLanguages.length} 种语言`
  }
  els.statA2a.textContent = `${ov.counts.a2aEnabled} / ${ov.counts.total}`
  els.statTokenHint.textContent = `主密钥预览：${ov.tokenPreview} · 具名凭证 ${ov.counts.namedTokens} 个`
  els.callCountBadge.textContent = `近期调用 ${ov.counts.recentLogs} 次`

  // 渲染多网卡 IP 下拉框
  const ips = ov.lanIps.length > 0 ? ov.lanIps : ['127.0.0.1']
  if (!state.selectedLanIp || !ips.includes(state.selectedLanIp)) {
    state.selectedLanIp = ips[0]
  }
  els.lanIpSelect.innerHTML = ips
    .map(
      (ip) =>
        `<option value="${escapeHtml(ip)}">${escapeHtml(ip)}:${escapeHtml(ov.port)}</option>`,
    )
    .join('')
  els.lanIpSelect.value = state.selectedLanIp

  // 刷新各下拉框项目选项
  const prevA2a = els.testProjectSelect.value
  const prevMcp = els.mcpTemplateProject.value
  const prevLog = els.logProjectFilter.value

  els.testProjectSelect.innerHTML = `<option value="">全部已启用 A2A 的项目</option>${ov.projects
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.id)})${p.status !== 'ready' ? ' [离线]' : p.enableA2a ? '' : ' [A2A 已关]'}</option>`,
    )
    .join('')}`
  if (prevA2a) els.testProjectSelect.value = prevA2a

  els.mcpTemplateProject.innerHTML = `<option value="">不限定项目</option>${ov.projects
    .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.id)})</option>`)
    .join('')}`
  if (prevMcp) els.mcpTemplateProject.value = prevMcp

  els.logProjectFilter.innerHTML = `<option value="">全部项目</option>${ov.projects
    .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.id)}</option>`)
    .join('')}`
  if (prevLog) els.logProjectFilter.value = prevLog

  if (ov.projects.length === 0) {
    els.projectTableBody.innerHTML =
      '<tr><td colspan="7" class="empty-cell">暂无受管项目，请点击右上角“+ 添加项目”</td></tr>'
  } else {
    els.projectTableBody.innerHTML = ov.projects
      .map((p) => {
        const docTags = p.docsRoots.map((d) => `<span class="tag">${escapeHtml(d)}</span>`).join('')
        const codeTags = p.codeRoots.map((c) => `<span class="tag code">${escapeHtml(c)}</span>`).join('')
        const statusTag =
          p.status === 'ready'
            ? '<span class="tag ok">就绪</span>'
            : '<span class="tag err">离线</span>'
        return `
        <tr>
          <td>
            <div class="proj-name-row">
              <span class="proj-name">${escapeHtml(p.name)}</span>
              ${statusTag}
            </div>
            <span class="proj-id">${escapeHtml(p.id)}</span>
            <div class="proj-root">${escapeHtml(p.root)}</div>
            ${p.statusError ? `<div class="proj-error-hint">${escapeHtml(p.statusError)}</div>` : ''}
          </td>
          <td>
            <div>${escapeHtml(p.stack)}</div>
            <div class="field-hint">分支：${escapeHtml(p.gitBranch || '未知')}</div>
            ${
              Array.isArray(p.languages) && p.languages.length > 0
                ? `<div style="margin-top:4px">${p.languages
                    .slice(0, 4)
                    .map((l) => `<span class="tag">${escapeHtml(l.language)}(${l.files})</span>`)
                    .join('')}</div>`
                : ''
            }
          </td>
          <td>
            <div>文档：${p.latestDocGroups} 组（共 ${p.totalDocFiles} 份）</div>
            <div class="field-hint">代码文件：${p.totalCodeFiles} 个</div>
          </td>
          <td>
            <div>${docTags}</div>
            <div>${codeTags}</div>
          </td>
          <td class="center">
            <label class="switch" title="实时切换该项目的 MCP 访问权限">
              <input type="checkbox" data-toggle="mcp" data-id="${escapeHtml(p.id)}" ${p.enableMcp ? 'checked' : ''} />
              <span class="slider mcp"></span>
            </label>
          </td>
          <td class="center">
            <label class="switch" title="实时切换该项目的 A2A 访问权限">
              <input type="checkbox" data-toggle="a2a" data-id="${escapeHtml(p.id)}" ${p.enableA2a ? 'checked' : ''} />
              <span class="slider a2a"></span>
            </label>
          </td>
          <td class="right">
            <button type="button" class="btn btn-secondary btn-sm" data-health="${escapeHtml(p.id)}">体检</button>
            <button type="button" class="btn btn-secondary btn-sm" data-edit="${escapeHtml(p.id)}">编辑</button>
            <button type="button" class="btn btn-danger btn-sm" data-delete="${escapeHtml(p.id)}">移除</button>
          </td>
        </tr>`
      })
      .join('')
  }

  renderTokens(ov.tokens || [])
}

function renderTokens(tokens) {
  if (!tokens || tokens.length === 0) {
    els.tokensTableBody.innerHTML =
      '<tr><td colspan="7" class="empty-cell">暂无具名 Token（当前仅使用主环境变量 Token）</td></tr>'
    return
  }

  els.tokensTableBody.innerHTML = tokens
    .map((t) => {
      const scopeText = t.allowedProjects === '*' ? '全部项目 (*)' : t.allowedProjects.join(', ')
      const protos = [t.allowMcp ? 'MCP' : '', t.allowA2a ? 'A2A' : ''].filter(Boolean).join(' / ') || '无'
      const lastUsed = t.lastUsedAt
        ? new Date(t.lastUsedAt).toLocaleString('zh-CN', { hour12: false })
        : '尚未使用'
      return `
      <tr>
        <td><strong>${escapeHtml(t.name)}</strong></td>
        <td><code>${escapeHtml(t.tokenPreview)}</code></td>
        <td>${escapeHtml(scopeText)}</td>
        <td>${escapeHtml(protos)}</td>
        <td>${t.enabled ? '<span class="tag ok">启用</span>' : '<span class="tag err">停用</span>'}</td>
        <td>${escapeHtml(lastUsed)}</td>
        <td class="right">
          <button type="button" class="btn btn-secondary btn-sm" data-toggle-token="${escapeHtml(t.id)}" data-enabled="${t.enabled ? '1' : '0'}">${t.enabled ? '停用' : '启用'}</button>
          <button type="button" class="btn btn-danger btn-sm" data-delete-token="${escapeHtml(t.id)}">吊销</button>
        </td>
      </tr>`
    })
    .join('')
}

function renderLogs(data) {
  const logs = data.logs || []
  if (logs.length === 0) {
    els.logsTableBody.innerHTML =
      '<tr><td colspan="9" class="empty-cell">暂无匹配的协议调用记录</td></tr>'
    return
  }

  els.logsTableBody.innerHTML = logs
    .map((item) => {
      const badgeClass = item.protocol === 'MCP' ? 'protocol-mcp' : 'protocol-a2a'
      const timeStr = new Date(item.timestamp).toLocaleTimeString('zh-CN', { hour12: false })
      const okBadge = item.ok
        ? `<span class="tag ok">${escapeHtml(item.statusCode)} 成功</span>`
        : `<span class="tag err">${escapeHtml(item.statusCode)} 异常</span>`
      const detail = item.errorMessage ? `${item.summary} · 错误：${item.errorMessage}` : item.summary
      return `
      <tr>
        <td>${escapeHtml(timeStr)}</td>
        <td><span class="tag ${badgeClass}">${escapeHtml(item.protocol)}</span></td>
        <td><code>${escapeHtml(item.clientName || 'primary')}</code></td>
        <td>${escapeHtml(item.remoteIp)}</td>
        <td><code>${escapeHtml(item.action)}</code></td>
        <td>${escapeHtml(item.projectId || '*')}</td>
        <td>${okBadge}</td>
        <td>${escapeHtml(item.durationMs)}ms</td>
        <td>${escapeHtml(detail)}</td>
      </tr>`
    })
    .join('')
}

async function fetchFilteredLogs() {
  const params = new URLSearchParams()
  if (els.logProtocolFilter.value) params.set('protocol', els.logProtocolFilter.value)
  if (els.logProjectFilter.value) params.set('projectId', els.logProjectFilter.value)
  if (els.logOnlyErrorsToggle.checked) params.set('onlyErrors', '1')
  const qs = params.toString()
  return apiJson(`/api/admin/logs${qs ? `?${qs}` : ''}`)
}

async function loadAll(forceRefresh = false) {
  const [overview, logsData] = await Promise.all([
    apiJson(`/api/admin/overview${forceRefresh ? '?refresh=1' : ''}`),
    fetchFilteredLogs(),
  ])
  state.overview = overview
  renderOverview()
  renderLogs(logsData)
  await renderSnippet()
}

function buildMcpExampleArgs(tool, project) {
  const proj = project || state.overview?.projects?.[0]?.id || 'demo-shop'
  switch (tool) {
    case 'list_projects':
      return {}
    case 'inspect_endpoint':
      return { project: proj, endpoint: '/api/order' }
    case 'find_symbol':
      return { project: proj, symbol: 'Order', includeCode: true, limit: 15 }
    case 'get_file_outline':
      return { project: proj, path: 'app/api/order.ts' }
    case 'recent_changes':
      return { project: proj, limit: 5, includeDiff: false }
    case 'list_endpoints':
      return { project: proj, checkDrift: true, limit: 50 }
    case 'list_api_docs':
      return { project: proj, onlyLatest: true, limit: 30 }
    case 'read_api_doc':
      return { project: proj, path: 'docs/api/...', outlineOnly: true }
    case 'search_api_docs':
      return { project: proj, query: 'order', matchMode: 'substring', contextLines: 1 }
    case 'search_code':
      return { project: proj, query: 'order', scope: 'all', maxMatches: 15 }
    case 'read_code':
      return { project: proj, limit: 20 }
    default:
      return {}
  }
}

function openModalForAdd() {
  state.editingId = null
  els.modalTitle.textContent = '添加受管项目'
  els.projIdInput.disabled = false
  els.projIdInput.value = ''
  els.projNameInput.value = ''
  els.projRootInput.value = ''
  els.projStackInput.value = ''
  els.projDescInput.value = ''
  els.projDocsRootsInput.value = 'docs/api'
  els.projCodeRootsInput.value = 'src/api, src/types'
  els.projEnableMcp.checked = true
  els.projEnableA2a.checked = true
  els.projectModal.showModal()
}

function openModalForEdit(projectId) {
  const proj = state.overview?.projects.find((p) => p.id === projectId)
  if (!proj) return
  state.editingId = proj.id
  els.modalTitle.textContent = `编辑项目：${proj.name}`
  els.projIdInput.disabled = true
  els.projIdInput.value = proj.id
  els.projNameInput.value = proj.name
  els.projRootInput.value = proj.root
  els.projStackInput.value = proj.stack
  els.projDescInput.value = proj.description || ''
  els.projDocsRootsInput.value = proj.docsRoots.join(', ')
  els.projCodeRootsInput.value = proj.codeRoots.join(', ')
  els.projEnableMcp.checked = proj.enableMcp
  els.projEnableA2a.checked = proj.enableA2a
  els.projectModal.showModal()
}

function parseCommaList(text) {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

// 顶部与面板事件
document.getElementById('refreshBtn').addEventListener('click', () => {
  loadAll(true)
    .then(() => showToast('缓存已清理并重新检测所有项目'))
    .catch((e) => showToast(e.message))
})

els.lanIpSelect.addEventListener('change', () => {
  state.selectedLanIp = els.lanIpSelect.value
  localStorage.setItem(SELECTED_LAN_IP_KEY, state.selectedLanIp)
  renderSnippet().catch((e) => showToast(e.message))
})

document.getElementById('refreshLogsBtn').addEventListener('click', () => {
  fetchFilteredLogs()
    .then((data) => {
      renderLogs(data)
      showToast('日志已刷新')
    })
    .catch((e) => showToast(e.message))
})

;[els.logProtocolFilter, els.logProjectFilter, els.logOnlyErrorsToggle].forEach((el) => {
  el.addEventListener('change', () => {
    fetchFilteredLogs().then(renderLogs).catch((e) => showToast(e.message))
  })
})

els.logAutoRefreshToggle.addEventListener('change', () => {
  clearInterval(state.autoRefreshTimer)
  state.autoRefreshTimer = null
  if (els.logAutoRefreshToggle.checked) {
    state.autoRefreshTimer = setInterval(() => {
      fetchFilteredLogs().then(renderLogs).catch(() => {})
    }, 5000)
  }
})

// 项目弹窗事件
document.getElementById('addProjectBtn').addEventListener('click', openModalForAdd)
document.getElementById('closeModalBtn').addEventListener('click', () => els.projectModal.close())
document.getElementById('cancelModalBtn').addEventListener('click', () => els.projectModal.close())
document.getElementById('closeHealthModalBtn').addEventListener('click', () => els.healthModal.close())
document.getElementById('okHealthModalBtn').addEventListener('click', () => els.healthModal.close())

document.getElementById('probeBtn').addEventListener('click', async () => {
  const root = els.projRootInput.value.trim()
  if (!root) {
    showToast('请先输入本地项目根目录路径')
    return
  }
  try {
    const res = await apiJson('/api/admin/probe-project', {
      method: 'POST',
      body: JSON.stringify({ root }),
    })
    const info = res.result
    els.projRootInput.value = info.root
    if (!state.editingId) {
      els.projIdInput.value = info.suggestedId
    }
    els.projNameInput.value = info.suggestedName
    els.projStackInput.value = info.suggestedStack
    if (!els.projDescInput.value && info.suggestedDescription) {
      els.projDescInput.value = info.suggestedDescription
    }
    els.projDocsRootsInput.value = info.detectedDocsRoots.join(', ')
    els.projCodeRootsInput.value = info.detectedCodeRoots.join(', ')
    showToast('目录探测成功，已自动填充配置')
  } catch (err) {
    showToast(err.message)
  }
})

document.getElementById('projectForm').addEventListener('submit', async (e) => {
  e.preventDefault()
  try {
    const docsRoots = parseCommaList(els.projDocsRootsInput.value)
    const codeRoots = parseCommaList(els.projCodeRootsInput.value)
    if (codeRoots.length === 0) {
      showToast('请至少填写一个只读代码目录')
      return
    }

    const payload = {
      name: els.projNameInput.value.trim(),
      root: els.projRootInput.value.trim(),
      stack: els.projStackInput.value.trim(),
      description: els.projDescInput.value.trim(),
      docsRoots: docsRoots.length > 0 ? docsRoots : ['docs/api'],
      codeRoots,
      enableMcp: els.projEnableMcp.checked,
      enableA2a: els.projEnableA2a.checked,
    }

    if (state.editingId) {
      await apiJson(`/api/admin/projects/${encodeURIComponent(state.editingId)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      })
      showToast(`已更新项目 ${state.editingId}`)
    } else {
      await apiJson('/api/admin/projects', {
        method: 'POST',
        body: JSON.stringify({
          id: els.projIdInput.value.trim(),
          ...payload,
        }),
      })
      showToast(`已添加项目 ${els.projIdInput.value.trim()}`)
    }

    els.projectModal.close()
    await loadAll()
  } catch (err) {
    showToast(err.message)
  }
})

els.projectTableBody.addEventListener('change', async (e) => {
  const target = e.target
  if (!(target instanceof HTMLInputElement)) return
  const toggleType = target.dataset.toggle
  const projectId = target.dataset.id
  if (!toggleType || !projectId) return

  const checked = target.checked
  const patch = toggleType === 'mcp' ? { enableMcp: checked } : { enableA2a: checked }

  try {
    await apiJson(`/api/admin/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    })
    showToast(
      `已${checked ? '开启' : '关闭'} ${projectId} 的 ${toggleType.toUpperCase()} 权限（热生效）`,
    )
    await loadAll()
  } catch (err) {
    target.checked = !checked
    showToast(err.message)
  }
})

els.projectTableBody.addEventListener('click', async (e) => {
  const btn = e.target instanceof HTMLElement ? e.target.closest('button') : null
  if (!btn) return

  if (btn.dataset.health) {
    const id = btn.dataset.health
    els.healthModalTitle.textContent = `项目体检：${id}`
    els.healthReportOutput.textContent = '正在扫描项目目录与版本分组...'
    els.healthModal.showModal()
    try {
      const res = await apiJson(`/api/admin/projects/${encodeURIComponent(id)}/health`)
      els.healthReportOutput.textContent = JSON.stringify(res.report, null, 2)
    } catch (err) {
      els.healthReportOutput.textContent = `体检失败：${err.message}`
    }
    return
  }

  if (btn.dataset.edit) {
    openModalForEdit(btn.dataset.edit)
    return
  }

  if (btn.dataset.delete) {
    const id = btn.dataset.delete
    if (!window.confirm(`确认从网关中移除项目 "${id}" 吗？（不会删除磁盘上的源码文件）`)) {
      return
    }
    try {
      await apiJson(`/api/admin/projects/${encodeURIComponent(id)}`, { method: 'DELETE' })
      showToast(`已移除项目 ${id}`)
      await loadAll()
    } catch (err) {
      showToast(err.message)
    }
  }
})

// 接入配置切换与复制
document.getElementById('snippetTabs').addEventListener('click', (e) => {
  const tabBtn = e.target instanceof HTMLElement ? e.target.closest('.tab') : null
  if (!tabBtn) return
  document.querySelectorAll('#snippetTabs .tab').forEach((el) => el.classList.remove('active'))
  tabBtn.classList.add('active')
  state.activeTab = tabBtn.dataset.tab
  renderSnippet().catch((err) => showToast(err.message))
})

els.includeRealTokenToggle.addEventListener('change', () => {
  renderSnippet().catch((err) => showToast(err.message))
})

document.getElementById('copySnippetBtn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(els.snippetCode.textContent || '')
    showToast('接入配置已复制到剪贴板')
  } catch {
    showToast('复制失败，请手动选中文本复制')
  }
})

// Playground 模式切换与 MCP/A2A 调试
document.getElementById('playgroundModeTabs').addEventListener('click', (e) => {
  const tabBtn = e.target instanceof HTMLElement ? e.target.closest('.tab') : null
  if (!tabBtn) return
  document.querySelectorAll('#playgroundModeTabs .tab').forEach((el) => el.classList.remove('active'))
  tabBtn.classList.add('active')
  state.playgroundMode = tabBtn.dataset.mode
  els.mcpTestForm.hidden = state.playgroundMode !== 'mcp'
  els.a2aTestForm.hidden = state.playgroundMode !== 'a2a'
})

document.getElementById('fillMcpExampleBtn').addEventListener('click', () => {
  const example = buildMcpExampleArgs(els.mcpToolSelect.value, els.mcpTemplateProject.value)
  els.mcpArgsInput.value = JSON.stringify(example, null, 2)
})

els.mcpToolSelect.addEventListener('change', () => {
  const example = buildMcpExampleArgs(els.mcpToolSelect.value, els.mcpTemplateProject.value)
  els.mcpArgsInput.value = JSON.stringify(example, null, 2)
})

els.mcpTestForm.addEventListener('submit', async (e) => {
  e.preventDefault()
  let parsedArgs = {}
  try {
    parsedArgs = JSON.parse(els.mcpArgsInput.value.trim() || '{}')
  } catch {
    showToast('工具参数不是合法的 JSON 格式')
    return
  }
  els.playgroundOutput.textContent = '正在执行 MCP 工具调用...'
  try {
    const res = await apiJson('/api/admin/test-mcp', {
      method: 'POST',
      body: JSON.stringify({ tool: els.mcpToolSelect.value, arguments: parsedArgs }),
    })
    els.playgroundOutput.textContent = JSON.stringify(res.result, null, 2)
    const logsData = await fetchFilteredLogs()
    renderLogs(logsData)
  } catch (err) {
    els.playgroundOutput.textContent = `MCP 测试异常：${err.message}`
  }
})

els.a2aTestForm.addEventListener('submit', async (e) => {
  e.preventDefault()
  const project = els.testProjectSelect.value
  const action = els.testA2aActionSelect.value
  const query = els.testQueryInput.value.trim()
  els.playgroundOutput.textContent = '正在发送 A2A 请求...'
  try {
    const res = await apiJson('/api/admin/test-a2a', {
      method: 'POST',
      body: JSON.stringify({ project, action, query }),
    })
    els.playgroundOutput.textContent = JSON.stringify(res, null, 2)
    const logsData = await fetchFilteredLogs()
    renderLogs(logsData)
  } catch (err) {
    els.playgroundOutput.textContent = `A2A 测试异常：${err.message}`
  }
})

// 多具名 Token 管理弹窗与操作
document.getElementById('addTokenBtn').addEventListener('click', () => {
  els.tokenNameInput.value = ''
  els.tokenProjectsInput.value = ''
  els.tokenAllowMcp.checked = true
  els.tokenAllowA2a.checked = true
  els.tokenCreatedBanner.hidden = true
  els.tokenPlainOutput.value = ''
  els.tokenModal.showModal()
})
document.getElementById('closeTokenModalBtn').addEventListener('click', () => els.tokenModal.close())
document.getElementById('cancelTokenModalBtn').addEventListener('click', () => els.tokenModal.close())

document.getElementById('copyNewTokenBtn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(els.tokenPlainOutput.value || '')
    showToast('新 Token 已复制到剪贴板')
  } catch {
    showToast('复制失败，请手动复制')
  }
})

document.getElementById('tokenForm').addEventListener('submit', async (e) => {
  e.preventDefault()
  const allowedList = parseCommaList(els.tokenProjectsInput.value)
  try {
    const res = await apiJson('/api/admin/tokens', {
      method: 'POST',
      body: JSON.stringify({
        name: els.tokenNameInput.value.trim(),
        allowedProjects: allowedList.length > 0 ? allowedList : '*',
        allowMcp: els.tokenAllowMcp.checked,
        allowA2a: els.tokenAllowA2a.checked,
      }),
    })
    els.tokenPlainOutput.value = res.plainToken
    els.tokenCreatedBanner.hidden = false
    showToast('已签发具名 Token，请复制保存')
    await loadAll()
  } catch (err) {
    showToast(err.message)
  }
})

els.tokensTableBody.addEventListener('click', async (e) => {
  const btn = e.target instanceof HTMLElement ? e.target.closest('button') : null
  if (!btn) return

  if (btn.dataset.toggleToken) {
    const id = btn.dataset.toggleToken
    const currentEnabled = btn.dataset.enabled === '1'
    try {
      await apiJson(`/api/admin/tokens/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !currentEnabled }),
      })
      showToast(`已${currentEnabled ? '停用' : '启用'}凭证`)
      await loadAll()
    } catch (err) {
      showToast(err.message)
    }
    return
  }

  if (btn.dataset.deleteToken) {
    const id = btn.dataset.deleteToken
    if (!window.confirm('确认吊销并删除该具名 Token 吗？使用该 Token 的客户端将立即失去访问权限。')) {
      return
    }
    try {
      await apiJson(`/api/admin/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' })
      showToast('已吊销该凭证')
      await loadAll()
    } catch (err) {
      showToast(err.message)
    }
  }
})

// 远程管理口令提交
document.getElementById('adminAuthForm').addEventListener('submit', async (e) => {
  e.preventDefault()
  const val = els.adminAuthInput.value.trim()
  if (!val) return
  state.adminToken = val
  sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, val)
  els.adminAuthModal.close()
  try {
    await loadAll()
    showToast('管理员认证成功')
  } catch (err) {
    sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY)
    for (const key of LEGACY_ADMIN_TOKEN_STORAGE_KEYS) {
      sessionStorage.removeItem(key)
    }
    state.adminToken = ''
    showToast(err.message)
  }
})

loadAll().catch((err) => {
  showToast(`加载失败：${err.message}`)
})
