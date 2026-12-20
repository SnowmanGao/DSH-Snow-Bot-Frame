// =====================================================================
//  debug_log.ts —— 插件自身的文件日志（供排查用）
//
//  DSH 的 ctx.logger 走 Electron 主进程 stdout，桌面版默认不落盘，
//  用户看不到。这里额外按本地日期写到 ~/.dsh-snow-bot-frame/logs/
//  下的 debug-YYYY-MM-DD.log，每次启动/首次写入及跨自然日时自动清理
//  早于今天的旧日志，防止文件无限增长。
//
//  只写文件、不抛异常、不依赖任何宿主服务。
// =====================================================================

import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { debugLogDir } from '../bridge/paths.js';

const DAILY_LOG_RE = /^debug-(\d{4}-\d{2}-\d{2})\.log$/;

// 格式化本地日期 YYYY-MM-DD。
function formatLocalDate(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// 计算指定日期对应的日志文件路径。
function getLogFile(now: Date = new Date(), logDir: string = debugLogDir): string {
  return join(logDir, `debug-${formatLocalDate(now)}.log`);
}

// 清理日志目录下早于 today（YYYY-MM-DD）的 debug-YYYY-MM-DD.log 文件。
function cleanupOldLogs(logDir: string, today: string): void {
  try {
    const entries = readdirSync(logDir);
    for (const name of entries) {
      const m = DAILY_LOG_RE.exec(name);
      if (!m) continue;
      if (m[1] < today) {
        try { unlinkSync(join(logDir, name)); } catch { /* 单文件删除失败不中断其余清理 */ }
      }
    }
  } catch {
    /* 目录读取失败不致命 */
  }
}

// 创建独立的按日滚动/清理日志写入器（便于默认实例与单元测试复用）。
function createDebugLogger(logDir: string = debugLogDir) {
  let lastCleanedDate = '';

  const write = (now: Date, args: unknown[]): void => {
    try {
      mkdirSync(logDir, { recursive: true });
      const today = formatLocalDate(now);
      if (today !== lastCleanedDate) {
        cleanupOldLogs(logDir, today);
        lastCleanedDate = today;
      }
      const time = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
      const line = `[${time}] ${args.map(String).join(' ')}\n`;
      appendFileSync(join(logDir, `debug-${today}.log`), line, 'utf8');
    } catch {
      /* 日志写失败不致命 */
    }
  };

  return {
    dbg: (...args: unknown[]): void => write(new Date(), args),
    writeAt: (now: Date, ...args: unknown[]): void => write(now, args),
  };
}

const defaultLogger = createDebugLogger(debugLogDir);

function dbg(...args: unknown[]): void {
  defaultLogger.dbg(...args);
}

export { cleanupOldLogs, createDebugLogger, dbg, debugLogDir, formatLocalDate, getLogFile };
