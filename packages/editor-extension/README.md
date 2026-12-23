# Logbird Coverage

Shows the result of `logbird coverage` in VS Code: which writes in your code record a Logbird event, and which do not.

It runs the [Logbird CLI](https://github.com/joodlab/logbird/tree/master/packages/cli#readme) installed in your
application and shows its report. A write that records an event in code is not proof that the event was delivered.

## Install

You need VS Code 1.104 or later, and an application with `@logbird/cli` installed and a `logbird.config.json`. The CLI's
README explains both.

The extension is not published. Build the VSIX from a checkout of the Logbird repository, then install it:

```sh
pnpm install
pnpm --filter logbird-coverage run package
code --install-extension packages/editor-extension/logbird-coverage-X.Y.Z.vsix
```

You can also run **Extensions: Install from VSIX...** and choose the file. To remove it, run
`code --uninstall-extension joodlab.logbird-coverage`.

## Use

| Command | What it does |
| --- | --- |
| **Logbird: Check coverage** | Runs the CLI for every folder of the workspace and shows the result in Problems |
| **Logbird: Go to write** | Lists the routes, workers, models and recorded actions, and opens the one you choose |

| Problem | Severity | Place |
| --- | --- | --- |
| `missing` | Warning | The write. For a model, the related locations are its writes. |
| `unknown` | Information | The write, or `logbird.config.json` when the CLI names no place |
| `unclassified` | Warning | `logbird.config.json` |
| `warning` | Warning | `logbird.config.json`, or `package.json` when it does not exist |

The quick fix **Exclude** on a `missing` or `unknown` problem asks for a reason and adds the exclusion to
`logbird.config.json`. Review the file and save it.

The CLI reads saved files, and only when you run **Check coverage**. Problems stay as they were until you run it again.
They include the ones accepted in `logbird.baseline.json`, which `logbird coverage --ci` compares with.

## What it runs

- It runs only in a trusted workspace.
- The first check shows the path of each CLI and runs it after you choose **Run**. The answer is kept for that path in
  that workspace.
- It uses the nearest `node_modules/@logbird/cli`, starting from the workspace folder. If the folder has none, it looks
  from each folder that has a `logbird.config.json`. It installs nothing.
- It runs `logbird coverage --json` with the editor's own Node and without the editor's environment variables. That
  command writes no file and makes no network request.
- The extension makes no network request and sends no telemetry.

Yarn Plug'n'Play is not supported, because it has no `node_modules`.

## Test

The tests run this repository's CLI. Set `LOGBIRD_CLI` to the folder of another copy, such as an unpacked tarball.

```sh
pnpm --filter logbird-coverage test
LOGBIRD_EDITOR=/path/to/code-executable pnpm --filter logbird-coverage test:editor
```

`test:editor` opens an editor window twice, with settings and extensions in a temporary folder. On Windows the executable
is `Code.exe`, not `bin/code`.
