import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { acquireProcessLock, LockHeldError } from './lock.js';

function temporaryLock(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'bridge.lock');
}

function usePortableBootClock(t: TestContext): void {
  if (process.platform !== 'linux') return;
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: 'darwin' });
  t.after(() => { Object.defineProperty(process, 'platform', original); });
}

test('process lock prevents a second live holder', (t) => {
  const lockPath = temporaryLock(t);
  const lock = acquireProcessLock(lockPath);
  assert.throws(() => acquireProcessLock(lockPath), LockHeldError);
  lock.release();
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('an inconclusive PID lookup does not evict a live holder', (t) => {
  const lockPath = temporaryLock(t);
  const lock = acquireProcessLock(lockPath);
  t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('lookup failed'), { code: 'EIO' });
  });
  try {
    assert.throws(() => acquireProcessLock(lockPath), LockHeldError);
  } finally {
    lock.release();
  }
});

test('a failed lock write does not strand an empty lock', (t) => {
  const lockPath = temporaryLock(t);
  const write = t.mock.method(fs, 'writeFileSync', () => { throw new Error('disk full'); });
  assert.throws(() => acquireProcessLock(lockPath), /disk full/);
  write.mock.restore();
  assert.equal(fs.existsSync(lockPath), false);
  acquireProcessLock(lockPath).release();
});

test('releasing a lock leaves a replacement file owned by a different holder alone', (t) => {
  const lockPath = temporaryLock(t);
  const lock = acquireProcessLock(lockPath);
  try {
    fs.renameSync(lockPath, lockPath + '.old');
    fs.writeFileSync(lockPath, 'new owner');
  } finally {
    lock.release();
  }
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'new owner');
});

test('process lock replaces stale pid files', (t) => {
  const lockPath = temporaryLock(t);
  fs.writeFileSync(lockPath, '999999\n', 'utf8');
  const lock = acquireProcessLock(lockPath);
  assert.equal(fs.existsSync(lockPath), true);
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('stale recovery does not delete a newer lock that appeared during the PID check', (t) => {
  const lockPath = temporaryLock(t);
  fs.writeFileSync(lockPath, '999999\n');
  t.mock.method(process, 'kill', () => {
    fs.renameSync(lockPath, lockPath + '.old');
    fs.writeFileSync(lockPath, 'new owner');
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  });
  assert.throws(() => acquireProcessLock(lockPath), LockHeldError);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'new owner');
});

test('process lock replaces old-boot pid files even when pid was reused', (t) => {
  const lockPath = temporaryLock(t);
  fs.writeFileSync(lockPath, `${process.pid}\n`, 'utf8');
  fs.utimesSync(lockPath, new Date(0), new Date(0));
  const lock = acquireProcessLock(lockPath);
  assert.equal(fs.existsSync(lockPath), true);
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('process lock replaces different-boot structured lock files even when pid is alive', (t) => {
  const lockPath = temporaryLock(t);
  fs.writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, bootId: 'previous-boot' })}\n`, 'utf8');
  const lock = acquireProcessLock(lockPath);
  assert.equal(fs.existsSync(lockPath), true);
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('portable boot estimates tolerate clock jitter and recover old locks after a reboot', (t) => {
  const lockPath = temporaryLock(t);
  usePortableBootClock(t);
  let uptimeSeconds = 3600;
  t.mock.method(os, 'uptime', () => uptimeSeconds);
  const lock = acquireProcessLock(lockPath);
  const saved = fs.readFileSync(lockPath, 'utf8');
  try {
    uptimeSeconds -= 1;
    assert.throws(() => acquireProcessLock(lockPath), LockHeldError);
    uptimeSeconds = 600;
    assert.throws(() => acquireProcessLock(lockPath), LockHeldError);
  } finally {
    lock.release();
  }

  fs.writeFileSync(lockPath, saved);
  const earlier = new Date(Date.now() - 1_800_000);
  fs.utimesSync(lockPath, earlier, earlier);
  uptimeSeconds = 3599;
  assert.throws(() => acquireProcessLock(lockPath), LockHeldError);
  uptimeSeconds = 600;
  const next = acquireProcessLock(lockPath);
  next.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('without boot data a live PID is not evicted from a legacy lock', (t) => {
  const lockPath = temporaryLock(t);
  usePortableBootClock(t);
  t.mock.method(os, 'uptime', () => { throw new Error('uptime unavailable'); });
  fs.writeFileSync(lockPath, String(process.pid));
  fs.utimesSync(lockPath, new Date(0), new Date(0));
  assert.throws(() => acquireProcessLock(lockPath), LockHeldError);
});
