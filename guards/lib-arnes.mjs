// Adaptador multi-arnés de los guardias (guard-consecuencia, guard-secretos).
// Un guardia lee UN payload y contesta UNA decisión; lo que cambia por arnés es la forma:
//   · Claude Code: stdin {tool_name:"Bash", tool_input:{command}, cwd}; respuesta
//     {hookSpecificOutput:{hookEventName:"PreToolUse", permissionDecision:"ask|deny", ...}}.
//   · Codex CLI: mismo payload PreToolUse (o tool_name exec_command/shell/…); respuesta igual,
//     pero `ask` no frena nada en Codex → se contesta `deny` con el motivo.
//   · Hermes Agent (hook de shell `pre_tool_call`): stdin {hook_event_name:"pre_tool_call",
//     tool_name:"terminal", tool_input:{command}, cwd, profile}; respuesta
//     {"action":"block","message"} (deniega) o {"action":"approve","message"} (pasa a la puerta
//     de aprobación humana de Hermes; sin humano delante, falla cerrada).
// Detección: flag `--arnes claude|codex|hermes`, la variable GUARDIAS_ARNES o la forma del payload.
// Un fallo propio NUNCA bloquea: sale 0 y deja una línea en el log de fallos
// (GUARDIAS_LOG o ~/.cache/guardias/fallos.log).
//
// Licencia MIT. Ver LICENSE.

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const HERRAMIENTAS_SHELL = new Set([
  "Bash", "terminal", "exec_command", "shell", "shell_command", "local_shell", "container.exec",
]);
// Herramientas de fichero con ruta explícita (Claude Code, Hermes) o parche (Codex).
// Solo las usa guard-secretos.
const HERRAMIENTAS_FICHERO = new Set([
  "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Grep",
  "read_file", "write_file", "patch", "apply_patch",
]);

const rutaLog = () =>
  process.env.GUARDIAS_LOG || path.join(homedir(), ".cache", "guardias", "fallos.log");

export const registrarFallo = (guardia, arnes, error) => {
  try {
    const ruta = rutaLog();
    mkdirSync(path.dirname(ruta), { recursive: true });
    const msg = String(error?.stack || error?.message || error).replace(/\s+/g, " ").slice(0, 300);
    appendFileSync(ruta, `${new Date().toISOString()} ${guardia} ${arnes || "?"} ${msg}\n`);
  } catch {
    // Ni el log puede frenar el trabajo.
  }
};

const leerStdin = async () => {
  let datos = "";
  for await (const trozo of process.stdin) datos += trozo;
  return datos;
};

const ARNESES = ["claude", "codex", "hermes"];

const flagArnes = () => {
  const i = process.argv.indexOf("--arnes");
  const v = i >= 0 ? String(process.argv[i + 1] || "").toLowerCase() : "";
  return ARNESES.includes(v) ? v : "";
};

const detectar = (e) => {
  const flag = flagArnes();
  if (flag) return flag;
  const env = String(process.env.GUARDIAS_ARNES || "").toLowerCase();
  if (ARNESES.includes(env)) return env;
  if (e.hook_event_name === "pre_tool_call" || e.tool_name === "terminal" || "profile" in e) return "hermes";
  if (e.tool_name !== "Bash" && HERRAMIENTAS_SHELL.has(e.tool_name)) return "codex";
  if (e.tool_name === "apply_patch") return "codex";
  return "claude";
};

const comandoDe = (inp) => {
  const c = inp.command ?? inp.cmd ?? "";
  return Array.isArray(c) ? c.join(" ") : String(c);
};

// Rutas que toca una herramienta de fichero: `path`/`file_path`/`notebook_path` o las de un
// parche de Codex.
const rutasDe = (inp) => {
  const rutas = [];
  for (const k of ["path", "file_path", "notebook_path"]) if (typeof inp[k] === "string") rutas.push(inp[k]);
  const parche = String(inp.command ?? inp.input ?? inp.patch ?? "");
  for (const m of parche.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) rutas.push(m[1].trim());
  return rutas;
};

// Lee y normaliza el payload. Devuelve null si no hay nada que opinar (stdin vacío).
// JSON roto → lanza: lo atrapa `guardar`, que lo registra y deja pasar.
export const leerEntrada = async () => {
  const crudo = await leerStdin();
  if (!crudo.trim()) return null;
  const entrada = JSON.parse(crudo);
  if (!entrada || typeof entrada !== "object") throw new Error("payload no es un objeto JSON");
  const inp = entrada.tool_input && typeof entrada.tool_input === "object" ? entrada.tool_input : {};
  const tool = String(entrada.tool_name ?? "");
  return {
    arnes: detectar(entrada),
    tool,
    esShell: HERRAMIENTAS_SHELL.has(tool),
    esFichero: HERRAMIENTAS_FICHERO.has(tool),
    comando: HERRAMIENTAS_SHELL.has(tool) ? comandoDe(inp) : "",
    rutas: HERRAMIENTAS_FICHERO.has(tool) ? rutasDe(inp) : [],
    cwd: entrada.cwd || process.cwd(),
    entrada,
  };
};

// Contesta con la forma del arnés y sale. decision: "ask" | "deny".
export const decidir = (arnes, decision, motivo) => {
  let salida;
  if (arnes === "hermes") {
    salida = { action: decision === "ask" ? "approve" : "block", message: motivo };
  } else {
    salida = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: arnes === "codex" ? "deny" : decision,
        permissionDecisionReason: motivo,
      },
    };
  }
  process.stdout.write(JSON.stringify(salida));
  process.exit(0);
};

// Envoltorio de todo guardia: cualquier excepción → log + exit 0.
export const guardar = async (nombre, fn) => {
  let arnes = flagArnes();
  try {
    await fn((a) => { arnes = a; });
  } catch (error) {
    registrarFallo(nombre, arnes, error);
  }
  process.exit(0);
};

// ¿Sesión sin humano delante? Entonces `ask` no tiene a quién preguntar: los guardias
// que lo necesiten deniegan. Se activa con GUARDIAS_SIN_HUMANO=1 (agentes en segundo plano,
// CI, `claude -p` desatendido…).
export const sinHumano = () => /^(1|true|si|sí|yes)$/i.test(String(process.env.GUARDIAS_SIN_HUMANO || ""));
