import path from 'node:path';

export function denyPermissions() {
  return { permissions: {}, scope: 'turn' };
}

export function denyApproval(available: unknown) {
  // Some commands offer cancel (stop the turn) but not decline (skip the command).
  const cancel = Array.isArray(available) && !available.includes('decline') && available.includes('cancel');
  return { decision: cancel ? 'cancel' : 'decline' };
}

function objectWithKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every((key) => keys.includes(key)));
}

function isExplicitPath(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value)
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}*?]/u.test(value);
}

// Grant only requests that can be shown verbatim, in full, on one card.
// Do not drop unknown constraints or turn a glob/special root into a path.
export function describePermissions(value: unknown): string | null {
  if (!objectWithKeys(value, ['network', 'fileSystem'])) return null;
  const { network, fileSystem } = value;
  const lines: string[] = [];
  if (network != null) {
    if (!objectWithKeys(network, ['enabled']) || network.enabled !== true) return null;
    lines.push('network: enabled');
  }
  if (fileSystem != null) {
    if (!objectWithKeys(fileSystem, ['read', 'write', 'entries', 'globScanMaxDepth'])
      || fileSystem.globScanMaxDepth != null) return null;
    for (const mode of ['read', 'write']) {
      const paths = fileSystem[mode];
      if (paths == null) continue;
      if (!Array.isArray(paths) || !paths.every(isExplicitPath)) return null;
      for (const file of paths) lines.push(`${mode}: ${JSON.stringify(file)}`);
    }
    if (fileSystem.entries != null) {
      if (!Array.isArray(fileSystem.entries)) return null;
      for (const entry of fileSystem.entries) {
        if (!objectWithKeys(entry, ['access', 'path']) || (entry.access !== 'read' && entry.access !== 'write')
          || !objectWithKeys(entry.path, ['path', 'type']) || entry.path.type !== 'path' || !isExplicitPath(entry.path.path)) {
          return null;
        }
        lines.push(`${entry.access}: ${JSON.stringify(entry.path.path)}`);
      }
    }
  }
  const summary = lines.join('\n');
  return summary && summary.length <= 2200 ? summary : null;
}
