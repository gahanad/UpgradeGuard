import { spawn } from 'node:child_process';
import path from 'node:path';

export const DEFAULT_PROCESS_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function isInsideOrEqual(rootDir, targetDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetDir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Safely terminate a timed-out process and its descendant tree.
 * On Windows, uses `taskkill /PID <pid> /T /F` with `shell: false`.
 */
function terminateProcessTree(child) {
  if (!child || !child.pid || child.killed) {
    return;
  }

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          // Process already exited.
        }
      });
      killer.unref?.();
    } catch {
      try {
        child.kill();
      } catch {
        // Process already exited.
      }
    }
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // Process already exited.
  }
}

function appendCapped(chunks, totalBytesRef, chunk, maxBytes) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  const remaining = maxBytes - totalBytesRef.value;
  if (remaining <= 0) {
    totalBytesRef.truncated = true;
    return;
  }
  if (buf.length > remaining) {
    chunks.push(buf.subarray(0, remaining));
    totalBytesRef.value += remaining;
    totalBytesRef.truncated = true;
  } else {
    chunks.push(buf);
    totalBytesRef.value += buf.length;
  }
}

/**
 * Safely execute a command using `child_process.spawn` with `shell: false`,
 * explicit cwd validation, captured stdout/stderr, and tree-kill timeout support.
 */
export async function runProcess({
  command,
  args = [],
  cwd,
  workspaceRoot = null,
  env = process.env,
  timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
} = {}) {
  if (workspaceRoot && cwd && !isInsideOrEqual(workspaceRoot, cwd)) {
    return {
      command,
      args,
      cwd,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 0,
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: '',
      stderr: '',
      error: new Error(`Execution directory "${cwd}" escapes verification workspace "${workspaceRoot}".`),
    };
  }

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    const stdoutBytes = { value: 0, truncated: false };
    const stderrBytes = { value: 0, truncated: false };

    let settled = false;
    let timedOut = false;
    let timer = null;
    let child;

    const finish = (payload) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      const endedAtMs = Date.now();
      let stdout = Buffer.concat(stdoutChunks).toString('utf8');
      let stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (stdoutBytes.truncated) {
        stdout += '\n[output truncated]';
      }
      if (stderrBytes.truncated) {
        stderr += '\n[output truncated]';
      }

      resolve({
        command,
        args: [...args],
        cwd,
        startedAt,
        endedAt: new Date(endedAtMs).toISOString(),
        durationMs: endedAtMs - startedAtMs,
        exitCode: payload.exitCode ?? null,
        signal: payload.signal ?? null,
        timedOut,
        stdout,
        stderr,
        error: payload.error ?? null,
      });
    };

    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ exitCode: null, signal: null, error });
      return;
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateProcessTree(child);
        // Guarantee resolution even if Windows tree kill takes a moment.
        setTimeout(() => {
          finish({
            exitCode: null,
            signal: 'SIGTERM',
            error: new Error(`Process timed out after ${timeoutMs}ms.`),
          });
        }, 500).unref?.();
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout?.on('data', (chunk) => {
      appendCapped(stdoutChunks, stdoutBytes, chunk, maxOutputBytes);
    });

    child.stderr?.on('data', (chunk) => {
      appendCapped(stderrChunks, stderrBytes, chunk, maxOutputBytes);
    });

    child.on('error', (error) => {
      finish({ exitCode: null, signal: null, error });
    });

    child.on('close', (code, signal) => {
      finish({
        exitCode: code,
        signal,
        error: timedOut
          ? new Error(`Process timed out after ${timeoutMs}ms.`)
          : null,
      });
    });
  });
}
