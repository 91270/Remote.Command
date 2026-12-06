export const THEME_KEY = 'rcm_theme';
export const ONBOARDING_STORAGE_KEY = 'rcm_device_onboarding_v1';
export const FREE_QUOTA = 10000;

export const terminalStates = new Set(['succeeded', 'failed', 'denied', 'cancelled', 'timed_out', 'interrupted']);

export const labels = {
  queued: '排队中', dispatched: '已派发', awaiting_approval: '待确认', running: '运行中',
  succeeded: '已完成', failed: '失败', denied: '已拒绝', cancelled: '已取消', timed_out: '已超时', interrupted: '已中断'
};

export const capabilityNames = { read: '读取', write: '写入', exec: '命令' };

export const approvalModeLabels = {
  client: '关闭本机终端确认（默认）',
  'exec-only': '仅命令需本机确认',
  strict: '写入与命令需本机确认'
};

export const remoteApprovalModeLabels = {
  full: '完全访问',
  smart: '帮我审批',
  ask: '请求批准'
};

export const capabilityProfiles = {
  full: { label: '完整能力（读 / 写 / 命令）', capabilities: ['read', 'write', 'exec'] },
  readwrite: { label: '读写文件（读 / 写）', capabilities: ['read', 'write'] },
  readonly: { label: '仅读取（只读）', capabilities: ['read'] }
};

export const permissionPresets = {
  full: { label: '完全访问', capabilities: ['read', 'write', 'exec'], approvalMode: 'client' },
  safe: { label: '安全模式', capabilities: ['read', 'write', 'exec'], approvalMode: 'exec-only' },
  readonly: { label: '仅读取', capabilities: ['read'], approvalMode: 'client' }
};

export const platformNames = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', android: 'Android' };

export const panels = {
  devices: ['设备', '通过 Remote MCP 让 AI 客户端安全访问你的电脑。'],
  usage: ['用量', '查看当月与近 30 天调用趋势、工具排行、设备分布与软配额状态。'],
  plan: ['套餐与计费', '管理 Free（10,000 次/月）与 Pro（Unlimited）套餐权益。'],
  activity: ['任务与审计', '跟踪远程工具调用、本机审批与安全审计记录。'],
  settings: ['设置', '管理账号资料、外观主题与外部 OAuth 授权。'],
  'admin-overview': ['全站概览', '查看全站用户、在线设备、月度调用与码券发放概况。'],
  'admin-users': ['用户与套餐', '管理多租户成员状态、会话安全与 Free/Pro 套餐配额。'],
  'admin-codes': ['邀请码与兑换码', '生成与作废注册邀请码及 Pro 兑换码，查看全站核销流水。'],
  'admin-fleet': ['全站设备与审计', '跨租户设备在线监控、紧急撤销与全站操作审计检索。'],
  'admin-policy': ['系统策略', '配置注册准入策略、默认月度配额与任务正文短时保留时长。']
};

export const tierLabels = {
  monthly: 'Pro 月卡（30 天）',
  quarterly: 'Pro 季卡（90 天）',
  yearly: 'Pro 年卡（365 天）',
  lifetime: 'Pro 永久卡'
};

export const promptTemplates = {
  inspect: [
    {
      title: '检查在线设备与权限',
      safety: '只读',
      readOnly: true,
      prompt: '请调用 Remote.Command 的 who_am_i 和 list_devices，列出当前账号、在线设备及可用权限，不要修改任何文件或执行命令。'
    },
    {
      title: '扫描工作区并总结结构',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 先选定我的在线设备，再读取工作区目录结构并总结项目技术栈与核心文件，保持只读不作任何修改。'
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
      prompt: '使用 Remote.Command 检查工作区目录大小与占用较高的临时或冗余文件，先整理可清理清单和风险说明等我确认，未确认前不要删除或移动文件。'
    },
    {
      title: '梳理文件命名与目录规范',
      safety: '先出方案',
      readOnly: false,
      prompt: '使用 Remote.Command 只读浏览工作区文件名与目录层级，先输出结构重命名对照表与迁移方案供我审核，不要直接写文件。'
    }
  ],
  debug: [
    {
      title: '日志与源码联动排错',
      safety: '先出方案',
      readOnly: false,
      prompt: '使用 Remote.Command 读取工作区最近的报错日志与相关源码文件，定位根因后先向我解释问题并给出最小修复方案，先不要修改文件。'
    },
    {
      title: '比对两份配置文件差异',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 读取两份配置文件并逐项对比差异与潜在风险，只输出对比分析报告，不要写入任何配置。'
    }
  ],
  ops: [
    {
      title: '检查磁盘、内存与进程状态',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 只读查看目标设备的磁盘剩余空间、内存占用与当前运行进程概况，汇总潜在异常，不要执行重启或终止操作。'
    },
    {
      title: '排查最近日志尾部报错',
      safety: '只读',
      readOnly: true,
      prompt: '使用 Remote.Command 读取工作区日志目录中最新日志文件末尾 100 行，归纳错误或告警原因，保持只读，不要更改服务配置。'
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
  policyForm: {
    state: 'idle', // 'idle' | 'editing' | 'saving' | 'saved' | 'error'
    baseline: null,
    lastError: '',
    savedTimer: null
  }
};
