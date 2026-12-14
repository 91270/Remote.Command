import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

function extractApprovalCardScript(html) {
  const match = /<script>([\s\S]*?)<\/script>/i.exec(html);
  assert.ok(match, 'approval-card.html should contain an inline <script>');
  return match[1];
}

async function mountApprovalCard(options = {}) {
  const html = await readFile(new URL('../web/approval-card.html', import.meta.url), 'utf8');
  const script = extractApprovalCardScript(html).replaceAll('__RCM_VERSION__', '"0.8.1"');

  let now = options.initialNow ?? 1_700_000_000_000;
  let nextTimerId = 1;
  const intervals = new Map();
  const timeouts = new Map();
  const elements = new Map();
  const followUpMessages = [];
  const toolCalls = [];

  class FakeElement {
    constructor(id) {
      this.id = id;
      this.textContent = '';
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.listeners = new Map();
      this.classList = {
        classes: new Set(),
        add: cls => this.classList.classes.add(cls),
        remove: cls => this.classList.classes.delete(cls),
        toggle: (cls, force) => {
          if (force) this.classList.classes.add(cls);
          else this.classList.classes.delete(cls);
        },
        contains: cls => this.classList.classes.has(cls)
      };
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') ?? []) fn();
    }
  }

  const ids = [
    'status-pill', 'tool-pill', 'cap-pill', 'device-name', 'workspace', 'countdown',
    'outside-banner', 'command-wrap', 'command-pre', 'args-detail-pre', 'digest-detail',
    'args-wrap', 'args-pre', 'digest-inline', 'remember-wrap', 'remember-check',
    'remember-label', 'feedback', 'message', 'open-link-btn', 'deny-btn', 'approve-btn'
  ];
  for (const id of ids) elements.set(id, new FakeElement(id));
  const sectionEl = new FakeElement('section');

  class FakeDate extends Date {
    constructor(...args) {
      super(args.length === 0 ? now : args[0]);
    }
    static now() {
      return now;
    }
  }

  const windowListeners = new Map();
  const windowObj = {
    location: { origin: 'https://mcp.example.com' },
    document: {
      documentElement: { scrollHeight: 300 },
      getElementById: id => elements.get(id) ?? null,
      querySelector: selector => (selector === 'section' ? sectionEl : null)
    },
    openai: {
      toolOutput: options.initialToolOutput ?? null,
      callTool: async (name, args) => {
        toolCalls.push({ name, args });
        if (!options.callTool) throw new Error('Unexpected callTool');
        return await options.callTool(name, args);
      },
      sendFollowUpMessage: async payload => {
        followUpMessages.push(payload.prompt);
      },
      openExternal: async () => {}
    },
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    open: () => {}
  };
  windowObj.parent = windowObj;
  windowObj.window = windowObj;

  const context = {
    window: windowObj,
    document: windowObj.document,
    Date: FakeDate,
    ResizeObserver: class { observe() {} },
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: id => { intervals.delete(id); },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: id => { timeouts.delete(id); },
    JSON,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    Error,
    Map,
    Set
  };

  vm.runInNewContext(script, context);

  return {
    el: id => elements.get(id),
    followUpMessages,
    toolCalls,
    activeIntervalCount: () => intervals.size,
    advanceTime: ms => { now += ms; },
    async tickIntervals() {
      for (const entry of [...intervals.values()]) {
        await entry.fn();
      }
    }
  };
}

function pendingCardPayload(overrides = {}) {
  return {
    call_id: '11111111-1111-4111-8111-111111111111',
    status: 'awaiting_approval',
    approval_source: 'remote',
    device_id: '22222222-2222-4222-8222-222222222222',
    device_name: 'MacBook Pro',
    workspace: '/workspace',
    tool_name: 'start_process',
    capability: 'exec',
    command: 'ls -la',
    arguments: { command: 'ls -la' },
    args_digest: 'digest-123',
    outside_workspace: false,
    approval_paths: [],
    remember_candidate: null,
    expires_at: new Date(1_700_000_000_000 + 300_000).toISOString(),
    approval_url: 'https://mcp.example.com/approve/11111111-1111-4111-8111-111111111111',
    ...overrides
  };
}

test('approval-card transitions to 执行失败 when get_tool_result returns tool failure with isError=true', async () => {
  const responses = [
    {
      isError: true,
      content: [{ type: 'text', text: 'Command failed with exit code 1' }],
      _meta: { remoteCommand: { call_id: '11111111-1111-4111-8111-111111111111', status: 'failed' } }
    }
  ];
  const card = await mountApprovalCard({
    initialToolOutput: pendingCardPayload(),
    callTool: async () => responses.shift()
  });

  assert.equal(card.el('status-pill').textContent, '等待审批');
  assert.equal(card.activeIntervalCount(), 2);

  await card.tickIntervals();

  assert.equal(card.el('status-pill').textContent, '执行失败');
  assert.equal(card.el('countdown').hidden, true);
  assert.equal(card.el('countdown').textContent, '');
  assert.equal(card.activeIntervalCount(), 0);
  assert.equal(card.el('approve-btn').hidden, true);
  assert.equal(card.el('deny-btn').hidden, true);
  assert.match(card.el('feedback').textContent, /失败/);
  assert.equal(card.followUpMessages.length, 1);
  assert.match(card.followUpMessages[0], /执行失败.*get_tool_result/);
});

test('approval-card falls back to 执行失败 if host strips _meta on native tool error', async () => {
  const card = await mountApprovalCard({
    initialToolOutput: pendingCardPayload(),
    callTool: async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Permission denied on host' }]
    })
  });

  await card.tickIntervals();

  assert.equal(card.el('status-pill').textContent, '执行失败');
  assert.equal(card.activeIntervalCount(), 0);
  assert.equal(card.followUpMessages.length, 1);
  assert.match(card.followUpMessages[0], /执行失败/);
});

test('approval-card recovers after transient lookup errors or thrown transport errors', async () => {
  let step = 0;
  const card = await mountApprovalCard({
    initialToolOutput: pendingCardPayload(),
    callTool: async () => {
      step++;
      if (step === 1) throw new Error('Temporary network hiccup');
      if (step === 2) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: 'Temporary lookup error' }) }],
          _meta: { remoteCommand: { call_id: '11111111-1111-4111-8111-111111111111', lookup_error: true } }
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify({ status: 'awaiting_approval' }) }],
        _meta: { remoteCommand: { call_id: '11111111-1111-4111-8111-111111111111', status: 'awaiting_approval' } }
      };
    }
  });

  await card.tickIntervals();
  assert.equal(card.el('status-pill').textContent, '等待审批');
  assert.equal(card.activeIntervalCount(), 2);
  await card.tickIntervals();
  assert.equal(card.el('status-pill').textContent, '等待审批');
  assert.equal(card.followUpMessages.length, 0);
});

test('approval-card distinguishes cancelled, denied, expired, and interrupted statuses without misreporting', async () => {
  const scenarios = [
    {
      meta: { status: 'cancelled' },
      expectedLabel: '已取消',
      expectedFeedback: /已取消/,
      expectedPrompt: /已取消调用/,
      forbiddenPrompt: /已拒绝/
    },
    {
      meta: { status: 'denied', outcome_reason: 'remote_denied' },
      expectedLabel: '已拒绝执行',
      expectedFeedback: /拒绝执行/,
      expectedPrompt: /已拒绝调用/
    },
    {
      meta: { status: 'denied', outcome_reason: 'approval_expired' },
      expectedLabel: '已过期',
      expectedFeedback: /已过期/,
      expectedPrompt: /审批已过期/,
      forbiddenPrompt: /已拒绝/
    },
    {
      meta: { status: 'interrupted', outcome_reason: 'disconnected' },
      expectedLabel: '已中断',
      expectedFeedback: /已中断/,
      expectedPrompt: /执行已中断.*get_tool_result/
    }
  ];

  for (const sc of scenarios) {
    const card = await mountApprovalCard({
      initialToolOutput: pendingCardPayload(),
      callTool: async () => ({
        content: [{ type: 'text', text: JSON.stringify({ status: sc.meta.status }) }],
        _meta: { remoteCommand: { call_id: '11111111-1111-4111-8111-111111111111', ...sc.meta } }
      })
    });

    await card.tickIntervals();
    assert.equal(card.el('status-pill').textContent, sc.expectedLabel);
    assert.match(card.el('feedback').textContent, sc.expectedFeedback);
    assert.equal(card.followUpMessages.length, 1);
    assert.match(card.followUpMessages[0], sc.expectedPrompt);
    if (sc.forbiddenPrompt) {
      assert.equal(sc.forbiddenPrompt.test(card.followUpMessages[0]), false);
    }
    assert.equal(card.activeIntervalCount(), 0);
  }
});

test('approval-card stops timers and locks buttons when local countdown expires', async () => {
  const card = await mountApprovalCard({
    initialToolOutput: pendingCardPayload(),
    callTool: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ status: 'awaiting_approval' }) }]
    })
  });

  card.advanceTime(301_000);
  await card.tickIntervals();

  assert.equal(card.el('status-pill').textContent, '已过期');
  assert.equal(card.el('approve-btn').disabled, true);
  assert.equal(card.el('deny-btn').disabled, true);
  assert.equal(card.activeIntervalCount(), 0);
  assert.equal(card.followUpMessages.length, 0);
});
