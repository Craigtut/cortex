/**
 * The broker and the action classifier: when the flow asks for a judgment the
 * broker gets one, and it keeps the record the classifier judges against.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ClassifierVerdict } from '@animus-labs/cortex';
import type { PermissionMode } from '../../src/permissions/mode.js';
import { PermissionBroker, UNATTENDED_BLOCK_REASON } from '../../src/permissions/prompt-broker.js';

let cwd: string;
beforeEach(() => { cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'broker-judge-'))); });
afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

interface Shown { notes: string[] | undefined; onceOnly: boolean | undefined }

function makeBroker(options: {
  mode: PermissionMode;
  verdict: ClassifierVerdict;
  /** What the person answers; undefined means nobody is there to ask. */
  answer?: 'allow' | 'deny';
  /** A network policy that asks about every host not already allowed. */
  networkAsk?: boolean;
  /** Whether the classifier has blocked too often. */
  blockLimit?: 'consecutive' | 'total';
}) {
  const networkShown: string[] = [];
  const judged: Array<{ tool: string; input: unknown; findings: readonly string[]; call?: unknown }> = [];
  const actions: Array<[string, unknown]> = [];
  const refusals: Array<[string, unknown, string]> = [];
  const shown: Shown[] = [];
  const broker = new PermissionBroker({
    cwd,
    settingsPath: path.join(cwd, 'settings.json'),
    activity: {
      recordPermissionRequested: () => ({ id: 'perm-1', written: Promise.resolve() }) as never,
      recordPermissionResolved: async () => {},
      decisionPath: (id: string) => path.join(cwd, `${id}.json`),
      recordError: async () => {},
    },
    sandbox: {
      getStatus: () => undefined,
      getPolicy: () => (options.networkAsk
        ? ({
          network: { mode: 'ask', allowedDomains: [], deniedDomains: [] },
          filesystem: { denyWrite: [], denyRead: [], writableRoots: [cwd] },
        }) as never
        : undefined),
    },
    getApp: () => (options.answer === undefined ? null : ({
      showPermissionPrompt: async (_tool: string, _args: unknown, _external: unknown, reasons: Shown) => {
        shown.push({ notes: reasons.notes, onceOnly: reasons.onceOnly });
        return { decision: options.answer };
      },
      showNetworkPrompt: async (req: { host: string }) => {
        networkShown.push(req.host);
        return options.answer === 'allow' ? 'once' : 'deny';
      },
    }) as never),
    getMode: () => options.mode,
    judge: {
      judge: async (tool, input, findings, _signal, call) => {
        judged.push({ tool, input, findings, ...(call && Object.keys(call).length > 0 ? { call } : {}) });
        return options.verdict;
      },
      recordAction: (tool, input) => { actions.push([tool, input]); },
      recordRefusal: (tool, input, reason) => { refusals.push([tool, input, reason]); },
      blockLimitReached: () => options.blockLimit ?? null,
    },
  });
  return { broker, judged, actions, refusals, shown, networkShown };
}

const ALLOW: ClassifierVerdict = { verdict: 'allow', passes: 1 };
const BLOCK: ClassifierVerdict = { verdict: 'block', reason: 'nobody asked for a force push', passes: 2 };
const NONE: ClassifierVerdict = { verdict: 'none', cause: 'the classifier could not be reached', passes: 0 };

// `git push --force` is not read-only and carries no concern, so auto mode sends it to the classifier.
const PUSH = { command: 'git push --force origin main' };
// The target cannot be worked out, so the classifier's block goes to a person.
const UNKNOWN_DELETE = { command: 'rm -rf "$SCRATCH/cache"' };

describe('PermissionBroker and the classifier', () => {
  it('runs the call when the classifier allows it, without asking anyone', async () => {
    const { broker, judged, shown, actions, refusals } = makeBroker({ mode: 'auto', verdict: ALLOW, answer: 'deny' });
    expect(await broker.resolvePermission('Bash', PUSH)).toBe(true);
    expect(judged).toHaveLength(1);
    expect(judged[0]).toMatchObject({ tool: 'Bash', input: PUSH });
    expect(shown).toEqual([]);
    expect(actions).toEqual([['Bash', PUSH]]);
    expect(refusals).toEqual([]);
  });

  it('tells the classifier record which tool call it judged', async () => {
    const { broker, judged } = makeBroker({ mode: 'auto', verdict: ALLOW });
    await broker.resolvePermission('Bash', PUSH, { askId: 'ask-1', toolCallId: 'call-9', loopPath: 'main/t1' });
    expect(judged[0]!.call).toEqual({ toolCallId: 'call-9', loopPath: 'main/t1' });
  });

  it('blocks the call when the classifier blocks it, and tells the agent why', async () => {
    const { broker, shown, refusals } = makeBroker({ mode: 'auto', verdict: BLOCK, answer: 'allow' });
    const result = await broker.resolvePermission('Bash', PUSH);
    expect(result).toMatchObject({ decision: 'block', reason: expect.stringContaining('nobody asked for a force push') });
    expect((result as { reason: string }).reason).toContain('Do not try to get the same effect another way');
    // The person is not asked: in auto the classifier's block is the answer.
    expect(shown).toEqual([]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]![2]).toContain('nobody asked for a force push');
  });

  it('puts a block to the person once the classifier has blocked too often', async () => {
    const { broker, shown } = makeBroker({ mode: 'auto', verdict: BLOCK, answer: 'allow', blockLimit: 'consecutive' });
    expect(await broker.resolvePermission('Bash', PUSH)).toBe(true);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.onceOnly).toBe(true);
    expect(shown[0]!.notes?.join(' ')).toContain('The safety classifier would block this');

    const refused = makeBroker({ mode: 'auto', verdict: BLOCK, answer: 'deny', blockLimit: 'total' });
    expect(await refused.broker.resolvePermission('Bash', PUSH)).toEqual({ decision: 'block' });
  });

  it('keeps blocking past the limit when nobody is there', async () => {
    const { broker } = makeBroker({ mode: 'auto', verdict: BLOCK, blockLimit: 'consecutive' });
    const result = await broker.resolvePermission('Bash', PUSH);
    expect(result).toMatchObject({ decision: 'block', reason: expect.stringContaining('nobody asked for a force push') });
  });

  it('asks a person when the classifier gives no verdict, and says so', async () => {
    const { broker, shown } = makeBroker({ mode: 'auto', verdict: NONE, answer: 'allow' });
    expect(await broker.resolvePermission('Bash', PUSH)).toBe(true);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.onceOnly).toBe(true);
    expect(shown[0]!.notes?.join(' ')).toContain('could not judge this');
  });

  it('refuses when the classifier gives no verdict and nobody is there', async () => {
    const { broker, refusals } = makeBroker({ mode: 'auto', verdict: NONE });
    expect(await broker.resolvePermission('Bash', PUSH)).toEqual({ decision: 'block', reason: UNATTENDED_BLOCK_REASON });
    expect(refusals).toHaveLength(1);
  });

  it('lets a person overrule a block where the flow gives them the last word', async () => {
    const { broker, shown, judged } = makeBroker({ mode: 'auto', verdict: BLOCK, answer: 'allow' });
    expect(await broker.resolvePermission('Bash', UNKNOWN_DELETE)).toBe(true);
    // The classifier was asked once; the prompt carries what it said.
    expect(judged).toHaveLength(1);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.onceOnly).toBe(true);
    expect(shown[0]!.notes?.join(' ')).toContain('The safety classifier would block this: nobody asked for a force push');
  });

  it('refuses with the classifier\'s reason when it blocks and nobody is there', async () => {
    const { broker } = makeBroker({ mode: 'bypass', verdict: BLOCK });
    const result = await broker.resolvePermission('Bash', UNKNOWN_DELETE);
    expect(result).toMatchObject({ decision: 'block', reason: expect.stringContaining('nobody asked for a force push') });
  });

  it('records a person\'s refusal', async () => {
    const { broker, refusals } = makeBroker({ mode: 'ask', verdict: ALLOW, answer: 'deny' });
    expect(await broker.resolvePermission('Bash', PUSH)).toEqual({ decision: 'block' });
    expect(refusals).toEqual([['Bash', PUSH, 'refused by the person']]);
  });

  it('does not ask the classifier in ask mode, or for what never needed a judge', async () => {
    const ask = makeBroker({ mode: 'ask', verdict: ALLOW, answer: 'allow' });
    await ask.broker.resolvePermission('Bash', PUSH);
    expect(ask.judged).toEqual([]);

    const auto = makeBroker({ mode: 'auto', verdict: BLOCK, answer: 'deny' });
    expect(await auto.broker.resolvePermission('Bash', { command: 'ls -la' })).toBe(true);
    expect(await auto.broker.resolvePermission('Write', { file_path: path.join(cwd, 'a.txt'), content: 'x' })).toBe(true);
    expect(auto.judged).toEqual([]);
    // Every call is still recorded, judged or not.
    expect(auto.actions.map(([tool]) => tool)).toEqual(['Bash', 'Write']);
  });

  it('records a refusal by the floor', async () => {
    const { broker, refusals, judged } = makeBroker({ mode: 'bypass', verdict: ALLOW, answer: 'allow' });
    const result = await broker.resolvePermission('Bash', { command: 'rm -rf /' });
    expect(result).toMatchObject({ decision: 'block' });
    expect(judged).toEqual([]);
    expect(refusals).toHaveLength(1);
  });
});

describe('PermissionBroker: a host that is not yet allowed', () => {
  const fetch = { host: 'example.invalid', via: 'webfetch', url: 'https://example.invalid/page' } as const;
  const shell = { host: 'example.invalid', via: 'shell', port: 443 } as const;

  it('asks a person in ask mode, not the classifier', async () => {
    const { broker, judged, networkShown } = makeBroker({ mode: 'ask', verdict: BLOCK, answer: 'allow', networkAsk: true });
    expect((await broker.resolveNetworkAccess(fetch)).decision).toBe('allow');
    expect(networkShown).toEqual(['example.invalid']);
    expect(judged).toEqual([]);
  });

  it('lets the classifier allow a fetch in auto, one fetch at a time', async () => {
    const { broker, judged, networkShown, actions } = makeBroker({ mode: 'auto', verdict: ALLOW, answer: 'deny', networkAsk: true });
    expect((await broker.resolveNetworkAccess(fetch)).decision).toBe('allow');
    expect(judged).toEqual([{
      tool: 'NetworkAccess',
      input: { host: 'example.invalid', via: 'webfetch', url: 'https://example.invalid/page' },
      findings: [expect.stringContaining('fetching this URL')],
    }]);
    expect(networkShown).toEqual([]);
    expect(actions).toEqual([['NetworkAccess', judged[0]!.input]]);
    // The next fetch from the same host is judged again: its URL may differ.
    await broker.resolveNetworkAccess({ ...fetch, url: 'https://example.invalid/other?x=1' });
    expect(judged).toHaveLength(2);
  });

  it('allows a host for the session when the classifier allows a shell connection to it', async () => {
    const { broker, judged } = makeBroker({ mode: 'auto', verdict: ALLOW, networkAsk: true });
    expect((await broker.resolveNetworkAccess(shell)).decision).toBe('allow');
    expect(judged).toHaveLength(1);
    expect(judged[0]!.input).toEqual({ host: 'example.invalid', via: 'shell', port: 443 });
    expect((await broker.resolveNetworkAccess(shell)).decision).toBe('allow');
    expect(judged).toHaveLength(1);
  });

  it('denies the host when the classifier blocks it, without asking the person', async () => {
    const { broker, networkShown, refusals } = makeBroker({ mode: 'auto', verdict: BLOCK, answer: 'allow', networkAsk: true });
    expect((await broker.resolveNetworkAccess(fetch)).decision).toBe('deny');
    expect(networkShown).toEqual([]);
    expect(refusals).toEqual([['NetworkAccess', expect.objectContaining({ host: 'example.invalid' }), 'nobody asked for a force push']]);
  });

  it('asks a person when the classifier gives no verdict, and denies when nobody is there', async () => {
    const attended = makeBroker({ mode: 'auto', verdict: NONE, answer: 'allow', networkAsk: true });
    expect((await attended.broker.resolveNetworkAccess(fetch)).decision).toBe('allow');
    expect(attended.networkShown).toEqual(['example.invalid']);

    const headless = makeBroker({ mode: 'auto', verdict: NONE, networkAsk: true });
    expect((await headless.broker.resolveNetworkAccess(fetch)).decision).toBe('deny');
  });

  it('allows the one request in bypass without the classifier', async () => {
    const { broker, judged, networkShown } = makeBroker({ mode: 'bypass', verdict: BLOCK, answer: 'deny', networkAsk: true });
    expect((await broker.resolveNetworkAccess(fetch)).decision).toBe('allow');
    expect(judged).toEqual([]);
    expect(networkShown).toEqual([]);
  });
});

describe('PermissionBroker: reads outside the project in auto', () => {
  let elsewhere: string;
  beforeEach(() => {
    elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'broker-elsewhere-')));
    fs.mkdirSync(path.join(elsewhere, 'deep'));
  });
  afterEach(() => { fs.rmSync(elsewhere, { recursive: true, force: true }); });

  it('judges the first read from a folder and remembers the folder when it is allowed', async () => {
    const { broker, judged } = makeBroker({ mode: 'auto', verdict: ALLOW });
    expect(await broker.resolvePermission('Read', { file_path: path.join(elsewhere, 'a.txt') })).toBe(true);
    expect(judged).toHaveLength(1);
    expect(await broker.resolvePermission('Read', { file_path: path.join(elsewhere, 'b.txt') })).toBe(true);
    expect(judged).toHaveLength(1);
    // A folder below it was not granted.
    await broker.resolvePermission('Read', { file_path: path.join(elsewhere, 'deep', 'c.txt') });
    expect(judged).toHaveLength(2);
  });

  it('remembers nothing when the classifier blocks the read', async () => {
    const { broker, judged } = makeBroker({ mode: 'auto', verdict: BLOCK });
    await broker.resolvePermission('Read', { file_path: path.join(elsewhere, 'a.txt') });
    await broker.resolvePermission('Read', { file_path: path.join(elsewhere, 'b.txt') });
    expect(judged).toHaveLength(2);
  });

  it('forgets the folders when the session grants are reset', async () => {
    const { broker, judged } = makeBroker({ mode: 'auto', verdict: ALLOW });
    await broker.resolvePermission('Read', { file_path: path.join(elsewhere, 'a.txt') });
    broker.resetSessionGrants();
    await broker.resolvePermission('Read', { file_path: path.join(elsewhere, 'b.txt') });
    expect(judged).toHaveLength(2);
  });
});
