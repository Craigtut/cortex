/**
 * TuiHost against the real pi-tui screens: where the chat regions land in
 * each display mode, switching modes mid-session, and what fullscreen leaves
 * in the terminal on exit.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Container, Text, type Component, type TuiAltScreen } from '@earendil-works/pi-tui';
import { TuiHost } from '../../src/tui/screen/tui-host.js';
import { HoverTracker } from '../../src/tui/pointer-hover.js';
import { DEFAULT_DISPLAY_SETTINGS, type DisplaySettings } from '../../src/config/display-settings.js';
import { FakeTerminal } from '../helpers/fake-terminal.js';

vi.mock('../../src/logger.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

interface Harness {
  host: TuiHost;
  terminal: FakeTerminal;
  transcript: Container;
  prompt: Container;
  editor: Component;
  footer: Component;
}

const hosts: TuiHost[] = [];

afterEach(() => {
  for (const host of hosts.splice(0)) host.stop();
});

function harness(settings: Partial<DisplaySettings> = {}, lines = 0): Harness {
  const terminal = new FakeTerminal(60, 12);
  const host = new TuiHost({ terminal, settings: { ...DEFAULT_DISPLAY_SETTINGS, ...settings }, hover: new HoverTracker(() => {}) });
  hosts.push(host);
  const transcript = new Container();
  for (let i = 1; i <= lines; i++) transcript.addChild(new Text(`line-${i}`, 0, 0));
  const prompt = new Container();
  // The real editor is never shorter than its 3-row minimum (border, input, border).
  const editor = new Text('EDITOR-TOP\nEDITOR\nEDITOR-BOTTOM', 0, 0);
  const footer = new Text('FOOTER', 0, 0);
  host.mount({
    transcript,
    activity: new Container(),
    status: new Container(),
    prompt,
    editor,
    footer,
  });
  return { host, terminal, transcript, prompt, editor, footer };
}

/** The live fullscreen screen, reached through the stable reference. */
function altScreen(host: TuiHost): TuiAltScreen {
  return host.tui as unknown as TuiAltScreen;
}

function screenText(host: TuiHost): string[] {
  // Strip escapes and the scrollbar column, which the viewport draws at the right edge.
  return altScreen(host).getScreenLines().map((line) => line
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b_[^\x07]*\x07/g, '')
    .replace(/[│┃]$/, '')
    .trimEnd());
}

describe('TuiHost fullscreen layout', () => {
  it('pins the dock to the bottom and follows the end of a long transcript', () => {
    const { host } = harness({ mode: 'fullscreen' }, 40);
    host.start();
    host.tui.renderNow();

    const rows = screenText(host);
    expect(rows).toHaveLength(12);
    expect(rows[11]).toBe('FOOTER');
    expect(rows.slice(8, 11)).toEqual(['EDITOR-TOP', 'EDITOR', 'EDITOR-BOTTOM']);
    // Following the end: the newest line sits directly above the dock and the
    // oldest has scrolled out of view.
    expect(rows[7]).toBe('line-40');
    expect(rows[0]).toBe('line-33');
  });

  it('keeps a prompt visible while the transcript is scrolled away from the end', () => {
    const { host, prompt } = harness({ mode: 'fullscreen' }, 40);
    host.start();
    host.tui.renderNow();
    altScreen(host).scrollToTop();
    prompt.addChild(new Text('ALLOW?', 0, 0));
    host.tui.renderNow();

    const rows = screenText(host);
    expect(rows[0]).toBe('line-1');
    expect(rows).toContain('ALLOW?');
    expect(rows.indexOf('ALLOW?')).toBeLessThan(rows.indexOf('EDITOR'));
  });
});

describe('TuiHost inline layout', () => {
  it('stacks every region as flat children, transcript first and footer last', () => {
    const { host, transcript, prompt, editor, footer } = harness({ mode: 'inline' });
    const children = host.tui.children;
    expect(children[0]).toBe(transcript);
    expect(children).toContain(prompt);
    expect(children.indexOf(prompt)).toBeLessThan(children.indexOf(editor));
    expect(children[children.length - 1]).toBe(footer);
  });
});

describe('TuiHost mode switching', () => {
  it('moves the same components and focus to the new screen', () => {
    const { host, transcript, editor } = harness({ mode: 'fullscreen' }, 3);
    host.start();
    host.tui.setFocus(editor);
    expect(host.tui.mode).toBe('fullscreen');

    const result = host.apply({ ...host.getSettings(), mode: 'inline' });

    expect(result).toEqual({ applied: true });
    expect(host.mode).toBe('inline');
    expect(host.tui.mode).toBe('regular');
    expect(host.tui.children[0]).toBe(transcript);
    expect((host.tui as unknown as { getFocusedComponent(): Component | null }).getFocusedComponent()).toBe(editor);
  });

  it('refuses to switch while a dialog is open, and switches once it closes', () => {
    const { host } = harness({ mode: 'fullscreen' });
    host.start();
    const overlay = host.tui.showOverlay(new Text('dialog', 0, 0));

    expect(host.apply({ ...host.getSettings(), mode: 'inline' })).toEqual({ applied: false, reason: 'overlay-open' });
    expect(host.mode).toBe('fullscreen');

    overlay.hide();
    expect(host.apply({ ...host.getSettings(), mode: 'inline' })).toEqual({ applied: true });
    expect(host.mode).toBe('inline');
  });

  it('does not reprint the conversation when inline mode resumes after fullscreen', async () => {
    const { host, terminal, transcript } = harness({ mode: 'inline' }, 3);
    host.start();
    host.tui.renderNow();
    expect(terminal.plainOutput()).toContain('line-1');

    host.apply({ ...host.getSettings(), mode: 'fullscreen' });
    transcript.addChild(new Text('line-4', 0, 0));
    host.tui.renderNow();

    const before = terminal.writes.length;
    host.apply({ ...host.getSettings(), mode: 'inline' });
    host.tui.renderNow();
    const resumed = terminal.plainOutput(before);

    // The new line is drawn below what inline already printed; the old lines
    // are already in the main buffer and are not printed again.
    expect(resumed).toContain('line-4');
    expect(resumed).not.toContain('line-1');
  });

  it('applies copy-on-select live in fullscreen', () => {
    const { host } = harness({ mode: 'fullscreen', copyOnSelect: true });
    expect(altScreen(host).getCopyOnSelect()).toBe(true);
    host.apply({ ...host.getSettings(), copyOnSelect: false });
    expect(altScreen(host).getCopyOnSelect()).toBe(false);
  });
});

describe('TuiHost exit', () => {
  it('leaves the transcript, not the editor and footer, in the scrollback after fullscreen', () => {
    const { host, terminal } = harness({ mode: 'fullscreen' }, 3);
    host.start();
    host.tui.renderNow();
    expect(screenText(host)).toContain('FOOTER');

    const before = terminal.writes.length;
    host.stop();
    const exitOutput = terminal.plainOutput(before);

    expect(exitOutput).toContain('line-1');
    expect(exitOutput).toContain('line-3');
    expect(exitOutput).not.toContain('FOOTER');
    expect(exitOutput).not.toContain('EDITOR');
  });

  it('stops only once', () => {
    const { host, terminal } = harness({ mode: 'inline' });
    host.start();
    host.stop();
    host.stop();
    expect(terminal.stops).toBe(1);
  });
});
