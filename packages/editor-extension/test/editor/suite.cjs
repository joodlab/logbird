const assert = require('node:assert/strict');
const { join } = require('node:path');
const vscode = require('vscode');

/** Replaces a prompt of the editor with answers, and returns what each prompt was given. */
function answer(name, ...answers) {
  const asked = [];
  vscode.window[name] = async (...args) => {
    asked.push(args);
    const next = answers.shift();
    return typeof next === 'function' ? next(...args) : next;
  };
  return asked;
}
const check = () => vscode.commands.executeCommand('logbird.checkCoverage');
const found = () =>
  vscode.languages.getDiagnostics().flatMap(([uri, list]) => list.filter((one) => one.source === 'Logbird').map((one) => ({ uri, one })));

async function restricted() {
  assert.equal(vscode.workspace.isTrusted, false);
  assert.ok(!(await vscode.commands.getCommands(true)).some((name) => name === 'logbird.exclude'));
  await assert.rejects(async () => check());
}

async function trusted() {
  const [bookings, desk, without] = vscode.workspace.workspaceFolders.map((folder) => folder.uri.fsPath);

  // Declined: nothing runs, and the next check asks again.
  const asked = answer('showWarningMessage', undefined, 'Run');
  const errors = answer('showErrorMessage');
  await check();
  assert.equal(found().length, 0);
  await check();
  assert.equal(asked.length, 2);
  assert.equal(asked[1][0], 'Run the Logbird CLI?');
  assert.deepEqual(
    asked[1][1].detail.split('\n').map((line) => line.startsWith(bookings) || line.startsWith(desk)),
    [true, true],
  );
  assert.deepEqual(errors, []);

  // Both applications, each in its own folder.
  for (const folder of [bookings, desk])
    assert.deepEqual(
      found()
        .filter(({ uri }) => uri.fsPath.toLowerCase().startsWith(folder.toLowerCase()))
        .map(({ one }) => one.code)
        .sort(),
      ['missing', 'missing', 'unclassified', 'unknown'],
    );
  assert.ok(!found().some(({ uri }) => uri.fsPath.startsWith(without)));

  const source = await vscode.workspace.openTextDocument(join(desk, 'src', 'front desk', 'app.ts'));
  const put = vscode.languages.getDiagnostics(source.uri).find((one) => one.message.startsWith('route PUT'));
  assert.equal(put.severity, vscode.DiagnosticSeverity.Warning);
  assert.equal(source.getText(put.range), "app.put('/bookings/:id', async (c) => {");
  const schema = vscode.languages.getDiagnostics(vscode.Uri.file(join(desk, 'prisma', 'schema.prisma')));
  assert.equal(schema[0].relatedInformation[0].location.uri.toString(), source.uri.toString());
  assert.match(source.getText(schema[0].relatedInformation[0].location.range), /^await db\.booking\.update/);

  // The quick fix writes the CLI's own exclusion and leaves the file unsaved.
  const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', source.uri, put.range);
  const fixes = actions.filter((action) => action.command?.command === 'logbird.exclude');
  assert.deepEqual(
    fixes.map((action) => action.title),
    ['Exclude route PUT /bookings/:id'],
  );
  answer('showInputBox', undefined, 'Moves are recorded by the desk.');
  const run = () => vscode.commands.executeCommand(fixes[0].command.command, ...fixes[0].command.arguments);
  await run();
  assert.equal(vscode.workspace.textDocuments.filter((document) => document.isDirty).length, 0);
  await run();
  const config = vscode.window.activeTextEditor.document;
  assert.equal(config.uri.fsPath.toLowerCase(), join(desk, 'logbird.config.json').toLowerCase());
  assert.ok(config.isDirty);
  assert.deepEqual(JSON.parse(config.getText()).exclude, [{ item: 'route PUT /bookings/:id', reason: 'Moves are recorded by the desk.' }]);
  await config.save();

  // Allowed once, so it does not ask again. The CLI accepts the exclusion.
  await check();
  assert.equal(asked.length, 2);
  assert.ok(!vscode.languages.getDiagnostics(source.uri).some((one) => one.message.startsWith('route PUT')));

  // Go to write opens the place where an action is recorded.
  answer('showQuickPick', (items) => items.filter((item) => item.label === 'booking.created')[1]);
  await vscode.commands.executeCommand('logbird.goToWrite');
  const { document, selection } = vscode.window.activeTextEditor;
  assert.equal(document.uri.toString(), source.uri.toString());
  assert.equal(document.getText(selection), "c.var.audit('booking.created', {});");
  assert.deepEqual(errors, []);
}

exports.run = async () => {
  const mode = process.env.LOGBIRD_TEST_TRUSTED === 'true' ? trusted : restricted;
  await mode();
  console.log(`${mode.name}: passed`);
};
