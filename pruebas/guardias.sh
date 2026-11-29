#!/usr/bin/env bash
# Pruebas de los guardias en los tres arneses (Claude Code, Codex, Hermes).
# Todo ocurre en un mktemp -d con HOME falso: el log de fallos va a $HOME/.cache/guardias/,
# nunca al tuyo. Uso: bash pruebas/guardias.sh   (sale con 0 si todo pasa)
G=$(cd "$(dirname "${BASH_SOURCE[0]}")/../guards" && pwd)
S=$(mktemp -d)
trap 'rm -rf "$S"' EXIT
export HOME=$S/home; mkdir -p "$HOME"
export GIT_CONFIG_GLOBAL=$S/gitconfig GIT_CONFIG_NOSYSTEM=1; : > "$GIT_CONFIG_GLOBAL"
unset GUARDIAS_ARNES GUARDIAS_SIN_HUMANO GUARDIAS_LOG GUARDIAS_PUSH_LIBRE GUARDIAS_RAMAS_PRINCIPALES GUARDIAS_DEPLOY
unset GUARDIAS_CONTEXTO_AVISO GUARDIAS_CONTEXTO_TOPE GUARDIAS_CONTEXTO_RELEVO
OK=0; N=0
ok() { N=$((N+1)); if [ "$2" = 0 ]; then OK=$((OK+1)); echo "  OK    $1"; else echo "  FALLO $1"; [ -n "${3:-}" ] && echo "        $3" | head -8; fi; }

CONS=$G/guard-consecuencia.mjs
SECR=$G/guard-secretos.mjs
AVISO=$G/aviso-contexto.mjs
LOG=$HOME/.cache/guardias/fallos.log
# repo falso en una rama de trabajo, para el `git push` sin refspec
git init -q "$S/repo" && git -C "$S/repo" checkout -q -b feature/x
git init -q -b main "$S/notas"

# payload <arnes> <comando> [cwd] → JSON de entrada con la forma de ese arnés
payload() {
  case $1 in
    claude) node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:process.argv[2],session_id:"s"}))' "$2" "${3:-$S/repo}" ;;
    codex) node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"exec_command",tool_input:{cmd:process.argv[1]},cwd:process.argv[2],session_id:"s"}))' "$2" "${3:-$S/repo}" ;;
    hermes) node -e 'console.log(JSON.stringify({hook_event_name:"pre_tool_call",tool_name:"terminal",tool_input:{command:process.argv[1]},session_id:"s",cwd:process.argv[2],profile:"default",extra:{}}))' "$2" "${3:-$S/repo}" ;;
  esac
}
# frena <salida>: el guardia ha dicho ask/deny/approve/block en el dialecto de su arnés
frena() { printf '%s' "$1" | grep -Eq '"permissionDecision":"(ask|deny)"|"action":"(approve|block)"'; }
# corre <guardia> <arnes> <comando> [cwd] → salida
corre() { payload "$2" "$3" "${4:-}" | node "$1" 2>/dev/null; }
pasa() { [ -z "$1" ]; }

for A in claude codex hermes; do
  echo "$A — guard-consecuencia"
  R=$(corre "$CONS" $A "git push origin main"); frena "$R"; ok "push a main frena" $? "$R"
  R=$(corre "$CONS" $A "git push origin feature/x"); pasa "$R"; ok "push a rama pasa" $? "$R"
  R=$(corre "$CONS" $A "git push"); pasa "$R"; ok "push sin refspec desde rama de trabajo pasa" $? "$R"
  R=$(corre "$CONS" $A "git push --force origin feature/x"); frena "$R"; ok "force-push frena" $? "$R"
  R=$(corre "$CONS" $A "ls -la"); pasa "$R"; ok "ls pasa" $? "$R"
  R=$(corre "$CONS" $A "rm -rf /tmp/x-prueba"); pasa "$R"; ok "rm -rf en temporal pasa" $? "$R"
  R=$(corre "$CONS" $A "rm -rf /home/alguien/datos"); frena "$R"; ok "rm -rf fuera de temporales frena" $? "$R"
  echo "$A — guard-secretos"
  R=$(corre "$SECR" $A "cat .env" /srv/app); frena "$R"; ok "cat .env frena" $? "$R"
  R=$(corre "$SECR" $A "cat .env.example" /srv/app); pasa "$R"; ok "plantilla .env.example pasa" $? "$R"
  R=$(corre "$SECR" $A "ls" /srv/app); pasa "$R"; ok "ls pasa" $? "$R"
done

echo "guard-consecuencia — evasiones de push a main / force-push"
while IFS= read -r CASO; do
  R=$(corre "$CONS" claude "$CASO"); frena "$R"; ok "frena: $CASO" $? "$R"
done <<'CASOS'
(git push origin main)
git -C x push origin main
env git push origin main
env FOO=1 git push origin main
xargs git push origin main
echo $(git push origin main)
echo `git push origin main`
bash -c "git push origin main"
git push origin +feat
git push origin HEAD:main
git push origin refs/heads/main
git push --force-with-lease origin feat
git push -d origin vieja
git push origin :vieja
cd x && git -c core.x=1 push origin master
CASOS
while IFS= read -r CASO; do
  R=$(corre "$CONS" claude "$CASO"); pasa "$R"; ok "pasa: $CASO" $? "$R"
done <<'CASOS'
agente "no hagas git push"
git commit -m "antes de git push origin main"
echo "git push origin main"
git push origin feat-x
git push -u origin a-rama
env FOO=1 git push origin feat-x
git -C x push origin feature/y
CASOS

echo "guard-consecuencia — reset, despliegues y borrados"
# El HOME de prueba vive en /tmp (y /tmp es zona segura): estos casos corren con un HOME y un
# cwd fuera de temporales, como en una máquina real.
while IFS= read -r CASO; do
  R=$(payload claude "$CASO" /srv/app | HOME=/home/alguien node "$CONS" 2>/dev/null); frena "$R"; ok "frena: $CASO" $? "$R"
done <<'CASOS'
git reset --hard HEAD~1
npx wrangler deploy
wrangler pages deploy dist --project-name web
npm run deploy
pnpm deploy
vercel --prod
netlify deploy --dir=dist --prod
fly deploy
firebase deploy --only hosting
rm -rf ~/proyecto
rm -rf "$HOME/proyecto"
cd /srv && rm -rf app
rm -rf src
ssh servidor rm -rf /var/www
find . -name x -exec rm -rf {} +
rm -rf "$(pwd)/x"
CASOS
while IFS= read -r CASO; do
  R=$(corre "$CONS" claude "$CASO"); pasa "$R"; ok "pasa: $CASO" $? "$R"
done <<'CASOS'
vercel
netlify deploy --dir=dist
rm -rf "$TMPDIR/prueba"
S=$(mktemp -d); rm -rf "$S"
cd /tmp/obra && rm -rf sub
rm -rf node_modules dist
rm -rf ~/.cache/herramienta
rm -r -- /tmp/a /tmp/b
git commit -m "quita rm -rf del script"
rm fichero.txt
CASOS
R=$(payload claude 'cat > notas.md <<EOF
recordatorio: nunca rm -rf ~ ni git push origin main
EOF' | node "$CONS"); pasa "$R"; ok "pasa: menciones dentro de un heredoc a cat" $? "$R"
R=$(payload claude 'bash <<EOF
rm -rf /srv/datos
EOF' | node "$CONS"); frena "$R"; ok "frena: rm -rf dentro de un heredoc que ejecuta bash" $? "$R"

echo "guard-consecuencia — configuración por variables"
R=$(payload claude "git push origin main" "$S/notas" | GUARDIAS_PUSH_LIBRE="$S/notas" node "$CONS"); pasa "$R"
ok "GUARDIAS_PUSH_LIBRE: push a main en ese repo pasa" $? "$R"
R=$(payload claude "git push origin main" "$S/notas/sub" | GUARDIAS_PUSH_LIBRE="$S/otro:$S/notas" node "$CONS"); pasa "$R"
ok "GUARDIAS_PUSH_LIBRE: también en subcarpetas y con varias rutas" $? "$R"
R=$(payload claude "git push origin main" "$S/notas-bis" | GUARDIAS_PUSH_LIBRE="$S/notas" node "$CONS"); frena "$R"
ok "GUARDIAS_PUSH_LIBRE: una carpeta con el mismo prefijo no cuenta" $? "$R"
R=$(payload claude "git push --force origin main" "$S/notas" | GUARDIAS_PUSH_LIBRE="$S/notas" node "$CONS"); frena "$R"
ok "GUARDIAS_PUSH_LIBRE: el force-push sigue preguntando" $? "$R"
R=$(payload claude "cd ~/notas && git push origin main" "$S/notas" | GUARDIAS_PUSH_LIBRE="$S/notas" node "$CONS"); frena "$R"
ok "GUARDIAS_PUSH_LIBRE: si el cd lleva ~ o \$ no se sabe dónde corre → pregunta" $? "$R"
R=$(payload claude "git push origin produccion" | GUARDIAS_RAMAS_PRINCIPALES=produccion,main node "$CONS"); frena "$R"
ok "GUARDIAS_RAMAS_PRINCIPALES: rama propia frena" $? "$R"
R=$(payload claude "git push origin master" | GUARDIAS_RAMAS_PRINCIPALES=produccion node "$CONS"); pasa "$R"
ok "GUARDIAS_RAMAS_PRINCIPALES: sustituye a main/master" $? "$R"
R=$(payload claude "./scripts/publicar.sh prod" | GUARDIAS_DEPLOY='publicar\.sh\s+prod' node "$CONS"); frena "$R"
ok "GUARDIAS_DEPLOY: despliegue propio frena" $? "$R"
R=$(payload claude "ls" | GUARDIAS_DEPLOY='(' node "$CONS"); C=$?
[ "$C" = 0 ] && pasa "$R"; ok "GUARDIAS_DEPLOY mal escrita: se ignora, no rompe" $? "exit=$C out=$R"

echo "guard-secretos — con humano delante (análisis fino)"
while IFS= read -r CASO; do
  R=$(corre "$SECR" claude "$CASO" /srv/app); frena "$R"; ok "frena: $CASO" $? "$R"
done <<'CASOS'
cat .env.local
node -e "console.log(require('fs').readFileSync('.env','utf8'))"
python3 -c "print(open('.env').read())"
node -e "require(\"fs\").readFileSync(\".env\")"
grep TOKEN .env
cp .env /tmp/copia
echo "X=1" > .env
source .env
CASOS
while IFS= read -r CASO; do
  R=$(corre "$SECR" claude "$CASO" /srv/app); pasa "$R"; ok "pasa: $CASO" $? "$R"
done <<'CASOS'
stat .env
ls -la .env
grep -c TOKEN .env
git check-ignore .env
echo "recuerda: no subas el .env"
cp .env.example .env.local.example
echo X=1 > /tmp/prueba/.env
console.log(process.env.HOME)
CASOS

echo "guard-secretos — herramientas de fichero"
fich() { node -e 'console.log(JSON.stringify({hook_event_name:process.argv[3]||"pre_tool_call",tool_name:process.argv[1],tool_input:{[process.argv[1]==="Read"||process.argv[1]==="Edit"||process.argv[1]==="Write"?"file_path":"path"]:process.argv[2]},session_id:"s",cwd:"/",...(process.argv[3]?{}:{profile:"default"})}))' "$1" "$2" "${3:-}"; }
R=$(fich read_file "/srv/app/.env" | node "$SECR"); frena "$R"; ok "Hermes read_file de .env frena" $? "$R"
R=$(fich write_file "/srv/app/.env.local" | node "$SECR"); frena "$R"; ok "Hermes write_file de .env.local frena" $? "$R"
R=$(fich read_file "/srv/app/README.md" | node "$SECR"); pasa "$R"; ok "Hermes read_file de README pasa" $? "$R"
R=$(fich read_file "/srv/app/.env.example" | node "$SECR"); pasa "$R"; ok "Hermes read_file de .env.example pasa" $? "$R"
R=$(fich Read "/srv/app/.env" PreToolUse | node "$SECR"); printf '%s' "$R" | grep -q '"permissionDecision":"ask"'; ok "Claude Code Read de .env → ask" $? "$R"
R=$(fich Edit "/srv/app/.env.production" PreToolUse | node "$SECR"); frena "$R"; ok "Claude Code Edit de .env.production frena" $? "$R"
R=$(fich Read "/srv/app/src/env.ts" PreToolUse | node "$SECR"); pasa "$R"; ok "Claude Code Read de env.ts pasa" $? "$R"
R=$(node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"apply_patch",tool_input:{command:"*** Begin Patch\n*** Update File: app/.env\n*** End Patch"},cwd:"/"}))' | node "$SECR"); frena "$R"; ok "Codex apply_patch sobre .env frena" $? "$R"

echo "Dialecto de la respuesta"
R=$(corre "$CONS" claude "git push origin main")
printf '%s' "$R" | grep -q '"permissionDecision":"ask"'; ok "Claude: ask con hookSpecificOutput" $? "$R"
R=$(corre "$CONS" codex "git push origin main")
printf '%s' "$R" | grep -q '"permissionDecision":"deny"'; ok "Codex: ask se convierte en deny (ask no frena en Codex)" $? "$R"
R=$(corre "$CONS" hermes "git push origin main")
printf '%s' "$R" | grep -q '^{"action":"approve","message":"GUARDIA'; ok "Hermes: action approve (puerta humana de Hermes)" $? "$R"
R=$(payload claude "cat .env" /srv/app | GUARDIAS_SIN_HUMANO=1 node "$SECR")
printf '%s' "$R" | grep -q '"permissionDecision":"deny"'; ok "Claude + GUARDIAS_SIN_HUMANO=1: deny" $? "$R"
R=$(payload claude "stat .env" /srv/app | GUARDIAS_SIN_HUMANO=1 node "$SECR")
printf '%s' "$R" | grep -q '"permissionDecision":"deny"'; ok "sin humano no se relaja nada: stat .env también deniega" $? "$R"
R=$(payload hermes "cat .env" /srv/app | GUARDIAS_SIN_HUMANO=1 node "$SECR")
printf '%s' "$R" | grep -q '^{"action":"block"'; ok "Hermes + GUARDIAS_SIN_HUMANO=1: action block" $? "$R"
R=$(payload claude "git push origin main" | node "$CONS" --arnes hermes)
printf '%s' "$R" | grep -q '"action":"approve"'; ok "--arnes fuerza el dialecto" $? "$R"
R=$(payload claude "git push origin main" | GUARDIAS_ARNES=codex node "$CONS")
printf '%s' "$R" | grep -q '"permissionDecision":"deny"'; ok "GUARDIAS_ARNES=codex con payload tipo Claude → deny" $? "$R"

echo "Fallo propio: pasa y se anota"
[ ! -e "$LOG" ]; ok "el log no existe antes de ningún fallo" $?
for X in "$CONS" "$SECR"; do
  R=$(printf 'esto no es json {{{' | node "$X"); C=$?
  [ "$C" = 0 ] && [ -z "$R" ]; ok "$(basename "$X"): payload basura → exit 0 y sin salida" $? "exit=$C out=$R"
done
[ "$(wc -l < "$LOG")" = 2 ]; ok "fallos.log tiene una línea por fallo" $? "$(cat "$LOG" 2>&1)"
grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[^ ]+ guard-consecuencia \? ' "$LOG" && grep -q ' guard-secretos ? ' "$LOG"
ok "cada línea lleva fecha, guardia, arnés (? si el payload no se leyó) y error" $? "$(cat "$LOG" 2>&1)"
printf 'basura' | node "$CONS" --arnes hermes >/dev/null
tail -1 "$LOG" | grep -q ' guard-consecuencia hermes '; ok "el arnés del flag queda en el log" $? "$(tail -1 "$LOG")"
printf 'basura' | GUARDIAS_LOG=$S/otro.log node "$CONS" >/dev/null
[ -s "$S/otro.log" ]; ok "GUARDIAS_LOG cambia dónde se anota" $?
R=$(printf '' | node "$CONS"); C=$?
[ "$C" = 0 ] && [ -z "$R" ]; ok "stdin vacío → pasa sin ruido" $? "$R"
mkdir -p "$S/copia" && cp "$G"/*.mjs "$S/copia/" && rm "$S/copia/lib-shell.mjs"
R=$(payload claude "rm -rf /home/alguien/datos" | node "$S/copia/guard-consecuencia.mjs"); C=$?
[ "$C" = 0 ] && [ -z "$R" ] && tail -1 "$LOG" | grep -q ' guard-consecuencia '
ok "lib-shell ausente → pasa y se anota (un fallo propio no bloquea)" $? "exit=$C out=$R"

echo "aviso-contexto"
# transcript <fichero> <input> <cache_creation> <cache_read> [sidechain_input]
transcript() {
  {
    echo '{"type":"user","message":{"role":"user","content":"hola"}}'
    echo "{\"type\":\"assistant\",\"message\":{\"usage\":{\"input_tokens\":$2,\"cache_creation_input_tokens\":$3,\"cache_read_input_tokens\":$4,\"output_tokens\":50}}}"
    [ -n "${5:-}" ] && echo "{\"type\":\"assistant\",\"isSidechain\":true,\"message\":{\"usage\":{\"input_tokens\":$5,\"cache_read_input_tokens\":0}}}"
    echo '{"type":"user","message":{"role":"user","content":"sigue"}'   # línea partida a propósito
  } > "$1"
}
avisa() { printf '{"transcript_path":"%s","hook_event_name":"UserPromptSubmit"}' "$1" | node "$AVISO"; }
transcript "$S/t1.jsonl" 1000 2000 50000
R=$(avisa "$S/t1.jsonl"); pasa "$R"; ok "53k tokens: sin aviso" $? "$R"
transcript "$S/t2.jsonl" 2000 8000 150000
R=$(avisa "$S/t2.jsonl"); printf '%s' "$R" | grep -q '^\[AVISO DE CONTEXTO\] ~160k tokens reales de contexto (tope: 180k)'
ok "160k (input + cache_creation + cache_read): aviso" $? "$R"
transcript "$S/t3.jsonl" 1000 0 184000
R=$(avisa "$S/t3.jsonl"); printf '%s' "$R" | grep -q 'has pasado el tope de 180k'; ok "185k: texto de tope" $? "$R"
transcript "$S/t4.jsonl" 1000 0 10000 190000
R=$(avisa "$S/t4.jsonl"); pasa "$R"; ok "las líneas de subagentes (isSidechain) no cuentan" $? "$R"
R=$(printf '{"transcript_path":"%s"}' "$S/t1.jsonl" | GUARDIAS_CONTEXTO_AVISO=40000 GUARDIAS_CONTEXTO_RELEVO="usa /relevo." node "$AVISO")
printf '%s' "$R" | grep -q 'usa /relevo\.$'; ok "umbral y texto de relevo propios por variables" $? "$R"
R=$(printf '{"transcript_path":"%s"}' "$S/no-existe.jsonl" | node "$AVISO"); C=$?
[ "$C" = 0 ] && pasa "$R"; ok "transcript inexistente: exit 0 sin salida" $? "exit=$C out=$R"
R=$(printf 'basura' | node "$AVISO"); C=$?
[ "$C" = 0 ] && pasa "$R"; ok "stdin basura: exit 0 sin salida" $? "exit=$C out=$R"

echo
echo "RESUMEN: $OK/$N"
[ "$OK" = "$N" ]
