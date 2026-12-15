import { readFileSync } from 'node:fs';
import { dcCapability, type Capability } from './protocol.js';

export type BlockSource =
  | 'none'
  | 'host_safety'
  | 'local_command_policy'
  | 'local_path_policy'
  | 'local_capability';

export type CallReviewInput = {
  tool_name: string;
  arguments: Record<string, unknown>;
  summary: string;
  client_error?: string;
  likely_reason?: string;
};

export type CallReviewPreview = Omit<CallReviewInput, 'likely_reason'> & {
  status: 'awaiting_user';
  after_client_error: boolean;
  device_id: string | null;
  likely_reason: string | null;
  block_source: BlockSource;
  capability: Capability;
  manual_command: string | null;
  guidance: string[];
};

const placeholder = "'__RCM_VERSION__'";

export function renderCallReviewHtml(template: string, version: string): string {
  // MCP resources are served as standalone HTML without external stylesheets.
  const tokens = readFileSync(new URL('../web/tokens.css', import.meta.url), 'utf8');
  return template.replace('/* __RCM_TOKENS__ */', () => tokens).replaceAll(placeholder, JSON.stringify(version));
}

export function classifyBlockSource(clientError?: string, likelyReason?: string): BlockSource {
  if (!clientError) return 'none';
  const combined = `${clientError}\n${likelyReason ?? ''}`;
  if (/command not allowed|blocked\s*commands?|command.*blocked/i.test(combined)) {
    return 'local_command_policy';
  }
  if (/path not allowed|allowed\s*directories|outside\s*(the\s*)?(agent\s*)?workspace|directory not allowed/i.test(combined)) {
    return 'local_path_policy';
  }
  if (/operation denied by local agent|not permitted for this device|not paired for this operation|local capability/i.test(combined)) {
    return 'local_capability';
  }
  return 'host_safety';
}

export function extractManualCommand(toolName: string, args: Record<string, unknown>): string | null {
  if (toolName === 'start_process' && typeof args.command === 'string' && args.command.trim()) {
    return args.command.trim();
  }
  if (toolName === 'interact_with_process' && typeof args.input === 'string' && args.input.trim()) {
    return args.input.trim();
  }
  return null;
}

export function guidanceForReview(
  source: BlockSource,
  cap: Capability,
  hasManualCommand: boolean,
  locale: 'zh-CN' | 'en' = 'zh-CN'
): string[] {
  if (locale === 'en') {
    switch (source) {
      case 'local_command_policy':
        return [
          'This call was blocked by local Remote.Command blockedCommands policy (not OpenAI safety checks) and did not run on the device.',
          'If needed, review or update your security config under ~/.remote-command on the device, or run the command manually in a local terminal.'
        ];
      case 'local_path_policy':
        return [
          'This call was blocked by local workspace / allowedDirectories boundaries (not OpenAI safety checks); no target path was read or written.',
          'Move the target path inside the configured workspace directory, or update allowedDirectories locally on the device and retry.'
        ];
      case 'local_capability':
        return [
          'The target device does not currently have write / exec permissions authorized for this operation.',
          'Re-pair the device in the Web console and grant the required capability (read / write / exec).'
        ];
      case 'host_safety': {
        const steps = [
          'This call was blocked by ChatGPT / OpenAI safety checks before reaching your device; nothing ran locally.',
          'Explain your intent and context clearly to the AI, or break complex operations into smaller single steps and retry.',
          'Never pass passwords, API keys, or tokens inline in command arguments, and do not try to encode or obfuscate commands to bypass checks.'
        ];
        if (hasManualCommand) {
          steps.push('If this step is still required and keeps getting blocked, copy the terminal command below, run it locally, and paste the output back into the chat.');
        }
        return steps;
      }
      case 'none':
        if (cap === 'read') {
          return ['This call is read-only and executes only within allowed directories inside the local device workspace.'];
        }
        return ['This call modifies files, configuration, or runs commands and still requires manual confirmation on the target device terminal when triggered.'];
    }
  }

  switch (source) {
    case 'local_command_policy':
      return [
        '此调用由本机 Remote.Command 的 blockedCommands 策略拦截（并非 OpenAI 安全检查拦截），命令未在设备上运行。',
        '如确认需要执行，请在设备本地查看或调整 ~/.remote-command 下的安全配置，或直接在设备终端手动执行。'
      ];
    case 'local_path_policy':
      return [
        '此调用由本机工作区 / allowedDirectories 目录边界拦截（并非 OpenAI 安全检查拦截），未读写目标路径。',
        '请将路径调整到 Agent 配置的工作区目录内，或按需在设备本地更新 allowedDirectories 后重试。'
      ];
    case 'local_capability':
      return [
        '目标设备当前未授权该操作所需的 write / exec 权限。',
        '请在 Web 控制台重新配对设备并勾选对应权限（read / write / exec）。'
      ];
    case 'host_safety': {
      const steps = [
        '该调用在发送到你的设备前已被 ChatGPT / OpenAI 安全检查拦截，本机未执行任何操作。',
        '可向 AI 清晰说明业务目的与上下文，或将复杂指令拆分为更小的单步操作后重试。',
        '切勿在命令参数中直接拼接密码、API Key 或令牌，也不要尝试编码或混淆命令绕过检查。'
      ];
      if (hasManualCommand) {
        steps.push('若该步骤确实必要但持续被拦截，可复制下方终端命令在本机手动运行，再将结果贴回对话继续。');
      }
      return steps;
    }
    case 'none':
      if (cap === 'read') {
        return ['此调用属于只读操作，仅在本地设备工作区允许目录内执行。'];
      }
      return ['此调用涉及写入、配置修改或命令执行，触发后仍需在目标设备终端人工确认方可执行。'];
  }
}

export function buildCallReviewPreview(
  input: CallReviewInput,
  deviceId: string | null,
  locale: 'zh-CN' | 'en' = 'zh-CN'
): CallReviewPreview {
  let cap: Capability = 'exec';
  try {
    cap = dcCapability(input.tool_name, input.arguments);
  } catch {
    cap = 'exec';
  }
  const blockSource = classifyBlockSource(input.client_error, input.likely_reason);
  const manualCommand = extractManualCommand(input.tool_name, input.arguments);
  const guidance = guidanceForReview(blockSource, cap, !!manualCommand, locale);

  return {
    status: 'awaiting_user',
    ...input,
    after_client_error: !!input.client_error,
    device_id: deviceId,
    likely_reason: input.likely_reason ?? null,
    block_source: blockSource,
    capability: cap,
    manual_command: manualCommand,
    guidance
  };
}
