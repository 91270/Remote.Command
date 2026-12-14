import { createAgentTranslator, formatReadyLabel, getActiveAgentLocale, type AgentLocale } from './agent-i18n.js';
import { RotatingLogger } from './logger.js';

const ansiPattern = /\x1b\[[0-9;]*m/g;
const sensitiveKeyPattern = /^(token|access_?token|refresh_?token|password|passwd|secret|api_?key|authorization|cookie|credential|private_?key)$/i;

const bannerLines = [
  ' ____  _____ __  __  ___ _____ _____    ____ ___  __  __ __  __    _    _   _ ____  ',
  '|  _ \\| ____|  \\/  |/ _ \\_   _| ____|  / ___/ _ \\|  \\/  |  \\/  |  / \\  | \\ | |  _ \\ ',
  '| |_) |  _| | |\\/| | | | || | |  _|   | |  | | | | |\\/| | |\\/| | / _ \\ |  \\| | | | |',
  '|  _ <| |___| |  | | |_| || | | |___  | |__| |_| | |  | | |  | |/ ___ \\| |\\  | |_| |',
  '|_| \\_\\_____|_|  |_|\\___/ |_| |_____|  \\____\\___/|_|  |_|_|  |_/_/   \\_\\_| \\_|____/ '
];

/** Format a local 24-hour HH:MM:SS timestamp. */
export function formatTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Strip ANSI SGR escape sequences from a string. */
export function stripAnsi(text: string): string {
  return text.replace(ansiPattern, '');
}

/** Format a millisecond duration into ms / s / m s. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return `${Math.max(0, Math.round(Number.isFinite(ms) ? ms : 0))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

/** Recursively clone objects/arrays up to depth 6, redacting sensitive keys. */
export function redactSensitive(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 6) return '[Object]';
  if (Array.isArray(value)) return value.map(item => redactSensitive(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = sensitiveKeyPattern.test(key) ? '[REDACTED]' : redactSensitive(val, depth + 1);
  }
  return out;
}

/** Redact sensitive fields and serialize tool arguments with length caps. */
export function redactAndFormatArgs(args: unknown, verbose: boolean): string {
  const limit = verbose ? 4000 : 300;
  let serialized: string;
  try {
    serialized = JSON.stringify(redactSensitive(args));
  } catch {
    serialized = String(args);
  }
  if (serialized === undefined) serialized = '{}';
  return serialized.length > limit ? serialized.slice(0, limit) + '…' : serialized;
}

/** Format tool execution output into a bounded single- or multi-line preview. */
export function formatToolOutputPreview(
  text: string | undefined,
  verbose: boolean,
  locale: AgentLocale = getActiveAgentLocale()
): string {
  const t = createAgentTranslator(locale);
  if (!text || !text.trim()) return t('ui.emptyOutput');
  const normalized = text.replace(/\r\n/g, '\n');
  if (verbose) {
    const limit = 8000;
    if (normalized.length <= limit) return normalized;
    return `${normalized.slice(0, limit)}${t('ui.previewVerboseTruncated', { chars: normalized.length - limit })}`;
  }
  const maxLines = 6;
  const maxChars = 400;
  const lines = normalized.split('\n');
  const slicedLines = lines.slice(0, maxLines);
  let preview = slicedLines.join('\n');
  let truncated = lines.length > maxLines;
  if (preview.length > maxChars) {
    preview = preview.slice(0, maxChars);
    truncated = true;
  }
  if (!truncated) return preview;
  const remaining = Math.max(0, normalized.length - preview.length);
  return `${preview}${t('ui.previewConciseTruncated', { chars: remaining, lines: lines.length })}`;
}

export type AgentUiOptions = {
  verbose?: boolean;
  debug?: boolean;
  serviceMode?: boolean;
  color?: boolean;
  locale?: AgentLocale;
  logDir?: string;
  logTaskPreviews?: boolean;
  writeOut?: (line: string) => void;
  writeErr?: (line: string) => void;
  now?: () => Date;
};

export type ReadyBannerInfo = {
  userEmail?: string;
  deviceId: string;
  deviceName: string;
  gateway: string;
  workspace: string;
  capabilities: readonly string[];
  approvalMode: string;
  version: string;
  logDir?: string;
  logTaskPreviews?: boolean;
  coreToolsCount?: number;
};

/** Create the Agent terminal UI formatter and optional rotating file logger. */
export function createAgentUi(options: AgentUiOptions = {}) {
  const verbose = Boolean(options.verbose);
  const debugEnabled = Boolean(options.debug);
  const serviceMode = Boolean(options.serviceMode);
  const logTaskPreviews = Boolean(options.logTaskPreviews);
  const locale = options.locale ?? getActiveAgentLocale();
  const t = createAgentTranslator(locale);
  const color = !serviceMode && (options.color ?? Boolean(process.stdout.isTTY && !process.env.NO_COLOR));
  const writeOut = options.writeOut ?? (line => console.log(line));
  const writeErr = options.writeErr ?? (line => console.error(line));
  const now = options.now ?? (() => new Date());

  let fileLogger: RotatingLogger | undefined;
  let loggerInitFailed = false;
  if (options.logDir) {
    try {
      fileLogger = new RotatingLogger({ dir: options.logDir, maxBytes: 10 * 1024 * 1024, maxFiles: 5 });
    } catch {
      loggerInitFailed = true;
    }
  }

  const paint = (code: string, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const dim = (text: string) => paint('90', text);
  const cyan = (text: string) => paint('36', text);
  const green = (text: string) => paint('32', text);
  const yellow = (text: string) => paint('33', text);
  const red = (text: string) => paint('31', text);
  const bold = (text: string) => paint('1', text);

  let lastUnreachableNoticeAt = 0;

  function emit(level: 'INFO' | 'WARN' | 'ERROR', consoleMessage: string, fileMessage?: string) {
    const visibleMessage = serviceMode && !logTaskPreviews && fileMessage !== undefined
      ? fileMessage
      : consoleMessage;
    const stamp = `[${formatTime(now())}]`;
    const prefix = dim(stamp);
    const lines = visibleMessage.split('\n');
    const sink = level === 'ERROR' ? writeErr : writeOut;
    for (const line of lines) {
      sink(line ? `${prefix} ${line}` : prefix);
    }
    if (fileLogger) {
      try {
        fileLogger.write(level, stripAnsi(fileMessage ?? consoleMessage), false);
      } catch {
        // Rotating file logging must never disrupt Agent operation.
      }
    }
  }

  function emitSection(title: string, bodyRows: string[], footer: string) {
    emit('INFO', cyan(`┌─ ${title}`));
    for (const row of bodyRows) emit('INFO', `${cyan('│')} ${row}`);
    emit('INFO', `${cyan('└─')} ${footer}`);
  }

  if (loggerInitFailed && options.logDir) {
    emit('WARN', t('ui.loggerInitFailed', { logDir: options.logDir }));
  }

  return {
    banner() {
      if (serviceMode) {
        emit('INFO', t('ui.bannerStarting'));
        return;
      }
      for (const line of bannerLines) emit('INFO', cyan(line));
      emit('INFO', '');
      emit('INFO', bold(t('ui.bannerTitle')));
    },
    info(message: string) {
      emit('INFO', message);
    },
    substep(message: string) {
      emit('INFO', ` - ${message}`);
    },
    success(message: string) {
      emit('INFO', green(message));
    },
    warn(message: string) {
      emit('WARN', yellow(message));
    },
    error(message: string) {
      emit('ERROR', red(message));
    },
    debug(message: string) {
      if (!debugEnabled && !verbose) return;
      emit('INFO', dim(`[DEBUG] ${message}`));
    },
    ready(info: ReadyBannerInfo) {
      emit('INFO', green(t('ui.readyHeader')));
      const fields: [string, string][] = [];
      if (info.userEmail) fields.push([t('ui.readyLabelUser'), info.userEmail]);
      fields.push(
        [t('ui.readyLabelDeviceId'), info.deviceId],
        [t('ui.readyLabelDeviceName'), info.deviceName],
        [t('ui.readyLabelGateway'), info.gateway],
        [t('ui.readyLabelWorkspace'), info.workspace],
        [t('ui.readyLabelCapabilities'), info.capabilities.join(', ')],
        [t('ui.readyLabelApproval'), info.approvalMode],
        [t('ui.readyLabelVersion'), info.version]
      );
      if (info.logDir) {
        fields.push([t('ui.readyLabelLogDir'), info.logDir]);
        fields.push([t('ui.readyLabelFileLogMode'), info.logTaskPreviews ? t('ui.fileLogModePreviews') : t('ui.fileLogModeMetadata')]);
      }
      for (const [label, value] of fields) {
        emit('INFO', `   - ${dim(formatReadyLabel(label, locale))}${value}`);
      }
      if (serviceMode) return;
      emit('INFO', '');
      emit('INFO', green(t('ui.readyConnected')));
      emit('INFO', `   ${t('ui.readyDevice', { deviceName: bold(info.deviceName) })}`);
      emit('INFO', `   ${t('ui.readyStatus', { status: green(t('ui.statusOnline')) })}`);
      emit('INFO', '');
      emitSection(
        t('ui.sectionNextTitle'),
        [
          t('ui.sectionNextLine1'),
          t('ui.sectionNextLine2')
        ],
        t('ui.sectionNextFooter')
      );
      emit('INFO', '');
      emitSection(
        t('ui.sectionCommandsTitle'),
        [
          t('ui.sectionCommandsHelp'),
          t('ui.sectionCommandsReport'),
          t('ui.sectionCommandsLogout')
        ],
        t('ui.sectionCommandsFooter')
      );
    },
    toolReceived(jobId: string, toolName: string, args: unknown) {
      const consoleMsg = t('ui.toolReceived', {
        jobId: dim(jobId),
        toolName: bold(toolName),
        args: redactAndFormatArgs(args, verbose)
      });
      const metadataMsg = `Tool call received taskId=${jobId} tool=${toolName}`;
      emit('INFO', consoleMsg, logTaskPreviews ? consoleMsg : metadataMsg);
    },
    toolAwaitingApproval(jobId: string, toolName: string) {
      emit('WARN', yellow(t('ui.toolAwaitingApproval', { toolName, jobId })));
    },
    toolFinished(jobId: string, toolName: string, status: string, durationMs: number, output?: string) {
      const duration = formatDuration(durationMs);
      const preview = formatToolOutputPreview(output, verbose, locale);
      const multiline = preview.includes('\n');
      const level = status === 'failed' ? 'ERROR' : status === 'succeeded' ? 'INFO' : 'WARN';
      const consoleMsg = status === 'succeeded'
        ? (multiline
            ? `${green(t('ui.toolCompleted', { toolName }))} ${dim(`(${duration}, ${jobId})`)}\n${preview}`
            : `${green(t('ui.toolCompleted', { toolName }))} ${dim(`(${duration})`)}: ${preview}`)
        : status === 'failed'
          ? `${red(t('ui.toolFailed', { toolName }))} ${dim(`(${duration})`)}: ${preview}`
          : `${yellow(t('ui.toolOther', { toolName, status }))} ${dim(`(${duration})`)}: ${preview}`;
      const metadataMsg = `Tool call finished taskId=${jobId} tool=${toolName} status=${status} duration=${duration}`;
      const optInFileMsg = `${metadataMsg}: ${preview}`;
      emit(level, consoleMsg, logTaskPreviews ? optInFileMsg : metadataMsg);
    },
    approvalModeChanged(mode: string) {
      emit('INFO', t('ui.approvalModeSynced', { mode: bold(mode) }));
    },
    approvalPromptHeader(summary: string, jobId?: string, toolName?: string) {
      const consoleMsg = yellow(t('ui.approvalPromptHeader', { summary }));
      const metadataMsg = `Local approval prompt shown${jobId ? ` taskId=${jobId}` : ''}${toolName ? ` tool=${toolName}` : ''}`;
      if (!serviceMode) writeOut('');
      emit('WARN', consoleMsg, logTaskPreviews ? consoleMsg : metadataMsg);
    },
    approvalDecision(approved: boolean) {
      if (approved) emit('INFO', green(t('ui.approvalApproved')));
      else emit('WARN', yellow(t('ui.approvalDenied')));
    },
    gatewayUnreachable(reason: string, retryMs: number, attempt: number) {
      const currentMs = now().getTime();
      if (attempt <= 1) {
        lastUnreachableNoticeAt = currentMs;
        emit('WARN', yellow(t('ui.gatewayUnreachableFirst', { reason, retry: formatDuration(retryMs) })));
        return;
      }
      if (debugEnabled || verbose || currentMs - lastUnreachableNoticeAt >= 30_000) {
        lastUnreachableNoticeAt = currentMs;
        emit('WARN', yellow(t('ui.gatewayUnreachableRetry', { attempt, retry: formatDuration(retryMs) })));
      }
    },
    gatewayReconnected(offlineMs: number) {
      lastUnreachableNoticeAt = 0;
      emit('INFO', green(t('ui.gatewayReconnected', { offline: formatDuration(offlineMs) })));
    },
    coreDisconnected() {
      emit('WARN', yellow(t('ui.coreDisconnected')));
    },
    coreRecovered(toolsCount?: number) {
      const suffix = toolsCount !== undefined ? t('ui.coreRecoveredCount', { count: toolsCount }) : '';
      emit('INFO', green(t('ui.coreRecovered', { suffix })));
    },
    disconnecting(reason?: string) {
      emit('INFO', t('ui.disconnecting', { suffix: reason ? ` (${reason})` : '' }));
    },
    disconnected() {
      emit('INFO', green(t('ui.disconnected')));
    },
    versionOutdated(agentVersion: string, gatewayVersion: string, majorOrMinor: boolean) {
      const mismatchNote = majorOrMinor ? t('ui.versionMismatchNote') : '';
      emit('WARN', yellow(t('ui.versionOutdated', { gatewayVersion, agentVersion, mismatchNote })));
    },
    pendingResultSaveFailed(taskId: string, code: string) {
      emit('WARN', yellow(t('ui.pendingResultSaveFailed', { taskId, code })));
    },
    pendingResultLoadFailed(taskId: string, code: string) {
      emit('WARN', yellow(t('ui.pendingResultLoadFailed', { taskId, code })));
    },
    pendingResultsLoaded(count: number) {
      emit('INFO', t('ui.pendingResultsLoaded', { count }));
    },
    pendingResultDiscarded(taskId: string, status: 'expired' | 'unrecoverable', reason?: string) {
      const label = status === 'expired' ? t('ui.pendingResultExpiredLabel') : t('ui.pendingResultUnrecoverableLabel');
      const detail = reason ? ` (${reason})` : '';
      emit('WARN', yellow(t('ui.pendingResultDiscarded', { taskId, label, detail })));
    }
  };
}
