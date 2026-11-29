#!/usr/bin/env node
// PreToolUse / pre_tool_call (Claude Code, Codex, Hermes) — guardia por CONSECUENCIA, no por confianza.
//
// Por qué: una regla escrita en el prompt («no hagas push a main») es un consejo; el modelo
// la cumple casi siempre. Esto es el mecanismo: código que corre antes de cada comando y
// pide confirmación cuando lo que viene no tiene vuelta atrás.
//
// Pide confirmación (ask) antes de:
//   1. force-push y borrar una rama remota;
//   2. push a la rama principal (main/master, o GUARDIAS_RAMAS_PRINCIPALES);
//   3. `git reset --hard`;
//   4. desplegar a producción (wrangler, vercel --prod, netlify --prod, fly, firebase,
//      `npm run deploy`, o lo que diga GUARDIAS_DEPLOY);
//   5. borrado recursivo fuera de temporales y artefactos regenerables.
// Nunca deniega del todo con humano delante: la persona decide, pero sabiendo lo que hace.
// (En Codex, donde `ask` no frena, se contesta `deny` con el motivo.)
//
// Ante cualquier error interno: sale 0 sin opinar y deja una línea en el log de fallos.
// Licencia MIT. Ver LICENSE.

import { execSync } from "node:child_process";
import { isAbsolute, resolve, sep } from "node:path";
import { decidir, guardar, leerEntrada } from "./lib-arnes.mjs";

let ARNES = "claude";
const preguntar = (motivo) => decidir(ARNES, "ask", motivo);

// Lista de la variable de entorno `nombre` separada por `sep` (vacía si no está).
const listaEnv = (nombre, separador) =>
  String(process.env[nombre] || "").split(separador).map((s) => s.trim()).filter(Boolean);

// Divide una línea de shell en comandos sueltos (&&, ||, ;, |) para no perder
// un `git push` escondido detrás de un `cd repo && ...`.
const trocear = (linea) =>
  linea
    .split(/&&|\|\||;|\n|\|/)
    .map((t) => t.trim())
    .filter(Boolean);

const ramaActual = (cwd) => {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    })
      .toString()
      .trim();
  } catch {
    return "";
  }
};

// `git push` solo cuenta si está en POSICIÓN DE COMANDO: al principio del trozo, o
// justo detrás de un `eval`/`bash -c`/comilla de apertura. Mencionarlo dentro de un
// texto largo (p. ej. el encargo que se le pasa a otro agente: «no hagas git push»)
// no es ejecutarlo.
const PUSH_EN_POSICION_DE_COMANDO =
  /(^|\beval\s+|\b(?:ba|z|k|d)?sh\s+-[a-z]*c\s+["'`]?\s*|\btime\s+|\bsudo\s+)git\s+push\b/;
const esPush = (cmd) => PUSH_EN_POSICION_DE_COMANDO.test(cmd);

const RAMAS_PRINCIPALES = new Set(
  listaEnv("GUARDIAS_RAMAS_PRINCIPALES", ",").length ? listaEnv("GUARDIAS_RAMAS_PRINCIPALES", ",") : ["main", "master"],
);

// Envoltorios que ejecutan lo que les sigue sin cambiar qué se ejecuta (`env FOO=1 git push`).
const ENVOLTORIOS = new Set(["env", "xargs", "command", "exec", "nohup", "nice", "time", "sudo", "timeout"]);
const GIT_OPCION_CON_VALOR = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
const limpiarArg = (a) => a.replace(/["'`)};]+$/, "");

// Argumentos de cada `git push` que haya en una sentencia, mirando por posición de comando:
// a través de envoltorios (env/xargs/…), opciones globales de git (`-C x`, `-c k=v`),
// subshells `( … )` y sustituciones `$(…)` / `` `…` ``. Una mención dentro de un argumento
// entrecomillado no es comando y no cuenta.
function pushesDe(texto, lib, prof = 0) {
  const { palabras, nucleo, trozos } = lib;
  const res = [];
  if (prof > 4) return res;
  for (const t of trozos(texto)) {
    // Sustituciones fuera de comillas simples: su contenido SÍ se ejecuta.
    const sinSimples = t.texto.replace(/'[^']*'/g, "''");
    for (const m of sinSimples.matchAll(/\$\(([^()]*(?:\([^()]*\)[^()]*)*)\)|`([^`]*)`/g)) {
      res.push(...pushesDe(m[1] ?? m[2], lib, prof + 1));
    }
    let n = nucleo(palabras(t.texto));
    while (n.length && ENVOLTORIOS.has(n[0])) {
      const timeout = n[0] === "timeout";
      n = n.slice(1);
      while (n.length && (/^-/.test(n[0]) || /^[A-Za-z_]\w*=/.test(n[0]) || (timeout && /^\d/.test(n[0])))) n = n.slice(1);
      n = nucleo(n);
    }
    if (n[0] !== "git") continue;
    let k = 1;
    while (k < n.length && n[k].startsWith("-")) k += GIT_OPCION_CON_VALOR.has(n[k]) ? 2 : 1;
    if (n[k] === "push") res.push(n.slice(k + 1).map(limpiarArg));
  }
  return res;
}

// Destino de un refspec: `+feat` → feat, `a:main` → main, `refs/heads/main` → main.
const destinoRefspec = (r) => r.replace(/^\+/, "").split(":").pop().replace(/^refs\/heads\//, "");

// Directorio donde corre el push: el último `git -C <dir>` o `cd <dir>` de la línea (resuelto
// contra el cwd), o el cwd. Si el destino lleva una expansión (`~`, `$`, backticks) no se
// puede saber dónde corre: devuelve null y el push se trata como no exento (pregunta).
const dirDelPush = (linea, cwd) => {
  let dir = cwd;
  for (const m of linea.matchAll(/(?:\bgit\s+-C|\bcd)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)) {
    const d = m[1] ?? m[2] ?? m[3];
    if (/[$`~]/.test(d)) return null;
    dir = isAbsolute(d) ? d : resolve(dir || ".", d);
  }
  return dir;
};

// Repos donde empujar a la rama principal es el flujo normal (notas, documentación, un repo
// personal sin despliegue): GUARDIAS_PUSH_LIBRE, rutas absolutas separadas por «:».
// Solo exime del aviso de push a la principal; force-push y borrado de rama siguen preguntando.
const pushLibre = (dir) => {
  if (!dir) return false;
  const d = resolve(dir);
  return listaEnv("GUARDIAS_PUSH_LIBRE", ":")
    .filter((r) => isAbsolute(r))
    .map((r) => resolve(r))
    .some((r) => d === r || d.startsWith(r.endsWith(sep) ? r : r + sep));
};

// Despliegues a producción. GUARDIAS_DEPLOY añade una regex propia (sin barras).
const RE_DEPLOY = [
  /\bwrangler\s+(pages\s+)?deploy\b/,
  /\bnpm\s+run\s+deploy\b/,
  /\b(pnpm|yarn|bun)\s+(run\s+)?deploy\b/,
  /\bvercel\b.*(\s--prod\b|\sdeploy\s+--prod\b)/,
  /\bnetlify\s+deploy\b.*\s--prod\b/,
  /\bfly(ctl)?\s+deploy\b/,
  /\bfirebase\s+deploy\b/,
];
const reDeployPropia = () => {
  const r = process.env.GUARDIAS_DEPLOY;
  if (!r) return null;
  try {
    return new RegExp(r);
  } catch {
    return null; // regex mal escrita: se ignora, no rompe el guardia
  }
};

await guardar("guard-consecuencia", async (fijarArnes) => {
  const lib = await import("./lib-shell.mjs");
  const { borradoDudoso } = lib;
  const e = await leerEntrada();
  if (!e) return;
  ARNES = e.arnes;
  fijarArnes(ARNES);
  if (!e.esShell) return;

  const comandoCompleto = e.comando;
  if (!comandoCompleto.trim()) return;
  const cwd = e.cwd;

  // Pushes por posición de comando (lib-shell) + los de la regex, que ve las formas
  // envueltas en texto (`bash -c "git push"`) y las líneas de un heredoc.
  const pushes = pushesDe(comandoCompleto, lib);
  for (const cmd of trocear(comandoCompleto)) {
    const m = esPush(cmd) && /git\s+push\b/.exec(cmd);
    if (m) pushes.push(cmd.slice(m.index).split(/\s+/).slice(2).map(limpiarArg));
  }

  for (const args of pushes) {
    const posicionales = args.filter((a) => !a.startsWith("-"));
    // 1. Reescritura de historia y force-push: irreversible para los demás clones.
    if (
      args.some((a) => a === "-f" || a === "--force" || a.startsWith("--force-with-lease") || a.startsWith("--force-if-includes")) ||
      posicionales.slice(1).some((r) => r.startsWith("+"))
    ) {
      preguntar(
        "GUARDIA: force-push. Reescribe historia ya publicada y puede romper los clones de otras personas o máquinas. Confirma que es lo que quieres.",
      );
    }
    if (args.includes("--delete") || args.includes("-d") || posicionales.slice(1).some((r) => r.startsWith(":"))) {
      preguntar("GUARDIA: estás borrando una rama remota. Confirma.");
    }
    // 2. Push a la rama principal: el paso de "mío" a "de todos".
    const destinoExplicito = posicionales.slice(1).some((r) => RAMAS_PRINCIPALES.has(destinoRefspec(r)));
    const rama = posicionales.length < 2 ? ramaActual(cwd) : "";
    if (pushLibre(dirDelPush(comandoCompleto, cwd))) continue;
    if (destinoExplicito || RAMAS_PRINCIPALES.has(rama)) {
      preguntar(
        `GUARDIA: push a la rama principal${rama ? ` (${rama})` : ""}. En muchos repos esto dispara un despliegue automático. Confirma que el cambio está revisado y verificado.`,
      );
    }
  }

  const deployPropio = reDeployPropia();
  for (const cmd of trocear(comandoCompleto)) {
    // 3. Descartar cambios sin papelera.
    if (/\bgit\s+reset\s+--hard\b/.test(cmd)) {
      preguntar(
        "GUARDIA: `git reset --hard` descarta cambios sin papelera. Para deshacer algo publicado, mejor `git revert`. Confirma.",
      );
    }
    // 4. Despliegue a producción: acción hacia fuera.
    if (RE_DEPLOY.some((re) => re.test(cmd)) || (deployPropio && deployPropio.test(cmd))) {
      preguntar("GUARDIA: despliegue a producción. Confirma que es el proyecto correcto y que está verificado.");
    }
  }

  // 5. Borrado recursivo fuera de zonas seguras (temporales, ~/.cache y artefactos
  //    regenerables). Se analiza el comando entero —variables, `cd`, heredocs, trap—
  //    con lib-shell.mjs; lo que no se pueda resolver, se pregunta.
  const dudoso = borradoDudoso(comandoCompleto, cwd);
  if (dudoso) {
    preguntar(`GUARDIA: borrado recursivo fuera de temporales o artefactos (${dudoso}). Mira la ruta antes de confirmar.`);
  }
});
