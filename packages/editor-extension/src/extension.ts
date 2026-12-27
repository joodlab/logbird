import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { findCli, runCoverage } from './cli.ts';
import { excludeEdits } from './exclude.ts';
import { type AppResult, CONFIG_FILE, type Finding, type Location, readReport } from './report.ts';

const ALLOWED = 'allowedClis';

class CoverageDiagnostic extends vscode.Diagnostic {
  finding: Finding;
  constructor(finding: Finding) {
    const severity = finding.code === 'unknown' ? vscode.DiagnosticSeverity.Information : vscode.DiagnosticSeverity.Warning;
    super(rangeOf(finding.location), finding.message, severity);
    this.finding = finding;
    this.source = 'Logbird';
    this.code = finding.code;
    this.relatedInformation = finding.writes.map(
      (write) => new vscode.DiagnosticRelatedInformation(new vscode.Location(vscode.Uri.file(write.file), rangeOf(write)), 'Write'),
    );
  }
}
const rangeOf = ({ line, start, end }: Location) => new vscode.Range(line, start, line, end);

export function activate(context: vscode.ExtensionContext): void {
  const diagnostics = vscode.languages.createDiagnosticCollection('logbird');
  let results: AppResult[] | undefined;

  /** Where the CLI runs: each workspace folder, or the applications in it when only they have the CLI installed. */
  async function findRuns(): Promise<{ folder: string; cli: string }[]> {
    const runs: { folder: string; cli: string }[] = [];
    for (const { uri } of vscode.workspace.workspaceFolders ?? []) {
      if (uri.scheme !== 'file') continue;
      let folders = [uri.fsPath];
      if (!findCli(uri.fsPath)) {
        const configs = await vscode.workspace.findFiles(new vscode.RelativePattern(uri, `**/${CONFIG_FILE}`), '**/node_modules/**');
        folders = configs.map((config) => dirname(config.fsPath)).sort();
      }
      for (const folder of folders) {
        const cli = findCli(folder);
        if (cli) runs.push({ folder, cli });
      }
    }
    return runs;
  }

  async function allow(clis: string[]): Promise<boolean> {
    const allowed = context.workspaceState.get<string[]>(ALLOWED, []);
    const added = [...new Set(clis)].filter((cli) => !allowed.includes(cli));
    if (!added.length) return true;
    const answer = await vscode.window.showWarningMessage('Run the Logbird CLI?', { modal: true, detail: added.join('\n') }, 'Run');
    if (answer !== 'Run') return false;
    await context.workspaceState.update(ALLOWED, [...allowed, ...added]);
    return true;
  }

  async function checkCoverage(): Promise<void> {
    const runs = await findRuns();
    if (!runs.length) {
      void vscode.window.showErrorMessage('@logbird/cli is not installed in this workspace.');
      return;
    }
    if (!(await allow(runs.map((run) => run.cli)))) return;

    // Two workspace folders can hold the same application, one inside the other.
    const apps = new Map<string, AppResult>();
    const failures: string[] = [];
    const finished = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Checking coverage', cancellable: true },
      async (_, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        for (const { folder, cli } of runs) {
          if (token.isCancellationRequested) break;
          try {
            for (const app of readReport(await runCoverage(cli, folder, controller.signal), folder)) apps.set(realpathSync.native(app.dir), app);
          } catch (error) {
            failures.push(`${folder}: ${(error as Error).message}`);
          }
        }
        return !token.isCancellationRequested;
      },
    );
    if (!finished) return;

    results = [...apps.values()];
    const byFile = Map.groupBy(
      results.flatMap((app) => app.findings.map((finding) => new CoverageDiagnostic(finding))),
      ({ finding }) => finding.location.file,
    );
    diagnostics.clear();
    diagnostics.set([...byFile].map(([file, list]) => [vscode.Uri.file(file), list]));
    for (const failure of failures) void vscode.window.showErrorMessage(failure);
    const count = results.reduce((sum, app) => sum + app.findings.length, 0);
    if (results.length) void vscode.window.setStatusBarMessage(`Logbird: ${count} coverage ${count === 1 ? 'problem' : 'problems'}`, 5000);
  }

  async function goToWrite(): Promise<void> {
    if (!results) await checkCoverage();
    if (!results) return;
    const picked = await vscode.window.showQuickPick(
      results.flatMap((app) => app.targets.map((target) => ({ label: target.label, description: target.status, detail: target.place, target }))),
      { placeHolder: 'Go to write', matchOnDescription: true, matchOnDetail: true },
    );
    if (!picked) return;
    const { location } = picked.target;
    await vscode.window.showTextDocument(vscode.Uri.file(location.file), { selection: rangeOf(location) });
  }

  /** The reason is required by the CLI. The file is left unsaved for review. */
  async function exclude({ config, item }: NonNullable<Finding['exclude']>): Promise<void> {
    const reason = await vscode.window.showInputBox({
      title: `Exclude ${item}`,
      prompt: 'Reason',
      validateInput: (value) => (value.trim() ? undefined : 'Enter a reason.'),
    });
    if (!reason) return;
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(config));
    const edit = new vscode.WorkspaceEdit();
    for (const { offset, length, content } of excludeEdits(document.getText(), item, reason.trim()))
      edit.replace(document.uri, new vscode.Range(document.positionAt(offset), document.positionAt(offset + length)), content);
    await vscode.workspace.applyEdit(edit);
    await vscode.window.showTextDocument(document);
  }

  context.subscriptions.push(
    diagnostics,
    vscode.commands.registerCommand('logbird.checkCoverage', checkCoverage),
    vscode.commands.registerCommand('logbird.goToWrite', goToWrite),
    vscode.commands.registerCommand('logbird.exclude', exclude),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      results = undefined;
      diagnostics.clear();
    }),
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      {
        provideCodeActions: (document, range) =>
          (diagnostics.get(document.uri) ?? []).flatMap((diagnostic) => {
            const target = diagnostic instanceof CoverageDiagnostic ? diagnostic.finding.exclude : undefined;
            if (!target || !diagnostic.range.intersection(range)) return [];
            const action = new vscode.CodeAction(`Exclude ${target.item}`, vscode.CodeActionKind.QuickFix);
            action.diagnostics = [diagnostic];
            action.command = { command: 'logbird.exclude', title: action.title, arguments: [target] };
            return [action];
          }),
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );
}
