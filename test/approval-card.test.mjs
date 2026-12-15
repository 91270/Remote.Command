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
  let sectionHeight = options.initialSectionHeight ?? 190;
  let scrollHeight = options.initialScrollHeight ?? 480;
  const followUpMessages = [];
  const toolCalls = [];
  const intrinsicHeights = [];
  const postedMessages = [];
  const resizeCallbacks = [];

  class FakeElement {
    constructor(id) {
      this.id = id;
      this.textContent = '';
      this.className = '';
      this.hidden = id === 'message';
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
    'outside-banner', 'preview-area', 'command-wrap', 'command-pre', 'details-wrap',
    'details-summary', 'digest-label',
    'args-detail-pre', 'digest-detail', 'args-wrap', 'args-pre', 'remember-wrap',
    'remember-check', 'remember-label', 'feedback', 'message', 'actions-bar',
    'open-link-btn', 'deny-btn', 'approve-btn'
  ];
  for (const id of ids) elements.set(id, new FakeElement(id));
  const sectionEl = new FakeElement('section');
  sectionEl.getBoundingClientRect = () => ({ height: sectionHeight });
  Object.defineProperty(sectionEl, 'offsetHeight', { get: () => sectionHeight });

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
      documentElement: {
        get scrollHeight() {
          return scrollHeight;
        }
      },
      getElementById: id => elements.get(id) ?? null,
      querySelector: selector => (selector === 'section' ? sectionEl : null)
    },
    openai: options.disableOpenAi ? undefined : {
      ...(options.locale ? { locale: options.locale } : {}),
      toolOutput: options.initialToolOutput ?? null,
      callTool: async (name, args) => {
        toolCalls.push({ name, args });
        if (!options.callTool) throw new Error('Unexpected callTool');
        return await options.callTool(name, args);
      },
      sendFollowUpMessage: async payload => {
        followUpMessages.push(payload.prompt);
      },
      notifyIntrinsicHeight: height => {
        intrinsicHeights.push(height);
      },
      openExternal: async () => {}
    },
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    open: () => {}
  };
  const parentObj = options.embedded
    ? {
        postMessage: (data, targetOrigin) => {
          postedMessages.push({ data, targetOrigin });
        }
      }
    : windowObj;
  windowObj.parent = parentObj;
  windowObj.window = windowObj;

  const context = {
    window: windowObj,
    document: windowObj.document,
    ...(options.navigator ? { navigator: options.navigator } : {}),
    Date: FakeDate,
    ResizeObserver: class {
      constructor(cb) {
        this.cb = cb;
      }
      observe() {
        resizeCallbacks.push(this.cb);
      }
    },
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
    intrinsicHeights,
    postedMessages,
    activeIntervalCount: () => intervals.size,
    advanceTime: ms => { now += ms; },
    setSectionHeight: (nextSectionHeight, nextScrollHeight) => {
      sectionHeight = nextSectionHeight;
      if (typeof nextScrollHeight === 'number') scrollHeight = nextScrollHeight;
    },
    triggerResize: () => {
      for (const cb of resizeCallbacks) cb();
    },
    dispatchParentMessage: (data, origin = 'https://host.example') => {
      for (const fn of windowListeners.get('message') ?? []) {
        fn({ source: parentObj, origin, data });
      }
    },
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

test('approval-card checks the original call instead of inferring expiry from the local clock', async () => {
  const card = await mountApprovalCard({
    initialToolOutput: pendingCardPayload(),
    callTool: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ status: 'awaiting_approval' }) }]
    })
  });

  card.advanceTime(301_000);
  await card.tickIntervals();

  assert.equal(card.el('status-pill').textContent, '状态待核实');
  assert.equal(card.el('approve-btn').disabled, true);
  assert.equal(card.el('deny-btn').disabled, true);
  assert.ok(card.toolCalls.length > 0);
  assert.ok(card.toolCalls.every(c => c.name === 'get_tool_result' && c.args.call_id === pendingCardPayload().call_id));
  assert.equal(card.followUpMessages.length, 0);
});

test('approval-card reconciles a completed task after a pause and a temporary outage', async () => {
  let offline = true;
  const card = await mountApprovalCard({
    initialToolOutput: pendingCardPayload(),
    callTool: async () => {
      if (offline) throw new Error('offline');
      return { _meta: { remoteCommand: { status: 'succeeded' } } };
    }
  });
  card.advanceTime(301_000);
  await card.tickIntervals();
  assert.equal(card.el('status-pill').textContent, '状态待核实');
  offline = false;
  await card.tickIntervals();
  assert.equal(card.el('status-pill').textContent, '已完成');
  assert.equal(card.activeIntervalCount(), 0);
  assert.equal(card.followUpMessages.length, 1);
  assert.ok(card.toolCalls.every(c => c.name === 'get_tool_result'));
});

test('approval-card keeps pending view compact and collapses preview/actions after inline approval', async () => {
  const card = await mountApprovalCard({
    initialToolOutput: pendingCardPayload({
      remember_candidate: { kind: 'prefix', label: 'ls *' }
    }),
    callTool: async (name, args) => {
      assert.equal(name, 'decide_remote_approval');
      assert.equal(args.decision, 'approve');
      return {
        content: [{ type: 'text', text: JSON.stringify({ status: 'queued' }) }],
        _meta: { remoteCommand: { status: 'queued' } }
      };
    }
  });

  assert.equal(card.el('preview-area').hidden, false);
  assert.equal(card.el('actions-bar').hidden, false);
  assert.equal(card.el('message').hidden, true);
  assert.equal(card.el('countdown').textContent, '剩余 5:00');
  assert.equal(card.el('digest-detail').textContent, 'digest-123');
  assert.match(card.el('workspace').textContent, /\/workspace/);

  card.el('approve-btn').click();
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(card.el('status-pill').textContent, '已批准·排队中');
  assert.equal(card.el('preview-area').hidden, true);
  assert.equal(card.el('actions-bar').hidden, true);
  assert.equal(card.el('remember-wrap').hidden, true);
  assert.equal(card.el('open-link-btn').hidden, true);
  assert.equal(card.el('approve-btn').hidden, true);
  assert.equal(card.el('deny-btn').hidden, true);
  assert.equal(card.el('feedback').hidden, false);
  assert.equal(card.el('details-wrap').hidden, false);
  assert.equal(card.el('message').hidden, false);
  assert.equal(card.followUpMessages.length, 1);
});

test('approval-card measures section height accurately and reports smaller heights on collapse', async () => {
  const card = await mountApprovalCard({
    embedded: true,
    initialSectionHeight: 204,
    initialScrollHeight: 460
  });

  card.dispatchParentMessage({
    jsonrpc: '2.0',
    id: 1,
    result: { hostCapabilities: { serverTools: true } }
  });
  card.dispatchParentMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { structuredContent: pendingCardPayload() }
  });

  assert.equal(card.intrinsicHeights.at(-1), 204);
  const sizeChangedNotifications = () =>
    card.postedMessages.filter(m => m.data?.method === 'ui/notifications/size-changed').map(m => m.data.params.height);
  assert.deepEqual(sizeChangedNotifications(), [204]);

  card.setSectionHeight(84, 460);
  card.triggerResize();

  assert.equal(card.intrinsicHeights.at(-1), 84);
  assert.deepEqual(sizeChangedNotifications(), [204, 84]);
});

test('approval-card includes narrow-viewport mobile responsive layout rules', async () => {
  const html = await readFile(new URL('../web/approval-card.html', import.meta.url), 'utf8');
  assert.match(html, /@media \(max-width: 440px\)/);
  assert.match(html, /grid-template-columns: 1fr 1fr/);
  assert.match(html, /min-height: 44px/);
  assert.match(html, /overflow-wrap: anywhere/);
  assert.match(html, /touch-action: manipulation/);
});

test('approval-card localizes to English from window.openai.locale, hostContext.locale, or non-zh navigator', async () => {
  // 1. window.openai.locale = 'en-US'
  const cardOpenAi = await mountApprovalCard({
    locale: 'en-US',
    initialToolOutput: pendingCardPayload({
      outside_workspace: true,
      approval_paths: ['/etc/hosts'],
      remember_candidate: { label: 'read workspace' }
    }),
    callTool: async (name) => {
      if (name === 'decide_remote_approval') {
        return {
          content: [{ type: 'text', text: JSON.stringify({ status: 'queued' }) }],
          _meta: { remoteCommand: { call_id: '11111111-1111-4111-8111-111111111111', status: 'queued' } }
        };
      }
      return { content: [] };
    }
  });
  assert.equal(cardOpenAi.el('status-pill').textContent, 'Awaiting Approval');
  assert.equal(cardOpenAi.el('approve-btn').textContent, 'Approve');
  assert.equal(cardOpenAi.el('deny-btn').textContent, 'Deny');
  assert.equal(cardOpenAi.el('open-link-btn').textContent, 'Open in Browser');
  assert.equal(cardOpenAi.el('details-summary').textContent, 'Details & arguments');
  assert.equal(cardOpenAi.el('digest-label').textContent, 'Digest: ');
  assert.match(cardOpenAi.el('outside-banner').textContent, /outside the default workspace \(\/etc\/hosts\)/);
  assert.equal(cardOpenAi.el('countdown').textContent, '5:00 left');

  cardOpenAi.el('approve-btn').click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(cardOpenAi.el('status-pill').textContent, 'Approved · Queued');
  assert.match(cardOpenAi.el('feedback').textContent, /Approved\. Waiting for the device/);
  assert.match(cardOpenAi.followUpMessages[0], /Call 11111111-1111-4111-8111-111111111111 was approved/);

  // 2. MCP ui/initialize hostContext.locale = 'en-GB'
  const cardMcp = await mountApprovalCard({
    embedded: true,
    disableOpenAi: true
  });
  cardMcp.dispatchParentMessage({
    jsonrpc: '2.0',
    id: 1,
    result: { hostCapabilities: { serverTools: true }, hostContext: { locale: 'en-GB' } }
  });
  cardMcp.dispatchParentMessage({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: { structuredContent: pendingCardPayload({ remember_candidate: { label: 'list_files' } }) }
  });
  assert.equal(cardMcp.el('status-pill').textContent, 'Awaiting Approval');
  assert.equal(cardMcp.el('remember-label').textContent, 'Remember "list_files" for this device in Smart Approval');

  // 3. Browser navigator with non-zh locale falls back to English
  const cardNav = await mountApprovalCard({
    navigator: { language: 'fr-FR', languages: ['fr-FR', 'de-DE'] },
    initialToolOutput: pendingCardPayload()
  });
  assert.equal(cardNav.el('status-pill').textContent, 'Awaiting Approval');
  assert.equal(cardNav.el('approve-btn').textContent, 'Approve');
});
