import { readOnly as windowsReadOnly } from "./windows-scope.js";

// Decides whether a Bash command only inspects things. Read-only workers and
// planning mode have no other barrier, so the command is split the way Bash
// splits it, and any syntax, program or option not listed here counts as a change.

const BLANK = /[ \t]/;
const NULL_REDIRECT = /(?:\d*|&)>>?[ \t]*\/dev\/null(?=[ \t\n;&|]|$)|\d*<[ \t]*\/dev\/null(?=[ \t\n;&|]|$)|\d*>&[12](?=[ \t\n;&|]|$)/y;

/**
 * Simple commands as lists of { text, wild, glob }, or null when the command is not fully literal.
 * wild: has an unquoted wildcard. glob: that wildcard could expand to a file name that reads as an option.
 */
function parse(command) {
  if (typeof command !== "string" || /[\x00-\x08\x0b-\x1f\x7f]/.test(command)) return null;
  const parts = [];
  let words = [], word = null, open = false; // open: "&&", "||" or "|" still needs a command
  const endWord = () => { if (word) words.push(word); word = null; };
  const add = (text, wildcard = false) => {
    word ??= { text: "", wild: false, glob: false };
    if (wildcard) {
      word.wild = true;
      word.glob ||= word.text === "" || word.text.startsWith("-");
    }
    word.text += text;
  };
  const endCommand = () => {
    endWord();
    if (!words.length) return false;
    parts.push(words);
    words = [];
    open = false;
    return true;
  };
  for (let i = 0; i < command.length;) {
    const c = command[i];
    if (c === "\\") {
      if (i + 1 >= command.length) return null;
      if (command[i + 1] !== "\n") add(command[i + 1]);
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      add(command.slice(i + 1, end));
      i = end + 1;
      continue;
    }
    if (c === '"') {
      add("");
      for (i++; command[i] !== '"'; i++) {
        if (i >= command.length || command[i] === "`") return null;
        // A "$" that cannot start an expansion is literal, as in "end$".
        if (command[i] === "$" && !/["| )]/.test(command[i + 1] ?? "")) return null;
        if (command[i] === "\\" && /[$`"\\\n]/.test(command[i + 1] ?? "")) {
          i++;
          if (command[i] === "\n") continue;
        }
        add(command[i]);
      }
      i++;
      continue;
    }
    if (word === null) {
      if (c === "#") {
        while (i < command.length && command[i] !== "\n") i++;
        continue;
      }
      NULL_REDIRECT.lastIndex = i;
      const redirect = NULL_REDIRECT.exec(command);
      if (redirect) { i = NULL_REDIRECT.lastIndex; continue; }
    }
    if (BLANK.test(c)) { endWord(); i++; continue; }
    if (c === "\n") {
      if (!endCommand() && words.length) return null;
      i++;
      continue;
    }
    if (c === ";" || c === "|" || c === "&") {
      const pair = command[i + 1] === c;
      if (c === "&" && !pair && word !== null && command[i + 1] === ">") { endWord(); continue; }
      if (c === "&" && !pair || c === ";" && pair || !endCommand()) return null;
      open = c !== ";";
      i += pair ? 2 : 1;
      continue;
    }
    if (/[$`<>(){}]/.test(c)) {
      if (c !== ">" && c !== "<" || word === null) return null;
      if (/^\d+$/.test(word.text)) return null; // Bash may take the digits as a file descriptor.
      endWord(); // "a>/dev/null": try the redirection again as its own token
      continue;
    }
    add(c, /[*?[]/.test(c));
    i++;
  }
  endCommand();
  return open || !parts.length ? null : parts;
}

function beforeDashes(args) {
  const end = args.findIndex(arg => arg.text === "--");
  return end < 0 ? args : args.slice(0, end);
}

/**
 * Check options against `flags` (letters that take no value), `values` (letters
 * that take one) and `long` ("name", or "name=" when it takes a value).
 * Returns the operands, or null when anything else appears.
 */
function operands(args, { flags = "", values = "", long = [] }) {
  const rest = [];
  if (beforeDashes(args).some(arg => arg.glob)) return null;
  for (let i = 0; i < args.length; i++) {
    const { text, glob } = args[i];
    if (text === "--") return [...rest, ...args.slice(i + 1).map(arg => arg.text)];
    if (glob) return null;
    if (text === "-" || !text.startsWith("-")) { rest.push(text); continue; }
    if (text.startsWith("--")) {
      const equals = text.indexOf("=");
      const name = equals < 0 ? text.slice(2) : text.slice(2, equals);
      if (long.includes(name) && equals < 0) continue;
      if (!long.includes(name + "=") || equals < 0 && ++i >= args.length) return null;
      continue;
    }
    for (let at = 1; at < text.length; at++) {
      if (flags.includes(text[at])) continue;
      if (!values.includes(text[at])) return null;
      if (at === text.length - 1 && ++i >= args.length) return null;
      break;
    }
  }
  return rest;
}

const any = () => true;
const options = spec => args => operands(args, spec) !== null;

const FIND = new Set(("H L P E X x s d name iname path ipath wholename iwholename lname ilname regex iregex regextype type xtype " +
  "maxdepth mindepth depth mount xdev size empty mtime mmin atime amin ctime cmin newer anewer cnewer samefile links inum " +
  "user group uid gid nouser nogroup perm readable writable executable follow prune quit not and or a o print print0 printf ls true false")
  .split(" ").map(name => "-" + name));

function sed(args) {
  const scripts = [];
  const rest = [];
  if (args.some(arg => arg.glob)) return false;
  for (let i = 0; i < args.length; i++) {
    const { text } = args[i];
    if (/^-[nEr]*e$/.test(text)) scripts.push(args[++i]);
    else if (text.startsWith("-") && text !== "-") { if (!/^-[nEr]+$/.test(text)) return false; }
    else rest.push(args[i]);
  }
  if (!scripts.length) scripts.push(rest.shift());
  // Printing, deleting and quitting by line or pattern, or one substitution. "[" is left out of
  // patterns because sed and this check could disagree about where a bracketed pattern ends.
  const address = String.raw`(?:\d+|\$|/(?:\\.|[^\\/[\n])*/)`;
  const print = new RegExp(`^\\s*(?:${address}(?:,${address})?)?\\s*!?[pdq=]?\\s*$`);
  const substitute = /^\s*s([/|#,@:])((?:\\.|(?!\1)[^\\\n])*)\1((?:\\.|(?!\1)[^\\\n])*)\1[gpIi\d]*\s*$/;
  return scripts.every(script => script && !script.wild &&
    (substitute.test(script.text) || script.text.split(";").every(part => print.test(part))));
}

function awk(args) {
  let i = 0;
  for (; i < args.length && args[i].text.startsWith("-"); i++) {
    if (/^-[Fv]$/.test(args[i].text)) i++;
    else if (!/^-[Fv]./.test(args[i].text)) return false;
  }
  if (!args[i] || args[i].wild || args.some(arg => arg.glob) || args.slice(i).some(arg => arg.text.startsWith("-"))) return false;
  const program = args[i].text;
  // Output redirection only follows print; pipes, commands and gawk extensions are refused outright.
  return !/\b(?:system|getline|close|fflush)\b|@/.test(program) && !program.replaceAll("||", "").includes("|") &&
    !/print[^]*>/.test(program);
}

// Git accepts shortened long options, so "--outp=x" is "--output=x".
const GIT_ACTIONS = ["--output", "--open-files-in-pager", "--ext-diff"];
const LIST_BRANCHES = ["list", "contains", "no-contains", "merged", "no-merged", "points-at"];

function git(args) {
  let i = 0;
  for (; args[i]?.text.startsWith("-"); i++) {
    if (args[i].text === "-C") i++;
    else if (args[i].text === "--version") return args.length === i + 1;
    else if (!["--no-pager", "--no-optional-locks"].includes(args[i].text)) return false;
  }
  if (!args[i] || beforeDashes(args).some(arg => arg.glob)) return false;
  const verb = args[i].text;
  const rest = args.slice(i + 1).map(arg => arg.text);
  const before = beforeDashes(args.slice(i + 1));
  const query = before.every(({ text }) => !/^--./.test(text) || !GIT_ACTIONS.some(name => name.startsWith(text.split("=")[0])));
  const listing = verb === "tag" && rest.includes("-l") || LIST_BRANCHES.some(name => before.some(({ text }) => text === "--" + name || text.startsWith(`--${name}=`)));
  switch (verb) {
    case "status": case "log": case "diff": case "show": case "ls-files": case "ls-tree": case "blame": case "rev-parse":
    case "rev-list": case "describe": case "shortlog": case "merge-base":
      return query;
    case "grep":
      return query && before.every(({ text }) => !/^-[^-]*O/.test(text));
    case "branch": case "tag":
      return rest.every(text => !text.startsWith("-") ? listing :
        (verb === "branch" ? /^-(?:[arv]+|-(?:all|remotes|verbose|show-current|no-color))$/ : /^-(?:l|n\d*)$/).test(text) ||
        /^--(?:sort|format)=/.test(text) || LIST_BRANCHES.some(name => text === "--" + name || text.startsWith(`--${name}=`)));
    case "remote":
      return !rest.length || rest.length === 1 && ["-v", "--verbose"].includes(rest[0]) ||
        rest[0] === "get-url" && rest.slice(1).every(text => !text.startsWith("-") || ["--all", "--push"].includes(text));
    case "config": {
      while (["--global", "--local", "--system", "--worktree", "--show-origin", "--show-scope"].includes(rest[0])) rest.shift();
      return ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(rest[0]) &&
        rest.slice(1).every(text => !text.startsWith("-"));
    }
    case "stash":
      return ["list", "show"].includes(rest[0]) && query;
    case "reflog":
      return (!rest.length || rest[0] === "show") && query;
    case "worktree":
      return rest[0] === "list" && rest.slice(1).every(text => ["--porcelain", "-v", "--verbose"].includes(text));
    default: return false;
  }
}

const version = (...flags) => args => args.length === 1 && flags.includes(args[0].text);

function npm(args) {
  if (version("--version", "-v")(args)) return true;
  return ["ls", "list", "view", "outdated"].includes(args[0]?.text) &&
    operands(args.slice(1), { flags: "agl", long: ["json", "all", "global", "long", "parseable", "depth=", "omit=", "include="] }) !== null;
}

const PROGRAMS = new Map(Object.entries({
  // awk, sed, find, git and the searchers can write files or start programs through their arguments.
  awk, sed, git, npm,
  find: args => args.every(({ text, glob }) => !glob && (!/^-[^\d]/.test(text) || FIND.has(text))),
  sort: options({ flags: "bdfgiMhnRrVcCmsuz", values: "ktS", long: ["reverse", "unique", "numeric-sort", "general-numeric-sort",
    "human-numeric-sort", "version-sort", "ignore-case", "stable", "check", "zero-terminated", "key=", "field-separator="] }),
  uniq: args => (operands(args, { flags: "cdDiuz", values: "fsw", long: ["count", "repeated", "unique", "ignore-case"] })?.length ?? 2) < 2,
  rg: options({ flags: "acFHhiIlLnNopPqSsuUvwxc0", values: "ABCdefgEjmMrtT", long: ["files", "hidden", "no-ignore", "no-ignore-vcs",
    "line-number", "no-line-number", "ignore-case", "smart-case", "case-sensitive", "fixed-strings", "files-with-matches",
    "files-without-match", "count", "count-matches", "word-regexp", "line-regexp", "only-matching", "invert-match", "multiline",
    "multiline-dotall", "heading", "no-heading", "with-filename", "no-filename", "no-messages", "no-config", "json", "stats", "trim",
    "follow", "null", "vimgrep", "column", "pcre2", "text", "quiet", "pretty", "passthru", "type-list", "glob=", "iglob=", "type=",
    "type-not=", "max-count=", "max-depth=", "max-filesize=", "max-columns=", "context=", "after-context=", "before-context=",
    "regexp=", "file=", "ignore-file=", "color=", "colors=", "sort=", "sortr=", "replace=", "encoding=", "threads="] }),
  fd: options({ flags: "HIusigFaLp01", values: "eEtdSc", long: ["hidden", "no-ignore", "absolute-path", "follow", "full-path", "glob",
    "fixed-strings", "ignore-case", "case-sensitive", "print0", "type=", "extension=", "exclude=", "max-depth=", "min-depth=",
    "max-results=", "size=", "changed-within=", "changed-before=", "color="] }),
  tree: options({ flags: "adflxsphDFugiqNQrtcUvnCAS", values: "LPI", long: ["dirsfirst", "noreport", "gitignore", "du", "si", "prune",
    "filelimit=", "charset="] }),
  file: options({ flags: "bhiIkLNrs0", long: ["brief", "mime", "mime-type", "mime-encoding", "dereference"] }),
  date: args => args.every(({ text }) => /^(?:\+|-u$|-R$|-I|--(?:utc$|iso-8601|rfc-3339=))/.test(text)),
  // Bash evaluates an array subscript given to -v or %n, which can run a command.
  printf: ([format]) => !!format && !format.wild && !format.text.startsWith("-") && !/%[^A-Za-z]*[hlLjzt]*n/.test(format.text),
  env: args => !args.length,
  command: args => args.length > 1 && ["-v", "-V"].includes(args[0].text),
  less: args => args.every(({ text, glob }) => !glob && !/^[-+]./.test(text)),
  more: args => args.every(({ text, glob }) => !glob && !/^[-+]./.test(text)),
  // "python -v" goes on to run its input, so only options that print and exit are listed.
  node: version("--version", "-v"), bun: version("--version", "-v"), pnpm: version("--version", "-v"), yarn: version("--version", "-v"),
  python: version("--version", "-V"), python3: version("--version", "-V"), ruby: version("--version"),
  cargo: version("--version", "-V"), rustc: version("--version", "-V"), go: version("version"),
}));
for (const name of ("cat head tail grep egrep fgrep ls cd pwd echo true wc nl diff cmp stat du df which whereis type printenv uname whoami id " +
  "cal uptime ps jq cut tr basename dirname realpath readlink md5 shasum sha256sum").split(" ")) PROGRAMS.set(name, any);

export function isReadOnlyCommand(command) {
  if (process.platform === "win32") return windowsReadOnly(command);
  return parse(command)?.every(([program, ...args]) => !program.glob && (PROGRAMS.get(program.text)?.(args) ?? false)) ?? false;
}
