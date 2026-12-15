import { t } from '../i18n.js';

export const THEME_KEY = 'rcm_theme';
export const ONBOARDING_STORAGE_KEY = 'rcm_device_onboarding_v1';
export const FREE_QUOTA = 10000;

export const terminalStates = new Set(['succeeded', 'failed', 'denied', 'cancelled', 'timed_out', 'interrupted']);

export function getTaskStatusLabel(status) {
  return status ? t(`taskStatus.${status}`, {}, undefined) || status : '';
}

function createTranslatedProxy(prefix, knownKeys) {
  const keys = Array.isArray(knownKeys) ? knownKeys : [];
  return new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      const fullKey = `${prefix}.${prop}`;
      const translated = t(fullKey);
      return translated === fullKey && !keys.includes(prop) ? undefined : translated;
    },
    has(_target, prop) {
      if (typeof prop !== 'string') return false;
      const fullKey = `${prefix}.${prop}`;
      return t(fullKey) !== fullKey || keys.includes(prop);
    }
  });
}

const taskStatusKeys = ['queued', 'dispatched', 'awaiting_approval', 'running', 'succeeded', 'failed', 'denied', 'cancelled', 'timed_out', 'interrupted'];
export const labels = new Proxy({}, {
  get(_target, prop) {
    if (typeof prop !== 'string') return undefined;
    return taskStatusKeys.includes(prop) ? t(`taskStatus.${prop}`) : undefined;
  }
});

const capKeys = ['read', 'write', 'exec'];
export function getCapabilityName(cap) {
  return capKeys.includes(cap) ? t(`cap.${cap}`) : cap;
}
export const capabilityNames = createTranslatedProxy('cap', capKeys);

export function getRemoteApprovalModeOptions() {
  return ['full', 'smart', 'ask'].map(value => ({
    value,
    label: t(`mode.${value}.label`),
    description: t(`mode.${value}.desc`)
  }));
}
export const remoteApprovalModeOptions = getRemoteApprovalModeOptions();

export function getRemoteApprovalModeLabel(mode) {
  return mode === 'full' || mode === 'smart' || mode === 'ask' ? t(`mode.${mode}.label`) : mode;
}

export const remoteApprovalModeLabels = new Proxy({}, {
  get(_target, prop) {
    return prop === 'full' || prop === 'smart' || prop === 'ask' ? t(`mode.${prop}.label`) : undefined;
  }
});

export const platformNames = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', android: 'Android' };

const panelIds = ['devices', 'usage', 'plan', 'activity', 'settings', 'admin-overview', 'admin-users', 'admin-codes', 'admin-fleet', 'admin-policy'];
export function getPanelMeta(panelId) {
  if (!panelIds.includes(panelId)) return null;
  return [t(`panel.${panelId}.title`), t(`panel.${panelId}.desc`)];
}
export const panels = new Proxy({}, {
  get(_target, prop) {
    return typeof prop === 'string' && panelIds.includes(prop)
      ? [t(`panel.${prop}.title`), t(`panel.${prop}.desc`)]
      : undefined;
  }
});

const tierKeys = ['monthly', 'quarterly', 'yearly', 'lifetime'];
export function getTierLabel(tier) {
  return tierKeys.includes(tier) ? t(`tier.${tier}`) : tier;
}
export const tierLabels = createTranslatedProxy('tier', tierKeys);

export function getAuditEventLabel(event) {
  if (!event) return '';
  const key = `audit.ev.${event}`;
  const val = t(key);
  return val === key ? event : val;
}

export function getAuditDetailKeyLabel(key) {
  if (!key) return '';
  const full = `audit.key.${key}`;
  const val = t(full);
  return val === full ? key : val;
}

export function getAuditValueLabel(val) {
  if (typeof val !== 'string') return val;
  const full = `audit.val.${val}`;
  const out = t(full);
  return out === full ? val : out;
}

export const auditEventLabels = createTranslatedProxy('audit.ev', []);
export const auditDetailKeyLabels = createTranslatedProxy('audit.key', []);
export const auditValueLabels = createTranslatedProxy('audit.val', []);

const promptCategorySpecs = {
  inspect: [
    { id: 1, readOnly: true },
    { id: 2, readOnly: true },
    { id: 3, readOnly: true }
  ],
  files: [
    { id: 1, readOnly: false },
    { id: 2, readOnly: false }
  ],
  debug: [
    { id: 1, readOnly: false },
    { id: 2, readOnly: true }
  ],
  ops: [
    { id: 1, readOnly: true },
    { id: 2, readOnly: true }
  ]
};

export function getPromptTemplates(cat) {
  const specs = promptCategorySpecs[cat] || [];
  return specs.map(spec => ({
    title: t(`prompt.${cat}.${spec.id}.title`),
    safety: t(`prompt.${cat}.${spec.id}.safety`),
    readOnly: spec.readOnly,
    prompt: t(`prompt.${cat}.${spec.id}.body`)
  }));
}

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
