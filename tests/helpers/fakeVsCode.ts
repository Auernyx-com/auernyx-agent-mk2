import * as fs from "fs";
import * as path from "path";

// Runs the extension's Scan Repo command against a stand-in for the `vscode`
// module. `pick` answers error dialogs (default: Dismiss).
export async function runVsCode(repoRoot: string, around: (scan: () => Promise<void>) => Promise<void>, pick = "Dismiss") {
  const lines: string[] = [];
  const dialogs: string[] = [];
  const commands = new Map<string, () => Promise<void>>();
  const uri = (p: string) => ({ fsPath: p });
  const vscode = {
    Uri: { file: uri, joinPath: (u: any, ...parts: string[]) => uri(path.join(u.fsPath, ...parts)) },
    StatusBarAlignment: { Left: 1 },
    workspace: { workspaceFolders: [{ uri: uri(repoRoot) }], fs: { stat: async (u: any) => fs.statSync(u.fsPath) } },
    window: {
      createOutputChannel: () => ({ appendLine: (l: string) => lines.push(l), show() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showWarningMessage: async () => "Approve",
      showInputBox: async () => "test",
      showInformationMessage: async () => undefined,
      showErrorMessage: async (_m: string, o: any) => { dialogs.push(o?.detail ?? _m); return pick; },
    },
    commands: {
      registerCommand: (name: string, fn: () => Promise<void>) => { commands.set(name, fn); return { dispose() {} }; },
      executeCommand: async () => undefined,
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
  await around(commands.get("auernyx.scanRepo")!);
  return { log: lines.join("\n"), dialogs };
}
