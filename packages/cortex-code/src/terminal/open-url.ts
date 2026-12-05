import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

/**
 * Open an http(s) URL with the OS handler, without passing it through a shell.
 * Used for OAuth sign-in and for clicking links in the fullscreen transcript,
 * where the URL comes from model or tool output and must never reach a shell.
 */
export async function openExternalUrl(url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only HTTP and HTTPS URLs can be opened');
  }

  let file: string;
  let args: string[];
  if (process.platform === 'win32') {
    const systemRoot = process.env['SystemRoot'] ?? process.env['SYSTEMROOT']
      ?? process.env['windir'] ?? 'C:\\Windows';
    file = win32.join(systemRoot, 'System32', 'rundll32.exe');
    args = ['url.dll,FileProtocolHandler', parsed.href];
  } else {
    file = process.platform === 'darwin' ? 'open' : 'xdg-open';
    args = [parsed.href];
  }
  await new Promise<void>((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 10_000 }, error => {
      if (error) reject(error);
      else resolve();
    });
  });
}
