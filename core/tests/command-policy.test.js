// Read-only workers and planning mode rely on this check alone, so anything it cannot read must count as a change.
import { expect, test } from "bun:test";
import { isReadOnlyCommand } from "../command-policy.js";
import { Permissions } from "../permissions.js";

const posixTest = test.skipIf(process.platform === "win32");
const wrong = (commands, expected) => commands.filter(command => isReadOnlyCommand(command) !== expected);

posixTest("shell syntax that can start another program or write a file is never read-only", () => {
  expect(wrong([
    "echo $(node job.js)", 'echo "$(node job.js)"', "echo `node job.js`", 'echo "`node job.js`"',
    "ls & node job.js", "ls |& sh", "cat <(node job.js)", "cat <<EOF\nEOF", "ls $FLAGS", 'cat "$FILE"', "echo ${X:=1}",
    "(ls)", "{ ls; }", "ls() { node job.js; }", "sort {in,-oout}", "PAGER=job git log", "! ls", "if ls; then ls; fi",
    "ls > out.txt", "ls >> out.txt", "ls >| out.txt", "ls 2> err.txt", "ls &> out.txt", "ls >/dev/nullx",
    "ls >/dev/null/../../tmp/x", "ls 2>&1file", "ls >&file", "rg -e 1\\\n>/dev/null -e --pre=job", "ls\nnode job.js", "ls \\\n; node job.js",
    "ls # note\nnode job.js", "ls &&", "ls &&\n", "'ls' 'unclosed", "ls \\", "l?", "", "  \n", "# only a note",
  ], false)).toEqual([]);
  for (const value of [undefined, null, 1, {}]) expect(isReadOnlyCommand(value)).toBe(false);
});

posixTest("options that write or run something disqualify an otherwise read-only program", () => {
  expect(wrong([
    "env python3 job.py", "env -i ls", "command rm a", "command -p ls", "date 010112002026", "date -s tomorrow",
    "sort -o out in", "sort -uoout in", "sort in -o out", "sort --output=out in", "sort --o=out in", "sort --compress-program=job in",
    "sort *", "sort -k * in", "rg -g *.js x", "uniq in out", "uniq -c in out", "tree -o out", "tree -aoout", "tree -R -L 1", "file -C -m magic",
    "less -oout in", "less +!job in", "printf -v 'a[$(job)]' x", "printf '%n' 'a[$(job)]'", "printf a* x",
    "find . -delete", "find . -exec job {} +", "find . -okdir job ';'", "find . -fprint out", "find . -fprintf out x", "find . -fls out", "find *",
    "fd x -x job", "fd -Xjob x", "fd --exec job", "fd -HXjob x",
    "rg x --pre ./job", "rg --pre=job x", "rg --hostname-bin=job x", "rg x *",
    "sed -i s/a/b/ f", "sed -n 'w out' in", "sed 's/a/b/w out' in", "sed 's/a/b/e' in", "sed '1e job' in", "sed -f job.sed in",
    "sed -n '/[/,/]w x/p' in", "sed '1!G;h;$!d' in", "sed s/a/b/ in -i",
    "awk 'BEGIN{system(\"job\")}'", "awk '{print > \"out\"}' in", "awk '{print \"}\" > \"out\"}' in", "awk '{print | \"job\"}' in",
    "awk 'BEGIN{\"job\" | getline x}'", "awk -f job.awk in", "awk -i inplace '{print}' in", "awk '@load \"x\"' in",
  ], false)).toEqual([]);
});

posixTest("git is read-only only for queries, however the option is spelled", () => {
  expect(wrong([
    "git", "git -c alias.x=!job x", "git --exec-path=. status", "git commit", "git stash", "git stash pop", "git stash drop",
    "git diff --output=out", "git diff --output out", "git log --outp=out", "git show --ou=out", "git stash show --output=out",
    "git diff --ext-diff", "git log --ext", "git grep -Ojob x", "git grep -nOjob x", "git grep --open-files-in-pager=job x",
    "git branch new", "git branch -v new", "git branch -d old", "git branch -m old new", "git branch --list -D x",
    "git remote add a b", "git remote update", "git remote set-url a b", "git config user.name x", "git config --get a --unset b",
    "git config --get x --file y --unset z", "git tag v1", "git tag -d v1", "git reflog expire --all", "git worktree add x", "git log *", "git log -*", "git -C * log",
  ], false)).toEqual([]);
  expect(wrong([
    "git status", "git status --short", "git -C app log --oneline -5", "git --no-pager diff --stat HEAD~1 -- src/*.js",
    "git log 2>/dev/null", "git log --format='%h %s' | head -20", "git show HEAD:core/core.js | sed -n '10,40p'", "git blame -L 1,5 a.js",
    "git grep -n foo", "git rev-parse --show-toplevel", "git ls-files '*.js' | wc -l", "git diff --name-only -- *.js",
    "git branch", "git branch -a", "git branch --show-current", "git branch --contains HEAD", "git remote -v", "git remote get-url origin",
    "git config --get user.name", "git config --global --list", "git stash list", "git tag --list 'v*'", "git tag -l", "git ls-files --others --exclude-standard", "git reflog", "git worktree list",
  ], true)).toEqual([]);
});

posixTest("everyday inspection stays read-only, with quoted text treated as data", () => {
  expect(wrong([
    "ls;", "ls -la", "cd src && ls", "cd 'my dir'; pwd", "cat a | head -5", "grep 'rm ' a.txt", 'rg "a > b" src', "grep -rn 'a;b|c && d' .",
    'grep "foo$" a', 'rg "^a$|b" a', "grep foo\\|bar a", 'grep "\\$HOME" a', "echo '$(not run)'", "echo a\\;b", "cat ~/notes.md",
    "# look around\nls # here\npwd", "ls \\\n  -la", "ls a.txt 2>&1 | head", "ls >/dev/null 2>&1 || echo missing", "cat a &>/dev/null",
    "ls *.js", "wc -l src/*.js", "rg foo src/*.js", "command -v node", "which -a node", "type ls", "env", "printenv PATH",
    "date", "date '+%Y-%m-%d'", "date -u", "sort -t, -k2 -nr a", "sort -k 2,2n a | uniq -c | sort -rn", "uniq -f 1 a", "tree -L 2 -I node_modules",
    "less a", "printf '%s\\n' a", "find . -name '*.js' -not -path './node_modules/*' -type f", "find . \\( -name a -o -name b \\) -mtime -1",
    "fd -e js -t f foo src", "rg -n --glob '!dist' -A3 foo", "rg --files | rg -i readme", "rg -tjs -C 2 'x y'", "rg -e -x a",
    "sed -n 1,20p a", "sed -n '10p;20p' a", "sed -n '/start/,/end/p' a", "sed 's/[0-9]*//g' a", "sed -E -e 's|a/b|c|' a", "sed 5q a",
    "awk '{print $1}' a", "awk -F: 'NR>5 || $2 == \"x\" {print $1, $2}' a", "node --version", "node -v", "python3 --version", "go version",
    "npm ls --depth=0", "npm view react version --json", "stat a; file -b a; du -sh .", "jq '.a | keys' a.json", "true",
  ], true)).toEqual([]);
});

posixTest("read-only planning refuses hidden commands and lets a search pattern mention them", () => {
  const evaluate = (approval, command) => new Permissions().evaluate({ approval, cwd: import.meta.dir },
    { tool: "bash", kind: "exec", input: { command }, paths: [] }).decision;
  expect(["plan", "ask", "edits"].map(mode => evaluate(mode, "ls & node job.js"))).toEqual(["deny", "ask", "ask"]);
  expect(["plan", "ask", "edits"].map(mode => evaluate(mode, "cd . && grep 'rm ' a.txt 2>/dev/null"))).toEqual(["allow", "allow", "allow"]);
});
