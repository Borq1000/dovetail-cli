# Dovetail Code

A coding agent for your terminal. Ask Dovetail to explore a repository, make a change, run tests, and review the result. Resume unfinished work later with the same local history.

## Install

Install [Node.js](https://nodejs.org/en/download) 22.16 or later with npm. Node.js 24 is recommended. Run this command from **any directory**.

```sh
npm install -g dovetail-code
```

Check the installation with `dovetail --version`. You do not need to clone this repository or install a compiler. Git is useful for diffs and worktrees. Docker is optional for the basic CLI.

## Connect a model

Open a terminal in your project and run **one** of these commands.

| Provider | Command | Optional environment variable |
| --- | --- | --- |
| OpenAI | `dovetail setup openai` | `OPENAI_API_KEY` |
| Mistral | `dovetail setup mistral` | `MISTRAL_API_KEY` |
| Kimi (Moonshot) | `dovetail setup kimi` | `MOONSHOT_API_KEY` |
| Ollama | `dovetail setup ollama` | No key required for a local model |
| OpenAI-compatible Chat Completions server | `dovetail setup custom` | Follow the prompts |

You can also run `dovetail setup` to choose a provider. Select a model ID available to your account that supports tool calling. Check the API address before entering a key. The prompt hides the key as you type. If the corresponding environment variable is already set, Dovetail uses it automatically.

Setup opens the interactive CLI and saves the profile. It does not send a model request. On Windows, you can choose to remember a key with Windows Data Protection (DPAPI). Otherwise the key you enter is available only in the current process. On macOS and Linux, use your shell or a secret manager to supply the environment variable on future launches. Never put a key in a prompt, command argument, or repository file.

**Already configured?** Run `dovetail` in your project. Use `/setup` to add another provider, `/providers` to list profiles, and `/model NAME` to switch. For custom capabilities or additional profiles with the same provider, use `/connect PROVIDER --options`.

## First task

Start with read-only access. Check the project root and model shown by `/status`. Only grant trust to a workspace you recognize.

```text
/status
/permissions read-only
/trust on
/plan Find the code that handles session recovery. Explain what happens when a process exits during a write.
```

Review the proposed plan and the data recipient. To let Dovetail make changes with your approval, enter

```text
/permissions ask
/build Add a regression test for the interrupted write, fix the issue, and run the relevant tests.
```

Use `/diff` to inspect changes and `/exit` to leave. To reopen the latest session from your shell, run

```sh
dovetail resume --last
```

## Longer tasks and teams

Use `/team team` to let a coordinator delegate work to specialists. Inspect progress with `/agents` and `/board`. Delegation and applying patches can require approval.

With a strict pricing profile configured, start an autonomous goal. Separate requirements with a spaced `|` to get an independent finding for each one.

```text
/autonomous 10 USD Fix duplicate invoice IDs | Add a concurrency test | Run the billing suite
```

The amount sets the total shared session limit, including previous charges. Dovetail continues across work cycles, saves checkpoints, recovers stalled workers, and sends the final changes through a separate read-only review. Permissions and human acceptance requirements still apply.

- Use `/pause` to interrupt safely and `/goals` to locate the task ID.
- Check `/cost` for charges and open reservations. A request interrupted before usage was reported may still hold funds.
- If the limit is exhausted, review the ledger before increasing the cap with `/budget 15 USD strict`. Continue the same goal with `/autonomous resume ID`.

Model calls can incur charges. Setup does not infer a price or grant a spending allowance. Strict mode requires a matching `tariff` and a current `tariff.ceiling` for the provider, endpoint, protocol, and model in `profiles.json`. Set these using verified provider pricing and a valid per-request upper bound. An incorrect ceiling can invalidate the estimate. Use provider-side spending controls as well.

## Try it without an API key

Create an **empty** folder, open a terminal there, and run

```sh
dovetail trust --root .
dovetail exec --root . --profile demo --mode build --permissions workspace --json "Check discounts"
```

The offline demo uses a fixed example. It writes `dovetail-demo.json` and `dovetail-demo.test.json`. Look for a final `run.finished` event with status `completed` and code `0`.

## Commands

| Command | Purpose |
| --- | --- |
| `/help` | Browse built-in commands |
| `/profile` | Inspect the active model and capabilities |
| `/doctor` | Check local configuration |
| `/permissions` | Inspect the current access policy |
| `/compact` | Summarize the current context |
| `/usage` | Inspect model usage |
| `/review` | Review changes |
| `/continue` | Continue a paused task |
| `/exit` | Leave the session |

## Updates and troubleshooting

- **Update** with `npm install -g dovetail-code@latest`.
- **Uninstall** with `npm uninstall -g dovetail-code`. Local profiles and session history remain on disk.
- **Command not found?** Open a new terminal. Check `npm prefix -g`. Add that directory to your PATH on Windows or its `bin` subdirectory on macOS and Linux.
- **PowerShell blocks scripts?** Use `npm.cmd` and `dovetail.cmd`.
- **No tools available?** Check `/profile` and confirm your provider supports tool calls for the selected model. The setup wizard assumes a tool-capable model. Provider features vary.
- **Need the standalone package?** Use `npm install -g https://github.com/Borq1000/dovetail-cli/releases/latest/download/dovetail-code.tgz`.

Dovetail stores local state under `%LOCALAPPDATA%\Dovetail` on Windows and `$XDG_DATA_HOME/Dovetail` or `~/.local/share/Dovetail` on Unix. Override it with `DOVETAIL_HOME` outside the project. On Unix, keep this directory private with mode `0700`. Treat transcripts as sensitive. Review outbound data and command approvals before accepting them.

## Development

```sh
git clone https://github.com/Borq1000/dovetail-cli.git
cd dovetail-cli
npm ci
npm run build
node dist/src/cli.js --help
npm test
npm run test:e2e
npm run test:package
```

This is an early release. Test new workflows in a disposable checkout before granting write access to important files. Report reproducible problems in [GitHub Issues](https://github.com/Borq1000/dovetail-cli/issues) without credentials, private source, or raw session logs.
