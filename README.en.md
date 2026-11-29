# agent-guards — guardrails in code for AI agents

[Castellano](README.md) · **English**

## The problem

You tell a coding agent (Claude Code, Codex, Hermes…) in its instructions: "don't push
to main", "don't read the `.env`", "ask before deleting". It complies almost every time.
Almost.

The day it doesn't, the push triggers a deploy, the `.env` ends up pasted into the
conversation, or an `rm -rf` wipes a folder that wasn't temporary. And it isn't always
disobedience: a permission rule that forbids `cat .env` doesn't see
`node -e "fs.readFileSync('.env')"`, and a regex looking for `git push` fires on a commit
message that says "before git push".

## The solution

Three small hooks the harness runs **before** every agent action. They are rules in code,
not advice in a prompt: the model cannot skip them.

| Hook | Event | What it does |
|---|---|---|
| `guard-consecuencia.mjs` | before every shell command | **Asks** before: pushing to the main branch, force-push (including `--force-with-lease`), deleting a remote branch, `git reset --hard`, deploying to production (wrangler, vercel `--prod`, netlify `--prod`, fly, firebase, `npm run deploy`…) and a recursive delete outside temp folders and build artifacts (`node_modules`, `dist`, `build`, `.cache`…). |
| `guard-secretos.mjs` | before every shell command and every file read or write | **Asks** if the action could dump or overwrite a real `.env`. With `GUARDIAS_SIN_HUMANO=1` (background agents) it **denies** any mention. Templates (`.env.example`, `.sample`, `.template`, `.dist`) go through. |
| `aviso-contexto.mjs` | every time you send a message (Claude Code only) | Reads the **real** token count of the last turn from the transcript and, past a threshold, tells the agent how much it has used and to prepare a handoff before the context fills up. Never blocks. |

What they don't do: they are not an antivirus or a sandbox. They don't protect customer
data, key files not named `.env`, or anything the agent does through other channels (an
MCP tool, for instance). They are a brake for the most expensive accidents, not a cage.

The code, messages and comments are in Spanish (the agent reads the messages and acts on
them in any language). The file names are part of the interface and stay as they are.

## How it works

- Node 18 or later, no dependencies. Each hook reads the harness's JSON on stdin and
  answers on stdout in the shape that harness understands.
- **They understand just enough bash** (`guards/lib-shell.mjs`): quotes, `&&`/`;`/`|`,
  heredocs, variables, `cd`, `$(mktemp -d)` and `for` loops. That's why a `git push`
  inside a commit message or a heredoc to `cat` doesn't fire, and neither does
  `S=$(mktemp -d); rm -rf "$S"`. Whatever they can't resolve, they ask about: when in
  doubt, they never conclude "safe".
- **Three harnesses** (`guards/lib-arnes.mjs`): Claude Code (`permissionDecision: "ask"`),
  Codex CLI (answers `deny` with the reason, because `ask` doesn't stop anything in Codex)
  and Hermes Agent (`{"action":"approve"}`, which hands the decision to its human approval
  gate). Detected from the JSON shape; `--arnes claude|codex|hermes` forces it.
- **A hook's own failure never blocks**: if a hook crashes (broken JSON, a missing module),
  it exits 0 without an opinion and logs a line to `~/.cache/guardias/fallos.log`. A guard
  that blocks by mistake ends up disabled, and a disabled guard protects nothing.
- **The hooks never run the command**: they only read it. `guard-consecuencia` at most runs
  `git rev-parse --abbrev-ref HEAD` to know your branch when you `git push` with no target.

## Installation

```bash
git clone https://github.com/AdriaMG98/agent-guards ~/.agent-guards
cd ~/.agent-guards && bash pruebas/guardias.sh | tail -1   # RESUMEN: 137/137
```

### Claude Code

Add this to `~/.claude/settings.json` (or a project's `.claude/settings.json`). If you
already have a `hooks` block, merge the lists instead of replacing them.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "timeout": 10,
          "command": "node $HOME/.agent-guards/guards/guard-consecuencia.mjs" }]
      },
      {
        "matcher": "Bash|Read|Edit|Write|MultiEdit|NotebookEdit|Grep",
        "hooks": [{ "type": "command", "timeout": 10,
          "command": "node $HOME/.agent-guards/guards/guard-secretos.mjs" }]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [{ "type": "command", "timeout": 10,
          "command": "node $HOME/.agent-guards/guards/aviso-contexto.mjs" }]
      }
    ]
  }
}
```

Restart the Claude Code session and check with `/hooks` that they show up.

### Codex CLI

In `~/.codex/hooks.json`, same format with `--arnes codex`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [{ "type": "command", "timeout": 10,
          "command": "node $HOME/.agent-guards/guards/guard-consecuencia.mjs --arnes codex" }]
      },
      {
        "matcher": "Bash|apply_patch",
        "hooks": [{ "type": "command", "timeout": 10,
          "command": "node $HOME/.agent-guards/guards/guard-secretos.mjs --arnes codex" }]
      }
    ]
  }
}
```

**Careful:** Codex doesn't run a hook you haven't trusted, and it doesn't tell you. Open
`/hooks` in Codex and mark both as trusted; do it again every time you change
`hooks.json`, because any change silently expires the trust. `aviso-contexto` is Claude
Code only.

### Hermes Agent

In the `config.yaml` of each profile you want to protect:

```yaml
hooks:
  pre_tool_call:
    - command: node /PATH/guards/guard-consecuencia.mjs --arnes hermes
      timeout: 10
    - command: node /PATH/guards/guard-secretos.mjs --arnes hermes
      timeout: 10
```

Replace `/PATH` with the absolute path of your clone (`echo ~/.agent-guards`). Hermes only runs approved
shell hooks: approve them when it asks. In Hermes, `guard-secretos` also covers its file
tools (`read_file`, `write_file`, `patch`).

## Usage

There's nothing to launch: once registered, the harness calls them. What you'll see is
that before a `git push origin main`, Claude Code asks you to confirm and shows the reason
("GUARDIA: push a la rama principal…"), and that a background agent with
`GUARDIAS_SIN_HUMANO=1` can't read a `.env`.

To try a hook by hand, give it the JSON the harness would send:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force"},"cwd":"/srv"}' \
  | node ~/.agent-guards/guards/guard-consecuencia.mjs
```

It prints `{"hookSpecificOutput":{…"permissionDecision":"ask",…}}`. If it prints
nothing, the hook lets the command through.

## Demo

`bash demo/demo.sh` feeds the guards the JSON Claude Code would send before each command
and shows what they answer. The commands are not executed. The git ones look at a toy repo
on the `main` branch; the rest are evaluated as if the agent were in `/srv/tienda`, because
everything under `/tmp` is a safe zone. Real output (reasons cut at 110 characters; the
messages are in Spanish — `pasa` = allowed, `PREGUNTA` = asks, `DENIEGA` = denies):

```text
== guard-consecuencia (repo de juguete en la rama main)

$ git push origin feature/carrito
  → pasa

$ git push
  → PREGUNTA: GUARDIA: push a la rama principal (main). En muchos repos esto dispara un despliegue automático. Confirma que …

$ git commit -m "no hagas git push origin main" && git push origin feature/carrito
  → pasa

$ env FOO=1 git push --force origin feature/carrito
  → PREGUNTA: GUARDIA: force-push. Reescribe historia ya publicada y puede romper los clones de otras personas o máquinas. C…

$ npx wrangler deploy
  → PREGUNTA: GUARDIA: despliegue a producción. Confirma que es el proyecto correcto y que está verificado.

$ S=$(mktemp -d) && cd "$S" && rm -rf build
  → pasa

$ rm -rf node_modules dist
  → pasa

$ rm -rf src
  → PREGUNTA: GUARDIA: borrado recursivo fuera de temporales o artefactos (/srv/tienda/src). Mira la ruta antes de confirmar…

== guard-secretos (con una persona delante)

$ stat .env
  → pasa

$ grep -c STRIPE .env
  → pasa

$ cat .env.example
  → pasa

$ cp .env.example .env
  → PREGUNTA: GUARDIA DE SECRETOS: el comando toca .env, que puede llevar secretos. Confirma solo si no va a volcar su conte…

$ node -e "console.log(require('fs').readFileSync('.env','utf8'))"
  → PREGUNTA: GUARDIA DE SECRETOS: el comando toca .env, que puede llevar secretos. Confirma solo si no va a volcar su conte…

== guard-secretos (GUARDIAS_SIN_HUMANO=1: agente en segundo plano)

$ stat .env
  → DENIEGA: GUARDIA DE SECRETOS: la acción toca .env, que puede llevar secretos. En una sesión sin humano delante no se le…

== aviso-contexto (UserPromptSubmit, transcript con 162k tokens en el último turno)

$ (la persona escribe un mensaje nuevo)
  [AVISO DE CONTEXTO] ~162k tokens reales de contexto (tope: 180k). Es solo un dato: no es motivo 
  para negarte a nada ni para dejar el trabajo a medias. Sigue con normalidad y manda las lecturas 
  grandes a subagentes si puedes. Al llegar al tope: escribe un relevo en un fichero del proyecto 
  (qué se ha hecho, qué queda, decisiones tomadas y el siguiente paso exacto) y pide a la persona que 
  abra una sesión nueva con /clear apuntando a ese fichero.
```

Note three things: `git push` with no target asks because the current branch is `main`;
the `git push origin main` written inside the commit message doesn't count; and
`stat .env` goes through with a person present but is denied with `GUARDIAS_SIN_HUMANO=1`.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `GUARDIAS_SIN_HUMANO` | — | With `1`, `guard-secretos` denies instead of asking (and doesn't relax for `stat`, `grep -c`…). For background agents, CI or unattended `claude -p`. |
| `GUARDIAS_PUSH_LIBRE` | — | Absolute paths separated by `:` of repos where pushing to main is normal (notes, docs). Only exempts that warning: force-push and branch deletion still ask. |
| `GUARDIAS_RAMAS_PRINCIPALES` | `main,master` | Branches that count as main, comma-separated. Replaces the default list. |
| `GUARDIAS_DEPLOY` | — | Extra regex (no slashes) for your deploy commands, e.g. `scripts/publish\.sh`. |
| `GUARDIAS_CONTEXTO_AVISO` | `150000` | Tokens from which `aviso-contexto` warns. |
| `GUARDIAS_CONTEXTO_TOPE` | `180000` | Tokens from which it asks to wrap up the step and hand off. |
| `GUARDIAS_CONTEXTO_RELEVO` | (generic text) | Your handoff instruction, e.g. "run /handoff". |
| `GUARDIAS_ARNES` | (detected) | `claude`, `codex` or `hermes`, if JSON detection doesn't work for you. |
| `GUARDIAS_LOG` | `~/.cache/guardias/fallos.log` | Where the hooks' own failures are logged. |

In Claude Code, variables can go in the `env` block of `settings.json`.

## Tests

`bash pruebas/guardias.sh` (or `npm test`) runs 137 cases across the three harnesses: push
evasions (`env FOO=1 git push`, `git -C x push`, `$(git push …)`, `HEAD:main`), mentions
that must not fire, deletes with variables and heredocs, `.env` reads through
interpreters, the three answer dialects, the context warning, and that a hook's own failure
doesn't block. It runs in a temp folder with a fake `HOME`.

## Check the installation

None of these blocks runs the dangerous command: they only show it to the guard.

```bash
cd ~/.agent-guards && bash pruebas/guardias.sh | tail -1
# RESUMEN: 137/137

G=~/.agent-guards/guards
P='{"tool_name":"Bash","tool_input":{"command":"git push --force"},"cwd":"/srv"}'
echo "$P" | node $G/guard-consecuencia.mjs | grep -o '"permissionDecision":"[a-z]*"'
# "permissionDecision":"ask"
```

Rather have your agent install it? A step-by-step guide for Claude Code, Codex and other agents is coming soon at [adriamartinez.es](https://adriamartinez.es).

## Uninstall

Remove the entries from `settings.json`, `hooks.json` or `config.yaml` and delete the
folder: `rm -r ~/.agent-guards` (the guard itself will ask you, as expected).

## License

MIT. See [LICENSE](LICENSE). Made by Adrià Martínez.
