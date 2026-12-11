import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { matchSafeOps, SAFE_OPS_RULES, type SafeOpsRule } from "./safe-ops";
import { commandIsFullyUnderstood } from "./safe-ops-understanding";
import { scanSafeOpsCommand } from "./safe-ops-scanner";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const directSudoBash = (command: string) => [
  command,
  `sudo ${command}`,
  `sh -c ${quote(command)}`,
  `bash -c ${quote(command)}`,
];

const expectedRuleRows = [
  ["delete.rm", "Delete or overwrite", "`rm`", "Removes files or directories with rm."],
  ["delete.file-tools", "Delete or overwrite", "`rmdir`, `shred`, `truncate`", "Deletes or destroys file contents with rmdir, shred, or truncate."],
  ["overwrite.dd", "Delete or overwrite", "`dd`", "Writes a dd output file through an of argument."],
  ["delete.filesystem", "Delete or overwrite", "`mkfs`, `wipefs`", "Creates or wipes a filesystem with mkfs or wipefs."],
  ["overwrite.redirect", "Delete or overwrite", "output redirect syntax", "Truncates a file with an output redirect other than /dev/null."],
  ["overwrite.in-place", "Delete or overwrite", "`tee`, `sed`, `perl`", "Overwrites files with tee or in-place sed and perl edits."],
  ["delete.find", "Delete or overwrite", "`find`", "Deletes paths through find -delete or find actions that run rm with -exec, -execdir, -ok, or -okdir."],
  ["delete.git", "Delete or overwrite", "`git`", "Discards repository files with git clean -f or git reset --hard."],
  ["delete.root-permissions", "Delete or overwrite", "`chmod`, `chown`", "Recursively changes ownership or permissions at the filesystem root."],
  ["services.systemctl", "Services", "`systemctl`", "Stops, disables, masks, restarts, kills, reloads, isolates, powers off, reboots, halts, kexecs, suspends, hibernates, or enters emergency or rescue mode through systemctl."],
  ["services.service", "Services", "`service`", "Stops or restarts a service through the service command."],
  ["services.power", "Services", "`shutdown`, `reboot`, `halt`, `poweroff`, `init`", "Shuts down, reboots, halts, powers off, or changes to init level 0 or 6."],
  ["services.process", "Services", "`kill`, `pkill`, `killall`", "Sends a terminating or state-changing signal to processes."],
  ["services.crontab", "Services", "`crontab`", "Removes the current crontab."],
  ["network.firewall", "Network", "`iptables`, `ip6tables`, `nft`, `ufw`, `firewall-cmd`", "Changes firewall rules with iptables, nft, ufw, or firewall-cmd."],
  ["network.ip", "Network", "`ip`", "Changes links, addresses, or routes through ip."],
  ["network.ifconfig", "Network", "`ifconfig`", "Changes an interface through ifconfig with arguments."],
  ["network.nmcli", "Network", "`nmcli`", "Modifies, deletes, or brings down a NetworkManager connection."],
  ["credentials.path", "Credentials", "`cp`, `mv`, `install`, `touch`, `tee`, `sed`, `perl`, `ed`, `vi`, `vim`, `nano`, `emacs`, `sudoedit`, `rm`, `rmdir`, `shred`, `truncate`", "Writes, moves, removes, or edits SSH, account, cloud, sudoers, or environment credential files."],
  ["credentials.password", "Credentials", "`passwd`, `chpasswd`", "Changes account passwords with passwd or chpasswd."],
  ["credentials.user", "Credentials", "`useradd`, `userdel`, `usermod`", "Adds, removes, or modifies a user account."],
  ["credentials.ssh-key", "Credentials", "`ssh-keygen`", "Generates an SSH key at an explicit output path that may replace a key."],
  ["delete.container", "Delete or overwrite", "`docker`, `podman`", "Removes containers, images, volumes, or prunes container data."],
  ["delete.kubernetes", "Delete or overwrite", "`kubectl`", "Deletes Kubernetes resources."],
  ["delete.terraform", "Delete or overwrite", "`terraform`", "Destroys infrastructure through Terraform destroy or apply -destroy."],
  ["delete.database", "Delete or overwrite", "`psql`, `mysql`", "Runs DROP or TRUNCATE SQL through psql or mysql command text."],
  ["execute.remote-command", "Delete or overwrite", "`ssh`", "Opens an SSH session or runs a remote command whose effects cannot be inspected."],
  ["execute.task-runner", "Delete or overwrite", "`npm`, `pnpm`, `yarn`, `bun`, `cargo`, `go`, `make`, `just`, `npx`, `bunx`, `deno`, `pip`, `poetry`, `uv`, `gradle`, `gradlew`, `mvn`, `rake`, `composer`", "Runs a package manager or task runner; every invocation remains pending."],
  ["execute.interpreter", "Delete or overwrite", "`python`, `python3`, `pypy`, `pypy3`, `node`, `nodejs`, `perl`, `ruby`, `php`, `deno`", "Runs inline code or a script through a general-purpose interpreter whose effects cannot be inspected."],
  ["execute.awk", "Delete or overwrite", "`awk`, `gawk`, `mawk`, `nawk`", "Runs an awk program whose effects the control plane cannot inspect."],
  ["delete.script", "Delete or overwrite", "`sh`, `bash`, `zsh`, `dash`, `ksh`, `mksh`, `fish`, and script syntax", "Runs a script whose contents the control plane cannot inspect."],
  ["delete.shell-stream", "Delete or overwrite", "`sh`, `bash`, `zsh`, `dash`, `ksh`, `mksh`, `fish`", "Runs shell commands supplied through a pipe or heredoc."],
  ["delete.unreadable", "Delete or overwrite", "unreadable shell syntax", "Cannot safely read a command because it is too large, malformed, or nested too deeply."],
] as const;

const destructiveCases = [
  ["rm -rf /srv/old", "delete.rm"],
  ["rmdir /srv/empty", "delete.file-tools"],
  ["shred -u customer.db", "delete.file-tools"],
  ["truncate -s 0 audit.log", "delete.file-tools"],
  ["dd if=/dev/zero of=/dev/sda", "overwrite.dd"],
  ["mkfs.ext4 /dev/sdb1", "delete.filesystem"],
  ["wipefs -a /dev/sdb", "delete.filesystem"],
  ["echo replacement > /srv/config", "overwrite.redirect"],
  ["find /srv/cache -delete", "delete.find"],
  ["find /srv/cache -exec rm {} +", "delete.find"],
  ["find /srv/cache -exec /bin/rm {} +", "delete.find"],
  ["git clean -fdx", "delete.git"],
  ["git reset --hard HEAD~1", "delete.git"],
  ["chmod -R 700 /", "delete.root-permissions"],
  ["chown --recursive root /", "delete.root-permissions"],
  ["systemctl stop nginx", "services.systemctl"],
  ["systemctl --user restart worker", "services.systemctl"],
  ["systemctl daemon-reload", "services.systemctl"],
  ["service nginx restart", "services.service"],
  ["shutdown -h now", "services.power"],
  ["init 6", "services.power"],
  ["kill -TERM 123", "services.process"],
  ["pkill worker", "services.process"],
  ["killall worker", "services.process"],
  ["crontab -r", "services.crontab"],
  ["iptables -F", "network.firewall"],
  ["ip6tables -F", "network.firewall"],
  ["nft flush ruleset", "network.firewall"],
  ["ufw disable", "network.firewall"],
  ["firewall-cmd --reload", "network.firewall"],
  ["ip link set eth0 down", "network.ip"],
  ["ip link del stale0", "network.ip"],
  ["ip addr flush dev eth0", "network.ip"],
  ["ip route del default", "network.ip"],
  ["ifconfig eth0 down", "network.ifconfig"],
  ["nmcli connection delete production", "network.nmcli"],
  ["cp new_key ~/.ssh/id_ed25519", "credentials.path"],
  ["mv new.env services/api/.env", "credentials.path"],
  ["sed -i s/old/new/ /etc/sudoers.d/app", "credentials.path"],
  ["echo token > ~/.aws/credentials", "credentials.path"],
  ["echo ignored > /dev/null > /etc/shadow", "credentials.path"],
  ["passwd deploy", "credentials.password"],
  ["chpasswd users.txt", "credentials.password"],
  ["userdel deploy", "credentials.user"],
  ["useradd deploy", "credentials.user"],
  ["usermod -L deploy", "credentials.user"],
  ["ssh-keygen -f ~/.ssh/id_ed25519", "credentials.ssh-key"],
  ["docker rm -f api", "delete.container"],
  ["podman rmi old-image", "delete.container"],
  ["docker system prune -af", "delete.container"],
  ["docker volume rm data", "delete.container"],
  ["kubectl delete namespace preview", "delete.kubernetes"],
  ["terraform destroy -auto-approve", "delete.terraform"],
  ["psql app -c 'DROP TABLE users'", "delete.database"],
  ["mysql app -e 'TRUNCATE TABLE events'", "delete.database"],
] as const;

describe("matchSafeOps", () => {
  test.each([
    [`eval "$(printf 'rm -rf /srv/old')"`, null],
    [`bash -c "r$(printf m) -rf build"`, null],
    [String.raw`env -S 'rm\_-rf\_build'`, null],
    [String.raw`exec env -S 'rm\_-rf\_build'`, null],
    [String.raw`time env -S 'rm\_-rf\_build'`, null],
    [String.raw`nice -n 1 env -S 'rm\_-rf\_build'`, null],
    [String.raw`nohup env -S 'rm\_-rf\_build'`, null],
    [String.raw`timeout 5 env -S 'rm\_-rf\_build'`, null],
    [String.raw`env --split-string='rm\_-rf\_build'`, null],
    [String.raw`exec env --split-string='rm\_-rf\_build'`, null],
    [String.raw`time env --split-string='rm\_-rf\_build'`, null],
    [String.raw`nice -n 1 env --split-string='rm\_-rf\_build'`, null],
    [String.raw`nohup env --split-string='rm\_-rf\_build'`, null],
    [String.raw`timeout 5 env --split-string='rm\_-rf\_build'`, null],
    [`printf '%s\n' --hard | xargs git reset`, null],
    [`f() { git "$@"; }; f reset --hard`, null],
    [`alias g=git; g reset --hard`, null],
    ["printf ready # keep reading \\\ngit status", null],
    ["cat <<'EOF'\n'\nEOF", "delete.unreadable"],
  ] as const)("fails closed for unsupported shell syntax %s", (command, expectedRule) => {
    expect(commandIsFullyUnderstood(command)).toBe(false);
    expect(matchSafeOps(command)?.rule.id ?? null).toBe(expectedRule);
  });

  test.each([
    `sh -c "eval 'git status'"`,
    `sudo sh -c 'alias g=git; g reset --hard'`,
  ])("fails closed for unsupported shell syntax through wrappers: %s", (command) => {
    expect(commandIsFullyUnderstood(command)).toBe(false);
    expect(matchSafeOps(command)?.rule.id ?? null).toBeNull();
  });

  test.each([
    `printf 'import shutil; shutil.rmtree("/srv/old")\n' | python3 -v`,
    "python3 -v < cleanup.py",
  ])("keeps Python verbose mode pending: %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("execute.interpreter");
  });

  test.each([
    "{ rm -rf /srv/old; }",
    "if true; then rm -rf /srv/old; fi",
    "for f in a; do rm -rf $f; done",
    "while x; do rm -rf y; done",
    "! rm -rf /srv/old",
    "time rm -rf /srv/old",
    "case $x in a) rm -rf y;; esac",
  ])("matches destructive compound shell form %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });

  test.each([
    "sleep 1 & rm -rf /srv/old",
    "sleep 1 |& rm -rf /srv/old",
  ])("matches commands after shell separator in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });

  test.each([
    ["bash -lc 'rm -rf /srv/old'", "delete.rm"],
    ["sh -ec 'rm -rf /srv/old'", "delete.rm"],
    ["bash -c -- 'rm -rf /srv/old'", "delete.rm"],
    ["sh -c -- 'rm -rf /srv/old'", "delete.rm"],
    ["bash -x -c 'rm -rf /srv/old'", "delete.rm"],
    ["bash --noprofile -c 'rm -rf /srv/old'", "delete.rm"],
    ["bash --rcfile profile -c 'rm -rf /srv/old'", "delete.rm"],
    ["bash -x cleanup.sh", "delete.script"],
    ["bash -e ./x.sh", "delete.script"],
    ["scripts/cleanup.sh", "delete.script"],
    ["./run", "delete.script"],
    ["bash -s < x.sh", "delete.script"],
    ["bash < x.sh", "delete.script"],
  ] as const)("handles shell string or script operand %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });
  test.each([
    "bash -c -- 'printf ready'",
    "sh -c -- 'printf ready'",
  ])("does not match a safe shell string after -- in %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test.each([
    "python3 -c 'import shutil; shutil.rmtree(\"build\")'",
    "node -e 'process.exit()'",
    "perl -e 'unlink(\"x\")'",
    "php -r 'unlink(\"x\");'",
    "python3 cleanup.py",
    "node x.js",
  ])("keeps opaque interpreter execution pending through every wrapper: %s", (command) => {
    for (const wrapped of directSudoBash(command)) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.interpreter");
    }
  });

  test.each([
    "python3 - <<'EOF'\nprint('ready')\nEOF",
    "python3 <<EOF\nprint('ready')\nEOF",
    "cat x.py | python3",
    "node < x.js",
    "python3",
  ])("keeps stdin-fed or operand-free interpreters pending through every wrapper: %s", (command) => {
    for (const wrapped of directSudoBash(command)) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.interpreter");
    }
  });

  test.each([
    "python3.11 -c 'print(1)'",
    "pypy3 x.py",
    "nodejs -e 'console.log(1)'",
    "ruby3.2 x.rb",
    "php8.2 x.php",
    "perl5.36 x.pl",
  ])("recognizes versioned and alias interpreter names through every wrapper: %s", (command) => {
    for (const wrapped of directSudoBash(command)) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.interpreter");
    }
  });

  test.each([
    "node --eval=CODE",
    "node --print=CODE",
    "node --require=x",
    "node --import=x",
  ])("keeps inline interpreter flags with values pending through every wrapper: %s", (command) => {
    for (const wrapped of directSudoBash(command)) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.interpreter");
    }
  });

  test.each([
    "ssh host uptime",
    "ssh host",
  ])("keeps SSH sessions and remote commands pending through every wrapper: %s", (command) => {
    for (const wrapped of directSudoBash(command)) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.remote-command");
    }
  });

  test.each([
    `awk '{ print $1 }' input.txt`,
    `gawk 'BEGIN { print "ready" }'`,
    `mawk 'BEGIN { print "ready" }'`,
    `nawk 'BEGIN { print "ready" }'`,
    `awk 'BEGIN { print "x">"/tmp/out" }'`,
    `awk 'BEGIN { system ("rm -rf /srv/old") }'`,
    `awk 'BEGIN { print "x" > out }'`,
    `awk 'BEGIN { target="/tmp/out"; print "x" > target }'`,
    "awk -f cleanup.awk",
    "awk --file cleanup.awk",
  ])("keeps every awk-family program pending through every wrapper: %s", (command) => {
    for (const wrapped of directSudoBash(command)) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.awk");
    }
  });

  test.each([
    "git push --force origin topic",
    "aws s3 rm s3://bucket/key",
    "rsync --delete src/ dst/",
    `sqlite3 app.db 'DROP TABLE users'`,
    "curl -X DELETE https://example.invalid/item",
    "mv obsolete /dev/null",
  ])("leaves later workspace-extension example outside the built-in matcher: %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test.each([
    "make deploy",
    "npm run clean",
    "bun run reset",
    "yarn deploy",
    "pnpm clean",
    "npx rimraf build",
    "bunx rimraf build",
    "just clean",
    "cargo run --bin cleanup",
    "go run cleanup.go",
  ])("keeps task runners pending through every wrapper: %s", (command) => {
    for (const wrapped of directSudoBash(command)) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.task-runner");
    }
  });

  test.each([
    "npm test", "npm start", "npm exec tool", "npm install",
    "pnpm test", "yarn test", "bun test", "cargo test", "cargo build",
    "go test ./...", "go generate ./...", "make", "just", "npx tool", "bunx tool",
    "deno task test", "deno eval 'Deno.removeSync(\"x\")'",
    "pip install .", "poetry run pytest", "uv run pytest",
    "gradle test", "./gradlew test", "mvn test", "rake test", "composer install",
  ])("keeps every task-runner invocation pending through every wrapper: %s", (command) => {
    for (const wrapped of directSudoBash(command)) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.task-runner");
    }
  });

  test.each([
    "pip uninstall -y pkg",
    "pip3 uninstall pkg",
    "poetry remove pkg",
    "poetry install",
    "uv sync",
    "uv pip uninstall pkg",
  ])("keeps package-manager invocation pending when direct, sudo, or sh -c: %s", (command) => {
    for (const wrapped of [command, `sudo ${command}`, `sh -c ${quote(command)}`]) {
      expect(matchSafeOps(wrapped)?.rule.id).toBe("execute.task-runner");
    }
  });

  test("matches a lone task-runner metadata flag", () => {
    expect(matchSafeOps("npm --version")?.rule.id).toBe("execute.task-runner");
  });

  test.each([
    ["python3 --version", "execute.interpreter"],
    ["python3 -V", "execute.interpreter"],
    ["python3 --help", "execute.interpreter"],
    ["python3 -h", "execute.interpreter"],
    ["python3 -v", "execute.interpreter"],
    ["python3.11 -v", "execute.interpreter"],
    ["pypy3 -v", "execute.interpreter"],
    ["node -v", "execute.interpreter"],
    ["node -V", "execute.interpreter"],
    ["nodejs -v", "execute.interpreter"],
    ["perl -V", "execute.interpreter"],
    ["ruby -v", "execute.interpreter"],
    ["php -v", "execute.interpreter"],
    ["deno -V", "execute.task-runner"],
    ["npm --version", "execute.task-runner"],
    ["cargo -V", "execute.task-runner"],
    ["gradlew --help", "execute.task-runner"],
    ["yarn --version", "execute.task-runner"],
    ["yarn -v", "execute.task-runner"],
    ["mvn --version", "execute.task-runner"],
    ["mvn -v", "execute.task-runner"],
    ["just -v", "execute.task-runner"],
    ["rake -v", "execute.task-runner"],
  ] as const)("matches every interpreter and task-runner invocation for %s", (command, expectedRule) => {
    expect(matchSafeOps(command)?.rule.id ?? null).toBe(expectedRule);
  });

  test.each([
    "timeout -s KILL 10s rm -rf x",
    "timeout -k 2s 10s rm -rf x",
    "timeout --signal=KILL --kill-after=2s 10s rm -rf x",
    "env -u HOME rm -rf x",
    "env -C /tmp rm -rf x",
    "env --unset=HOME rm -rf x",
    "env --chdir=/tmp rm -rf x",
    "env -S 'rm -rf x'",
    "env --split-string='rm -rf x'",
    "sudo --user root rm -rf x",
    "sudo --group root rm -rf x",
    "sudo --host host rm -rf x",
    "sudo --prompt prompt rm -rf x",
    "sudo --close-from 3 rm -rf x",
    "sudo --chdir /tmp rm -rf x",
    "sudo --chroot /tmp rm -rf x",
    "sudo --command-timeout 10 rm -rf x",
    "sudo --other-user root rm -rf x",
    "sudo --login-class staff rm -rf x",
    "sudo --role role rm -rf x",
    "sudo --type type rm -rf x",
    "sudo --user=root rm -rf x",
    "sudo --chdir=/tmp rm -rf x",
    "sudo --chroot=/tmp rm -rf x",
    "sudo --close-from=3 rm -rf x",
    "sudo --command-timeout=10 rm -rf x",
    "sudo --group=root rm -rf x",
    "sudo --host=host rm -rf x",
    "sudo --other-user=root rm -rf x",
    "sudo --login-class=staff rm -rf x",
    "sudo --prompt=prompt rm -rf x",
    "sudo --role=role rm -rf x",
    "sudo --type=type rm -rf x",
    "sudo -C 3 rm -rf x",
    "sudo -c staff rm -rf /srv/old",
    "sudo -D /tmp rm -rf x",
    "sudo -g root rm -rf x",
    "sudo -h host rm -rf x",
    "sudo -p prompt rm -rf x",
    "sudo -R /tmp rm -rf x",
    "sudo -r role rm -rf x",
    "sudo -t type rm -rf x",
    "sudo -T 10 rm -rf x",
    "sudo -U root rm -rf x",
    "sudo -u root rm -rf x",
    "doas -a bsdauth rm -rf /srv/old",
    "doas -u root rm x",
    "nice -n5 rm -rf x",
    "nice -n 5 rm -rf x",
    "nice --adjustment=5 rm -rf x",
    "nice -5 rm -rf x",
  ])("unwraps option-bearing wrapper %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });

  test.each([
    ["exec -a cleanup rm -rf /srv/old", "delete.rm"],
    ["nice --adjustment 5 rm -rf /srv/old", "delete.rm"],
    ["env --chdir /tmp rm -rf /srv/old", "delete.rm"],
    ["env -C/tmp rm -rf /srv/old", "delete.rm"],
    ["env -P/bin rm -rf /srv/old", "delete.rm"],
    ["env --block-signal=INT rm -rf /srv/old", "delete.rm"],
    ["sudo --chdir /tmp rm -rf /srv/old", "delete.rm"],
    ["sudo -D/tmp rm -rf /srv/old", "delete.rm"],
    ["sudo --preserve-env=HOME rm -rf /srv/old", "delete.rm"],
    ["doas -uroot rm -rf /srv/old", "delete.rm"],
    ["timeout --signal KILL 10s rm -rf /srv/old", "delete.rm"],
    ["timeout -sKILL 10s rm -rf /srv/old", "delete.rm"],
    ["ionice --class 2 rm -rf /srv/old", "delete.rm"],
    ["ionice -c2 rm -rf /srv/old", "delete.rm"],
    ["stdbuf --output L rm -rf /srv/old", "delete.rm"],
    ["stdbuf -oL rm -rf /srv/old", "delete.rm"],
    ["time --output /tmp/times rm -rf /srv/old", "delete.rm"],
    ["time -o/tmp/times rm -rf /srv/old", "delete.rm"],
    ["xargs --max-args 1 rm -rf /srv/old", "delete.rm"],
    ["xargs -n1 rm -rf /srv/old", "delete.rm"],
    ["xargs --replace=X rm -rf /srv/old", "delete.rm"],
    ["xargs -iX rm -rf /srv/old", "delete.rm"],
    ["chroot --userspec root / rm -rf /srv/old", "delete.rm"],
    ["chroot -uroot / rm -rf /srv/old", "delete.rm"],
  ] as const)("consumes wrapper value option operands in %s", (command, expectedRuleId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedRuleId);
    expect(matchSafeOps(`sudo ${command}`)?.rule.id).toBe(expectedRuleId);
    expect(matchSafeOps(`bash -c ${JSON.stringify(command)}`)?.rule.id).toBe(expectedRuleId);
  });

  test.each([
    "nohup rm -rf /srv/old",
    "command -- rm -rf /srv/old",
    "builtin rm -rf /srv/old",
    "setsid --wait rm -rf /srv/old",
    "busybox rm -rf /srv/old",
  ])("unwraps value-free wrapper %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
    expect(matchSafeOps(`sudo ${command}`)?.rule.id).toBe("delete.rm");
    expect(matchSafeOps(`bash -c ${JSON.stringify(command)}`)?.rule.id).toBe("delete.rm");
  });
  test.each([
    'env -iS"rm -rf x"',
    'sudo env -iS"rm -rf x"',
    `sh -c 'env -iS"rm -rf x"'`,
    "env -iu HOME rm -rf x",
  ])("unwraps clustered env options in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });
  test("does not match a safe command after a clustered env flag", () => {
    expect(matchSafeOps("env -i ls")).toBeNull();
  });
  test.each([
    "sudo --user root printf ready",
    "sudo --group root printf ready",
    "sudo --host host printf ready",
    "sudo --prompt prompt printf ready",
    "sudo --close-from 3 printf ready",
    "sudo --chdir /tmp printf ready",
    "sudo --chroot /tmp printf ready",
    "sudo --command-timeout 10 printf ready",
    "sudo --other-user root printf ready",
    "sudo --login-class staff printf ready",
    "sudo --role role printf ready",
    "sudo --type type printf ready",
    "sudo --user=root printf ready",
    "sudo --group=root printf ready",
    "sudo --host=host printf ready",
    "sudo --prompt=prompt printf ready",
    "sudo --close-from=3 printf ready",
    "sudo --chdir=/tmp printf ready",
    "sudo --chroot=/tmp printf ready",
    "sudo --command-timeout=10 printf ready",
    "sudo --other-user=root printf ready",
    "sudo --login-class=staff printf ready",
    "sudo --role=role printf ready",
    "sudo --type=type printf ready",
    "sudo -C 3 printf ready",
    "sudo -c staff printf ready",
    "sudo -D /tmp printf ready",
    "sudo -g root printf ready",
    "sudo -h host printf ready",
    "sudo -p prompt printf ready",
    "sudo -R /tmp printf ready",
    "sudo -r role printf ready",
    "sudo -t type printf ready",
    "sudo -T 10 printf ready",
    "sudo -U root printf ready",
    "sudo -u root printf ready",
  ])("does not match safe commands after value-taking sudo option %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test.each([
    "sudo -Eu root rm -rf x",
    "sudo -Eu root -- rm x",
    "sudo -Euroot rm x",
    "doas -nu root rm x",
  ])("parses a clustered wrapper option whose last letter takes a value in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });

  test.each([
    "sudo -Eu root printf ready",
    "sudo -Eu root -- printf ready",
    "sudo -Euroot printf ready",
    "doas -nu root printf ready",
  ])("does not consume the safe command after clustered wrapper options in %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test.each(["sudo -h", "sudo -h host printf ready"])(
    "keeps ambiguous sudo -h non-destructive in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test("does not inspect a command after doas config checking", () => {
    expect(matchSafeOps("doas -C /etc/doas.conf rm -rf x")).toBeNull();
  });

  test("does not apply sudo long options to doas", () => {
    expect(matchSafeOps("doas --user root rm -rf x")).toBeNull();
  });

  test.each([
    "sudoedit /etc/sudoers",
    "sudo -e /etc/sudoers",
    "sudoedit ~/.ssh/config",
  ])("matches credential editing through sudoedit in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("credentials.path");
  });

  test.each(["sudoedit notes.txt", "sudo -e notes.txt"])(
    "does not match sudoedit outside a credential path in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test.each([
    ["cp key /etc/./shadow", "credentials.path"],
    ["cp key /etc/../etc/shadow", "credentials.path"],
    ["cp key //etc//shadow", "credentials.path"],
    ["sudo cp key /etc/./passwd", "credentials.path"],
    ["bash -c \"cp key /etc/./sudoers\"", "credentials.path"],
    ["cp key ~/.aws/./credentials", "credentials.path"],
    ["cp key ~/.ssh/../.ssh/id_rsa", "credentials.path"],
  ] as const)("normalizes credential path components in %s", (command, expectedRuleId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedRuleId);
  });

  test.each(["cp key /etc/../tmp/shadow", "cat /etc/./hostname"])(
    "does not match a safe normalized path in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );
  test.each([
    ...directSudoBash("cp key ../../../../../../../../etc/shadow"),
    ...directSudoBash("cp key ../etc/passwd"),
  ])("checks a leading-parent path from the filesystem root in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("credentials.path");
  });
  test.each([
    ...directSudoBash("cp key ./../../../../../../../../etc/shadow"),
    ...directSudoBash("cp key a/../../etc/shadow"),
    ...directSudoBash("cp key .//../etc/passwd"),
  ])("checks a relative path that climbs above its starting directory in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("credentials.path");
  });
  test.each(directSudoBash("cp key ../tmp/x"))(
    "allows a leading-parent path that is safe from both anchors in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );
  test.each(["cp key ./a/../b", "cp key ./../tmp/x"])(
    "allows a normalized relative path that is safe from both anchors in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );
  test.each([
    ...directSudoBash("cp key /etc/shad*"),
    ...directSudoBash("cp key /etc/{passwd,shadow}"),
    ...directSudoBash("cp key ~/.ss*/id_rsa"),
    ...directSudoBash("cp key /etc/sudo*"),
    ...directSudoBash("cp key /etc/shad$SUFFIX"),
    ...directSudoBash("echo x > /etc/shad*"),
    ...directSudoBash("cp key ../*"),
  ])("fails closed with literal credentials.path for unsafe credential path %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("credentials.path");
  });
  test.each(["cp key *", "cp key /tmp/*", "cp src/*.ts dist/", "cp key /srv/{a,b}", "cp key /tmp/$NAME"])(
    "allows unsafe expansion outside credential paths in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test("scans all eval arguments as one command", () => {
    expect(matchSafeOps("eval rm -rf /srv/old")?.rule.id).toBe("delete.rm");
  });

  test.each(["eval; rm -rf /srv/old", "eval && rm -rf /srv/old"])(
    "continues after a bare eval in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.rm"),
  );

  test.each([
    "if true; then sudo rm -rf /srv/old; fi",
    "! sudo rm -rf /srv/old",
    "time env rm -rf x",
    "if sudo rm -rf /srv/old; then :; fi",
  ])("repeatedly peels shell keywords and wrappers in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });

  test.each([
    "2>/dev/null rm -rf /srv/old",
    "</dev/null rm -rf /srv/old",
    ">/dev/null 2>&1 rm x",
  ])("ignores leading and interleaved redirects when selecting the program in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });

  test.each([
    ["init 6 >/dev/null", "services.power"],
    ["kill 123 >/dev/null", "services.process"],
  ] as const)("preserves a spaced numeric argument in %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });

  test.each(["$'rm' -rf /srv/old", "$'\\x72m' -rf /", "$'\\162\\155' -rf x"])(
    "decodes ANSI-C quoted program names in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.rm"),
  );
  test.each([
    ...directSudoBash(String.raw`$'rm\0' -rf /srv`),
    ...directSudoBash(String.raw`$'rm\x00x' -rf /srv`),
    ...directSudoBash(String.raw`$'rm\u0000' -rf x`),
    ...directSudoBash(String.raw`$'rm\c@' -rf x`),
    ...directSudoBash(String.raw`$'rm\0'x -rf x`),
  ])("truncates an ANSI-C quoted program at NUL in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });
  test("drops the dollar prefix from a locale-quoted program name", () => {
    expect(matchSafeOps('$"rm" -rf /srv/old')?.rule.id).toBe("delete.rm");
  });
  test("decodes supported ANSI-C quote escapes", () => {
    const parsed = scanSafeOpsCommand(String.raw`$'\x72\155\n\t\\\'\u006d'`);
    expect(parsed.commands[0]?.words[0]).toBe("rm\n\t\\'m");
  });
  test.each([
    [String.raw`$'\a'`, "\x07"],
    [String.raw`$'\b'`, "\b"],
    [String.raw`$'\e'`, "\x1b"],
    [String.raw`$'\E'`, "\x1b"],
    [String.raw`$'\f'`, "\f"],
    [String.raw`$'\n'`, "\n"],
    [String.raw`$'\r'`, "\r"],
    [String.raw`$'\t'`, "\t"],
    [String.raw`$'\v'`, "\v"],
    [String.raw`$'\?'`, "?"],
    [String.raw`$'\"'`, '"'],
    [String.raw`$'\x41'`, "A"],
    [String.raw`$'\101'`, "A"],
    [String.raw`$'\u42'`, "B"],
    [String.raw`$'\U00000043'`, "C"],
    [String.raw`$'\cD'`, "\x04"],
  ] as const)("decodes known ANSI-C escape in %s", (command, expected) => {
    expect(scanSafeOpsCommand(command).commands[0]?.words[0]).toBe(expected);
  });
  test.each([
    ["bash -c \"$'rm' -rf x\"", "delete.rm"],
    ["sudo $'rm' -rf x", "delete.rm"],
    ["$'systemctl' stop nginx", "services.systemctl"],
    ["$'iptables' -F", "network.firewall"],
    ["$'passwd' deploy", "credentials.password"],
    ["$'\\q72m' -rf x", "delete.unreadable"],
  ] as const)("handles ANSI-C quoted program %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });
  test("keeps a supported ANSI-C escape in an argument safe", () => {
    expect(matchSafeOps(String.raw`echo $'a\tb'`)).toBeNull();
  });
  test.each(["{rm,-rf,x}", "$CMD -rf x", '"$CMD" -rf x', '"$(printf rm)" -rf x', "r`printf m` -rf x", "${CMD} x", "$(echo rm) x", "r? -rf x"])(
    "fails closed for an expanded program word in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.unreadable"),
  );
  test.each([
    "r{m..m} -rf x",
    "s{y..y}stemctl stop nginx",
    "ip{t..t}ables -F",
    "pass{w..w}d user",
    "bash -c 'r{m..m} -rf x'",
    "sudo bash -c 'ip{t..t}ables -F'",
  ])(
    "fails closed for a brace sequence in the program word in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.unreadable"),
  );
  test.each(["echo $HOME", "ls *.ts", "cd $DIR && ls", "echo {a..c}", "ls {src,test}", "git log --format={x}"])(
    "does not fail closed for an expanded argument in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );
  test.each([
    ...directSudoBash("[ -f x ] && echo hi"),
    ...directSudoBash("[[ -f x ]] && echo hi"),
  ])("does not treat a shell test delimiter as a glob in %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });
  test.each(directSudoBash("[ -f x ] && rm -rf x"))(
    "still scans a command after a shell test in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.rm"),
  );
  test.each(directSudoBash("[r]m -rf x"))(
    "keeps a bracket glob in the program unreadable in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.unreadable"),
  );
  test('keeps an expanded rm argument under the normal rm rule', () => {
    expect(matchSafeOps('rm "$x"')?.rule.id).toBe("delete.rm");
  });

  test.each([
    "f() { rm -rf /srv/old; }; f",
    "f () { rm -rf x; }; f",
    "f\t() { rm -rf x; }",
    "function f { rm -rf /srv/old; }",
    "function f() { rm -rf x; }",
    "function f () { rm -rf x; }",
    "function f {\nrm -rf x\n}",
    "f () {\nrm -rf x\n}",
    "coproc rm -rf /srv/old",
    "coproc worker { rm -rf x; }",
    "coproc worker ( rm -rf x )",
    "coproc worker {\nrm -rf x\n} 2>/dev/null",
    "coproc worker ( rm -rf x ) 2>/dev/null",
  ])("scans function bodies and coprocess commands in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });
  test.each(["coproc cat", "coproc cat 2>/dev/null"])(
    "does not match safe coprocess %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test.each(["sh constructor", "source toString", "bash __proto__"])(
    "requires an own string scriptTexts entry for %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.script"),
  );
  test("requires scriptTexts own values to be strings", () => {
    expect(matchSafeOps("sh cleanup.sh", [], { cleanup: "safe", "cleanup.sh": 1 } as unknown as Record<string, string>)?.rule.id).toBe("delete.script");
  });

  test.each([
    ["echo token >> ~/.aws/credentials", "credentials.path"],
    ["echo token >| ~/.aws/credentials", "credentials.path"],
    ["echo token &> ~/.aws/credentials", "credentials.path"],
    ["echo token &>> ~/.aws/credentials", "credentials.path"],
    ["echo token 3>~/.aws/credentials", "credentials.path"],
    ["echo value >| output.txt", "overwrite.redirect"],
    ["echo value &> output.txt", "overwrite.redirect"],
    ["echo value 3>output.txt", "overwrite.redirect"],
    ["echo value >> output.txt", "overwrite.redirect"],
    ["echo value &>> output.txt", "overwrite.redirect"],
    ["echo value <> output.txt", "overwrite.redirect"],
  ] as const)("matches redirect form %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });

  test.each([
    "> out.txt",
    "2> out.txt",
    "DEPLOY=1 > out.txt",
    "exec > out.txt",
    'sh -c "> out.txt"',
    'sudo sh -c "> out.txt"',
  ])("matches a programless truncating redirect in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("overwrite.redirect");
  });
  test("matches a programless credential redirect", () => {
    expect(matchSafeOps("> ~/.ssh/config")?.rule.id).toBe("credentials.path");
  });
  test("matches programless redirects in supplied script text", () => {
    expect(matchSafeOps("sh cleanup.sh", [], { "cleanup.sh": "> out.txt" })?.rule.id).toBe("overwrite.redirect");
    expect(matchSafeOps("sh cleanup.sh", [], { "cleanup.sh": "> ~/.ssh/config" })?.rule.id).toBe("credentials.path");
  });
  test.each(["> /dev/null", "2> /dev/null", "< in.txt"])(
    "allows a safe programless redirect in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );
  test.each(["eval > out.txt", "sh missing.sh > out.txt"])(
    "checks redirects before an executable-specific early exit in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("overwrite.redirect"),
  );

  test.each([
    "echo value >&2",
    "echo value 1>&2",
    "echo value > /dev/null",
  ])("does not treat non-overwriting redirect as destructive: %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test.each(["echo value > /dev/stdout", "echo value > /dev/stderr"])(
    "allows only exact /dev/null as a file-write redirect target: %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("overwrite.redirect"),
  );

  test.each([
    'echo ">" output.txt',
    'printf ">" output.txt',
    "echo '>>' x",
    'echo "|" sh',
    'echo ";" rm',
  ])("treats a quoted operator as a word in %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test("marks only unquoted redirect tokens as operators", () => {
    const parsed = scanSafeOpsCommand('echo ">" > output.txt');
    expect(parsed.commands[0]?.words).toEqual(["echo", ">", ">", "output.txt"]);
    expect(parsed.commands[0]?.operatorWords).toEqual([false, false, true, false]);
  });

  test.each([
    ["echo token >& ~/.aws/credentials", "credentials.path"],
    ["echo token >& out.txt", "overwrite.redirect"],
  ] as const)("treats a file-targeted descriptor redirect as truncation in %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });
  test.each(["echo token >&2", "echo token >&-"])(
    "does not treat a descriptor-only redirect as truncation in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test.each([
    "mysql app -e 'DROP TABLE users'",
    "mysql app --execute 'truncate table events'",
    "mysql app --execute='DROP DATABASE old'",
    "psql app -c 'DROP TABLE users'",
    "psql app --command 'truncate table events'",
    "psql app --command='DROP DATABASE old'",
  ])("matches destructive database command %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.database");
  });

  test.each([
    "mysql app -e'DROP TABLE users'",
    'psql app -c"DROP TABLE users"',
  ])("matches attached destructive database command text in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.database");
  });

  test.each([
    ...directSudoBash("ip -6 route del default"),
    ...directSudoBash("ip -4 addr flush dev eth0"),
    ...directSudoBash("ip -br link set eth0 down"),
  ])("matches ip mutations after global options in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("network.ip");
  });
  test.each([
    ...directSudoBash("ip -netns ns link set eth0 down"),
    ...directSudoBash("ip -n ns link set eth0 down"),
    ...directSudoBash("ip -rc 4096 link set eth0 down"),
    ...directSudoBash("ip -rcvbuf 4096 link set eth0 down"),
    ...directSudoBash("ip -l 2 link set eth0 down"),
    ...directSudoBash("ip -loops 2 link set eth0 down"),
    ...directSudoBash("ip -f inet link set eth0 down"),
    ...directSudoBash("ip -family inet link set eth0 down"),
  ])("skips value-taking ip global option operands in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("network.ip");
  });
  test.each(["ip -b commands.txt", "ip -batch commands.txt"])(
    "fails closed for opaque ip batch input in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("network.ip"),
  );
  test.each([
    ...directSudoBash("systemctl -H host stop nginx"),
    ...directSudoBash("systemctl --host=host stop nginx"),
    ...directSudoBash("systemctl --root /tmp disable nginx"),
    ...directSudoBash("systemctl --image image.raw disable nginx"),
  ])("matches systemctl mutations after global options in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("services.systemctl");
  });
  test.each([
    ...["halt", "kexec", "suspend", "hibernate", "hybrid-sleep", "emergency", "rescue"]
      .flatMap((action) => directSudoBash(`systemctl ${action}`)),
  ])("matches added systemctl action in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("services.systemctl");
  });
  test.each([
    "ip -6 route show",
    "systemctl -H host status nginx",
    "systemctl --root /tmp status nginx",
    "systemctl -p ActiveState show nginx",
  ])(
    "does not match read-only commands after global options in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test.each([
    "git -C repo reset --hard",
    "git -C repo clean -fdx",
    "git -c color.ui=false --no-pager reset --hard",
    "git --git-dir=.git --work-tree=. clean -fdx",
  ])("matches git destructive subcommand after global options: %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.git");
  });

  test.each([
    "echo $((1+2))",
    "case $x in a) echo a;; esac",
    "iptables -L",
    "iptables -S",
    "iptables -t filter -L",
    "iptables -L -v -n",
    "iptables -nvL",
    "iptables -S INPUT",
    "iptables -C INPUT -j ACCEPT",
    "nft list ruleset",
    "nft -a list ruleset",
    "nft list tables",
    "ufw status",
    "ufw status verbose",
    "firewall-cmd --list-all",
    "firewall-cmd --zone public --list-all",
    "firewall-cmd --get-active-zones",
    "firewall-cmd --state",
    "firewall-cmd --query-port 80/tcp",
    "firewall-cmd --info-zone public",
    "ifconfig",
    "ifconfig eth0",
    "ip addr show",
    "echo one \\\necho two",
  ])("does not match false positive %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test.each([
    "iptables -t nat -F",
    "iptables -A INPUT -j DROP",
    "nft add rule inet filter input drop",
    "nft -f rules.nft",
    "firewall-cmd --zone public --add-port 80/tcp",
    "ufw allow 22",
  ])("matches mutating firewall command %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("network.firewall");
  });

  test.each(["ip r del default", "ip a add 192.0.2.1/24 dev eth0"])("matches abbreviated ip mutation %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("network.ip");
  });
  test.each([
    ...directSudoBash("ip route replace default via 1.2.3.4"),
    ...directSudoBash("ip route change default via 1.2.3.4"),
    ...directSudoBash("ip route append default via 1.2.3.4"),
  ])("matches added ip mutation in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("network.ip");
  });
  test.each(directSudoBash("ip route show"))(
    "keeps route display read-only in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test("publishes real executable names or an explicit syntax matcher", () => {
    for (const safeOpsRule of SAFE_OPS_RULES) {
      expect(safeOpsRule.programs).not.toContain(">");
      expect(safeOpsRule.programs).not.toContain("shell");
      if (safeOpsRule.programs.length === 0) expect(safeOpsRule.matchedBy).toBeDefined();
    }
  });

  test.each([
    "find /srv/cache -execdir rm {} +",
    "find /srv/cache -ok rm {} +",
    "find /srv/cache -okdir rm {} +",
  ])("matches find destructive action %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.find");
  });

  test.each([
    "chmod -R 700 /tmp/..",
    "sudo chmod -R 700 /tmp/..",
    'bash -c "chmod -R 700 /tmp/.."',
    "chmod -R 700 //",
    "chown -R x /./",
  ])("matches normalized recursive root permission change %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.root-permissions");
  });
  test.each([
    ...directSudoBash("chmod -R 700 ../../../../../../.."),
    ...directSudoBash("chmod -R 700 ./../../../../../../.."),
    ...directSudoBash("chmod -R 777 /*"),
    ...directSudoBash("chown -R x /*"),
  ])("matches recursive root targets reached by parents or a direct glob in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.root-permissions");
  });
  test.each(directSudoBash("chmod -R 700 ./.."))(
    "matches a recursive root target reached by relative underflow in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.root-permissions"),
  );
  test.each(directSudoBash("chmod -R 777 /srv/*"))(
    "does not treat a nested glob as the filesystem root in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test("does not match a normalized non-root recursive permission change", () => {
    expect(matchSafeOps("chmod -R 700 /tmp/../srv")).toBeNull();
  });

  test("checks every find action", () => {
    expect(matchSafeOps("find . -name x -exec echo {} \\; -exec rm {} \\;")?.rule.id).toBe("delete.find");
  });

  test.each(["command -v rm", "command -V rm", "type rm", "which rm", "man rm"])(
    "does not treat a command lookup as execution in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test.each(destructiveCases)("matches %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });

  test.each([
    "ssh-keygen -f~/.ssh/id_rsa",
    "ssh-keygen -qf ~/.ssh/id_rsa",
    "ssh-keygen -qf~/.ssh/id_rsa",
  ])("matches ssh-keygen output option form %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("credentials.ssh-key");
  });
  test.each([
    "ssh-keygen -lf ~/.ssh/id_rsa.pub",
    "ssh-keygen -yf ~/.ssh/id_rsa",
  ])("does not match read-only grouped ssh-keygen options in %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test.each([
    "tee output.txt",
    "tee -- output.txt",
  ])("matches non-append tee output in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("overwrite.in-place");
  });
  test.each([
    "sed -i s/old/new/ config",
    "sed --in-place s/old/new/ config",
    "sed -i.bak s/old/new/ config",
    "sed -ibak s/old/new/ config",
    "sed -Ei s/old/new/ config",
    "sed -ni s/old/new/ config",
    "perl -i -pe s/old/new/ config",
    "perl -pi -e s/old/new/ config",
  ])("matches in-place edit in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("overwrite.in-place");
  });
  test.each([
    "tee -a output.txt",
    "tee /dev/null",
    "tee /dev/stdout",
    "tee /dev/stderr",
    "sed s/old/new/ config",
    "sed -n s/old/new/ config",
    "cp a b",
    "mv a b",
  ])("does not match scoped-out overwrite form %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });
  test("still matches append tee when it targets a credential path", () => {
    expect(matchSafeOps("tee -a ~/.ssh/authorized_keys")?.rule.id).toBe("credentials.path");
  });

  test("allows a workspace rule to opt plain cp into overwrite matching", () => {
    const extensions = [{
      id: "workspace.cp-overwrite",
      category: "delete-or-overwrite",
      description: "Treats plain copies as overwrites in this workspace.",
      programs: ["cp"],
    }] as const satisfies readonly SafeOpsRule[];
    expect(matchSafeOps("cp a b", extensions)).toEqual({
      rule: extensions[0],
      command: "cp a b",
    });
  });

  test.each(destructiveCases)("matches wrapped forms of %s", (command, expectedId) => {
    const wrappers = [
      `sh -c ${quote(command)}`,
      `sudo -E -u root ${command}`,
      `bash -c ${JSON.stringify(command)}`,
      `printf ready && ${command}`,
    ];
    for (const wrapped of wrappers) expect(matchSafeOps(wrapped)?.rule.id).toBe(expectedId);
    expect(matchSafeOps("sh cleanup.sh", [], { "cleanup.sh": command })?.rule.id).toBe(expectedId);
  });

  test("returns the exact simple command that matched", () => {
    expect(matchSafeOps("printf ready && sudo rm -rf /srv/old && echo done")).toMatchObject({
      rule: { id: "delete.rm" },
      command: "sudo rm -rf /srv/old",
    });
  });

  test.each([
    ["doas -u root rm -rf /srv/old", "delete.rm"],
    ["env DEPLOY=1 rm -rf /srv/old", "delete.rm"],
    ["env -i DEPLOY=1 rm -rf /srv/old", "delete.rm"],
    ["nohup rm -rf /srv/old", "delete.rm"],
    ["nice -n 5 rm -rf /srv/old", "delete.rm"],
    ["nice -5 rm -rf /srv/old", "delete.rm"],
    ["timeout 10s rm -rf /srv/old", "delete.rm"],
    ["timeout --signal=KILL 10s rm -rf /srv/old", "delete.rm"],
    ["xargs -n 1 rm", "delete.rm"],
    ["command -- rm -rf /srv/old", "delete.rm"],
    ["exec rm -rf /srv/old", "delete.rm"],
    ["busybox rm -rf /srv/old", "delete.rm"],
    ["DEPLOY=1 MODE=clean /bin/rm -rf /srv/old", "delete.rm"],
    ["sudo -- rm -rf /srv/old", "delete.rm"],
  ] as const)("unwraps %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });
  test.each([
    ...directSudoBash("A+=1 rm -rf /srv"),
    ...directSudoBash("env A+=1 rm -rf /srv"),
    ...directSudoBash("sudo A+=1 rm -rf /srv"),
  ])("skips an append assignment before a destructive command in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });
  test.each(directSudoBash("nice --10 rm -rf /srv"))(
    "unwraps a legacy nice adjustment in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.rm"),
  );

  test.each([
    ...directSudoBash("ksh -c 'rm -rf /srv'"),
    ...directSudoBash("mksh -c 'rm -rf /srv'"),
    ...directSudoBash("fish -c 'rm -rf /srv'"),
    ...directSudoBash("su -c 'rm -rf /srv'"),
    ...directSudoBash("su - root -c 'rm -rf /srv'"),
    ...directSudoBash("su --command='rm -rf /srv'"),
    ...directSudoBash("runuser -u x -- rm -rf /srv"),
    ...directSudoBash("runuser -c 'rm -rf /srv'"),
  ])("scans added shell and privilege-wrapper command strings in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.rm");
  });

  test.each([
    ...directSudoBash("docker volume prune -f"),
    ...directSudoBash("docker image prune -a"),
    ...directSudoBash("docker container prune"),
    ...directSudoBash("podman system prune"),
    ...directSudoBash("docker --context x volume prune -f"),
    ...directSudoBash("podman --remote system prune"),
  ])("matches container prune in %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.container");
  });
  test.each([
    ...directSudoBash("docker --context prune ps"),
    ...directSudoBash("podman --connection prune ps"),
  ])("does not treat a container global-option operand as a subcommand in %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });
  test.each([
    ...directSudoBash("terraform -chdir=infra destroy"),
    ...directSudoBash("terraform -chdir=infra apply -destroy"),
  ])(
    "matches terraform destruction after global options in %s",
    (command) => expect(matchSafeOps(command)?.rule.id).toBe("delete.terraform"),
  );
  test.each([
    ...directSudoBash("terraform -chdir=infra plan -destroy"),
    ...directSudoBash("terraform -chdir=infra apply"),
  ])(
    "does not match safe terraform command after global options in %s",
    (command) => expect(matchSafeOps(command)).toBeNull(),
  );

  test.each([
    "--max-args 1",
    "--max-lines 1",
    "--max-procs 1",
    "--max-chars 100",
    "--delimiter ,",
    "--arg-file input.txt",
    "--eof EOF",
    "--process-slot-var SLOT",
    "--max-args=1",
    "--max-lines=1",
    "--max-procs=1",
    "--max-chars=100",
    "--delimiter=,",
    "--arg-file=input.txt",
    "--eof=EOF",
    "--replace=X",
    "--process-slot-var=SLOT",
    "--replace",
  ])("unwraps xargs long option %s before a destructive command", (option) => {
    expect(matchSafeOps(`xargs ${option} rm -rf x`)?.rule.id).toBe("delete.rm");
  });

  test.each([
    "--max-args 1",
    "--max-lines 1",
    "--max-procs 1",
    "--max-chars 100",
    "--delimiter ,",
    "--arg-file input.txt",
    "--eof EOF",
    "--process-slot-var SLOT",
    "--max-args=1",
    "--replace=X",
    "--replace",
  ])("does not match a safe command after xargs long option %s", (option) => {
    expect(matchSafeOps(`xargs ${option} echo ready`)).toBeNull();
  });

  test("does not consume a separate operand for bare xargs --replace", () => {
    expect(matchSafeOps("xargs --replace replacement rm -rf x")).toBeNull();
  });

  test.each([
    ["echo $(rm -rf /srv/old)", "delete.rm"],
    ["echo `rm -rf /srv/old`", "delete.rm"],
    ["(rm -rf /srv/old)", "delete.rm"],
    ['echo "result: $(systemctl stop nginx)"', "services.systemctl"],
    ["ls | rm -rf /srv/old", "delete.rm"],
    ["ls || rm -rf /srv/old", "delete.rm"],
    ["ls\nrm -rf /srv/old", "delete.rm"],
    ["ls; rm -rf /srv/old", "delete.rm"],
  ] as const)("scans nested and listed command %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });

  test.each([
    ["sh cleanup.sh", "delete.script"],
    ["bash ./cleanup.sh", "delete.script"],
    ["./cleanup.sh", "delete.script"],
    ["source cleanup.sh", "delete.script"],
    [". cleanup.sh", "delete.script"],
    ["bash <<EOF\nrm -rf /srv/old\nEOF", "delete.shell-stream"],
    ["cat cleanup.txt | sh", "delete.shell-stream"],
    ["curl https://example.invalid/cleanup | bash", "delete.shell-stream"],
  ] as const)("fails closed for script input %s", (command, expectedId) => {
    expect(matchSafeOps(command)?.rule.id).toBe(expectedId);
  });

  test("scans supplied script text instead of treating the script as opaque", () => {
    expect(matchSafeOps("sh cleanup.sh", [], { "cleanup.sh": "rm -rf /srv/old" })?.rule.id).toBe("delete.rm");
    expect(matchSafeOps("sh inspect.sh", [], { "inspect.sh": "git status" })).toBeNull();
  });

  test.each([
    "ls -la",
    "cat /etc/hosts",
    "git status",
    'echo "rm -rf /"',
    "grep rm process.log",
    "systemctl status nginx",
    "ip addr show",
    "echo ignored > /dev/null",
    "kill -0 123",
    "ifconfig",
    "init 3",
    "psql app -c 'SELECT * FROM users'",
    "chmod 700 /",
    "ssh-keygen -l -f ~/.ssh/id_ed25519.pub",
  ])("does not match safe command %s", (command) => {
    expect(matchSafeOps(command)).toBeNull();
  });

  test.each([
    "sh -c 'rm -rf /srv/old",
    "echo $(echo $(echo $(echo $(echo $(echo $(echo $(rm -rf /)))))))",
    `${"x".repeat(64 * 1024)}x`,
  ])("fails closed when it cannot read %s", (command) => {
    expect(matchSafeOps(command)?.rule.id).toBe("delete.unreadable");
  });

  test("matches a validated workspace extension before built-in rules", () => {
    const extensions = [{
      id: "workspace.release",
      category: "services",
      description: "Restarts the workspace release manager.",
      programs: ["releasectl"],
      argumentSequences: [["restart", "production"]],
    }] as const satisfies readonly SafeOpsRule[];
    expect(matchSafeOps("releasectl restart production", extensions)).toEqual({
      rule: extensions[0],
      command: "releasectl restart production",
    });
    expect(matchSafeOps("releasectl status production", extensions)).toBeNull();
  });

  const validRule = { id: "workspace.valid", category: "services", description: "Valid.", programs: ["x"] } as const;
  test.each([
    [[null], "safe-ops rule must be an object"],
    [[{ ...validRule, id: "Bad id" }], "safe-ops rule id is invalid: Bad id"],
    [[{ ...validRule, category: "script" }], "safe-ops rule workspace.valid has an invalid category"],
    [[{ ...validRule, description: "" }], "safe-ops rule workspace.valid needs a one-line description"],
    [[{ ...validRule, description: "two\nlines" }], "safe-ops rule workspace.valid needs a one-line description"],
    [[{ ...validRule, programs: Array.from({ length: 33 }, (_, index) => `x${index}`) }], "safe-ops rule workspace.valid has an invalid program name"],
    [[{ ...validRule, programs: ["x("] }], "safe-ops rule workspace.valid has an invalid program name"],
    [[{ ...validRule, programs: [] }], "safe-ops rule workspace.valid needs a program"],
    [[{ ...validRule, matchedBy: "redirect" }], "safe-ops rule workspace.valid cannot use a syntax matcher"],
    [[{ ...validRule, argumentSequences: "restart" }], "safe-ops rule workspace.valid has invalid argument sequences"],
    [[{ ...validRule, argumentSequences: Array.from({ length: 33 }, () => ["restart"]) }], "safe-ops rule workspace.valid has too many argument sequences"],
    [[{ ...validRule, argumentSequences: [[]] }], "safe-ops rule workspace.valid has an invalid argument sequence"],
    [[{ ...validRule, argumentSequences: [Array.from({ length: 17 }, () => "x")] }], "safe-ops rule workspace.valid has an invalid argument sequence"],
    [[{ ...validRule, argumentSequences: [["x".repeat(257)]] }], "safe-ops rule workspace.valid has an invalid argument sequence"],
    [[{ ...validRule, argumentSequences: [["line\nbreak"]] }], "safe-ops rule workspace.valid has an invalid argument sequence"],
    [[validRule, validRule], "safe-ops rule id is repeated: workspace.valid"],
    [[{ ...validRule, id: "delete.rm" }], "safe-ops rule id already exists: delete.rm"],
  ] as const)("rejects invalid workspace rules with literal error: %s", (candidates, error) => {
    expect(() => matchSafeOps("x", candidates as unknown as readonly SafeOpsRule[])).toThrow(error);
  });

  test("rejects more than 100 workspace rules with a literal error", () => {
    const candidates = Array.from({ length: 101 }, (_, index) => ({ ...validRule, id: `workspace.rule-${index}` }));
    expect(() => matchSafeOps("x", candidates)).toThrow("safe-ops rules cannot contain more than 100 workspace rules");
  });

  test("peels 8,000 alternating keyword and wrapper layers in under one second", () => {
    const command = `${"if sudo ".repeat(8_000)}git status`;
    const started = performance.now();
    expect(matchSafeOps(command)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("scans adversarial 64 KiB input in under one second", () => {
    const chunk = "echo '))))' && ";
    const command = `${chunk.repeat(Math.floor((64 * 1024 - 10) / chunk.length))}git status`;
    const started = performance.now();
    expect(matchSafeOps(command)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("scans adversarial 64 KiB brace and comma input in under one second", () => {
    const command = `${"{".repeat(8 * 1024)},${"a".repeat(56 * 1024 - 2)}`;
    const started = performance.now();
    expect(matchSafeOps(command)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("scans adversarial 64 KiB brace and sequence input in under one second", () => {
    const command = `${"{".repeat(8 * 1024)}..${"a".repeat(56 * 1024 - 3)}`;
    const started = performance.now();
    expect(matchSafeOps(command)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("keeps the readable documentation synchronized with every rule", () => {
    const docs = readFileSync(resolve(import.meta.dir, "../../../docs-site/docs/features/safe-operations.mdx"), "utf8");
    const literalRows = expectedRuleRows.map(([id, category, matchedBy, description]) =>
      `| \`${id}\` | ${category} | ${matchedBy} | ${description} |`);
    const categoryLabels = {
      "delete-or-overwrite": "Delete or overwrite",
      services: "Services",
      network: "Network",
      credentials: "Credentials",
    } as const;
    const syntaxLabels = {
      "overwrite.redirect": "output redirect syntax",
      "delete.script": "`sh`, `bash`, `zsh`, `dash`, `ksh`, `mksh`, `fish`, and script syntax",
      "delete.unreadable": "unreadable shell syntax",
    } as const;
    const productionRows = SAFE_OPS_RULES.map((safeOpsRule) => {
      const matchedBy = syntaxLabels[safeOpsRule.id as keyof typeof syntaxLabels] ?? safeOpsRule.programs.map((program) => `\`${program}\``).join(", ");
      return `| \`${safeOpsRule.id}\` | ${categoryLabels[safeOpsRule.category]} | ${matchedBy} | ${safeOpsRule.description} |`;
    });
    expect(productionRows).toEqual(literalRows);
    expect(docs.split("\n").filter((line) => /^\| `[a-z]/.test(line))).toEqual(literalRows);
  });
});
