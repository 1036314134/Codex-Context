import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./compact-windows.ps1', import.meta.url));
const results = new Set(['started', 'busy', 'draft', 'background', 'unavailable', 'uncertain', 'failed']);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export async function compactContext(threadId, nonce) {
  if (process.platform !== 'win32' || !process.env.SystemRoot ||
      typeof threadId !== 'string' || !uuid.test(threadId) ||
      typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) {
    return { status: 'unavailable' };
  }
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-File', helper, threadId, nonce];
  return new Promise(resolve => {
    execFile(powershell, args, { windowsHide: true, timeout: 18000, maxBuffer: 8192 }, (error, stdout) => {
      const result = stdout.trim();
      if (!error && results.has(result)) resolve({ status: result });
      else resolve({ status: error?.killed ? 'uncertain' : 'unavailable' });
    });
  });
}
