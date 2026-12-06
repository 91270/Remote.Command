export const THEME_KEY = 'rcm_theme';
export const ONBOARDING_STORAGE_KEY = 'rcm_device_onboarding_v1';
export const FREE_QUOTA = 10000;

export const terminalStates = new Set(['succeeded', 'failed', 'denied', 'cancelled', 'timed_out', 'interrupted']);

export const labels = {
  queued: '排队中', dispatched: '已派发', awaiting_approval: '待确认', running: '运行中',
  succeeded: '已完成', failed: '失败', denied: '已拒绝', cancelled: '已取消', timed_out: '已超时', interrupted: '已中断'
};

export const capabilityNames = { read: '读取', write: '写入', exec: '命令' };

export const remoteApprovalModeOptions = [
  {
    value: 'full',
    label: '完全访问',
    description: '工作区内外均直接执行，无需审批'
  },
  {
    value: 'smart',
    label: '帮我审批',
    description: '工作区内自动判断风险，访问工作区外目录前需审批'
  },
  {
    value: 'ask',
    label: '请求批准',
    description: '所有操作在执行前均需人工确认'
  }
];

export const remoteApprovalModeLabels = {
  full: '完全访问',
  smart: '帮我审批',
  ask: '请求批准'
};

export const platformNames = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', android: 'Android' };

export const panels = {
  devices: ['我的设备', '将 AI 客户端连接到本地设备，按目录与审批方式管控访问范围。'],
  usage: ['用量统计', '查看本月与近 30 天的调用趋势、工具分布与额度使用情况。'],
  plan: ['套餐额度', '查看当前套餐与每月调用额度，也可使用兑换码升级。'],
  activity: ['操作记录', '查看工具调用记录、审批情况与安全日志。'],
  settings: ['账号设置', '管理账号信息、界面主题与已授权的 AI 客户端。'],
  'admin-overview': ['运行概览', '查看服务运行状态，以及用户、设备、调用量与邀请码概况。'],
  'admin-users': ['用户管理', '管理用户账号状态、登录会话与每月调用额度。'],
  'admin-codes': ['邀请兑换', '生成和管理注册邀请码、套餐兑换码，并查看使用记录。'],
  'admin-fleet': ['设备监控', '查看全部设备在线状态、客户端版本与全站操作日志。'],
  'admin-policy': ['系统设置', '设置注册方式、默认月度额度与调用结果缓存时长。']
};

export const tierLabels = {
  monthly: 'Pro 月度套餐（30 天）',
  quarterly: 'Pro 季度套餐（90 天）',
  yearly: 'Pro 年度套餐（365 天）',
  lifetime: 'Pro 永久版'
};

export const auditEventLabels = {
  dashboard_login_google: '登录控制台',
  dashboard_logout: '退出控制台',
  first_admin_claimed: '成为首位管理员',
  user_registered_google: '完成 Google 注册',
  device_paired: '设备配对成功',
  device_pairing_approved: '批准设备配对',
  device_pairing_denied: '拒绝设备配对',
  device_renamed: '重命名设备',
  device_revoked: '停用设备',
  devices_revoked_all: '停用全部设备',
  device_deleted: '删除设备记录',
  devices_revoked_cleared: '清理已停用设备',
  device_offline: '设备离线',
  device_policy_updated: '更新设备策略',
  device_remote_approval_mode_updated: '切换审批方式',
  device_approval_mode_updated: '更新审批策略',
  device_approval_rule_deleted: '移除放行规则',
  invite_created: '创建配对令牌',
  task_submitted: '发起工具调用',
  task_queued: '调用进入队列',
  task_dispatched: '下发调用到设备',
  task_running: '正在执行调用',
  task_awaiting_remote_approval: '等待控制台审批',
  task_remote_approved: '批准设备调用',
  task_remote_denied: '拒绝设备调用',
  task_cancel_requested: '请求取消调用',
  task_result_recovered: '恢复断线调用结果',
  task_succeeded: '调用执行完成',
  task_failed: '调用执行失败',
  task_denied: '调用已被拒绝',
  task_cancelled: '调用已取消',
  task_timed_out: '调用执行超时',
  task_interrupted: '调用异常中断',
  task_uncertain: '调用结果未确认',
  oauth_authorized: '授权 AI 客户端',
  oauth_denied: '拒绝 AI 客户端授权',
  oauth_client_registered: '注册 OAuth 客户端',
  oauth_token_issued: '签发 OAuth 令牌',
  oauth_token_refreshed: '刷新 OAuth 令牌',
  oauth_client_revoked: '撤销客户端授权',
  oauth_revoked_all: '撤销全部客户端授权',
  plan_updated: '套餐状态变更',
  plan_expired_downgraded: 'Pro 到期降级',
  redeem_code_created: '生成 Pro 兑换码',
  redeem_code_revoked: '作废 Pro 兑换码',
  redeem_code_redeemed: '兑换 Pro 套餐',
  registration_invite_created: '生成注册邀请码',
  registration_invite_revoked: '作废注册邀请码',
  admin_user_status_updated: '调整用户状态',
  admin_user_force_logout: '强制断开用户会话',
  admin_user_plan_updated: '调整用户套餐额度',
  admin_device_revoked: '管理员停用设备',
  admin_system_policies_updated: '更新系统运行设置',
  system_setting_updated: '更新系统配置',
  rate_limited: '触发频率限制',
  database_restored: '恢复系统数据'
};

export const auditDetailKeyLabels = {
  actor: '操作账号',
  email: '账号',
  username: '账号',
  role: '角色',
  device: '设备',
  name: '名称',
  remoteApprovalMode: '审批方式',
  approvalMode: '审批策略',
  remoteMode: '审批方式',
  clientId: '客户端 ID',
  clientName: '客户端',
  op: '操作',
  id: '记录 ID',
  status: '状态',
  tier: '套餐',
  prefix: '前缀',
  maxUses: '可用次数',
  durationDays: '有效天数',
  bucket: '限流分组',
  route: '接口',
  scope: '范围',
  deletedDevices: '清理数量',
  revokedDevices: '停用设备数',
  invalidatedPairings: '失效令牌数',
  rememberedRule: '记住规则',
  escalated: '升级确认',
  registrationMode: '注册方式',
  freeMonthlyQuota: '默认月额度',
  resultTtlMinutes: '结果保留(分)',
  customMonthlyQuota: '自定义额度',
  expiresAt: '到期时间',
  targetEmail: '目标账号',
  targetUserId: '目标用户'
};

export const auditValueLabels = {
  full: '完全访问',
  smart: '帮我审批',
  ask: '请求批准',
  open: '开放注册',
  invite_only: '仅邀请码',
  closed: '暂停注册',
  active: '正常',
  disabled: '已停用',
  user: '当前账号',
  global: '全局',
  admin: '管理员',
  free: 'Free',
  pro: 'Pro',
  succeeded: '已完成',
  failed: '失败',
  denied: '已拒绝',
  cancelled: '已取消',
  timed_out: '已超时',
  interrupted: '已中断'
};

export const promptTemplates = {
  inspect: [
    {
      title: '检查在线设备与权限',
      safety: '只读',
      readOnly: true,
      prompt: '请调用 Remote.Command 的 who_am_i 和 list_devices，列出当前账号、在线设备及工作区与权限设置，不要修改任何文件或执行命令。'
    },
    {
      title: '扫描工作区并总结结构',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 先选定我的在线设备，再读取工作区目录结构并总结项目技术栈与核心文件，保持只读，不要做任何修改。'
    },
    {
      title: '全文检索关键词或 TODO',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 的搜索工具在工作区中查找所有 "TODO" 或 "FIXME"，按文件和行号汇总成清单，不要改动代码。'
    }
  ],
  files: [
    {
      title: '排查大文件与清理清单',
      safety: '先出方案',
      readOnly: false,
      prompt: '使用 Remote.Command 检查工作区目录大小和占用较高的临时文件，先整理可清理清单和风险说明等我确认，未确认前不要删除或移动文件。'
    },
    {
      title: '梳理文件命名与目录规范',
      safety: '先出方案',
      readOnly: false,
      prompt: '使用 Remote.Command 只读浏览工作区文件名和目录层级，先输出重命名对照表与整理方案供我确认，不要直接修改文件。'
    }
  ],
  debug: [
    {
      title: '日志与源码联动排错',
      safety: '先出方案',
      readOnly: false,
      prompt: '使用 Remote.Command 读取工作区最近的报错日志和相关源码，定位原因后先解释问题并给出最小修复方案，先不要修改文件。'
    },
    {
      title: '对比两份配置文件差异',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 读取两份配置文件并逐项对比差异与潜在风险，只输出对比结果，不要写入任何配置。'
    }
  ],
  ops: [
    {
      title: '检查磁盘、内存与进程状态',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 只读查看这台设备的磁盘剩余空间、内存占用与当前运行进程，汇总异常情况，不要执行重启或终止操作。'
    },
    {
      title: '排查最近日志尾部报错',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 读取工作区日志目录中最新日志文件的最后 100 行，归纳报错和告警原因，不要更改任何服务配置。'
    }
  ]
};

export const state = {
  csrf: '',
  currentSession: null,
  currentPlanQuota: null,
  gatewayVersion: null,
  gatewayHealth: null,
  devices: [],
  auditRecords: [],
  oauthClients: [],
  usageData: null,
  usageRange: '30d',
  activePanel: 'devices',
  activeActivity: 'tasks',
  activeAdminCodes: 'invites',
  activeAdminFleet: 'devices',
  adminPlanTargetUserId: '',
  adminPlanForm: {
    state: 'idle',
    lastError: ''
  },
  activePromptCat: 'inspect',
  currentTask: '',
  pendingApprovalTask: null,
  openTaskSummary: null,
  taskDetailRequestSeq: 0,
  refreshing: false,
  verifiedCode: '',
  watchOnlineDeviceId: '',
  watchOnlineBaselineIds: new Set(),
  watchOnlineTimer: null,
  noticeTimer: null,
  oauthClientCount: 0,
  pendingEnrollments: [],
  deviceOnboarding: {},
  onboardingTracker: null,
  expandedPolicyDevices: new Set(),
  expandedTroubleshootDevices: new Set(),
  deferredDeviceRender: false,
  clientConnectUserToggled: false,
  policyForm: {
    state: 'idle', // 'idle' | 'editing' | 'saving' | 'saved' | 'error'
    baseline: null,
    lastError: '',
    savedTimer: null
  }
};
