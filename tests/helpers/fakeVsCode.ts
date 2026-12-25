import * as fs from "fs";
import * as path from "path";

interface FakeUser {
  command?: string; // default: Scan Repo
  inputs?: string[]; // typed into the input boxes, in order; then Escape
  onApprove?: () => string | undefined | Promise<string | undefined>; // default: Approve
}

// Runs one extension command against a stand-in for the `vscode` module.
// `pick` answers error dialogs (default: Dismiss).
export async function runVsCode(repoRoot: string, around: (run: () => Promise<void>) => Promise<void>, pick = "Dismiss", user: FakeUser = {}) {
  const lines: string[] = [];
  const dialogs: string[] = [];
  const titles: string[] = []; // of the error dialogs
  const buttons: string[][] = []; // of the error dialogs
  const approvals: string[] = []; // what each approval box showed
  const prompts: string[] = [];
  const infos: string[] = [];
  const opened: string[] = [];
  const inputs = [...(user.inputs ?? [])];
  const commands = new Map<string, () => Promise<void>>();
  const uri = (p: string) => ({ fsPath: p });
  const vscode = {
    Uri: { file: uri, joinPath: (u: any, ...parts: string[]) => uri(path.join(u.fsPath, ...parts)) },
    StatusBarAlignment: { Left: 1 },
    workspace: { workspaceFolders: [{ uri: uri(repoRoot) }], fs: { stat: async (u: any) => fs.statSync(u.fsPath) } },
    window: {
      createOutputChannel: () => ({ appendLine: (l: string) => lines.push(l), show() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showWarningMessage: async (m: string, o: any) => { approvals.push(`${m}\n${o?.detail ?? ""}`); return user.onApprove ? user.onApprove() : "Approve"; },
      showInputBox: async (o: any) => { prompts.push(o.prompt); return inputs.shift(); },
      showInformationMessage: async (m: string) => { infos.push(m); return undefined; },
      showErrorMessage: async (m: string, o: any, ...b: string[]) => { titles.push(m); dialogs.push(o?.detail ?? m); buttons.push(b); return pick; },
    },
    commands: {
      registerCommand: (name: string, fn: () => Promise<void>) => { commands.set(name, fn); return { dispose() {} }; },
      executeCommand: async (_name: string, target?: any) => { if (target?.fsPath) opened.push(target.fsPath); },
    },
  };
  const Module = require("module");
  const realLoad = Module._load;
  Module._load = (request: string, ...rest: any[]) => (request === "vscode" ? vscode : realLoad(request, ...rest));
  const extPath = require.resolve("../../clients/vscode/extension");
  delete require.cache[extPath];
  try {
    await require(extPath).activate({ subscriptions: [] });
  } finally {
    Module._load = realLoad;
  }
  await around(commands.get(user.command ?? "auernyx.scanRepo")!);
  return { log: lines.join("\n"), dialogs, titles, buttons, approvals, prompts, infos, opened };
}
