// Analizador de shell mínimo para los guardias PreToolUse (guard-consecuencia, guard-secretos).
// Por qué existe: mirar el comando con regex sobre texto plano hace saltar al guardia por
// menciones en prosa (cuerpos de heredoc, mensajes de commit) y por borrados dentro de
// temporales escritos con variables ($TMPDIR, S=$(mktemp -d)). En uso real, un tercio de
// las confirmaciones eran falsas. Esto entiende lo justo de bash: comillas, separadores,
// heredocs, asignaciones, `cd` y bucles `for`.
//
// No es un parser completo. Regla de diseño: ante la duda, devolver "no sé" (null)
// para que el guardia PREGUNTE. Nunca concluir «seguro» sin haberlo resuelto.
//
// Licencia MIT. Ver LICENSE.

import { homedir } from "node:os";
import path from "node:path";

const HOME = process.env.HOME || homedir();
// Carpeta temporal del sistema si no es /tmp (macOS: /var/folders/…). Sin barra final.
const TMP_REAL = (process.env.TMPDIR || "").replace(/\/+$/, "");

// Comandos que EJECUTAN lo que reciben por heredoc: su cuerpo es código, no datos.
const INTERPRETES = new Set([
  "bash", "sh", "zsh", "dash", "ksh", "fish", "python", "python3", "node", "deno", "bun",
  "perl", "ruby", "php", "ssh", "eval", "source", ".", "xargs", "sudo", "env", "timeout",
  "psql", "sqlite3", "mysql", "osascript", "pwsh", "powershell", "awk", "gawk", "sed",
]);

// Shells: su heredoc se analiza como más comandos de shell.
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "eval", "source", ".", "sudo", "env", "timeout", "xargs"]);

// Palabras que preceden al comando real sin cambiar qué se ejecuta.
const PREFIJOS = new Set([
  "(", "{", "!", "then", "do", "else", "elif", "sudo", "time", "exec", "command",
  "nice", "nohup", "builtin", "if", "while", "until",
]);

/**
 * Trocea un comando en sentencias simples respetando comillas y heredocs.
 * Devuelve [{texto, sustitucion}] — `sustitucion` = hay $(…) o `…` ejecutables.
 * Los cuerpos de heredoc que van a un comando que no los ejecuta (cat, tee, gh…)
 * se descartan: son datos. Si van a un intérprete, cada línea se añade como sentencia.
 */
export function trozos(cmd) {
  const res = [];
  let actual = "";
  let sust = false;
  let i = 0;
  let pendientes = []; // heredocs abiertos en la línea actual
  const cerrar = () => {
    const t = actual.trim();
    if (t) res.push({ texto: t, sustitucion: sust, origen: "shell" });
    actual = "";
    sust = false;
  };
  while (i < cmd.length) {
    const c = cmd[i];
    const dos = cmd.slice(i, i + 2);
    if (c === "\\" && i + 1 < cmd.length) {
      if (cmd[i + 1] === "\n") { i += 2; continue; } // continuación de línea
      actual += cmd.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === "'") {
      const fin = cmd.indexOf("'", i + 1);
      const j = fin === -1 ? cmd.length : fin + 1;
      actual += cmd.slice(i, j);
      i = j;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '"') {
        if (cmd[j] === "\\") j++;
        else if (cmd[j] === "`" || cmd.slice(j, j + 2) === "$(") sust = true;
        j++;
      }
      j = Math.min(j + 1, cmd.length);
      actual += cmd.slice(i, j);
      i = j;
      continue;
    }
    if (c === "`" || dos === "$(") sust = true;
    if (dos === "<<" && cmd[i + 2] !== "<") {
      const m = /^<<(-?)\s*(['"]?)([A-Za-z_][\w-]*)\2/.exec(cmd.slice(i));
      if (m) {
        pendientes.push({ delim: m[3], citado: !!m[2], receptor: palabraComando(actual) });
        actual += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (c === "\n") {
      cerrar();
      i++;
      // Consumir los cuerpos de heredoc abiertos en esta línea, en orden.
      for (const h of pendientes) {
        const lineas = [];
        while (i < cmd.length) {
          const fin = cmd.indexOf("\n", i);
          const linea = cmd.slice(i, fin === -1 ? cmd.length : fin);
          i = fin === -1 ? cmd.length : fin + 1;
          if (linea.replace(/^\t+/, "").trim() === h.delim) break;
          lineas.push(linea);
        }
        const cuerpo = lineas.join("\n");
        const ejecuta = INTERPRETES.has(h.receptor) || (!h.citado && /\$\(|`/.test(cuerpo));
        if (!ejecuta) continue;
        // origen: "shell" (bash -s, sh…), "remoto" (ssh) u "otro" (python, node…).
        const origen = h.receptor === "ssh" ? "remoto" : SHELLS.has(h.receptor) ? "shell" : "otro";
        if (origen === "otro") res.push({ texto: cuerpo, sustitucion: true, origen });
        else for (const t of trozos(cuerpo)) res.push({ ...t, origen: t.origen === "otro" ? "otro" : origen });
      }
      pendientes = [];
      continue;
    }
    if (dos === "&&" || dos === "||") { cerrar(); i += 2; continue; }
    if (c === ";" || c === "|" || (c === "&" && cmd[i + 1] !== ">" && cmd[i - 1] !== ">")) {
      cerrar();
      i++;
      continue;
    }
    actual += c;
    i++;
  }
  cerrar();
  return res;
}

/** Divide una sentencia en palabras quitando comillas. No expande nada. */
export function palabras(texto) {
  const out = [];
  let w = null;
  let i = 0;
  while (i < texto.length) {
    const c = texto[i];
    if (/\s/.test(c)) { if (w !== null) out.push(w); w = null; i++; continue; }
    if (w === null) w = "";
    if (c === "\\" && i + 1 < texto.length) { w += texto[i + 1]; i += 2; continue; }
    if (texto.slice(i, i + 2) === "$(") {
      // Sustitución: una sola palabra hasta su paréntesis de cierre.
      let j = i + 2, prof = 1;
      while (j < texto.length && prof) {
        if (texto[j] === "(") prof++;
        else if (texto[j] === ")") prof--;
        j++;
      }
      w += texto.slice(i, j);
      i = j;
      continue;
    }
    if (c === "'") {
      const fin = texto.indexOf("'", i + 1);
      const j = fin === -1 ? texto.length : fin;
      // Marcar el contenido literal para que no se expanda: \u0000 delante de cada $.
      w += texto.slice(i + 1, j).replace(/\$/g, "\u0000$");
      i = j + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < texto.length && texto[j] !== '"') {
        if (texto[j] === "\\" && j + 1 < texto.length) { w += texto[j + 1]; j += 2; continue; }
        w += texto[j];
        j++;
      }
      i = j + 1;
      continue;
    }
    w += c;
    i++;
  }
  if (w !== null) out.push(w);
  return out;
}

/** Quita prefijos (sudo, do, then, `(`…), asignaciones previas y definiciones `f() {`. */
export function nucleo(ws) {
  let k = 0;
  while (k < ws.length) {
    const w = ws[k];
    if (PREFIJOS.has(w)) { k++; continue; }
    if (/^[A-Za-z_]\w*\(\)$/.test(w)) { k++; continue; } // f()
    if (/^[({]+$/.test(w)) { k++; continue; }
    if (/^[({]/.test(w)) { ws = [...ws.slice(0, k), w.replace(/^[({]+/, ""), ...ws.slice(k + 1)]; continue; }
    if (/^[A-Za-z_]\w*=/.test(w) && k + 1 < ws.length) { k++; continue; } // VAR=x cmd
    break;
  }
  const resto = ws.slice(k);
  if (resto.length) resto[0] = path.basename(resto[0].replace(/^\\/, ""));
  return resto;
}

export function palabraComando(texto) {
  return nucleo(palabras(texto))[0] || "";
}

/**
 * Contexto de ejecución: variables conocidas y directorio actual virtual.
 * vars: nombre → array de valores posibles (null = desconocido).
 */
export function nuevoContexto(cwd) {
  return { cwd: cwd || null, vars: new Map() };
}

const TMP_MARCA = "/tmp/__tmpdir__";

/** Expande ~, $VAR, ${VAR}. Devuelve la lista de rutas posibles, o null si no se sabe. */
export function expandir(palabra, ctx, prof = 0) {
  if (prof > 8) return null;
  if (/\$\(|`/.test(palabra)) {
    // Única sustitución que sabemos resolver: un mktemp.
    if (/^\$\(\s*mktemp\b[^)]*\)$/.test(palabra)) return [TMP_MARCA + "/mktemp"];
    return null;
  }
  let p = palabra;
  if (p === "~" || p.startsWith("~/")) p = HOME + p.slice(1);
  const re = /(?<!\u0000)\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;
  const m = re.exec(p);
  if (!m) {
    // $1, $@, $?, ${x%…}: no sabemos qué valen → no se puede resolver.
    if (/(?<!\u0000)\$[\d@*#?!${-]/.test(p)) return null;
    return [p.replace(/\u0000/g, "")];
  }
  const nombre = m[1] || m[2];
  let valores;
  if (nombre === "HOME") valores = [HOME];
  else if (nombre === "TMPDIR") valores = [TMP_MARCA];
  else if (nombre === "PWD") valores = ctx.cwd ? [ctx.cwd] : null;
  else valores = ctx.vars.get(nombre) || null;
  if (!valores || valores.includes(null)) return null;
  const out = [];
  for (const v of valores) {
    const sub = expandir(p.slice(0, m.index) + v + p.slice(m.index + m[0].length), ctx, prof + 1);
    if (!sub) return null;
    out.push(...sub);
  }
  return out;
}

/** Registra lo que una sentencia cambia del contexto (asignaciones, cd, for). */
export function aplicar(ws, ctx) {
  let base = ws;
  if (["export", "local", "declare", "readonly", "typeset"].includes(ws[0])) base = ws.slice(1).filter((w) => !w.startsWith("-"));
  // Asignaciones sueltas (solo si toda la sentencia son asignaciones).
  if (base.length && base.every((w) => /^[A-Za-z_]\w*=/.test(w))) {
    for (const w of base) {
      const [, n, v] = /^([A-Za-z_]\w*)=(.*)$/s.exec(w);
      const r = expandir(v, ctx);
      const prev = ctx.vars.get(n);
      // Si ya tenía valor, acumular: cualquiera de los dos puede ser el vigente.
      ctx.vars.set(n, [...(prev || []), ...(r || [null])]);
    }
    return;
  }
  const n = nucleo(ws);
  if (n[0] === "cd" || n[0] === "pushd") {
    const destino = n[1] === undefined ? [HOME] : n[1] === "-" ? null : expandir(n[1], ctx);
    if (!destino || destino.length !== 1) { ctx.cwd = null; return; }
    ctx.cwd = path.isAbsolute(destino[0]) ? path.normalize(destino[0]) : ctx.cwd ? path.resolve(ctx.cwd, destino[0]) : null;
    return;
  }
  if (n[0] === "for" && n[2] === "in") {
    const vals = [];
    for (const w of n.slice(3)) {
      const r = expandir(w, ctx);
      if (!r || /[*?[]/.test(w)) { vals.push(null); break; }
      vals.push(...r);
    }
    ctx.vars.set(n[1], vals.length ? vals : [null]);
  }
}

/** Ruta absoluta (normalizada) de un argumento, o null si no se puede saber. */
export function absolutas(arg, ctx) {
  const r = expandir(arg, ctx);
  if (!r) return null;
  const out = [];
  for (const p of r) {
    if (path.isAbsolute(p)) out.push(path.normalize(p));
    else if (ctx.cwd) out.push(path.resolve(ctx.cwd, p));
    else return null;
  }
  return out;
}

export const enTemporal = (abs) => {
  const p = path.normalize(abs);
  if (p.startsWith("/tmp/") && p.split("/").filter(Boolean).length >= 2) return true;
  // Dentro (nunca igual) del TMPDIR real, si es una ruta absoluta de al menos dos niveles.
  return TMP_REAL.split("/").filter(Boolean).length >= 2 && p.startsWith(TMP_REAL + "/");
};

// ── Borrado recursivo ────────────────────────────────────────────────────────
// Artefactos regenerables: un segmento así en la ruta basta.
const ARTEFACTOS = new Set(["node_modules", "dist", "build", ".next", ".astro", ".cache", "__pycache__"]);

const borrableSinPreguntar = (abs) =>
  enTemporal(abs) ||
  (abs.startsWith(HOME + "/.cache/") && abs.length > (HOME + "/.cache/").length) ||
  abs.split("/").some((s) => ARTEFACTOS.has(s));

const RE_RM_R = /\brm\b[^|;&]*\s-(?:\w*[rR]|-recursive)/;

/**
 * ¿Hay un borrado recursivo que no podamos demostrar seguro?
 * Devuelve null si todo lo que borra está en temporales/artefactos, o un texto con
 * el objetivo dudoso. `cwd` = directorio desde el que se lanza el comando.
 */
export function borradoDudoso(cmd, cwd, ctx = nuevoContexto(cwd), prof = 0) {
  if (prof > 4) return "anidamiento demasiado profundo";
  if (!RE_RM_R.test(cmd)) {
    // Barato: sin rm recursivo en el texto, solo actualizamos el contexto.
    for (const t of trozos(cmd)) aplicar(palabras(t.texto), ctx);
    return null;
  }
  for (const t of trozos(cmd)) {
    // Código de otro lenguaje (python, node… por heredoc): su rm no es un rm de shell.
    if (t.origen === "otro") continue;
    if (t.origen === "remoto" && RE_RM_R.test(t.texto)) return "borrado recursivo en una máquina remota";
    const ws = palabras(t.texto);
    const n = nucleo(ws);
    const c = n[0];
    if (!c) { aplicar(ws, ctx); continue; }
    if (c === "trap" && n[1]) {
      const r = borradoDudoso(n[1].replace(/\u0000/g, ""), null, ctx, prof + 1);
      if (r) return r;
      continue;
    }
    if (["bash", "sh", "zsh", "dash", "eval"].includes(c)) {
      const iC = n.findIndex((w) => /^-\w*c$/.test(w));
      const codigo = c === "eval" ? n.slice(1).join(" ") : iC > 0 ? n[iC + 1] : null;
      if (codigo != null) {
        const r = borradoDudoso(codigo.replace(/\u0000/g, ""), ctx.cwd, ctx, prof + 1);
        if (r) return r;
        continue;
      }
    }
    if (!RE_RM_R.test(t.texto)) { aplicar(ws, ctx); continue; }
    // Aquí hay un rm recursivo en algún sitio de la sentencia.
    if (c === "ssh") return "borrado recursivo en una máquina remota";
    if (c === "xargs" || c === "find" || c === "parallel") return "borrado recursivo con objetivos generados al vuelo";
    // ¿Dónde empieza el rm? Como palabra suelta (rm, /bin/rm, `git rm`) es un comando,
    // vaya detrás de lo que vaya (f(){, timeout 5, env X=1…). Dentro de un argumento
    // citado (prosa, echo, gh --body…) no se ejecuta, salvo en una sustitución $(…).
    const k = n.findIndex((w, i) => /^\\?(\/\w+)*\/?rm$/.test(w) && !(i > 0 && n[i - 1] === "git" && n.includes("--cached")));
    if (k === -1) {
      if (t.sustitucion) return "borrado recursivo dentro de una sustitución $(…)";
      aplicar(ws, ctx);
      continue;
    }
    if (t.sustitucion) return "borrado recursivo con objetivo calculado por $(…)";
    let fin = false;
    let recursivo = false;
    const objetivos = [];
    for (const w of n.slice(k + 1)) {
      if (!fin && w === "--") { fin = true; continue; }
      if (!fin && w.startsWith("-") && w.length > 1) {
        if (/^-\w*[rR]/.test(w) || w === "--recursive") recursivo = true;
        continue;
      }
      if (/^\d*[<>]/.test(w) || w === "/dev/null") continue; // redirecciones (2>/dev/null)
      objetivos.push(w);
    }
    if (!recursivo) continue;
    for (const o of objetivos) {
      const abs = absolutas(o, ctx);
      if (!abs) return `no se puede resolver «${o}»`;
      const malo = abs.find((a) => !borrableSinPreguntar(a));
      if (malo) return malo;
    }
  }
  return null;
}

// ── Ficheros de secretos (.env) ──────────────────────────────────────────────
// `.env` o `.env.<sufijo>` como nombre de fichero.
const RE_ENV = /(?:^|[\s'"`=/(<>:,])(\.env(?:\.[A-Za-z0-9_-]+)*)(?=$|[\s'"`);|&<>,\\])/g;
// Plantillas sin secretos: el ÚLTIMO sufijo manda (.env.production.example es plantilla).
const PLANTILLA = /\.(example|sample|template|dist)$/i;

export function nombresEnv(texto) {
  const s = new Set();
  for (const m of texto.matchAll(RE_ENV)) if (!PLANTILLA.test(m[1])) s.add(m[1]);
  return [...s];
}
const esRutaEnv = (w) => !w.startsWith("-") && nombresEnv(w).length > 0 && /(^|\/)\.env(\.[\w-]+)*$/.test(w);

// Miran metadatos o cambian permisos: no vuelcan el contenido.
const SOLO_METADATOS = new Set([
  "stat", "du", "ls", "test", "[", "file", "cmp", "wc", "readlink", "realpath",
  "basename", "dirname", "chmod", "chown", "touch", "mkdir",
]);
const COPIAS = new Set(["cp", "mv", "install", "ln"]);

// Comando que `ssh [opciones] host …` ejecuta en remoto (sin redirecciones locales).
const SSH_CON_VALOR = new Set(["-o", "-p", "-i", "-l", "-F", "-J", "-L", "-R", "-D", "-b", "-c", "-E", "-e", "-m", "-O", "-Q", "-S", "-W", "-w", "-B"]);
function comandoRemoto(n) {
  let k = 1;
  while (k < n.length && n[k].startsWith("-")) k += SSH_CON_VALOR.has(n[k]) ? 2 : 1;
  const resto = n.slice(k + 1).filter((w) => !/^\d*[<>]/.test(w));
  return k < n.length && resto.length ? resto.join(" ").replace(/\u0000/g, "") : null;
}

// Destinos de redirección (> f, >>f, 2> f) entre las palabras.
function redirecciones(ws) {
  const out = [];
  ws.forEach((w, k) => {
    const m = /^\d*>>?(.*)$/.exec(w);
    if (m) out.push(m[1] || ws[k + 1] || "");
  });
  return out;
}

/**
 * ¿Hay alguna sentencia que pueda leer o machacar un .env real?
 * Devuelve null si no, o la lista de nombres implicados.
 * Solo para sesiones con humano delante: sin humano (GUARDIAS_SIN_HUMANO=1) el guardia
 * deniega cualquier mención y no se relaja nada.
 */
export function secretoDudoso(cmd, cwd, ctx = nuevoContexto(cwd), prof = 0) {
  if (prof > 4) return nombresEnv(cmd);
  for (const t of trozos(cmd)) {
    const nombres = nombresEnv(t.texto);
    if (nombres.length && t.origen !== "shell") return nombres; // python/node/remoto: estricto
    const ws = palabras(t.texto);
    if (!nombres.length) { aplicar(ws, ctx); continue; }
    if (t.sustitucion) return nombres;
    const n = nucleo(ws);
    const c = n[0] || "";
    if (c === "ssh") {
      const remoto = comandoRemoto(n);
      if (remoto == null) return nombres;
      const r = secretoDudoso(remoto, null, nuevoContexto(null), prof + 1);
      if (r) return r;
      continue;
    }
    if (["bash", "sh", "zsh", "eval"].includes(c)) {
      const iC = n.findIndex((w) => /^-\w*c$/.test(w));
      const codigo = c === "eval" ? n.slice(1).join(" ") : iC > 0 ? n[iC + 1] : null;
      if (codigo == null) return nombres;
      const r = secretoDudoso(codigo.replace(/\u0000/g, ""), ctx.cwd, ctx, prof + 1);
      if (r) return r;
      continue;
    }
    const rutas = n.filter(esRutaEnv).map((w) => w.replace(/^\d*>>?/, ""));
    const abs = rutas.map((w) => absolutas(w, ctx));
    const todoEnTemporal = abs.length > 0 && abs.every((a) => a && a.every(enTemporal)) &&
      redirecciones(n).every((r) => !nombresEnv(r).length || (absolutas(r, ctx) || ["/"]).every(enTemporal));
    if (todoEnTemporal && c !== "for") { aplicar(ws, ctx); continue; } // fixtures de prueba
    if (c === "for") { if (todoEnTemporal) { aplicar(ws, ctx); continue; } return nombres; }
    if (SOLO_METADATOS.has(c)) continue;
    if (c === "grep" || c === "rg" || c === "egrep") {
      const banderas = n.slice(1).filter((w) => w.startsWith("-"));
      const sinContenido = banderas.some((b) =>
        /^-[A-Za-z]*[clLq][A-Za-z]*$/.test(b) || /^--(count|files-with(out)?-match(es)?|quiet|silent)$/.test(b));
      if (sinContenido) continue;
      return nombres;
    }
    if (c === "echo" || c === "printf") {
      // Escribir/imprimir texto; solo cuenta si la salida va a un .env real.
      const destinos = redirecciones(n).filter((r) => nombresEnv(r).length);
      if (destinos.every((r) => (absolutas(r, ctx) || ["/"]).every(enTemporal))) continue;
      return nombres;
    }
    if (COPIAS.has(c)) {
      const args = n.slice(1).filter((w) => !w.startsWith("-") && !/^\d+$/.test(w));
      const destino = args[args.length - 1] || "";
      const absDest = absolutas(destino, ctx);
      const origenes = args.slice(0, -1);
      const destinoEsEnv = esRutaEnv(destino) && !(absDest && absDest.every(enTemporal));
      const sacaATemporal = origenes.some(esRutaEnv) && (!absDest || absDest.some(enTemporal));
      if (destinoEsEnv || sacaATemporal) return nombres;
      continue;
    }
    if (c === "git" && /^(check-ignore|status|ls-files)$/.test(n[1] || "")) continue;
    if (c === "git" && n[1] === "rm" && n.includes("--cached")) continue;
    return nombres;
  }
  return null;
}
