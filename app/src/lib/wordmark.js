// The big word a terminal agent opens with, in the "ANSI Shadow" letters many of them use. It is
// drawn as shapes: as text, the rows only meet in some fonts and at some line heights.
const LETTERS = {
  A: " █████╗ |██╔══██╗|███████║|██╔══██║|██║  ██║|╚═╝  ╚═╝",
  B: "██████╗ |██╔══██╗|██████╔╝|██╔══██╗|██████╔╝|╚═════╝ ",
  C: " ██████╗|██╔════╝|██║     |██║     |╚██████╗| ╚═════╝",
  D: "██████╗ |██╔══██╗|██║  ██║|██║  ██║|██████╔╝|╚═════╝ ",
  E: "███████╗|██╔════╝|█████╗  |██╔══╝  |███████╗|╚══════╝",
  I: "██╗|██║|██║|██║|██║|╚═╝",
  K: "██╗  ██╗|██║ ██╔╝|█████╔╝ |██╔═██╗ |██║  ██╗|╚═╝  ╚═╝",
  L: "██╗     |██║     |██║     |██║     |███████╗|╚══════╝",
  M: "███╗   ███╗|████╗ ████║|██╔████╔██║|██║╚██╔╝██║|██║ ╚═╝ ██║|╚═╝     ╚═╝",
  N: "███╗   ██╗|████╗  ██║|██╔██╗ ██║|██║╚██╗██║|██║ ╚████║|╚═╝  ╚═══╝",
  O: " ██████╗ |██╔═══██╗|██║   ██║|██║   ██║|╚██████╔╝| ╚═════╝ ",
  P: "██████╗ |██╔══██╗|██████╔╝|██╔═══╝ |██║     |╚═╝     ",
  Q: " ██████╗ |██╔═══██╗|██║   ██║|██║▄▄ ██║|╚██████╔╝| ╚══▀▀═╝ ",
  R: "██████╗ |██╔══██╗|██████╔╝|██╔══██╗|██║  ██║|╚═╝  ╚═╝",
  U: "██╗   ██╗|██║   ██║|██║   ██║|██║   ██║|╚██████╔╝| ╚═════╝ ",
  W: "██╗    ██╗|██║    ██║|██║ █╗ ██║|██║███╗██║|╚███╔███╔╝| ╚══╝╚══╝ ",
  X: "██╗  ██╗|╚██╗██╔╝| ╚███╔╝ | ██╔██╗ |██╔╝ ██╗|╚═╝  ╚═╝",
  Y: "██╗   ██╗|╚██╗ ██╔╝| ╚████╔╝ |  ╚██╔╝  |   ██║   |   ╚═╝   ",
  " ": "   |   |   |   |   |   ",
};
const W = 10, H = 20, NEAR = 3.5, FAR = 6.5, TOP = 8.5, LOW = 11.5; // one character, and where its double lines run
const LINES = {
  "═": [[0, TOP, "H", W], [0, LOW, "H", W]],
  "║": [[NEAR, 0, "V", H], [FAR, 0, "V", H]],
  "╔": [[W, TOP, "H", NEAR, "V", H], [W, LOW, "H", FAR, "V", H]],
  "╗": [[0, TOP, "H", FAR, "V", H], [0, LOW, "H", NEAR, "V", H]],
  "╚": [[W, LOW, "H", NEAR, "V", 0], [W, TOP, "H", FAR, "V", 0]],
  "╝": [[0, LOW, "H", FAR, "V", 0], [0, TOP, "H", NEAR, "V", 0]],
};
const BLOCKS = { "█": [0, H], "▀": [0, H / 2], "▄": [H / 2, H / 2] };

/** `word` as two SVG paths, one to fill and one to stroke, or null if a letter is missing. */
export function wordmark(word) {
  const letters = [...word].map(letter => LETTERS[letter]?.split("|"));
  if (!letters.length || letters.includes(undefined)) return null;
  const rows = letters[0].map((_, row) => letters.map(letter => letter[row]).join(""));
  let blocks = "", lines = "";
  rows.forEach((row, r) => {
    for (const { 0: run, index } of row.matchAll(/█+|./g)) {
      const x = index * W, y = r * H, block = BLOCKS[run[0]];
      if (block) blocks += `M${x} ${y + block[0]}h${run.length * W}v${block[1]}h${-run.length * W}z`;
      for (const line of LINES[run] ?? []) {
        lines += `M${x + line[0]} ${y + line[1]}`;
        for (let at = 2; at < line.length; at += 2) lines += line[at] + (line[at + 1] + (line[at] === "H" ? x : y));
      }
    }
  });
  return { width: rows[0].length * W, height: rows.length * H, blocks, lines };
}
