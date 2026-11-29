#!/usr/bin/env node
// PreToolUse / pre_tool_call (Claude Code, Codex, Hermes) — guardia de ficheros de secretos (.env reales).
//
// Por qué: una regla de permisos del tipo «no leas .env» suele cubrir la herramienta de
// lectura y los lectores de shell conocidos (cat, head…). Un intérprete (`node -e`,
// `python -c`, `perl`…) la atraviesa sin despeinarse. Este guardia mira el COMANDO
// entero, no el lector.
//
// Regla: si un comando de shell (o una herramienta de fichero) nombra un `.env` real
// (`.env`, `.env.local`, `.env.production`…):
//   · con humano delante → PREGUNTA, salvo lo que no puede volcar el contenido
//     (stat, ls, grep -c, una mención dentro de un heredoc o un echo, fixtures en /tmp…);
//   · sin humano (GUARDIAS_SIN_HUMANO=1) → DENIEGA cualquier mención.
// Las plantillas sin secretos (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`) pasan.
//
// Ante cualquier error interno: sale 0 sin opinar y deja una línea en el log de fallos.
// Licencia MIT. Ver LICENSE.

import path from "node:path";
import { decidir, guardar, leerEntrada, sinHumano } from "./lib-arnes.mjs";

// Plantillas sin secretos: manda el último sufijo (.env.production.example es plantilla).
const esPlantilla = (n) => /\.(example|sample|template|dist)$/i.test(n);

// `.env` o `.env.<sufijo>` como nombre de fichero: delante, inicio o un separador
// de ruta/shell; detrás, fin o un separador. Así `process.env.X`, `dotenv` o
// `.environment` no cuentan.
const RE_ENV = /(?:^|[\s'"`=/(<>:,])(\.env(?:\.[A-Za-z0-9_-]+)*)(?=$|[\s'"`);|&<>,\\])/g;

const ficherosSecretos = (comando) => {
  const encontrados = new Set();
  for (const m of comando.matchAll(RE_ENV)) {
    if (!esPlantilla(m[1])) encontrados.add(m[1]);
  }
  return [...encontrados];
};

// Operaciones que nombran el fichero sin leer ni escribir su contenido.
const RE_INOFENSIVO = /^\s*(git\s+(check-ignore|status|ls-files|rm\s+--cached)|ls|test\s+-[efs]|\[\s+-[efs])\b/;

await guardar("guard-secretos", async (fijarArnes) => {
  const { secretoDudoso } = await import("./lib-shell.mjs");
  const e = await leerEntrada();
  if (!e) return;
  fijarArnes(e.arnes);
  const motivoDeny = (nombres) =>
    `GUARDIA DE SECRETOS: la acción toca ${nombres}, que puede llevar secretos. ` +
    "En una sesión sin humano delante no se leen ni se escriben .env reales " +
    "(ni con cat, ni con node -e, ni con python). Las plantillas (.env.example) sí se pueden tocar. " +
    "Si de verdad hace falta, déjalo indicado en tu informe y que lo haga una persona.";
  const motivoAsk = (nombres, quien) =>
    `GUARDIA DE SECRETOS: ${quien} toca ${nombres}, que puede llevar secretos. ` +
    "Confirma solo si no va a volcar su contenido a la conversación.";

  // Herramientas de fichero: el nombre del fichero es lo único que importa.
  if (e.esFichero) {
    const reales = e.rutas.map((r) => path.basename(r)).filter((n) => ficherosSecretos(n).length);
    if (!reales.length) return;
    const nombres = [...new Set(reales)].join(", ");
    if (sinHumano()) decidir(e.arnes, "deny", motivoDeny(nombres));
    decidir(e.arnes, "ask", motivoAsk(nombres, `la herramienta ${e.tool}`));
  }
  if (!e.esShell) return;

  const comando = e.comando;
  const trozos = comando.split(/&&|\|\||;|\n/).map((t) => t.trim()).filter(Boolean);
  const peligrosos = trozos.filter((t) => ficherosSecretos(t).length && !RE_INOFENSIVO.test(t));
  if (!peligrosos.length) return;
  const nombres = [...new Set(peligrosos.flatMap(ficherosSecretos))].join(", ");
  if (sinHumano()) decidir(e.arnes, "deny", motivoDeny(nombres));
  // Con humano delante, análisis fino: metadatos (stat, ls, du), grep -c/-l, menciones en
  // prosa (heredocs a cat, echo) y fixtures en temporales no preguntan. Lo que pueda volcar
  // o machacar un .env real, sí.
  const dudosos = secretoDudoso(comando, e.cwd);
  if (!dudosos) return;
  decidir(e.arnes, "ask", motivoAsk(dudosos.join(", "), "el comando"));
});
