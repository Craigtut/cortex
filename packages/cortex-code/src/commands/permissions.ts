import { Container, SelectList, Spacer, Text, type SelectItem } from '@earendil-works/pi-tui';
import type { Command, CommandSession } from './index.js';
import { bypassRefusal } from '../permissions/bypass-guard.js';
import { PERMISSION_MODES, PERMISSION_MODE_SUMMARY, parsePermissionMode } from '../permissions/mode.js';
import { OverlayBox } from '../tui/overlay-box.js';
import { colors, selectListTheme } from '../tui/theme.js';

/** What the confirmation says before bypass turns on. */
export const BYPASS_CONFIRMATION = [
  'Bypass runs edits, commands and network access without asking you',
  'or the safety classifier.',
  '',
  'Still in force: the floor of commands that are never run, asking you',
  'before touching keys, shell startup files or git hooks, asking you',
  'before a command leaves the sandbox, and asking you before deleting',
  'the project or a folder above it.',
].join('\n');

export interface PermissionsCommandDeps {
  /** Null when bypass may start. See permissions/bypass-guard. */
  bypassRefusal: () => Promise<string | null>;
}

export function createPermissionsCommand(deps: PermissionsCommandDeps): Command {
  return {
    name: 'permissions',
    description: 'Show or change the permission mode (ask, auto, bypass)',
    handler: async (session, args) => {
      const app = session.getApp();
      if (!app) return;
      const requested = args[0];
      if (requested === undefined) {
        app.transcript.addNotification('Permissions', describeModes(session));
        return;
      }
      const mode = parsePermissionMode(requested);
      if (mode === null) {
        app.transcript.addNotification('Permissions', `Unknown mode "${requested}". Use /permissions ask, auto or bypass.`);
        return;
      }
      if (mode !== 'bypass' || session.getPermissionMode() === 'bypass') {
        // The footer shows the mode; nothing more to say.
        session.setPermissionMode(mode);
        return;
      }
      const refusal = await deps.bypassRefusal();
      if (refusal !== null) {
        app.transcript.addNotification('Permissions', refusal);
        return;
      }
      if (await confirmBypass(session)) session.setPermissionMode('bypass');
    },
  };
}

export const permissionsCommand = createPermissionsCommand({ bypassRefusal: () => bypassRefusal() });

function describeModes(session: CommandSession): string {
  const current = session.getPermissionMode();
  const width = Math.max(...PERMISSION_MODES.map(mode => mode.length));
  const lines = PERMISSION_MODES.map(mode =>
    `${mode === current ? '>' : ' '} ${mode.padEnd(width)}  ${PERMISSION_MODE_SUMMARY[mode]}`);
  return [
    `Permission mode: ${current}`,
    ...lines,
    'Change it with /permissions <mode>. Shift+Tab switches between ask and auto.',
  ].join('\n');
}

function confirmBypass(session: CommandSession): Promise<boolean> {
  const app = session.getApp();
  if (!app) return Promise.resolve(false);
  const items: SelectItem[] = [
    { value: 'confirm', label: 'Bypass permissions', description: 'For this session only' },
    { value: 'cancel', label: 'Cancel' },
  ];
  const list = new SelectList(items, 2, selectListTheme);
  list.setSelectedIndex(1);
  const body = new Container();
  body.addChild(new Text(colors.white(BYPASS_CONFIRMATION), 0, 0));
  body.addChild(new Spacer(1));
  body.addChild(list);
  const box = new OverlayBox(body, 'Bypass permissions');
  box.setActiveChild(list);
  const handle = app.tui.showOverlay(box, { anchor: 'center', width: '60%', maxHeight: 16 });
  return new Promise((resolve) => {
    const finish = (confirmed: boolean): void => {
      handle.hide();
      app.focusEditor();
      resolve(confirmed);
    };
    list.onSelect = (item) => finish(item.value === 'confirm');
    list.onCancel = () => finish(false);
  });
}
