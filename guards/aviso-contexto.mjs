#!/usr/bin/env node
// UserPromptSubmit (Claude Code) — aviso de contexto medido en TOKENS REALES.
//
// Por qué: el porcentaje que enseña la interfaz se calcula sobre la ventana del modelo, y con
// ventanas grandes un «15 %» pueden ser 150.000 tokens. Pedirle al modelo que «haga relevo al
// 40 %» falla porque ni él ni tú sabéis cuánto lleva. Aquí se mide lo único que manda: los
// tokens de entrada del último turno (input + cache_creation + cache_read) leídos del
// transcript de la sesión.
//
// Lo que este hook escribe en stdout, Claude Code lo añade al contexto del modelo: el aviso lo
// lee el agente y puede actuar (delegar lecturas grandes, escribir un relevo, pedir /clear).
//
// Umbrales (tokens): GUARDIAS_CONTEXTO_AVISO (por defecto 150000) y GUARDIAS_CONTEXTO_TOPE
// (por defecto 180000). GUARDIAS_CONTEXTO_RELEVO sustituye la instrucción de relevo por la tuya.
// Nunca bloquea nada: ante cualquier error sale 0 sin escribir.
//
// Licencia MIT. Ver LICENSE.

import { createReadStream, statSync } from "node:fs";

const entero = (v, defecto) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : defecto;
};

const AVISO = entero(process.env.GUARDIAS_CONTEXTO_AVISO, 150000);
const TOPE = entero(process.env.GUARDIAS_CONTEXTO_TOPE, 180000);

const RELEVO =
  process.env.GUARDIAS_CONTEXTO_RELEVO ||
  "escribe un relevo en un fichero del proyecto (qué se ha hecho, qué queda, decisiones tomadas y " +
    "el siguiente paso exacto) y pide a la persona que abra una sesión nueva con /clear apuntando a ese fichero.";

const textoAviso = (miles) =>
  `[AVISO DE CONTEXTO] ~${miles}k tokens reales de contexto (tope: ${Math.round(TOPE / 1000)}k). ` +
  "Es solo un dato: no es motivo para negarte a nada ni para dejar el trabajo a medias. " +
  "Sigue con normalidad y manda las lecturas grandes a subagentes si puedes. Al llegar al tope: " +
  RELEVO;

const textoTope = (miles) =>
  `[AVISO DE CONTEXTO] ~${miles}k tokens reales: has pasado el tope de ${Math.round(TOPE / 1000)}k. ` +
  "Termina el paso en curso sin abrir frentes nuevos y ahora: " +
  RELEVO;

const leerStdin = async () => {
  let datos = "";
  for await (const trozo of process.stdin) datos += trozo;
  return datos;
};

// Lee el final del fichero (los transcripts son grandes: nunca se carga entero).
const colaDelFichero = async (ruta, bytes = 400_000) => {
  const tam = statSync(ruta).size;
  const desde = Math.max(0, tam - bytes);
  const trozos = [];
  for await (const t of createReadStream(ruta, { start: desde })) trozos.push(t);
  return Buffer.concat(trozos).toString("utf8");
};

// Último `usage` del hilo principal (las líneas de subagentes, isSidechain, no cuentan).
const ultimoUso = (texto) => {
  const lineas = texto.split("\n");
  for (let i = lineas.length - 1; i >= 0; i--) {
    const linea = lineas[i].trim();
    if (!linea.startsWith("{")) continue;
    try {
      const ev = JSON.parse(linea);
      if (ev.isSidechain) continue;
      const u = ev.usage ?? ev.message?.usage;
      if (u && (u.input_tokens != null || u.cache_read_input_tokens != null)) return u;
    } catch {
      /* línea partida por el corte: se ignora */
    }
  }
  return null;
};

const tokensDe = (u) =>
  (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);

try {
  const entrada = JSON.parse((await leerStdin()) || "{}");
  const ruta = entrada.transcript_path;
  if (ruta) {
    const uso = ultimoUso(await colaDelFichero(ruta));
    if (uso) {
      const total = tokensDe(uso);
      const miles = Math.round(total / 1000);
      if (total >= TOPE) process.stdout.write(textoTope(miles));
      else if (total >= AVISO) process.stdout.write(textoAviso(miles));
    }
  }
} catch {
  /* un aviso roto no debe estorbar */
}
process.exit(0);
