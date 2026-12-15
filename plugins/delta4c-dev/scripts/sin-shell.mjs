// Corre un comando configurado sin shell, para que un nombre de archivo nunca se interprete como código.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Separa un comando en argumentos: `a 'b c' && d` → [["a", "b c"], ["d"]].
 * Entiende comillas simples y dobles, y `&&`. Cualquier otro operador o expansión de shell es un error:
 * mejor avisar que pasarlo como si fuera un argumento más.
 */
export function separarComando(texto) {
  const comandos = [[]];
  let actual = null;
  const cerrar = () => {
    if (actual !== null) comandos.at(-1).push(actual);
    actual = null;
  };
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (c === "'" || c === '"') {
      actual ??= "";
      for (i++; i < texto.length && texto[i] !== c; i++) {
        if (c === '"' && texto[i] === "\\" && texto[i + 1] === '"') i++;
        actual += texto[i];
      }
      if (i >= texto.length) throw new Error(`falta cerrar una comilla (${c})`);
    } else if (/\s/.test(c)) {
      cerrar();
    } else if (c === "&" && texto[i + 1] === "&") {
      cerrar();
      comandos.push([]);
      i++;
    } else if (/[&|;<>`$]/.test(c)) {
      throw new Error(`corre sin shell y no admite \`${c}\` fuera de comillas; usá \`&&\` o mové el comando a un script`);
    } else {
      actual = (actual ?? "") + c;
    }
  }
  cerrar();
  if (comandos.some((args) => args.length === 0)) throw new Error("hay un comando vacío");
  return comandos;
}

/** En Windows, la ruta completa del programa según PATH y PATHEXT (spawn solo encuentra los .exe). */
function resolverEnWindows(programa, carpeta) {
  const extensiones = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const sufijos = extensiones.includes(path.extname(programa).toUpperCase()) ? [""] : extensiones;
  const carpetas = /[\\/]/.test(programa) ? [carpeta] : (process.env.PATH || "").split(";").filter(Boolean);
  for (const base of carpetas) {
    for (const sufijo of sufijos) {
      const candidato = path.resolve(base, programa + sufijo);
      if (existsSync(candidato)) return candidato;
    }
  }
  return programa;
}

const escaparCmd = (texto) => texto.replace(/[()[\]%!^"`<>&|;, *?]/g, "^$&");

/** Argumento para un .cmd/.bat. Se escapa dos veces: lo lee cmd.exe y, al expandir `%*`, lo vuelve a leer el .cmd. */
function argumentoCmd(arg) {
  const citado = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  return escaparCmd(escaparCmd(citado));
}

/** spawnSync sin shell. pnpm, npx y similares son .cmd en Windows, y esos solo los puede correr cmd.exe. */
export function correrSinShell([programa, ...args], opciones) {
  if (process.platform !== "win32") return spawnSync(programa, args, opciones);
  const ruta = resolverEnWindows(programa, opciones.cwd);
  if (!/\.(cmd|bat)$/i.test(ruta)) return spawnSync(ruta, args, opciones);
  const linea = [escaparCmd(ruta), ...args.map(argumentoCmd)].join(" ");
  return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${linea}"`], {
    ...opciones,
    windowsVerbatimArguments: true,
  });
}
