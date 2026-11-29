# agent-guards — frenos en código para agentes de IA

**Castellano** · [English](README.en.md)

## El problema

A un agente de programación (Claude Code, Codex, Hermes…) le escribes en sus
instrucciones «no hagas push a main», «no leas el `.env`», «pregunta antes de borrar».
Lo cumple casi siempre. Casi.

El día que no lo cumple, el push dispara un despliegue, el `.env` acaba pegado en la
conversación o un `rm -rf` se lleva una carpeta que no era temporal. Y no siempre es
desobediencia: una regla de permisos que prohíbe `cat .env` no ve un
`node -e "fs.readFileSync('.env')"`, y una regex que busca `git push` salta con el
mensaje de un commit que dice «antes de git push».

## La solución

Tres hooks pequeños que el arnés ejecuta **antes** de cada acción del agente. Son reglas
en código, no consejos en el prompt: el modelo no se los puede saltar.

| Hook | Evento | Qué hace |
|---|---|---|
| `guard-consecuencia.mjs` | antes de cada comando de shell | **Pregunta** antes de: push a la rama principal, force-push (también `--force-with-lease`), borrar una rama remota, `git reset --hard`, desplegar a producción (wrangler, vercel `--prod`, netlify `--prod`, fly, firebase, `npm run deploy`…) y un borrado recursivo fuera de temporales y artefactos (`node_modules`, `dist`, `build`, `.cache`…). |
| `guard-secretos.mjs` | antes de cada comando de shell y de cada lectura o escritura de fichero | **Pregunta** si la acción puede volcar o machacar un `.env` real. Con `GUARDIAS_SIN_HUMANO=1` (agentes en segundo plano) **deniega** cualquier mención. Las plantillas (`.env.example`, `.sample`, `.template`, `.dist`) pasan. |
| `aviso-contexto.mjs` | cada vez que escribes un mensaje (solo Claude Code) | Mide los tokens **reales** del último turno en el transcript y, pasado un umbral, le dice al agente cuánto lleva y que prepare un relevo antes de llenar el contexto. Nunca bloquea. |

Lo que no hacen: no son un antivirus ni un sandbox. No protegen datos de clientes, ni
ficheros de claves que no se llamen `.env`, ni lo que el agente haga por otras vías (una
herramienta MCP, por ejemplo). Son un freno para los accidentes más caros, no una jaula.

## Cómo funciona

- Node 18 o superior, sin dependencias. Cada hook lee por stdin el JSON que le manda el
  arnés y contesta por stdout con la forma que ese arnés entiende.
- **Entienden lo justo de bash** (`guards/lib-shell.mjs`): comillas, `&&`/`;`/`|`,
  heredocs, variables, `cd`, `$(mktemp -d)` y bucles `for`. Por eso un `git push` dentro
  de un mensaje de commit o de un heredoc a `cat` no salta, y un
  `S=$(mktemp -d); rm -rf "$S"` tampoco. Lo que no saben resolver, lo preguntan: ante la
  duda, nunca concluyen «seguro».
- **Tres arneses** (`guards/lib-arnes.mjs`): Claude Code (`permissionDecision: "ask"`),
  Codex CLI (contesta `deny` con el motivo, porque en Codex `ask` no frena) y Hermes Agent
  (`{"action":"approve"}`, que pasa la decisión a su puerta de aprobación humana). Se
  detecta solo por la forma del JSON; `--arnes claude|codex|hermes` lo fuerza.
- **Un fallo propio nunca bloquea**: si un hook revienta (JSON roto, un módulo que falta),
  sale con 0 sin opinar y deja una línea en `~/.cache/guardias/fallos.log`. Un guardia que
  bloquea por error acaba desactivado, y uno desactivado no protege nada.
- **Los hooks nunca ejecutan el comando**: solo lo leen. `guard-consecuencia` lanza como
  mucho un `git rev-parse --abbrev-ref HEAD` para saber en qué rama estás cuando haces
  `git push` sin destino.

## Instalación

```bash
git clone https://github.com/AdriaMG98/agent-guards ~/.agent-guards
cd ~/.agent-guards && bash pruebas/guardias.sh | tail -1   # RESUMEN: 137/137
```

### Claude Code

Añade esto a `~/.claude/settings.json` (o al `.claude/settings.json` de un proyecto). Si
ya tienes un bloque `hooks`, fusiona las listas en vez de sustituirlas.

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

Reinicia la sesión de Claude Code y comprueba con `/hooks` que aparecen.

### Codex CLI

En `~/.codex/hooks.json`, el mismo formato con `--arnes codex`:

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

**Ojo:** Codex no ejecuta un hook en el que no hayas confiado, y no avisa. Abre `/hooks`
en Codex y marca los dos como de confianza; repítelo cada vez que cambies `hooks.json`,
porque cualquier cambio caduca la confianza en silencio. `aviso-contexto` es solo para
Claude Code.

### Hermes Agent

En el `config.yaml` de cada perfil que quieras proteger:

```yaml
hooks:
  pre_tool_call:
    - command: node /RUTA/guards/guard-consecuencia.mjs --arnes hermes
      timeout: 10
    - command: node /RUTA/guards/guard-secretos.mjs --arnes hermes
      timeout: 10
```

Cambia `/RUTA` por la ruta absoluta del clon (`echo ~/.agent-guards`). Hermes solo ejecuta hooks de shell aprobados: apruébalos cuando te lo pida. En Hermes,
`guard-secretos` cubre también sus herramientas de fichero (`read_file`, `write_file`,
`patch`).

## Uso

No hay nada que lanzar: una vez dados de alta, el arnés los llama solo. Lo que verás es
que, antes de un `git push origin main`, Claude Code te pide confirmación con el motivo
(«GUARDIA: push a la rama principal…»), y que un agente en segundo plano con
`GUARDIAS_SIN_HUMANO=1` no puede leer un `.env`.

Para probar un hook a mano, pásale el JSON que le mandaría el arnés:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force"},"cwd":"/srv"}' \
  | node ~/.agent-guards/guards/guard-consecuencia.mjs
```

Sale `{"hookSpecificOutput":{…"permissionDecision":"ask",…}}`. Si no sale nada, el
hook deja pasar el comando.

## Demostración

`bash demo/demo.sh` le pasa a los guardias el JSON que les mandaría Claude Code antes de
cada comando y enseña qué contestan. Los comandos no se ejecutan. Los de git miran un repo
de juguete en la rama `main`; el resto se evalúa como si el agente estuviera en
`/srv/tienda`, porque todo lo que cuelga de `/tmp` es zona segura. Salida real
(los motivos van recortados a 110 caracteres):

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

Fíjate en tres cosas: `git push` sin destino pregunta porque la rama actual es `main`;
el `git push origin main` escrito dentro del mensaje del commit no cuenta; y `stat .env`
pasa con una persona delante pero se deniega con `GUARDIAS_SIN_HUMANO=1`.

## Variables de entorno

| Variable | Por defecto | Para qué |
|---|---|---|
| `GUARDIAS_SIN_HUMANO` | — | Con `1`, `guard-secretos` deniega en vez de preguntar (y no se relaja con `stat`, `grep -c`…). Para agentes en segundo plano, CI o `claude -p` desatendido. |
| `GUARDIAS_PUSH_LIBRE` | — | Rutas absolutas separadas por `:` de repos donde empujar a la principal es lo normal (notas, documentación). Solo exime de ese aviso: force-push y borrar ramas siguen preguntando. |
| `GUARDIAS_RAMAS_PRINCIPALES` | `main,master` | Ramas que cuentan como principales, separadas por comas. Sustituye a la lista por defecto. |
| `GUARDIAS_DEPLOY` | — | Regex extra (sin barras) para tus comandos de despliegue, p. ej. `scripts/publicar\.sh`. |
| `GUARDIAS_CONTEXTO_AVISO` | `150000` | Tokens a partir de los que `aviso-contexto` avisa. |
| `GUARDIAS_CONTEXTO_TOPE` | `180000` | Tokens a partir de los que pide cerrar el paso y hacer relevo. |
| `GUARDIAS_CONTEXTO_RELEVO` | (texto genérico) | Tu instrucción de relevo, p. ej. «ejecuta /relevo». |
| `GUARDIAS_ARNES` | (se detecta) | `claude`, `codex` o `hermes`, si la detección por el JSON no te vale. |
| `GUARDIAS_LOG` | `~/.cache/guardias/fallos.log` | Dónde se anotan los fallos propios de los hooks. |

En Claude Code, las variables se pueden poner en el bloque `env` de `settings.json`.

## Pruebas

`bash pruebas/guardias.sh` (o `npm test`) recorre 137 casos en los tres arneses: evasiones
de push (`env FOO=1 git push`, `git -C x push`, `$(git push …)`, `HEAD:main`), menciones
que no deben saltar, borrados con variables y heredocs, lecturas de `.env` por intérprete,
los tres dialectos de respuesta, el aviso de contexto y que un fallo propio no bloquee.
Corre en una carpeta temporal con un `HOME` falso.

## Comprobar la instalación

Ninguno de estos bloques ejecuta el comando peligroso: solo se lo enseñan al guardia.

```bash
cd ~/.agent-guards && bash pruebas/guardias.sh | tail -1
# RESUMEN: 137/137

G=~/.agent-guards/guards
P='{"tool_name":"Bash","tool_input":{"command":"git push --force"},"cwd":"/srv"}'
echo "$P" | node $G/guard-consecuencia.mjs | grep -o '"permissionDecision":"[a-z]*"'
# "permissionDecision":"ask"
```

¿Prefieres que lo instale tu agente? En [adriamartinez.es](https://adriamartinez.es) hay una guía paso a paso para Claude Code, Codex y otros agentes (próximamente).

## Desinstalar

Quita las entradas de `settings.json`, `hooks.json` o `config.yaml` y borra la carpeta:
`rm -r ~/.agent-guards` (el propio guardia te lo preguntará, y es lo esperado).

## Licencia

MIT. Ver [LICENSE](LICENSE). Hecho por Adrià Martínez.
