import { describe, expect, it } from 'vitest';
import { ReadGrants } from '../../src/permissions/read-grants.js';

describe('ReadGrants', () => {
  it('starts with the toolchain folders and no session folders', () => {
    const grants = new ReadGrants('/home/user');
    expect(grants.roots).toContain('/home/user/.cargo/registry');
    expect(grants.directories).toEqual([]);
  });

  it('remembers the folder a file was read from, not the file', () => {
    const grants = new ReadGrants('/home/user', []);
    grants.grantFolderOf('/srv/other-project/src/a.ts');
    grants.grantFolderOf('/srv/other-project/src/b.ts');
    expect(grants.directories).toEqual(['/srv/other-project/src']);
  });

  it('never remembers the home folder or a filesystem root', () => {
    const grants = new ReadGrants('/home/user', []);
    grants.grantFolderOf('/home/user/notes.txt');
    grants.grantFolderOf('/vmlinuz');
    expect(grants.directories).toEqual([]);
    // Precondition for the two above: a folder below home is remembered.
    grants.grantFolderOf('/home/user/work/notes.txt');
    expect(grants.directories).toEqual(['/home/user/work']);
  });

  it('forgets session folders on reset and keeps the toolchain folders', () => {
    const grants = new ReadGrants('/home/user', ['/usr/include']);
    grants.grantFolderOf('/srv/other-project/a.ts');
    grants.reset();
    expect(grants.directories).toEqual([]);
    expect(grants.roots).toEqual(['/usr/include']);
  });
});
