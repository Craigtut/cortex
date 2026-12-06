import type { OAuthAuthInfo } from '@animus-labs/cortex';
import { Text, type Container, type Loader, type TUI } from '@earendil-works/pi-tui';
import { openExternalUrl } from '../terminal/open-url.js';

/** Keep the manual URL visible even while provider progress updates the loader. */
export function showBrowserAuthorization(
  tui: TUI,
  container: Container,
  loader: Loader,
  auth: OAuthAuthInfo,
): void {
  const manual = auth.openBrowserOnConfirm === false;
  loader.setMessage(auth.instructions ?? (manual ? 'Waiting for authorization...' : 'Opening browser...'));
  const status = new Text(manual ? '  Open this URL to continue:' : '  If the browser does not open, use this URL:', 0, 0);
  container.addChild(status);
  container.addChild(new Text(auth.url, 0, 0));
  tui.requestRender();
  if (manual) return;
  void openExternalUrl(auth.url).catch(() => {
    // Launcher errors can include the entire OAuth URL. Keep them out of logs.
    status.setText('  Could not open the browser. Open this URL manually to continue:');
    tui.requestRender();
  });
}
