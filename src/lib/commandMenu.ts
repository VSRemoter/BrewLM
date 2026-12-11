/**
 * The `/` palette, grouped: commands that share a name (/model, /model add,
 * /model remove) show as one row until that name is typed or picked, then
 * open into their options. Keeps "/" a short list of distinct commands.
 */

export interface MenuCommand {
  cmd: string;
}

export type MenuRow<T extends MenuCommand> =
  /** A command to run or fill in. `options`: the sub-commands a collapsed row hides (none = nothing hidden). */
  | { kind: "command"; command: T; options: string[]; child: boolean }
  /** A group with no command of its own (/thinking show|hide): picking it opens it. */
  | { kind: "group"; key: string; first: T; options: string[] };

export interface GroupOptions {
  /** Commands filed under another name: { voicehost: "voice" }. */
  under?: Record<string, string>;
}

/** "/model add" → "model". */
export const ownName = (cmd: string) => cmd.slice(1).split(" ")[0].toLowerCase();

/** The group a command belongs to. */
const keyOf = (cmd: string, under: Record<string, string>) => under[ownName(cmd)] ?? ownName(cmd);

/** What a sub-command adds to its group's name: "/model add" → "add", "/voicehost" → "voicehost". */
export function optionLabel(cmd: string, key: string): string {
  const own = ownName(cmd);
  return own === key ? cmd.slice(1).split(" ").slice(1).join(" ") : own;
}

/**
 * The palette's rows for what's typed after "/" (no spaces). A group shows
 * collapsed while its name is only partly typed, and open, parent first then
 * its options, once the whole name is typed. A filed-under command typed past
 * its group's name ("/voiceh") shows on its own.
 */
export function commandRows<T extends MenuCommand>(all: T[], query: string, opts: GroupOptions = {}): MenuRow<T>[] {
  const under = opts.under ?? {};
  const q = query.toLowerCase();
  const groups = new Map<string, T[]>();
  for (const c of all) {
    const k = keyOf(c.cmd, under);
    // A command listed twice (same cmd) counts once.
    const g = groups.get(k) ?? [];
    if (!g.some((x) => x.cmd === c.cmd)) g.push(c);
    groups.set(k, g);
  }
  const rows: MenuRow<T>[] = [];
  for (const [key, members] of groups) {
    const parent = members.find((c) => c.cmd === `/${key}`);
    const subs = members.filter((c) => c !== parent);
    if (members.length === 1) {
      if (ownName(members[0].cmd).startsWith(q)) rows.push({ kind: "command", command: members[0], options: [], child: false });
      continue;
    }
    if (q === key) {
      // Open: the command itself, then its options.
      if (parent) rows.push({ kind: "command", command: parent, options: [], child: false });
      for (const c of subs) rows.push({ kind: "command", command: c, options: [], child: !!parent });
      continue;
    }
    if (key.startsWith(q)) {
      const options = subs.map((c) => optionLabel(c.cmd, key));
      rows.push(parent ? { kind: "command", command: parent, options, child: false } : { kind: "group", key, first: subs[0], options });
      continue;
    }
    // Typed past the group's name: its own-named members that still match.
    for (const c of subs) {
      const own = ownName(c.cmd);
      if (own !== key && own.startsWith(q)) rows.push({ kind: "command", command: c, options: [], child: false });
    }
  }
  return rows;
}

/** Picking a row: open a collapsed group (returns its name to show), or null = use the command. */
export function opensGroup<T extends MenuCommand>(row: MenuRow<T>, query: string, opts: GroupOptions = {}): string | null {
  if (row.kind === "group") return row.key;
  if (row.options.length === 0) return null;
  const key = keyOf(row.command.cmd, opts.under ?? {});
  return query.toLowerCase() === key ? null : key;
}
