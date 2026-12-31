# Dovetail Code for VS Code

This experimental desktop extension reviews a single selection in a saved local file. It requires a trusted Node.js executable and the CLI package built from the same commit. The integrated terminal runs the normal CLI independently.

## Run in an isolated profile

From a checkout with dependencies installed, edit the paths below to match your Windows installation. Trust only a project you have inspected. The demo requires no API key.

```powershell
$node = (Get-Command node.exe).Source
$code = Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\Code.exe'
$project = (Resolve-Path 'D:\Projects\Example').Path
$stage = Join-Path $env:TEMP ("dovetail-ide-" + [guid]::NewGuid())
$ext = Join-Path $stage 'extension'
New-Item -ItemType Directory -Path $ext | Out-Null
Copy-Item integrations/vscode/* -Recurse -Destination $ext
npm.cmd run build
if ($LASTEXITCODE) { throw 'build' }
$archive = npm.cmd pack --ignore-scripts --silent --pack-destination $stage
if ($LASTEXITCODE) { throw 'pack' }
npm.cmd install --prefix $ext --ignore-scripts --no-save --no-audit --no-fund (Join-Path $stage $archive)
if ($LASTEXITCODE) { throw 'install' }
$env:DOVETAIL_VSCODE_NODE = $node
$env:DOVETAIL_HOME = Join-Path $stage 'state'
$env:DOVETAIL_VSCODE_PROFILE = 'demo'
& $node dist/src/cli.js trust --root $project
if ($LASTEXITCODE) { throw 'trust' }
& $code "--user-data-dir=$stage\profile" "--extensions-dir=$stage\plugins" --disable-extensions "--extensionDevelopmentPath=$ext" $project
```

The extension stays out of your normal editor profile. Both VS Code and Dovetail must trust the project. Demo mode exercises the launch flow without sending code or analyzing it. Keep the staging folder outside the project. It contains session history.

## Review a selection

1. Save a UTF-8 file of up to 2 MiB. Select up to 16 KiB, then choose **Dovetail Code: Review Selection**.
2. Check the project, path, size, destination, model, and selected text. Each run needs your approval. The selection becomes part of local history.
3. Choose **Dovetail Code: Stop Review** to cancel. Editing or closing the document or changing workspace folders also cancels the request.
4. **Dovetail Code: Show Reviewed Selection** returns to the original range after a successful review. The link expires on another review, document change, closure, or workspace change. The extension never follows paths suggested by the model.

A separate Node process checks the selected text against the saved file, path policy, and secret filter at approval and before display. Check for sensitive data yourself. The model receives the review request and the selection with tools disabled. The CLI runs in read-only review mode. Remote and virtual workspaces, unsaved files, multiple selections, and untrusted projects are rejected.

## Local server

Set `DOVETAIL_VSCODE_PROFILE` to an existing profile in the same `DOVETAIL_HOME` and restart the isolated editor. Use a controlled server on `http://127.0.0.1:PORT` with an optional `/v1` suffix and no `apiKeyEnv`. Configure a verified price ceiling for that model and address. Set `DOVETAIL_VSCODE_MAX_MICROS` to a positive per-run limit in millionths of the currency. A local server can still forward requests elsewhere. Prices in `test/review.test.cjs` are fixtures.

## Tests

From the same PowerShell session after installation, run

```powershell
& $node --test "$ext\test\review.test.cjs"
$env:VSCODE_EXE = $code
& $node "$ext\test\isolated.cjs"
```

The controller tests use a real CLI subprocess and a loopback HTTP server with a simulated editor and consent dialog. The isolated test launches a separate editor instance.
