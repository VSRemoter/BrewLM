import { describe, expect, it } from "vitest";
import { commandRows, opensGroup, optionLabel, type MenuRow } from "./commandMenu";

const cmds = [
  "/help",
  "/model",
  "/model add",
  "/model remove",
  "/imagemodel",
  "/imagemodel add",
  "/imagemodel remove",
  "/voice",
  "/voicehost",
  "/voicecohost",
  "/voice swap",
  "/thinking show",
  "/thinking hide",
  "/quote add",
  "/move",
  "/model", // listed twice in the registry
].map((cmd) => ({ cmd }));
const opts = { under: { voicehost: "voice", voicecohost: "voice" } };

/** Rows as short strings: "/model [add, remove]", "  /model add", "#thinking [show, hide]". */
const show = (rows: MenuRow<{ cmd: string }>[]) =>
  rows.map((r) =>
    r.kind === "group"
      ? `#${r.key} [${r.options.join(", ")}]`
      : `${r.child ? "  " : ""}${r.command.cmd}${r.options.length ? ` [${r.options.join(", ")}]` : ""}`
  );

describe("commandRows", () => {
  it("shows one row per command family on a bare slash", () => {
    expect(show(commandRows(cmds, "", opts))).toEqual([
      "/help",
      "/model [add, remove]",
      "/imagemodel [add, remove]",
      "/voice [voicehost, voicecohost, swap]",
      "#thinking [show, hide]",
      "/quote add",
      "/move",
    ]);
  });

  it("keeps a group collapsed while its name is partly typed", () => {
    expect(show(commandRows(cmds, "mo", opts))).toEqual(["/model [add, remove]", "/move"]);
  });

  it("opens a group once its whole name is typed, the command itself first", () => {
    expect(show(commandRows(cmds, "model", opts))).toEqual(["/model", "  /model add", "  /model remove"]);
    expect(show(commandRows(cmds, "voice", opts))).toEqual(["/voice", "  /voicehost", "  /voicecohost", "  /voice swap"]);
    expect(show(commandRows(cmds, "thinking", opts))).toEqual(["/thinking show", "/thinking hide"]);
  });

  it("finds a filed-under command typed past its group's name", () => {
    expect(show(commandRows(cmds, "voiceh", opts))).toEqual(["/voicehost"]);
    expect(show(commandRows(cmds, "voicec", opts))).toEqual(["/voicecohost"]);
  });

  it("is case-insensitive and empty when nothing matches", () => {
    expect(show(commandRows(cmds, "MODEL", opts))[0]).toBe("/model");
    expect(commandRows(cmds, "zzz", opts)).toEqual([]);
  });
});

describe("opensGroup", () => {
  it("opens a collapsed family, runs an open or single one", () => {
    const [model] = commandRows(cmds, "mo", opts);
    expect(opensGroup(model, "mo", opts)).toBe("model");
    const [open] = commandRows(cmds, "model", opts);
    expect(opensGroup(open, "model", opts)).toBeNull();
    const move = commandRows(cmds, "mo", opts)[1];
    expect(opensGroup(move, "mo", opts)).toBeNull();
    const thinking = commandRows(cmds, "th", opts)[0];
    expect(opensGroup(thinking, "th", opts)).toBe("thinking");
    const voice = commandRows(cmds, "v", opts)[0];
    expect(opensGroup(voice, "v", opts)).toBe("voice");
  });
});

describe("optionLabel", () => {
  it("names what a sub-command adds", () => {
    expect(optionLabel("/provider pin", "provider")).toBe("pin");
    expect(optionLabel("/voicehost", "voice")).toBe("voicehost");
  });
});
