import { beforeAll, describe, expect, it } from 'vitest';
import { proveReadOnly, type ReadScope } from '../../../src/tools/bash/assess/read-only.js';
import { loadBashParser, type BashParser } from '../../../src/tools/bash/parse/parse-bash.js';

const SCOPE: ReadScope = { cwd: '/work/proj', home: '/home/u', readableRoots: ['/work/proj', '/tmp'] };

let parser: BashParser;
beforeAll(async () => { parser = await loadBashParser(); });

const prove = (command: string, scope: Partial<ReadScope> = {}) => proveReadOnly(parser.parse(command), { ...SCOPE, ...scope });

describe('the read-only proof', () => {
  describe('proves commands that only read inside the project', () => {
    it.each([
      'ls', 'ls -la src', 'pwd', 'cat package.json', 'cat src/a.ts src/b.ts', 'head -20 README.md', 'tail -n 5 log.txt',
      'wc -l src/*.ts', 'ls **/*.ts', 'cat ./src/index.ts', 'cat /work/proj/src/index.ts', 'cat /tmp/out.log', 'ls /work/proj/src/*.ts',
      'grep -rn "TODO" src', 'grep -c foo < notes.txt', 'rg -n "foo|bar" src --glob "*.ts"', 'rg --files',
      'find . -name "*.ts" -type f', 'find src -maxdepth 2 -newer package.json', 'fd -e ts',
      'ls | head -5', 'cat a.txt | sort | uniq -c | sort -rn | head', 'ls -la && pwd && git status --short', 'ls; pwd', 'ls || true',
      'ls 2>/dev/null', 'ls 2>&1 | head', 'ls &> /dev/null', 'cat a.txt > /dev/null',
      'if [ -f package.json ]; then cat package.json; fi', 'for f in a.txt b.txt; do wc -l "$f"; done', 'for f in src/*.ts; do head -1 $f; done',
      'for d in src tests; do ls $d/unit; done', '(cd src && ls)', 'cd src && ls', 'cd /work/proj/src', '{ ls; cat a.txt; }', '! ls missing',
      'timeout 5 ls', 'time git status', 'stdbuf -oL grep foo a.txt', 'ls &', 'ls # a comment',
      'sed -n 1,20p src/index.ts', "sed -n '5p' a.txt", "sed -n '10,$p' a.txt", 'sort names.txt', 'uniq names.txt', 'tree -L 2', 'file a.bin',
      'date', 'date +%s', 'date -u +%Y-%m-%d', 'hostname', 'uname -a', 'whoami', 'id', 'which node', 'type ls', 'command -v node',
      'node --version', 'node -v', 'python3 --version', 'npm --version', 'go version', 'cargo -V', 'git --version',
      'git status', 'git status --porcelain', 'git diff', 'git diff --stat HEAD~3', 'git diff main..feature -- src', 'git log --oneline -5',
      'git log --format=%H -n 1', 'git show HEAD:src/a.ts', 'git show --stat', 'git blame -L 1,10 src/a.ts', 'git branch', 'git branch -a',
      'git branch --show-current', 'git branch --list "feat*"', 'git branch --contains HEAD', 'git tag', 'git tag -l "v*"', 'git remote -v',
      'git remote get-url origin', 'git rev-parse HEAD', 'git rev-parse --abbrev-ref HEAD', 'git ls-files', 'git ls-files src', 'git stash list',
      'git reflog', 'git reflog show', 'git reflog -5', 'git worktree list', 'git config user.name', 'git config --get remote.origin.url', 'git config --list',
      'git --no-pager log -3', 'git merge-base main HEAD', 'git describe --tags', 'git grep -n foo', 'git cat-file -p HEAD', 'git shortlog -sn',
      'echo hello', 'printf "%s\\n" a b', 'cat <<< "some text"', "cat <<'EOF'\n$HOME is not expanded here\nEOF", 'jq .name package.json',
      'diff a.txt b.txt', 'md5sum a.bin', 'du -sh src', 'df -h', 'stat package.json', 'basename src/a.ts', 'test -d src', '[ -f a.txt ]',
      '[ ! -d node_modules ]', '[ a = b ]', '[ -f a.txt ] && cat a.txt',
    ])('%s', (command) => {
      expect(prove(command)).toEqual({ readOnly: true });
    });

    it('proves home paths when the project is inside the home directory', () => {
      const scope = { cwd: '/home/u/proj', readableRoots: ['/home/u/proj'] };
      expect(prove('cat ~/proj/a.txt', scope)).toEqual({ readOnly: true });
      expect(prove('cat ~/notes.txt', scope).readOnly).toBe(false);
    });
  });

  describe('does not prove a command that writes', () => {
    it.each([
      'ls > out.txt', 'ls >> out.txt', 'echo hi > a.txt', 'cat a > b', 'ls 2> err.log', '> empty.txt', '{ ls; } > out.txt',
      'for f in a b; do cat $f; done > out.txt', 'ls | tee out.txt', 'touch a', 'rm a', 'mkdir x', 'cp a b', 'mv a b',
      'sort -o out.txt in.txt', 'sort -uo out.txt in.txt', 'sort --output=out.txt in.txt', 'sort --out=out.txt in.txt', 'uniq in.txt out.txt',
      'find . -name "*.log" -delete', 'find . -fprint out.txt', 'tree -o out.txt', 'file -C -m magic', 'sed -i s/a/b/ a.txt', 'sed s/a/b/w\\ out a.txt',
      "sed -n '1,5p;w out' a.txt", 'git diff --output=patch.diff', 'git log --output=x', 'git branch new-branch', 'git branch -D old', 'git tag v1',
      'git tag -d v1', 'git stash', 'git stash pop', 'git config user.name someone', 'git config --unset user.name', 'git remote add x url',
      'git reflog expire --all', 'git worktree add ../x', 'git checkout main', 'git commit -m x', 'git add .', 'git push', 'git reset --hard',
      'git clean -fd', 'date -s 2020-01-01', 'date 010100002020', 'hostname evil', 'printf -v PATH .', 'dd if=a of=b',
    ])('%s', (command) => {
      expect(prove(command).readOnly).toBe(false);
    });
  });

  describe('does not prove a command that can run another program', () => {
    it.each([
      'find . -exec rm {} ;', 'find . -name x -execdir sh -c "id" ;', 'find . -ok rm {} ;', 'fd -x rm', 'fd foo -X rm', 'rg foo --pre cat',
      'rg --pre=./x foo', 'rg --hostname-bin ./x foo', 'sort --compress-program=./x a', 'git grep -Oless foo', 'git grep --open-files-in-pager foo',
      'git -c core.pager=./x log', 'git -c alias.s=!id s', 'git -C sub status', 'git --git-dir=sub status', 'git --exec-path=. status',
      'git diff --ext-diff', 'git log --show-signature', 'git log -p --textconv', 'git cat-file --filters HEAD:a', 'git help -w log',
      'git submodule foreach id', 'git bisect run ./x', "sed -n '1e id' a", 'sed 1p a', 'awk "{print}" a', 'xargs ls', 'ls | xargs cat',
      'find . -name "*.ts" | xargs wc -l', 'bash -c ls', 'sh -c "ls"', 'eval ls', 'env ls', 'nohup ls', 'sudo ls', 'command ls', 'exec ls',
      './ls', '/bin/ls', '/usr/bin/git status', 'src/ls', '$CMD', '"$TOOL" --version', '$(which ls) -la', 'timeout 5 $CMD', 'node script.js', 'node -e 1', 'python3 -c 1', 'npm test', 'npx tsc --version',
      'make', 'ls; f() { rm -rf x; }; f', 'ls() { ls | ls & }; ls', 'cat() { ls; }; cat a.txt', 'function ls { rm x; }', 'alias ls=rm', 'source ./x', '. ./x', 'trap "rm x" EXIT', 'coproc ls',
      'ls $(rm x)', 'ls `rm x`', 'cat <(rm x)', 'test -v "x[$(touch y)]"', "[ -v 'x[$(touch y)]' ]", "[ 'a[$(touch y)]' -eq 0 ]",
      '[[ -f x ]]', "[[ 'a[$(touch y)]' -eq 0 ]]", '[ 1 -eq 1 ]', '[ -f "$x" ]', '[ -f a -o -v x ]', 'timeout 5 nice ls', 'timeout $T ls', 'stdbuf -o $X ls',
    ])('%s', (command) => {
      expect(prove(command).readOnly).toBe(false);
    });
  });

  describe('does not prove a command that changes what later commands mean', () => {
    it.each([
      'PATH=. ls', 'PATH=.; ls', 'X=1 ls', 'x=1', 'IFS=/ ls', 'export PATH=.', 'declare -x PATH=.', 'for PATH in .; do ls; done',
      'for IFS in x; do ls; done', '((PATH=0)); ls', '((i++))', 'for ((PATH=0; PATH<1; PATH++)); do ls; done', 'let PATH=0',
      'echo ${PATH:=.}', 'echo $((PATH=0))', 'echo ${x:-y}', 'read PATH < a.txt', 'while read l; do echo $l; done < a.txt', 'unset PATH; ls',
    ])('%s', (command) => {
      expect(prove(command).readOnly).toBe(false);
    });
  });

  describe('does not prove a command that could read outside the project', () => {
    it.each([
      'cat /etc/passwd', 'cat ~/.ssh/id_rsa', 'ls ~', 'ls /', 'cat ../other/secret', 'cat src/../../x', 'cat ./../x', 'ls ..', 'cd ..', 'cd', 'cd -',
      'cd ~ && ls', 'cd /etc && cat passwd', 'cat ~other/x', 'grep -r key /home/u', 'grep -f/etc/passwd a', 'grep --file=/etc/passwd a',
      'grep --exclude-from=x=/etc/passwd a', 'cat < /etc/passwd', 'cat .*/.*/etc/passwd', 'ls .*', 'cat .e*', 'ls /work/proj*/x', 'ls /wor*/proj',
      'cat /work/project2/a', 'cat /work', 'cat "$HOME/.ssh/id_rsa"', 'cat $FILE', 'echo $SECRET_TOKEN', 'cat <<< "$SECRET_TOKEN"',
      'cat <<EOF\n$SECRET_TOKEN\nEOF', 'cat $(echo a.txt)', "cat $(printf '\\057etc/passwd')", 'for f in /etc/passwd; do cat $f; done',
      "for d in ''; do cat \"$d/etc/passwd\"; done", 'for d in ~; do ls $d; done', 'for d in ..; do ls $d; done', 'for f in a; do cat x$f; done',
      'for f in a; do :; done; cat $f', 'find / -name id_rsa', 'find ~ -name "*.pem"', 'git diff --no-index /etc/passwd /dev/null',
      'git log -- ../other', 'jq . /etc/os-release', 'diff a.txt /etc/hosts', 'head -1 /proc/self/environ', 'ls src/{a,b}', 'cat {/etc/passwd,a}',
      'env', 'printenv', 'ps aux', '[ -f /etc/shadow ]', '[ -d ../x ]', 'test -f /etc/shadow',
    ])('%s', (command) => {
      expect(prove(command).readOnly).toBe(false);
    });

    it('proves nothing when the command starts outside the readable folders', () => {
      expect(prove('ls', { cwd: '/home/u' }).readOnly).toBe(false);
      expect(prove('cat notes.txt', { cwd: '/etc' }).readOnly).toBe(false);
    });
  });

  describe('does not prove what it cannot fully read', () => {
    it.each([
      'ls "unterminated', "ls *(e:'touch x':)", 'ls *(+evil)', 'cat =(touch x)', 'ls <1-10>', 'find $D -type f', 'find . -name *.ts',
      'git log $REV', 'sort -$X a', 'find . -na* x', '', '   ', '# only a comment',
    ])('%s', (command) => {
      expect(prove(command).readOnly).toBe(false);
    });

    it('says why', () => {
      expect(prove('rm -rf build')).toEqual({ readOnly: false, because: 'rm is not known to be read-only' });
      expect(prove('ls > out')).toEqual({ readOnly: false, because: 'it writes to a file' });
      expect(prove('cat /etc/passwd')).toEqual({ readOnly: false, because: '/etc/passwd is outside the folders it may read' });
    });
  });

  it('reads names without regard to case where the file system does', () => {
    const folded = parser.parse('LS -la', { foldCommandNames: true });
    expect(proveReadOnly(folded, SCOPE)).toEqual({ readOnly: true });
    expect(prove('LS -la').readOnly).toBe(false);
  });
});
