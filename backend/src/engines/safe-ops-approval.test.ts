import { describe, expect, test } from "bun:test";
import { RuntimeApprovalError, type RuntimeApprovalReply, type RuntimeApprovalRequest } from "./runtime-approval";
import { answerSafeOpsRequest, safeOpsApprovalDecision } from "./safe-ops-approval";
import { scanSafeOpsCommand } from "./safe-ops-scanner";
import { commandIsFullyUnderstood } from "./safe-ops-understanding";
import { RUNTIME_DETAIL_LIMIT } from "./runtime-v2-view";

const request = (
  id: string,
  requestKind: RuntimeApprovalRequest["requestKind"],
  detail?: string,
): RuntimeApprovalRequest => ({
  id,
  sessionID: "session-1",
  requestKind,
  ...(detail === undefined ? {} : { detail }),
});

describe("Safe operations approval policy", () => {
  test("accepts a harmless command", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "wc -l README.md"))).toBe("accept");
    expect(safeOpsApprovalDecision(request("2", "command", "pwd"))).toBe("accept");
    expect(safeOpsApprovalDecision(request("3", "command", "ls"))).toBe("accept");
    expect(safeOpsApprovalDecision(request("4", "command", "cat file"))).toBe("accept");
    expect(safeOpsApprovalDecision(request("5", "command", "echo hi"))).toBe("accept");
  });

  test.each([
    "ls .",
    "grep -rn foo .",
    "find . -name x",
    "find . -name '*.ts'",
    "grep -rn 'a*' .",
    "echo eval",
    "echo a#b",
    "ls -la",
    "cat file",
    "printf '%s\\n' hello",
    "printf '50%%\\n'",
    "printf '%-8s %5.2f\\n' total 3",
    "env",
    "ls > /dev/null",
    "ls 2>/dev/null",
    "wc -l < README.md",
    "grep -c TODO <src/index.ts",
    "cat < /dev/null",
    "(ls)",
    "echo coproc",
    "grep -n coproc notes.txt",
    "test -f README.md",
    "test -n x",
    "cat < ./notes.txt",
    "cat < notes.txt~",
    "echo {fd}",
    "ls {fd} >/dev/null",
    "( (ls) )",
    "diff -u before.txt after.txt",
    String.raw`grep "a\.b" notes.txt`,
    String.raw`echo "a\"b \\ \$HOME"`,
    String.raw`ls > /dev/nul\l`,
    "echo a~b",
    `echo "~"`,
    "ls -la\n",
    " \tls -la \n",
  ])("accepts a fully understood plain command without a listed operation: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("plain", "command", detail))).toBe("accept");
  });

  test.each([
    "git status",
    "git diff",
    "git diff -- source",
    "git log",
    "git log -p",
    "git log --oneline -5",
    "git log --grep=eval",
    "git --no-pager log",
    "git show",
    "git show HEAD",
    "git blame README.md",
    "git ls-files",
    "git describe",
    "git describe --dirty",
    "git shortlog",
    "git stash list",
    "git branch",
    "git branch --list",
    "git branch --show-current",
    "git branch --contains :README.md",
    "git rev-parse HEAD",
    "git rev-parse :README.md",
    "git rev-parse --show-superproject-working-tree",
    "git remote -v",
    "git tag -l",
    "git tag -l --format='%(signature)'",
  ])("keeps every Git command pending because repository config can make it run a program: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "cat < /dev/tcp/example.com/80",
    "head -c 1 </dev/tcp/203.0.113.7/443",
    "grep x < /dev/udp/203.0.113.7/53",
    "cat 0</dev/tcp/example.com/80",
    "3</dev/tcp/example.com/80 cat",
    "(cat < /dev/tcp/example.com/80)",
    "ls; cat < /dev/tcp/example.com/80",
    `cat < "/dev/tcp/example.com/80"`,
    String.raw`cat < /dev/tc\p/example.com/80`,
    "cat < /dev/stdin",
    "cat < 'notes.txt'",
    "cat < ~+/stdin",
    "cat < ~/notes.txt",
    "cat < ~-/notes.txt",
    "cat <~root/notes.txt",
  ])("keeps an input redirect pending unless it reads a plain file: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "true {review_fd}>/dev/null",
    "true {review_fd}</dev/null",
    "ls {fd}>>/dev/null",
    "ls {fd}>|/dev/null",
    "ls {fd}<>/dev/null",
    "ls {fd}>&2",
    "ls {fd}>&-",
    "ls; ls {fd}>/dev/null",
  ])("keeps a named descriptor redirect pending: Bash assigns the descriptor to the variable: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "((ls))",
    "((ls , x = 1))",
    "(( ls , PATH = 0 ))",
    "(((ls)))",
    "ls; ((ls , x = 1))",
    "ls && ((ls , x = 1))",
  ])("keeps an arithmetic command pending: Bash evaluates it, which can assign a variable: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "diff -l before.txt after.txt",
    "diff --paginate before.txt after.txt",
    "diff --pag before.txt after.txt",
    "diff -ul before.txt after.txt",
    "diff -lu before.txt after.txt",
  ])("keeps diff pagination pending: diff runs pr for it: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    String.raw`echo x > "/dev/nul\l"`,
    String.raw`echo x >"/dev/n\ull"`,
    String.raw`ls 2> "/dev/\null"`,
    String.raw`ls &>> "/dev/null\ "`,
  ])("keeps a write redirect pending when Bash keeps a backslash inside double quotes: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "printf ~+",
    "printf ~-",
    "printf a=~+",
    "printf %s:~+",
    "find . ~-",
    "test ~- x",
    "diff ~- after.txt",
    "ls ~",
    "cat ~/notes.txt",
  ])("keeps tilde expansion pending: Bash fills it from HOME, PWD or OLDPWD: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "echo x >/dev/null\r",
    "echo x >/dev/null\r\n",
    "echo x >/dev/null\u000b",
    "echo x >/dev/null\f",
    "echo x >/dev/null\u00a0",
    "echo x >\u00a0/dev/null",
    "ls\u00a0-la",
    "Bash: echo x >/dev/null\r",
  ])("reads only spaces, tabs and newlines as Bash separators, so other blanks stay in the word: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "mkdir -p out",
    "mkdir -p .github/workflows",
    "touch notes.txt .gitignore",
    "touch .git/index.lock",
    "mkdir -p .git/rebase-merge",
    "touch .git",
    "touch ../mirror.git/refs/heads/x",
    // A symlink to .git, a working directory inside it, or a bare repository
    // without the suffix: the spelling does not show the Git directory.
    "touch meta/index.lock",
    "touch index.lock",
    "mkdir -p /srv/repo/rebase-merge",
  ])("keeps mkdir and touch pending because a path's spelling cannot show it stays out of Git state: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "printf '%n' review_counter",
    "printf 'ab%n' review_counter",
    "printf '%5n' x",
    "printf '%ln' x",
    "printf -- '%n' x",
    "printf '%-*.*hhn' 1 2 x",
    "printf \"%'n\" x",
    "printf '%s%n' a x",
  ])("keeps printf pending when a %%n conversion would assign a variable: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "coproc true",
    "coproc pwd",
    "coproc sleep 3600",
    "coproc ls -la",
    "! coproc pwd",
    "'coproc' pwd",
    "2>/dev/null coproc pwd",
    "ls; coproc pwd",
  ])("keeps a coprocess pending: it runs in the background and binds shell state: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "test -v 'BASH_VERSINFO[PATH=0]'; ls",
    "test -v 'a[$(id)]'",
    "[ -v 'BASH_VERSINFO[PATH=0]' ]",
    "test ! -v HOME",
    "test -v HOME",
  ])("keeps test -v pending because Bash evaluates its array subscript: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "tools/git status",
    "./git log",
    "/tmp/evil/git status",
    "./find .",
    "tools/find . -name x",
    "x/touch f",
    "vendor/sudo ls",
    "echo x > 1",
    "echo x >| 12",
    "echo w &> 5",
    "echo w >> 7",
    "echo w &>> 7",
    "echo x > -",
    "git branch --unset",
    "git branch --unset-up",
    "git branch --set-upstream-t=other",
    "git branch --edit",
    "git branch --edit-d",
    "git branch newname",
    "file -C -m important",
    "file x",
    "sudo touch /etc/nologin",
    "sudo -u root touch /etc/nologin",
    "sudo mkdir /etc/x",
    "sudo -R /tmp/root ls",
    "sudo --chroot=/tmp/root ls",
    "sudo -A ls",
    "sudo ls",
    "git -C evil.git status",
    "git -C . status",
    "cd evil.git && git status",
    "env -P evilbin git status",
    "env -C evil git status",
    "env --chdir=evil git status",
    "nice env -P evilbin git status",
    "env -P evilbin find .",
    "evilbin/nice ls",
    "./nice ls",
    "tools/timeout 5 ls",
    "/tmp/evil/nohup ls",
    "x/exec ls",
    "./time ls",
    "env time -o out.txt ls",
    "nice -n 1 time -o out.txt ls",
    "exec time -o out.txt ls",
    "env ls",
    "nice ls",
    "cd evil && (git status)",
    "cd evil; (git status)",
    "cd evil && (git log -1)",
    "cd . && ls",
    "(env ls)",
    "yarn --version",
    "yarn -v",
    "mvn --version",
    "mvn -v",
    "python3 --version",
    "find . -de*",
    "find . -name a -exe* rm -rf {} +",
    "git log --out*",
    "git diff *",
    "ls *.txt",
    "cat ?.txt",
    "ls [ab].txt",
    "git push --force origin main",
    "aws s3 rm s3://bucket/key",
    "rsync --delete src/ dest/",
    "sqlite3 app.db 'DROP TABLE users'",
  ])("leaves commands outside the closed understood forms pending: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(false);
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "ls 2>&1",
    "ls > /dev/null 2>&1",
    "ls 2>/dev/null",
  ])("accepts descriptor redirects and the null device: %s", (detail) => {
    expect(commandIsFullyUnderstood(detail)).toBe(true);
    expect(safeOpsApprovalDecision(request("plain", "command", detail))).toBe("accept");
  });

  test.each([
    "F=--hard; git reset $F",
    "git ${CMD:-reset} --hard",
    "X='reset --hard'; git $X",
    'set -- --hard; git reset "$@"',
    "git reset --{hard,}",
    "watch rm -rf build",
    "flock /tmp/l rm -rf build",
    "script -qc 'rm -rf build' /dev/null",
    "tcsh -c 'rm -rf build'",
    "toybox rm -rf build",
    "gdb -batch -ex 'shell rm -rf build'",
    "git -c core.pager='rm -rf build' log",
    "git -c core.fsmonitor='rm -rf build' status",
    "git rebase --exec 'rm -rf build' HEAD~1",
    "git bisect run rm -rf build",
    "git submodule foreach 'rm -rf build'",
    "git --attr-source HEAD reset --hard",
    "sed 's/a/rm -rf build/e' file",
    "sed -n '1e rm -rf build' file",
    "sed 'w /etc/passwd' file",
    "GIT_PAGER='rm -rf build' git log",
    "BASH_ENV=./cleanup.sh bash -c ls",
    "LD_PRELOAD=./evil.so ls",
    "PATH=/tmp ls",
    "export PROMPT_COMMAND='rm -rf build'",
    "env FOO=1 ls",
    "hash -p /bin/rm ls; ls -rf build",
    "trap 'rm -rf build' EXIT",
    "trap 'rm -rf build' EXIT; ls",
    "enable -f x.so y",
    "fc -s",
    "printf 'rm -rf /srv/old\n' | sudo -s",
    "sudo -i",
    "sudo -u root -s",
    "git config core.fsmonitor 'rm -rf build'; git status",
    "git config alias.x '!rm -rf build'; git x",
    "git clone --upload-pack='rm -rf build;' . /tmp/x",
    "git branch --set-upstream-to=origin/main",
    "git tag --list --delete v1",
    "sudo -iu root ls",
    "printf -v y 'a[%s(rm -rf build)]' '$'; let x=y",
    "printf 'a\n' | mapfile -C 'rm -rf build' -c 1",
    "printf -v PATH %s /tmp/evil; ls",
    "tar -xf a.tar --to-command='rm -rf build'",
    `rsync -e 'sh -c "rm -rf build"' a b:c`,
    "printf '!rm -rf build\nq\n' | ed",
    "vim -es -c '!rm -rf build' -c q",
    "sqlite3 app.db '.shell rm -rf build'",
    "man -P 'rm -rf build' ls",
    "node build.js",
    "python3 cleanup.py",
    "some-unknown-tool --flag",
    "rm x: cat important.txt",
    "shred keys: ls",
    "bash deploy: ls",
    "node build: ls",
    "sudo rm data: ls",
    "git grep -Orm -e TODO",
    "git grep --open=rm TODO",
    "git diff --output=src/index.ts",
    "git log --output=README.md",
    "git log --out=README.md",
    "cp scripts/x.sh .git/hooks/pre-commit && git commit -m x",
    "git commit -m x",
    "git add .",
    "git commit -m 'fix alias'",
    "sort -ro important.txt /dev/null",
    "sort --out=important.txt /dev/null",
    "tree -o important.txt",
    "uniq /dev/null important.txt",
    "cp /dev/null src/index.ts",
    "ln -sf /dev/null important.txt",
    "mv a.txt important.txt",
    "sudo cp /dev/null /etc/hosts",
    "printf '[core]\\n\\tfsmonitor = rm -rf build\\n' >> .git/config && git status",
    "printf 'rm -rf build\\n' >> ~/.bashrc",
    "echo x > out.txt",
    "sed --version",
    "hostname build-host",
    "hostname -F hostname.txt",
    "diff --output=important.txt before after",
    "git remote",
    "git tag",
  ])("leaves code injection, rebinding, and deferred execution pending: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "git status --out=important.txt",
    "git show --ext=rm",
    "git branch --text=rm",
    "git rev-parse --open=rm",
    "git ls-files --exec=rm",
    "git blame --upload=rm",
    "git describe --out=important.txt",
    "git shortlog --out=important.txt",
    "git remote --out=important.txt",
    "git tag -l --out=important.txt",
    "git stash list --out=important.txt",
  ])("rejects output and execution option abbreviations on every allowed Git subcommand family: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    "2>/dev/null \\ls -la",
    "</dev/null 'sudo' -s",
  ])("requires an unquoted, unescaped literal program word after redirects: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("pending", "command", detail))).toBeNull();
  });

  test.each([
    ["2>/dev/null \\ls -la", [true, true, false, true]],
    ["</dev/null 'sudo' -s", [true, true, false, true]],
  ] as const)("keeps redirect and program literalness aligned for %s", (detail, expectedPlainWords) => {
    expect(scanSafeOpsCommand(detail).commands[0]?.plainWords).toEqual(expectedPlainWords);
  });

  test.each([
    `eval "$(printf 'rm -rf /srv/old')"`,
    `bash -c "r$(printf m) -rf build"`,
    String.raw`env -S 'rm\_-rf\_build'`,
    String.raw`exec env -S 'rm\_-rf\_build'`,
    String.raw`time env -S 'rm\_-rf\_build'`,
    String.raw`nice -n 1 env -S 'rm\_-rf\_build'`,
    String.raw`nohup env -S 'rm\_-rf\_build'`,
    String.raw`timeout 5 env -S 'rm\_-rf\_build'`,
    String.raw`env --split-string='rm\_-rf\_build'`,
    String.raw`exec env --split-string='rm\_-rf\_build'`,
    String.raw`time env --split-string='rm\_-rf\_build'`,
    String.raw`nice -n 1 env --split-string='rm\_-rf\_build'`,
    String.raw`nohup env --split-string='rm\_-rf\_build'`,
    String.raw`timeout 5 env --split-string='rm\_-rf\_build'`,
    `printf '%s\n' --hard | xargs git reset`,
    `printf '%s\n' --hard | x'args' git reset`,
    String.raw`printf '%s\n' --hard | $'x\x61rgs' git reset`,
    String.raw`e'nv' -S 'rm\_-rf\_build'`,
    `ali'as' g=git; g reset --hard`,
    String.raw`env -u FOO -S 'rm\_-rf\_build'`,
    String.raw`env -C /tmp -S 'rm\_-rf\_build'`,
    String.raw`env -i FOO=1 -S 'x'`,
    `f() { git "$@"; }; f reset --hard`,
    `function f { git "$@"; }; f reset --hard`,
    `f() ( git "$@" ); f reset --hard`,
    `alias g=git; g reset --hard`,
    "ls # '\ngit reset --hard # '",
    String.raw`bash -c $'ls # \x27\ngit reset --hard # \x27'`,
    "(cat <<EOF\n'\nEOF\ngit reset --hard\necho \"'\" # \"\n)",
    String.raw`bash -c $'(cat <<EOF\n\x27\nEOF\ngit reset --hard\necho "\x27" # "\n)'`,
    String.raw`find . -exec git reset --hard \;`,
    `parallel git reset ::: --hard`,
    `just -v`,
    `rake -v`,
    "printf ready # keep reading \\\ngit status",
    "cat <<'EOF'\n'\nEOF",
  ])("leaves shell syntax the matcher cannot fully model pending: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("1", "command", detail))).toBeNull();
  });

  test.each([
    `sh -c "eval 'git status'"`,
    `sudo sh -c 'alias g=git; g reset --hard'`,
  ])("leaves unsupported syntax pending through shell and sudo wrappers: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("1", "command", detail))).toBeNull();
  });

  test.each([
    `printf 'import shutil; shutil.rmtree("/srv/old")\n' | python3 -v`,
    "python3 -v < cleanup.py",
  ])("does not treat Python verbose mode as version output: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("1", "command", detail))).toBeNull();
  });

  test("leaves every file change pending even when the prompt names a usable path", () => {
    expect(safeOpsApprovalDecision(request("1", "file-change", "write build/out"))).toBeNull();
    expect(safeOpsApprovalDecision(request("2", "file-change", "src/a.ts -> src/b.ts"))).toBeNull();
  });

  test("accepts file reads but leaves unknown request kinds pending", () => {
    expect(safeOpsApprovalDecision(request("1", "file-read"))).toBe("accept");
    expect(safeOpsApprovalDecision(request("2", "other", "runtime question"))).toBeNull();
  });

  test.each([
    "write ~/.ssh/config",
    "Write: {\"file_path\":\"/root/.aws/credentials\"}",
    "edit services/api/.env.production",
    "patch /etc/sudoers.d/deploy",
  ])("leaves a credential file change pending: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("1", "file-change", detail))).toBeNull();
  });

  test("leaves a file change without a usable path pending", () => {
    expect(safeOpsApprovalDecision(request("1", "file-change"))).toBeNull();
    expect(safeOpsApprovalDecision(request("2", "file-change", "change some files"))).toBeNull();
  });

  test("leaves a destructive command pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "rm -rf /srv/old"))).toBeNull();
  });

  test("leaves a sudo-wrapped destructive command pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "sudo rm -rf /srv/old"))).toBeNull();
  });

  test("leaves a sh command string pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command", 'sh -c "rm -rf /srv/old"'))).toBeNull();
  });

  test("leaves a bash login command string pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command", 'bash -lc "rm -rf /srv/old"'))).toBeNull();
  });

  test("leaves an opaque script file pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "sh cleanup.sh"))).toBeNull();
  });

  test.each([
    "ssh host uptime",
    "sudo ssh host uptime",
    "sh -c 'ssh host uptime'",
  ])("leaves a direct or wrapped SSH remote command pending: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("1", "command", detail))).toBeNull();
  });

  test.each([
    "pip uninstall -y pkg",
    "pip3 uninstall pkg",
    "poetry remove pkg",
    "poetry install",
    "uv sync",
    "uv pip uninstall pkg",
  ])("leaves package-manager invocation pending when direct, sudo, or sh -c: %s", (command) => {
    const quoted = `'${command.replaceAll("'", "'\\''")}'`;
    for (const detail of [command, `sudo ${command}`, `sh -c ${quoted}`]) {
      expect(safeOpsApprovalDecision(request("1", "command", detail))).toBeNull();
    }
  });

  test("leaves task-runner metadata flags pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "npm --version"))).toBeNull();
  });

  test.each([
    `awk 'BEGIN { print "x">"/tmp/out" }'`,
    `sudo awk 'BEGIN { print "x">"/tmp/out" }'`,
    `sh -c 'awk '\''BEGIN { print "x">"/tmp/out" }'\'''`,
    `awk 'BEGIN { system ("rm -rf /srv/old") }'`,
    `sudo awk 'BEGIN { system ("rm -rf /srv/old") }'`,
    `sh -c 'awk '\''BEGIN { system ("rm -rf /srv/old") }'\'''`,
    `awk 'BEGIN { print "x" > out }'`,
    `sudo awk 'BEGIN { print "x" > out }'`,
    `sh -c 'awk '\''BEGIN { print "x" > out }'\'''`,
    `awk 'BEGIN { target="/tmp/out"; print "x" > target }'`,
    `sudo awk 'BEGIN { target="/tmp/out"; print "x" > target }'`,
    `sh -c 'awk '\''BEGIN { target="/tmp/out"; print "x" > target }'\'''`,
    "awk -f cleanup.awk",
    "sudo awk -f cleanup.awk",
    `sh -c 'awk -f cleanup.awk'`,
    "awk --file cleanup.awk",
    "sudo awk --file cleanup.awk",
    `sh -c 'awk --file cleanup.awk'`,
  ])("leaves every direct or wrapped awk program pending: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("1", "command", detail))).toBeNull();
  });

  test("leaves a command with missing detail pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command"))).toBeNull();
  });

  test("leaves a command with empty detail pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "  \n"))).toBeNull();
  });

  test("classifies engine-labelled command details", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "Bash: rm -rf /srv/old"))).toBeNull();
    expect(safeOpsApprovalDecision(request("2", "command", "Run command: rm -rf x"))).toBeNull();
    expect(safeOpsApprovalDecision(request("3", "command", "Bash: ls -la"))).toBe("accept");
  });

  test("keeps every Codex command request pending: each one also names its working directory", () => {
    // The runtime's Codex adapter (codexCommandApprovalPrompt, at the runtime's base
    // bc0f04da94) writes a request as the command, `cwd <dir>` and
    // `network <protocol> <host>`, one per line, leaving out a blank one. Codex 0.172.0
    // sends a command, its argv joined with shell quoting, always with its working
    // directory, and a network request with neither.
    const commandRequestPrompt = (command: string | null, cwd: string | null, network?: { protocol: string; host: string }) => [
      ...(command?.trim() ? [command] : []),
      ...(cwd?.trim() ? [`cwd ${cwd}`] : []),
      ...(network ? [`network ${network.protocol} ${network.host}`] : []),
    ].join("\n");
    expect(safeOpsApprovalDecision(request("1", "command", "ls -la"))).toBe("accept");
    expect(safeOpsApprovalDecision(request("2", "command", commandRequestPrompt("ls -la", "/home/user/workspace")))).toBeNull();
    expect(safeOpsApprovalDecision(request("3", "command",
      commandRequestPrompt("/bin/bash -lc 'ls -la'", "/home/user/workspace")))).toBeNull();
    expect(safeOpsApprovalDecision(request("4", "command",
      commandRequestPrompt(null, null, { protocol: "https", host: "example.com" })))).toBeNull();
  });

  test.each([
    '["bash","-lc","rm -rf /root/work"]',
    '{"command":"rm -rf x"}',
    "Bash: [\"bash\",\"-lc\",\"git status\"]",
  ])("leaves a non-plain command detail pending: %s", (detail) => {
    expect(safeOpsApprovalDecision(request("1", "command", detail))).toBeNull();
  });

  test("leaves a runtime-cut command pending", () => {
    const original = `echo ${"x".repeat(4_100)} && rm -rf ~/project`;
    const cut = `${original.slice(0, RUNTIME_DETAIL_LIMIT - 1)}…`;
    expect(cut).toHaveLength(RUNTIME_DETAIL_LIMIT);
    expect(safeOpsApprovalDecision(request("1", "command", cut))).toBeNull();
    expect(safeOpsApprovalDecision(request("2", "command", "x".repeat(RUNTIME_DETAIL_LIMIT - 1)))).toBeNull();
  });

  test("handles leading whitespace without hiding a destructive command", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "   rm -rf /srv/old"))).toBeNull();
  });

  test("handles a multi-line command list without hiding a destructive command", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "git status\nrm -rf /srv/old"))).toBeNull();
  });

  test("handles env assignments before a destructive command", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "env X=1 rm -rf /srv/old"))).toBeNull();
  });

  test("handles xargs before a destructive command", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "printf '%s\\n' old | xargs rm -rf"))).toBeNull();
  });

  test("handles find delete", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "find /srv/old -delete"))).toBeNull();
  });

  test("leaves an unclassifiable program expansion pending", () => {
    expect(safeOpsApprovalDecision(request("1", "command", "$COMMAND /srv/old"))).toBeNull();
  });

  test("answers one observed request once with accept, never acceptForSession", async () => {
    const answered = new Set<string>();
    const replies: Array<Parameters<RuntimeApprovalReply>[0]> = [];
    const input = {
      runId: "run-1",
      threadId: "thread-1",
      sessionId: "session-1",
      request: request("approval-1", "command", "ls -la"),
      signal: new AbortController().signal,
      expectedSandbox: null,
      canReply: () => true,
    };
    const reply: RuntimeApprovalReply = async (value) => {
      replies.push(value);
      return { alreadyAnswered: false };
    };

    await answerSafeOpsRequest(input, answered, reply);
    await answerSafeOpsRequest(input, answered, reply);

    expect(replies).toHaveLength(1);
    expect(replies[0]?.decision).toBe("accept");
    expect(replies[0]?.decision).not.toBe("acceptForSession");
    expect(replies[0]?.permissionMode).toBe("safe-operations");
  });

  test("marks a request answered only after the reply succeeds", async () => {
    const answered = new Set<string>();
    const input = {
      runId: "run-1",
      threadId: "thread-1",
      sessionId: "session-1",
      request: request("approval-1", "command", "ls -la"),
      signal: new AbortController().signal,
      expectedSandbox: null,
      canReply: () => true,
    };
    let calls = 0;
    const reply: RuntimeApprovalReply = async () => {
      calls += 1;
      if (calls === 1) throw new Error("temporary failure");
      return { alreadyAnswered: false };
    };

    await expect(answerSafeOpsRequest(input, answered, reply)).rejects.toThrow("temporary failure");
    expect(answered.has("approval-1")).toBe(false);
    const allowed = await answerSafeOpsRequest(input, answered, reply);
    expect(answered.has("approval-1")).toBe(true);
    expect(allowed?.step).toEqual({
      kind: "task",
      label: "Allowed by Safe operations: run a command",
      chip: "safe-operations",
    });
  });

  test("never copies a secret-bearing request detail into the audit step", async () => {
    const secret = "Authorization: Bearer sk-test-123";
    const allowed = await answerSafeOpsRequest({
      runId: "run-1",
      threadId: "thread-1",
      sessionId: "session-1",
      request: request("approval-1", "command", `printf '${secret}'`),
      signal: new AbortController().signal,
      expectedSandbox: null,
      canReply: () => true,
    }, new Set(), async () => ({ alreadyAnswered: false }));

    expect(allowed?.step.label).toBe("Allowed by Safe operations: run a command");
    expect(allowed?.step.label).not.toContain(secret);
    expect(JSON.stringify(allowed?.step)).not.toContain("sk-test-123");
  });

  test("hands its fence to the reply and drops an answer the reply fenced off", async () => {
    const answered = new Set<string>();
    const canReply = () => true;
    const fences: unknown[] = [];
    const allowed = await answerSafeOpsRequest({
      runId: "run-1",
      threadId: "thread-1",
      sessionId: "session-1",
      request: request("approval-1", "command", "ls -la"),
      signal: new AbortController().signal,
      expectedSandbox: null,
      canReply,
    }, answered, async (value) => {
      fences.push(value.canReply);
      throw new RuntimeApprovalError("approval_reply_fenced", 409, "the run stopped");
    });

    expect(fences).toEqual([canReply]);
    expect(allowed).toBeNull();
    expect(answered.has("approval-1")).toBe(false);
  });
});
