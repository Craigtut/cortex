import { describe, it, expect } from 'vitest';
import chalk from 'chalk';
import { StatusBar, type StatusBarState } from '../../src/tui/status.js';

const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, "");

/** Render one status line at a generous width and return it without ANSI codes. */
function renderStatus(state: Partial<StatusBarState>, width = 200): string {
  const bar = new StatusBar();
  bar.setState({
    provider: 'anthropic',
    model: 'claude-fable-5',
    gitBranch: 'main',
    effortLevel: 'medium',
    contextTokenCount: 1_000,
    contextTokenLimit: 200_000,
    ...state,
  });
  const lines = bar.render(width);
  bar.destroy();
  return stripAnsi(lines[0] ?? '');
}

describe('StatusBar sandbox indicator', () => {
  it('shows the rung plainly when the OS enforces it', () => {
    const line = renderStatus({ sandboxRung: 'workspace', sandboxEnforcement: 'enforced' });
    expect(line).toContain('sandbox: workspace');
    expect(line).not.toContain('(not enforced)');
    expect(line).not.toContain('(partial)');
  });

  it('marks a configured-but-unenforced sandbox honestly', () => {
    const line = renderStatus({ sandboxRung: 'workspace', sandboxEnforcement: 'none' });
    expect(line).toContain('sandbox: workspace (not enforced)');
  });

  it('marks partial enforcement', () => {
    const line = renderStatus({ sandboxRung: 'trusted', sandboxEnforcement: 'partial' });
    expect(line).toContain('sandbox: trusted (partial)');
  });

  it('shows off as its own explicit state', () => {
    const line = renderStatus({ sandboxRung: 'off', sandboxEnforcement: 'none' });
    expect(line).toContain('sandbox: off');
    expect(line).not.toContain('(not enforced)');
  });

  it('hides the badge until the session reports a rung', () => {
    const line = renderStatus({});
    expect(line).not.toContain('sandbox:');
  });

  it('keeps the badge when narrow width drops the effort segment', () => {
    // Wide enough for the model + tokens + sandbox, too narrow for everything.
    const line = renderStatus(
      { sandboxRung: 'workspace', sandboxEnforcement: 'enforced', gitBranch: '' },
      64,
    );
    expect(line).toContain('sandbox: workspace');
  });
});

describe('StatusBar permission mode', () => {
  it('shows ask and auto calmly', () => {
    expect(renderStatus({ permissionMode: 'ask' })).toContain('ask mode');
    expect(renderStatus({ permissionMode: 'auto' })).toContain('auto mode');
  });

  it('shows bypass loudly, in bold, where ask and auto are not', () => {
    const saved = chalk.level;
    chalk.level = 1;
    try {
      const render = (permissionMode: StatusBarState['permissionMode']) => {
        const bar = new StatusBar();
        bar.setState({ provider: 'anthropic', model: 'claude-fable-5', permissionMode });
        const raw = bar.render(200)[0]!;
        bar.destroy();
        return raw;
      };
      expect(render('bypass')).toMatch(/\u001b\[1m(\u001b\[[0-9;]*m)*[^\u001b ]+ bypass/);
      expect(render('auto')).toContain('auto mode');
      expect(render('auto')).not.toMatch(/\u001b\[1m(\u001b\[[0-9;]*m)*auto mode/);
    } finally {
      chalk.level = saved;
    }
  });

  it('keeps the badge when narrow width drops the effort segment', () => {
    // Precondition: at this width the effort badge is gone.
    const narrow = renderStatus({ permissionMode: 'bypass', sandboxRung: 'workspace', sandboxEnforcement: 'enforced', gitBranch: '' }, 64);
    expect(narrow).not.toContain('E:Medium');
    expect(narrow).toContain('bypass');
    // Ask and auto give their width up with the effort badge.
    const calm = renderStatus({ permissionMode: 'auto', sandboxRung: 'workspace', sandboxEnforcement: 'enforced', gitBranch: '' }, 64);
    expect(calm).toContain('sandbox: workspace');
    expect(calm).not.toContain('auto mode');
  });
});

describe('StatusBar login alerts', () => {
  it('replaces the model with an expired login and the fix', () => {
    const line = renderStatus({ credentialAlert: { kind: 'expired', provider: 'anthropic' } });
    expect(line).toContain('anthropic login expired · /login');
    expect(line).not.toContain('claude-fable-5');
  });

  it('says a provider with no credential is not connected', () => {
    expect(renderStatus({ credentialAlert: { kind: 'missing', provider: 'anthropic' } }))
      .toContain('anthropic not connected · /login');
  });

  it('keeps the model and counts down a login that ends soon', () => {
    const line = renderStatus({
      credentialAlert: { kind: 'expiring', provider: 'anthropic', expiresAt: Date.now() + 5 * 3_600_000 + 60_000 },
    });
    expect(line).toContain('anthropic/claude-fable-5 · login expires in 5h');
  });

  it('keeps a compact alert on a narrow terminal that drops the provider', () => {
    // Precondition: at this width the footer uses a layout without the provider.
    expect(renderStatus({ credentialAlert: null }, 50)).not.toContain('anthropic/');
    const line = renderStatus({ credentialAlert: { kind: 'expired', provider: 'anthropic' } }, 50);
    expect(line).toContain('login expired · /login');
  });

  it('shows the model plainly without an alert', () => {
    expect(renderStatus({ credentialAlert: null })).toContain('anthropic/claude-fable-5');
  });
});
