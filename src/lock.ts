import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export interface ProcessLock {
  release(): void;
}

export class LockHeldError extends Error {
  constructor(lockPath: string, pid: number | null) {
    super(pid === null
      ? `Lock already held: ${lockPath}`
      : `Lock already held by pid ${pid}: ${lockPath}`);
  }
}

interface LockInfo {
  pid: number | null;
  bootId: string | null;
  mtimeMs: number;
}

// os.uptime() can have whole-second resolution. Small clock corrections
// or rounding between two launches must not be treated as a reboot.
const BOOT_TIME_TOLERANCE_MS = 60_000;
const ESTIMATED_BOOT_PREFIX = 'boot-time:';

export function acquireProcessLock(lockPath: string): ProcessLock {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  return acquireProcessLockInternal(lockPath, true);
}

function acquireProcessLockInternal(lockPath: string, allowStaleRetry: boolean): ProcessLock {
  try {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      const bootId = readCurrentBootId();
      fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, bootId })}\n`, 'utf8');
    } catch (error) {
      releaseLock(fd, lockPath);
      throw error;
    }
    let released = false;
    return {
      release(): void {
        if (released) {
          return;
        }
        released = true;
        releaseLock(fd, lockPath);
      },
    };
  } catch (error) {
    if (!isAlreadyExistsError(error)) {
      throw error;
    }
    let fd: number;
    try {
      fd = fs.openSync(lockPath, 'r');
    } catch (readError) {
      if (allowStaleRetry && (readError as NodeJS.ErrnoException).code === 'ENOENT') {
        return acquireProcessLockInternal(lockPath, false);
      }
      throw new LockHeldError(lockPath, null);
    }
    try {
      const lockInfo = readLockInfo(fd);
      if (!allowStaleRetry || !isStaleLock(lockInfo)) {
        throw new LockHeldError(lockPath, lockInfo.pid);
      }
      unlinkIfOwned(fd, lockPath);
    } finally {
      fs.closeSync(fd);
    }
    return acquireProcessLockInternal(lockPath, false);
  }
}

function unlinkIfOwned(fd: number, lockPath: string): void {
  // Another process may have replaced a stale lock while we were checking it.
  const held = fs.fstatSync(fd, { bigint: true });
  const current = fs.lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
  if (current && held.dev === current.dev && held.ino === current.ino) {
    try {
      fs.unlinkSync(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function releaseLock(fd: number, lockPath: string): void {
  try {
    unlinkIfOwned(fd, lockPath);
  } catch {
    // Best effort: the lock may have already been removed during shutdown.
  }
  try {
    fs.closeSync(fd);
  } catch {
    // The descriptor may already be closed during shutdown.
  }
}

function readLockInfo(fd: number): LockInfo {
  const mtimeMs = fs.fstatSync(fd).mtimeMs;
  try {
    const value = fs.readFileSync(fd, 'utf8').trim();
    if (!value) {
      return { pid: null, bootId: null, mtimeMs };
    }
    if (value.startsWith('{')) {
      const parsed = JSON.parse(value) as { pid?: unknown; bootId?: unknown };
      const pid = typeof parsed.pid === 'number' && Number.isFinite(parsed.pid) ? parsed.pid : null;
      const bootId = typeof parsed.bootId === 'string' && parsed.bootId ? parsed.bootId : null;
      return { pid, bootId, mtimeMs };
    }
    const pid = Number.parseInt(value, 10);
    return { pid: Number.isFinite(pid) ? pid : null, bootId: null, mtimeMs };
  } catch {
    return { pid: null, bootId: null, mtimeMs };
  }
}

function isStaleLock(lockInfo: LockInfo): boolean {
  if (lockInfo.pid !== null && !isProcessAlive(lockInfo.pid)) return true;
  const currentBootId = readCurrentBootId();
  if (lockInfo.bootId !== null && currentBootId !== null) {
    if (lockInfo.bootId === currentBootId) return false;
    if (!currentBootId.startsWith(ESTIMATED_BOOT_PREFIX)
      || !lockInfo.bootId.startsWith(ESTIMATED_BOOT_PREFIX)) return true;
    // For an estimated boot, require both an earlier boot and an old file.
    // This also protects a live lock if the wall clock moved backwards.
    const previous = Number(lockInfo.bootId.slice(ESTIMATED_BOOT_PREFIX.length));
    const current = Number(currentBootId.slice(ESTIMATED_BOOT_PREFIX.length));
    return previous > 0 && previous + BOOT_TIME_TOLERANCE_MS < current
      && lockInfo.mtimeMs + BOOT_TIME_TOLERANCE_MS < current;
  }
  // Legacy PID-only files have no boot identity. Linux btime is already
  // rounded down; apply the safety margin only to uptime estimates.
  const bootTimeMs = readBootTimeLowerBound();
  return bootTimeMs !== null && lockInfo.mtimeMs < bootTimeMs;
}

function readCurrentBootId(): string | null {
  if (process.platform !== 'linux') {
    const bootTimeMs = estimateBootTimeMs();
    return bootTimeMs === null ? null : ESTIMATED_BOOT_PREFIX + bootTimeMs;
  }
  try {
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return bootId || null;
  } catch {
    return null;
  }
}

function readBootTimeLowerBound(): number | null {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync('/proc/stat', 'utf8');
      const match = /^btime\s+(\d+)$/m.exec(stat);
      if (match?.[1]) return Number.parseInt(match[1], 10) * 1000;
    } catch {
      // Containers without procfs use the same fallback as macOS and Windows.
    }
  }
  const estimated = estimateBootTimeMs();
  return estimated === null ? null : estimated - BOOT_TIME_TOLERANCE_MS;
}

function estimateBootTimeMs(): number | null {
  try {
    const uptime = os.uptime();
    return Number.isFinite(uptime) && uptime > 0 ? Date.now() - Math.round(uptime * 1000) : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // Only a definite "no such process" proves the holder is gone.
    return error?.code !== 'ESRCH';
  }
}

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as any).code === 'EEXIST';
}
