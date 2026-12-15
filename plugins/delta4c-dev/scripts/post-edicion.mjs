// PostToolUse (Edit|Write): chequeo rápido del archivo recién editado (formato, lint, tipos).
// Se configura en .claude/delta4c.json con "chequeoRapido": [{ "extensiones": ["ts","tsx"], "comando": "… {archivo}" }].
// Corre sin shell y la ruta va como un argumento: un nombre de archivo nunca se ejecuta.
// Si el chequeo falla, Claude ve el error al instante (exit 2) y lo corrige antes de seguir.
import { existsSync } from "node:fs";
import path from "node:path";
import { leerConfig, leerEntrada, raizProyecto, rutaRelativa, ultimasLineas } from "./lib.mjs";
import { correrSinShell, separarComando } from "./sin-shell.mjs";

const entrada = await leerEntrada();
const ruta = entrada.tool_input?.file_path;
if (!ruta) process.exit(0);

const raiz = raizProyecto(entrada);
const config = leerConfig(raiz);
const chequeos = Array.isArray(config.chequeoRapido) ? config.chequeoRapido : [];
if (chequeos.length === 0) process.exit(0);

const rutaRel = rutaRelativa(raiz, ruta);
if (rutaRel.startsWith("..") || !existsSync(path.join(raiz, rutaRel))) process.exit(0);
const extension = path.posix.extname(rutaRel).slice(1).toLowerCase();

const fallas = [];
for (const chequeo of chequeos) {
  const extensiones = (chequeo.extensiones || []).map((e) => String(e).replace(/^\./, "").toLowerCase());
  if (!chequeo.comando || (extensiones.length > 0 && !extensiones.includes(extension))) continue;
  let comandos;
  try {
    comandos = separarComando(chequeo.comando);
  } catch (error) {
    fallas.push(`chequeoRapido en .claude/delta4c.json, \`${chequeo.comando}\`: ${error.message}. Es un problema de configuración, no de este archivo.`);
    continue;
  }
  for (const partes of comandos) {
    const args = partes.map((parte) => parte.replaceAll("{archivo}", () => rutaRel));
    const resultado = correrSinShell(args, {
      cwd: raiz,
      encoding: "utf8",
      timeout: (chequeo.timeoutSegundos || 90) * 1000,
    });
    if (resultado.status !== 0) {
      const salida = `${resultado.stdout || ""}${resultado.stderr || ""}` || String(resultado.error || "sin salida");
      const motivo = resultado.status ?? resultado.error?.code ?? "timeout";
      fallas.push(`\`${args.join(" ")}\` falló (exit ${motivo}):\n${ultimasLineas(salida, 40)}`);
      break;
    }
  }
}

if (fallas.length > 0) {
  process.stderr.write(`Chequeo rápido de ${rutaRel}:\n\n${fallas.join("\n\n")}\n\nCorregilo antes de seguir.\n`);
  process.exit(2);
}
process.exit(0);
