import { describe, expect, it, vi } from 'vitest';
import { BYPASS_AS_ROOT_REFUSAL, bypassRefusal } from '../../src/permissions/bypass-guard.js';

const inContainer = async () => ({ inContainer: true, marker: '/.dockerenv' });
const onHost = async () => ({ inContainer: false, marker: null });

describe('bypassRefusal', () => {
  it('refuses root outside a container', async () => {
    expect(await bypassRefusal({ platform: 'linux', getuid: () => 0, detectContainer: onHost }))
      .toBe(BYPASS_AS_ROOT_REFUSAL);
  });

  it('allows root inside a recognised container', async () => {
    const detect = vi.fn(inContainer);
    expect(await bypassRefusal({ platform: 'linux', getuid: () => 0, detectContainer: detect })).toBeNull();
    expect(detect).toHaveBeenCalledOnce();
  });

  it('allows a normal user without looking for a container', async () => {
    const detect = vi.fn(onHost);
    expect(await bypassRefusal({ platform: 'darwin', getuid: () => 501, detectContainer: detect })).toBeNull();
    expect(detect).not.toHaveBeenCalled();
  });

  it('never refuses on Windows, even with a uid of 0 reported', async () => {
    const detect = vi.fn(onHost);
    expect(await bypassRefusal({ platform: 'win32', getuid: () => 0, detectContainer: detect })).toBeNull();
    expect(detect).not.toHaveBeenCalled();
  });

  it('allows a platform with no uid at all', async () => {
    expect(await bypassRefusal({ platform: 'linux', getuid: undefined, detectContainer: onHost })).toBeNull();
  });
});
