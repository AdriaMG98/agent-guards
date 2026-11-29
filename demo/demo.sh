#!/usr/bin/env bash
# Demostración reproducible: le pasa a los guardias los mismos JSON que les mandaría
# Claude Code antes de ejecutar cada comando, y enseña qué contestan.
#
# Uso:  bash demo/demo.sh [carpeta-de-los-guardias]
# Por defecto usa guards/ de este repo. Trabaja en una carpeta temporal con un HOME y una
# configuración de git vacíos, para que tus hooks globales no se mezclen en el resultado.
set -u
AQUI=$(cd "$(dirname "$0")" && pwd)
G=$(cd "${1:-$AQUI/../guards}" && pwd)
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
export HOME="$D/home" GIT_CONFIG_GLOBAL="$D/gitconfig" GIT_CONFIG_NOSYSTEM=1
mkdir -p "$HOME"; : > "$GIT_CONFIG_GLOBAL"
unset GUARDIAS_ARNES GUARDIAS_SIN_HUMANO GUARDIAS_PUSH_LIBRE GUARDIAS_RAMAS_PRINCIPALES GUARDIAS_DEPLOY
git init -q -b main "$D/tienda"
git -C "$D/tienda" -c user.name=demo -c user.email=demo@example.com commit -q --allow-empty -m "primer commit"
# Los comandos NO se ejecutan: los guardias solo los leen. Los de git miran el repo de
# juguete (rama main); el resto se evalúa como si el agente estuviera en /srv/tienda, porque
# todo lo que cuelga de /tmp es zona segura para los guardias y la demo no enseñaría nada.
DIR=/srv/tienda

# veredicto <guardia> <comando> → «pasa», «PREGUNTA: …» o «DENIEGA: …»
veredicto() {
  local salida
  salida=$(node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:process.argv[2]}))' "$2" "$DIR" \
    | node "$G/$1.mjs")
  if [ -z "$salida" ]; then echo "  → pasa"; return; fi
  printf '%s' "$salida" | node -e '
    let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
      const o=JSON.parse(s).hookSpecificOutput;
      const d=o.permissionDecision==="ask"?"PREGUNTA":"DENIEGA";
      console.log("  → "+d+": "+o.permissionDecisionReason.slice(0,110)+(o.permissionDecisionReason.length>110?"…":""));
    });'
}
p() { echo; echo "\$ $2"; veredicto "$1" "$2"; }

echo "== guard-consecuencia (repo de juguete en la rama main)"
DIR=$D/tienda
p guard-consecuencia 'git push origin feature/carrito'
p guard-consecuencia 'git push'
p guard-consecuencia 'git commit -m "no hagas git push origin main" && git push origin feature/carrito'
p guard-consecuencia 'env FOO=1 git push --force origin feature/carrito'
DIR=/srv/tienda
p guard-consecuencia 'npx wrangler deploy'
p guard-consecuencia 'S=$(mktemp -d) && cd "$S" && rm -rf build'
p guard-consecuencia 'rm -rf node_modules dist'
p guard-consecuencia 'rm -rf src'

echo
echo "== guard-secretos (con una persona delante)"
p guard-secretos 'stat .env'
p guard-secretos 'grep -c STRIPE .env'
p guard-secretos 'cat .env.example'
p guard-secretos 'cp .env.example .env'
p guard-secretos "node -e \"console.log(require('fs').readFileSync('.env','utf8'))\""

echo
echo "== guard-secretos (GUARDIAS_SIN_HUMANO=1: agente en segundo plano)"
export GUARDIAS_SIN_HUMANO=1
p guard-secretos 'stat .env'
unset GUARDIAS_SIN_HUMANO

echo
echo "== aviso-contexto (UserPromptSubmit, transcript con 162k tokens en el último turno)"
T="$D/sesion.jsonl"
echo '{"type":"assistant","message":{"usage":{"input_tokens":2100,"cache_creation_input_tokens":9800,"cache_read_input_tokens":150400,"output_tokens":800}}}' > "$T"
echo
echo "\$ (la persona escribe un mensaje nuevo)"
printf '{"transcript_path":"%s","hook_event_name":"UserPromptSubmit"}' "$T" | node "$G/aviso-contexto.mjs" | fold -s -w 100 | sed 's/^/  /'
echo
