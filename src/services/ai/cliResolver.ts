import * as fs from 'fs';
import * as path from 'path';

/**
 * Pure (vscode-free) helpers to locate a CLI executable.
 *
 * GUI-launched IDEs on macOS often do NOT inherit the shell PATH, so a bare
 * `claude` / `agy` spawn fails with ENOENT even though it works in a terminal.
 * We therefore probe well-known install locations explicitly.
 */

export type ExistsFn = (p: string) => boolean;

export const defaultExists: ExistsFn = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Common per-user and system bin directories (macOS / Linux). */
export function commonBinDirs(home: string): string[] {
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ];
}

/**
 * Resolves an executable.
 * - If `configured` contains a path separator, it is used only if it exists.
 * - Otherwise `configured` (a bare name) is searched in PATH, then in extra dirs,
 *   then explicit `fallbackFiles` (e.g. a binary bundled in an IDE extension).
 * Returns undefined when nothing executable was found.
 */
export function resolveExecutable(options: {
  configured: string;
  envPath: string | undefined;
  extraDirs: string[];
  fallbackFiles?: string[];
  exists?: ExistsFn;
  platform?: NodeJS.Platform;
}): string | undefined {
  const exists = options.exists ?? defaultExists;
  const isWin = (options.platform ?? process.platform) === 'win32';
  const configured = options.configured.trim();
  if (!configured) {
    return undefined;
  }

  if (configured.includes('/') || configured.includes('\\')) {
    return exists(configured) ? configured : undefined;
  }

  const names = isWin ? [`${configured}.exe`, `${configured}.cmd`, configured] : [configured];
  const pathDirs = (options.envPath ?? '').split(path.delimiter).filter(Boolean);
  const dirs = Array.from(new Set([...pathDirs, ...options.extraDirs]));

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (exists(candidate)) {
        return candidate;
      }
    }
  }

  return (options.fallbackFiles ?? []).find((f) => exists(f));
}

/** Returns a PATH string augmented with common bin dirs (for child processes). */
export function augmentedPath(envPath: string | undefined, home: string): string {
  const dirs = [...(envPath ?? '').split(path.delimiter).filter(Boolean), ...commonBinDirs(home)];
  return Array.from(new Set(dirs)).join(path.delimiter);
}
