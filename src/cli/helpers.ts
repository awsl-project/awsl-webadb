export interface ParsedCliArgs {
  options: Map<string, string>;
  flags: Set<string>;
  positional: string[];
}

const SHORT_FLAGS: Record<string, string> = {
  h: "help",
  v: "version",
  d: "device",
  u: "user",
  o: "output",
  t: "timeout",
  f: "format",
  q: "quiet",
};

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "clickable",
  "user-only",
  "compact",
  "quiet",
  "stdin",
  "no-restart",
]);

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const options = new Map<string, string>();
  const flags = new Set<string>();
  const positional: string[] = [];
  let passthrough = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (passthrough) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      passthrough = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        const key = body.slice(0, eq);
        const value = body.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          if (value !== "false" && value !== "0") flags.add(key);
        } else {
          options.set(key, value);
        }
        continue;
      }
      if (BOOLEAN_FLAGS.has(body)) {
        flags.add(body);
        options.set(body, "true");
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("-") && !/^-\d/.test(next))) {
        throw new Error(`${arg} 缺少参数`);
      }
      options.set(body, next);
      index++;
      continue;
    }
    if (arg.startsWith("-") && arg.length === 2 && SHORT_FLAGS[arg[1]!]) {
      const key = SHORT_FLAGS[arg[1]!]!;
      if (BOOLEAN_FLAGS.has(key)) {
        flags.add(key);
        options.set(key, "true");
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("-") && !/^-\d/.test(next))) {
        throw new Error(`${arg} 缺少参数`);
      }
      options.set(key, next);
      index++;
      continue;
    }
    positional.push(arg);
  }

  return { options, flags, positional };
}

export function formatTable(
  headers: string[],
  rows: Array<Array<string | number | boolean | null | undefined>>,
): string {
  const stringRows = rows.map((row) =>
    row.map((cell) => (cell === null || cell === undefined ? "" : String(cell))),
  );
  const widths = headers.map((header, col) =>
    Math.max(
      header.length,
      ...stringRows.map((row) => (row[col] ?? "").length),
    ),
  );
  const pad = (value: string, width: number) =>
    value + " ".repeat(Math.max(0, width - value.length));
  const headLine = headers.map((h, i) => pad(h, widths[i]!)).join("  ");
  const sepLine = widths.map((w) => "-".repeat(w)).join("  ");
  const bodyLines = stringRows.map((row) =>
    headers.map((_, i) => pad(row[i] ?? "", widths[i]!)).join("  "),
  );
  return [headLine, sepLine, ...bodyLines].join("\n");
}
