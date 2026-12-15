// Tests de los hooks: se ejecutan como los ejecuta Claude Code (JSON por stdin) sobre un repo git temporal.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");

function repo(config) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "d4c-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "inicio"]);
  if (config) {
    mkdirSync(path.join(dir, ".claude"), { recursive: true });
    writeFileSync(path.join(dir, ".claude", "delta4c.json"), JSON.stringify(config));
  }
  return dir;
}

function correr(script, entrada, args = [], env = {}) {
  const datos = mkdtempSync(path.join(os.tmpdir(), "d4c-datos-"));
  const r = spawnSync("node", [path.join(scripts, script), ...args], {
    input: JSON.stringify(entrada),
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PLUGIN_DATA: env.CLAUDE_PLUGIN_DATA || datos, ...env },
  });
  let json = null;
  try {
    json = r.stdout.trim() ? JSON.parse(r.stdout) : null;
  } catch {}
  return { codigo: r.status, json, stderr: r.stderr };
}

const decision = (r) => r.json?.hookSpecificOutput?.permissionDecision ?? "ninguna";

// ---------- proteger ----------

test("proteger: niega editar .env y permite .env.example", () => {
  const dir = repo();
  const env = correr("proteger.mjs", { cwd: dir, tool_name: "Write", tool_input: { file_path: path.join(dir, ".env") } });
  assert.equal(decision(env), "deny");
  const ejemplo = correr("proteger.mjs", { cwd: dir, tool_name: "Edit", tool_input: { file_path: path.join(dir, ".env.example") } });
  assert.equal(decision(ejemplo), "ninguna");
  const local = correr("proteger.mjs", { cwd: dir, tool_name: "Edit", tool_input: { file_path: "apps/web/.env.local" } });
  assert.equal(decision(local), "deny");
});

test("proteger: respeta los globs de protegidos", () => {
  const dir = repo({ protegidos: ["prisma/migrations/**", "src/*.generated.ts"] });
  const mig = correr("proteger.mjs", { cwd: dir, tool_name: "Edit", tool_input: { file_path: path.join(dir, "prisma/migrations/2026_x/migration.sql") } });
  assert.equal(decision(mig), "deny");
  const gen = correr("proteger.mjs", { cwd: dir, tool_name: "Write", tool_input: { file_path: path.join(dir, "src/api.generated.ts") } });
  assert.equal(decision(gen), "deny");
  const anidado = correr("proteger.mjs", { cwd: dir, tool_name: "Write", tool_input: { file_path: path.join(dir, "src/sub/api.generated.ts") } });
  assert.equal(decision(anidado), "ninguna", "* no cruza /");
  const normal = correr("proteger.mjs", { cwd: dir, tool_name: "Write", tool_input: { file_path: path.join(dir, "src/app.ts") } });
  assert.equal(decision(normal), "ninguna");
});

test("proteger: comandos peligrosos se niegan", () => {
  const dir = repo();
  const negados = [
    "git push --force origin main",
    "git push -f",
    "git push -uf origin rama",
    "git push origin +main",
    "git commit -m x --no-verify",
    "LEFTHOOK=0 git commit -m x",
    "HUSKY=0 git push",
    'PERMITIR_TESTS="porque si" git commit -m x',
    "rm -rf /",
    "rm -rf ~",
    "cd x && rm -fr $HOME",
    "cat .env",
    "tail -n 5 apps/api/.env.production",
  ];
  for (const command of negados) {
    const r = correr("proteger.mjs", { cwd: dir, tool_name: "Bash", tool_input: { command } });
    assert.equal(decision(r), "deny", command);
  }
});

test("proteger: comandos normales pasan", () => {
  const dir = repo();
  const permitidos = [
    "git push --force-with-lease origin rama",
    "git push -u origin rama",
    "git push --follow-tags",
    "git commit -m 'arregla el flujo --no-verify no'",
    "rm -rf node_modules",
    "rm -rf ./dist/",
    "cat .env.example",
    "pnpm test",
    "grep -r ENV_VAR src/",
  ];
  for (const command of permitidos) {
    const r = correr("proteger.mjs", { cwd: dir, tool_name: "Bash", tool_input: { command } });
    assert.equal(decision(r), "ninguna", command);
  }
});

// ---------- acotar-tests ----------

test("acotar-tests: apagado por defecto", () => {
  const dir = repo();
  const r = correr("acotar-tests.mjs", { cwd: dir, tool_name: "Bash", tool_input: { command: "pnpm test" } });
  assert.equal(r.json, null);
});

test("acotar-tests: reescribe solo comandos de test simples y conserva el exit code", () => {
  const dir = repo({ acotarSalidaTests: 50 });
  const r = correr("acotar-tests.mjs", { cwd: dir, tool_name: "Bash", tool_input: { command: "pnpm test", description: "x" } });
  const nuevo = r.json.hookSpecificOutput.updatedInput;
  assert.equal(nuevo.command, "set -o pipefail; pnpm test 2>&1 | tail -n 50");
  assert.equal(nuevo.description, "x");
  for (const command of ["pnpm test && rm x", "npm run build", "echo $(pnpm test)", "pnpm test > out.txt"]) {
    const s = correr("acotar-tests.mjs", { cwd: dir, tool_name: "Bash", tool_input: { command } });
    assert.equal(s.json, null, command);
  }
  const falla = spawnSync("bash", ["-c", "set -o pipefail; (echo fallo; exit 3) 2>&1 | tail -n 50"]);
  assert.equal(falla.status, 3);
});

// ---------- post-edicion ----------

test("post-edicion: avisa a Claude cuando el chequeo del archivo falla", () => {
  const dir = repo({
    chequeoRapido: [{ extensiones: ["ts"], comando: "node sin-any.mjs {archivo}" }],
  });
  writeFileSync(
    path.join(dir, "sin-any.mjs"),
    "import { readFileSync } from 'node:fs';\nif (/any/.test(readFileSync(process.argv[2], 'utf8'))) { console.log('no uses any'); process.exit(1); }\n",
  );
  writeFileSync(path.join(dir, "malo.ts"), "let x: any = 1;\n");
  writeFileSync(path.join(dir, "bueno.ts"), "let x = 1;\n");
  writeFileSync(path.join(dir, "notas.md"), "any\n");
  const malo = correr("post-edicion.mjs", { cwd: dir, tool_name: "Edit", tool_input: { file_path: path.join(dir, "malo.ts") } });
  assert.equal(malo.codigo, 2);
  assert.match(malo.stderr, /no uses any/);
  const bueno = correr("post-edicion.mjs", { cwd: dir, tool_name: "Edit", tool_input: { file_path: path.join(dir, "bueno.ts") } });
  assert.equal(bueno.codigo, 0);
  const md = correr("post-edicion.mjs", { cwd: dir, tool_name: "Edit", tool_input: { file_path: path.join(dir, "notas.md") } });
  assert.equal(md.codigo, 0, "extensión no configurada");
});

test("post-edicion: rutas con espacios y comillas llegan como un solo argumento", () => {
  const dir = repo({ chequeoRapido: [{ extensiones: ["ts"], comando: "test -f {archivo}" }] });
  const nombre = "carpeta con espacio/it's.ts";
  mkdirSync(path.join(dir, "carpeta con espacio"));
  writeFileSync(path.join(dir, nombre), "ok\n");
  const r = correr("post-edicion.mjs", { cwd: dir, tool_name: "Write", tool_input: { file_path: path.join(dir, nombre) } });
  assert.equal(r.codigo, 0, r.stderr);
});

/** Repo con un chequeo que anota sus argumentos, uno por línea JSON, en args.txt. */
function repoQueAnotaArgs(comando) {
  const dir = repo({ chequeoRapido: [{ comando }] });
  writeFileSync(path.join(dir, "anotar.mjs"), "import fs from 'node:fs';\nfs.appendFileSync('args.txt', JSON.stringify(process.argv.slice(2)) + '\\n');\n");
  const editar = (nombre) => {
    writeFileSync(path.join(dir, nombre), "x");
    const r = correr("post-edicion.mjs", { cwd: dir, tool_name: "Write", tool_input: { file_path: path.join(dir, nombre) } });
    const args = existsSync(path.join(dir, "args.txt")) ? readFileSync(path.join(dir, "args.txt"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
    return { r, args };
  };
  return { dir, editar };
}

// Válidos también en Windows, donde un nombre no puede llevar | < > " ? *
const NOMBRE_HOSTIL = "a&mkdir pwned&$(mkdir pwned2);%PATH%^!'b$&.ts";

test("post-edicion: un nombre de archivo con metacaracteres no se ejecuta", () => {
  const { dir, editar } = repoQueAnotaArgs("node anotar.mjs --regla 'con espacio' {archivo}");
  const { r, args } = editar(NOMBRE_HOSTIL);
  assert.equal(existsSync(path.join(dir, "pwned")), false, "ejecutó parte del nombre");
  assert.equal(existsSync(path.join(dir, "pwned2")), false, "ejecutó parte del nombre");
  assert.equal(r.codigo, 0, r.stderr);
  assert.deepEqual(args, [["--regla", "con espacio", NOMBRE_HOSTIL]]);
});

test("post-edicion: en Windows, tampoco a través de un lanzador .cmd (pnpm, npx)", { skip: process.platform !== "win32" }, () => {
  // Una comilla suelta en un argumento previo no puede desarmar el escapado del nombre.
  const { dir, editar } = repoQueAnotaArgs(`./lanzador --regla 'una " suelta' {archivo}`);
  writeFileSync(path.join(dir, "lanzador.cmd"), '@echo off\r\nnode "%~dp0anotar.mjs" %*\r\n');
  const { r, args } = editar(NOMBRE_HOSTIL);
  assert.equal(existsSync(path.join(dir, "pwned")), false, "ejecutó parte del nombre");
  assert.equal(r.codigo, 0, r.stderr);
  assert.deepEqual(args, [["--regla", 'una " suelta', NOMBRE_HOSTIL]]);
});

test("post-edicion: && encadena y corta en la primera falla; otros operadores se rechazan con aviso", () => {
  const encadena = repoQueAnotaArgs("node anotar.mjs uno {archivo} && node anotar.mjs dos {archivo}").editar("a.ts");
  assert.equal(encadena.r.codigo, 0, encadena.r.stderr);
  assert.deepEqual(encadena.args, [["uno", "a.ts"], ["dos", "a.ts"]]);

  const corta = repoQueAnotaArgs("node -e 'process.exit(4)' && node anotar.mjs dos").editar("a.ts");
  assert.equal(corta.r.codigo, 2);
  assert.match(corta.r.stderr, /exit 4/);
  assert.deepEqual(corta.args, []);

  const tuberia = repoQueAnotaArgs("node anotar.mjs {archivo} | cat").editar("a.ts");
  assert.equal(tuberia.r.codigo, 2);
  assert.match(tuberia.r.stderr, /chequeoRapido.*sin shell/);
  assert.deepEqual(tuberia.args, [], "no corre a medias");
});

// ---------- compuerta ----------

test("compuerta: sin cambios no verifica; con cambios bloquea hasta que pasa", () => {
  const dir = repo({ verificar: ["test ! -f roto.txt"] });
  const datos = mkdtempSync(path.join(os.tmpdir(), "d4c-datos-"));
  const env = { CLAUDE_PLUGIN_DATA: datos };
  const base = { cwd: dir, session_id: "s1" };

  assert.equal(correr("compuerta.mjs", base, ["inicio"], env).codigo, 0);
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 0, "sin cambios");

  writeFileSync(path.join(dir, "roto.txt"), "x");
  const bloqueo = correr("compuerta.mjs", base, ["fin"], env);
  assert.equal(bloqueo.codigo, 2);
  assert.match(bloqueo.stderr, /Compuerta \(verificación\)/);

  writeFileSync(path.join(dir, "docs.md"), "solo docs");
  execFileSync("rm", [path.join(dir, "roto.txt")]);
  writeFileSync(path.join(dir, "arreglo.ts"), "ok");
  assert.equal(correr("compuerta.mjs", { ...base, stop_hook_active: true }, ["fin"], env).codigo, 0, "pasa");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 0, "ya verificado");
});

test("compuerta: cambios solo en docs no la disparan", () => {
  const dir = repo({ verificar: ["exit 1"] });
  const datos = mkdtempSync(path.join(os.tmpdir(), "d4c-datos-"));
  const env = { CLAUDE_PLUGIN_DATA: datos };
  const base = { cwd: dir, session_id: "s2" };
  correr("compuerta.mjs", base, ["inicio"], env);
  mkdirSync(path.join(dir, "docs"));
  writeFileSync(path.join(dir, "docs", "plan.md"), "x");
  writeFileSync(path.join(dir, "README.md"), "x");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 0);
});

test("compuerta: suelta con aviso tras los reintentos y no pisa la base al compactar", () => {
  const dir = repo({ verificar: ["exit 1"], reintentosCompuerta: 2 });
  const datos = mkdtempSync(path.join(os.tmpdir(), "d4c-datos-"));
  const env = { CLAUDE_PLUGIN_DATA: datos };
  const base = { cwd: dir, session_id: "s3" };
  correr("compuerta.mjs", base, ["inicio"], env);
  writeFileSync(path.join(dir, "a.ts"), "x");
  correr("compuerta.mjs", base, ["inicio"], env); // SessionStart tras /compact: no debe adoptar el cambio como base
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 2);
  assert.equal(correr("compuerta.mjs", { ...base, stop_hook_active: true }, ["fin"], env).codigo, 2);
  const suelta = correr("compuerta.mjs", { ...base, stop_hook_active: true }, ["fin"], env);
  assert.equal(suelta.codigo, 0);
  assert.match(suelta.json.systemMessage, /NO está verificado/);
});

test("compuerta: apagada sin configuración o con DELTA4C_SIN_COMPUERTA", () => {
  const sinConfig = repo();
  writeFileSync(path.join(sinConfig, "a.ts"), "x");
  assert.equal(correr("compuerta.mjs", { cwd: sinConfig, session_id: "s4" }, ["fin"]).codigo, 0);
  const conConfig = repo({ verificar: ["exit 1"] });
  writeFileSync(path.join(conConfig, "a.ts"), "x");
  assert.equal(correr("compuerta.mjs", { cwd: conConfig, session_id: "s5" }, ["fin"], { DELTA4C_SIN_COMPUERTA: "1" }).codigo, 0);
});

// ---------- v0.2: e2e y revisión obligatoria ----------

function sesion(config, id) {
  const dir = repo(config);
  const datos = mkdtempSync(path.join(os.tmpdir(), "d4c-datos-"));
  const env = { CLAUDE_PLUGIN_DATA: datos };
  const base = { cwd: dir, session_id: id };
  correr("compuerta.mjs", base, ["inicio"], env);
  return { dir, env, base };
}

test("compuerta e2e: corre solo cuando los cambios tocan un disparador", () => {
  const { dir, env, base } = sesion({ verificar: ["true"], verificarE2E: ["exit 7"], disparadoresE2E: ["src/ui/**"] }, "e1");
  mkdirSync(path.join(dir, "src", "ui"), { recursive: true });
  writeFileSync(path.join(dir, "src", "logica.ts"), "x");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 0, "no toca UI");
  writeFileSync(path.join(dir, "src", "ui", "Boton.tsx"), "x");
  const r = correr("compuerta.mjs", base, ["fin"], env);
  assert.equal(r.codigo, 2);
  assert.match(r.stderr, /Compuerta \(e2e\)/);
});

test("compuerta e2e: detecta cambios ya commiteados en la sesión", () => {
  const { dir, env, base } = sesion({ verificarE2E: ["exit 1"], disparadoresE2E: ["**/*.tsx"] }, "e2");
  writeFileSync(path.join(dir, "Pantalla.tsx"), "x");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "pantalla"]);
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 2);
});

test("revisión obligatoria: exige revisión en cambios grandes y la acepta una vez registrada", () => {
  const { dir, env, base } = sesion({ verificar: ["true"], revisionObligatoria: { minLineas: 10 } }, "r1");
  writeFileSync(path.join(dir, "chico.ts"), "a\nb\n");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 0, "cambio chico no exige revisión");

  writeFileSync(path.join(dir, "grande.ts"), Array.from({ length: 30 }, (_, i) => `linea ${i}`).join("\n"));
  const r = correr("compuerta.mjs", base, ["fin"], env);
  assert.equal(r.codigo, 2);
  assert.match(r.stderr, /delta4c-dev:revision/);
  assert.match(r.stderr, /marcar-revision\.mjs/);

  const marca = spawnSync("node", [path.join(scripts, "marcar-revision.mjs")], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(marca.status, 0, marca.stderr);
  assert.match(marca.stdout, /revisión registrada/);
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 0, "revisada");

  writeFileSync(path.join(dir, "grande.ts"), Array.from({ length: 30 }, (_, i) => `linea ${i}`).join("\n") + "\nfix\n");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 0, "un arreglo chico después de revisar no exige otra revisión");

  writeFileSync(path.join(dir, "otro.ts"), Array.from({ length: 20 }, (_, i) => `nuevo ${i}`).join("\n"));
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 2, "otro cambio grande vuelve a exigirla");
});

test("revisión obligatoria: funciona sin `verificar` y la verificación fallida tiene prioridad", () => {
  const solo = sesion({ revisionObligatoria: true }, "r2");
  writeFileSync(path.join(solo.dir, "a.ts"), Array.from({ length: 50 }, () => "x").join("\n"));
  assert.match(correr("compuerta.mjs", solo.base, ["fin"], solo.env).stderr, /revisión/);

  const ambas = sesion({ verificar: ["exit 1"], revisionObligatoria: true }, "r3");
  writeFileSync(path.join(ambas.dir, "a.ts"), Array.from({ length: 50 }, () => "x").join("\n"));
  assert.match(correr("compuerta.mjs", ambas.base, ["fin"], ambas.env).stderr, /Compuerta \(verificación\)/);
});

// ---------- v0.2.1: qué cuenta como código para la compuerta ----------

test("compuerta: la configuración local de Claude no la dispara", () => {
  const { dir, env, base } = sesion({ verificar: ["exit 1"] }, "c1");
  for (const carpeta of [dir, path.join(dir, "apps", "web")]) {
    mkdirSync(path.join(carpeta, ".claude"), { recursive: true });
    writeFileSync(path.join(carpeta, ".claude", "launch.json"), "{}");
    writeFileSync(path.join(carpeta, ".claude", "settings.local.json"), "{}");
  }
  const r = correr("compuerta.mjs", base, ["fin"], env);
  assert.equal(r.codigo, 0, r.stderr);
});

test("compuerta: el resto de .claude/ (compuerta, permisos, hooks) sigue contando", () => {
  for (const archivo of ["delta4c.local.json", "settings.json", "hooks/propio.mjs"]) {
    const { dir, env, base } = sesion({ verificar: ["exit 1"] }, "c2");
    mkdirSync(path.join(dir, ".claude", "hooks"), { recursive: true });
    writeFileSync(path.join(dir, ".claude", archivo), "{}");
    assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 2, archivo);
  }
});

test("compuerta: ignorarEnCompuerta se suma a los defaults", () => {
  const { dir, env, base } = sesion({ verificar: ["exit 1"], ignorarEnCompuerta: ["disenio/**"] }, "c3");
  for (const carpeta of ["disenio", "docs"]) mkdirSync(path.join(dir, carpeta));
  writeFileSync(path.join(dir, "disenio", "logo.svg"), "x");
  writeFileSync(path.join(dir, "docs", "plan.txt"), "x");
  writeFileSync(path.join(dir, "NOTAS.md"), "x");
  writeFileSync(path.join(dir, ".claude", "launch.json"), "{}");
  const r = correr("compuerta.mjs", base, ["fin"], env);
  assert.equal(r.codigo, 0, r.stderr);
  writeFileSync(path.join(dir, "a.ts"), "x");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 2, "el código sigue contando");
});

// ---------- v0.2.1: requisitos del entorno ----------

/** Verificación que deja rastro en la carpeta de datos (fuera del repo, para no cambiar la huella) y falla. */
function verificacionQueFalla() {
  const rastro = path.join(mkdtempSync(path.join(os.tmpdir(), "d4c-rastro-")), "corrio.txt").replaceAll("\\", "/");
  return { rastro, comando: `node -e "require('fs').writeFileSync('${rastro}', 'x'); process.exit(1)"` };
}

test("requisitosCompuerta: si falta uno, no verifica ni bloquea y avisa que NO quedó verificado", () => {
  const { rastro, comando } = verificacionQueFalla();
  const { dir, env, base } = sesion({ verificar: [comando], requisitosCompuerta: ["exit 0", "exit 3"] }, "q1");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).json, null, "sin cambios no avisa");
  writeFileSync(path.join(dir, "a.ts"), "x");
  for (const vez of ["primera", "segunda"]) {
    const r = correr("compuerta.mjs", base, ["fin"], env);
    assert.equal(r.codigo, 0, r.stderr);
    assert.match(r.json?.systemMessage ?? "", /NO verificado: falta `exit 3`/, `${vez} vez: no se da por verificado`);
  }
  assert.equal(existsSync(rastro), false, "la verificación no corre");
});

test("requisitosCompuerta: con el entorno listo, los tests que fallan siguen bloqueando", () => {
  const { rastro, comando } = verificacionQueFalla();
  const { dir, env, base } = sesion({ verificar: [comando], requisitosCompuerta: ["exit 0"] }, "q2");
  writeFileSync(path.join(dir, "a.ts"), "x");
  const r = correr("compuerta.mjs", base, ["fin"], env);
  assert.equal(r.codigo, 2);
  assert.match(r.stderr, /Compuerta \(verificación\)/);
  assert.equal(existsSync(rastro), true);
});

test("requisitosCompuerta: cuando el entorno vuelve, verifica lo que había quedado pendiente", () => {
  const entorno = path.join(mkdtempSync(path.join(os.tmpdir(), "d4c-entorno-")), "base-prendida").replaceAll("\\", "/");
  const requisito = `node -e "process.exit(require('fs').existsSync('${entorno}') ? 0 : 1)"`;
  const { dir, env, base } = sesion({ verificar: ["exit 1"], requisitosCompuerta: [requisito] }, "q3");
  writeFileSync(path.join(dir, "a.ts"), "x");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 0, "apagado");
  writeFileSync(entorno, "");
  assert.equal(correr("compuerta.mjs", base, ["fin"], env).codigo, 2, "prendido: verifica y bloquea");
});

test("requisitosCompuerta: cubre los e2e, y no se mira si no hay nada para correr", () => {
  const config = { verificarE2E: ["exit 7"], disparadoresE2E: ["ui/**"], requisitosCompuerta: ["exit 3"], revisionObligatoria: { minLineas: 10 } };
  const { dir, env, base } = sesion(config, "q4");
  writeFileSync(path.join(dir, "logica.ts"), "x\n".repeat(30));
  assert.match(correr("compuerta.mjs", base, ["fin"], env).stderr, /Compuerta \(revisión\)/, "sin e2e que correr, la revisión se exige igual");
  mkdirSync(path.join(dir, "ui"));
  writeFileSync(path.join(dir, "ui", "Boton.tsx"), "x");
  const r = correr("compuerta.mjs", base, ["fin"], env);
  assert.equal(r.codigo, 0, r.stderr);
  assert.match(r.json.systemMessage, /NO verificado/);
  assert.match(r.json.systemMessage, /revisión/, "avisa que la revisión tampoco se controló");
});

// ---------- status line ----------

test("statusline: muestra modelo, contexto, costo y avisa cerca del límite", () => {
  const r = spawnSync("node", [path.join(scripts, "statusline.mjs")], {
    input: JSON.stringify({ model: { display_name: "Sonnet" }, context_window: { used_percentage: 75.4 }, cost: { total_cost_usd: 1.234 }, cwd: os.tmpdir() }),
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[Sonnet\]/);
  assert.match(r.stdout, /75%/);
  assert.match(r.stdout, /\/clear o \/compact/);
  assert.match(r.stdout, /US\$1\.23/);
  const vacio = spawnSync("node", [path.join(scripts, "statusline.mjs")], { input: "", encoding: "utf8" });
  assert.equal(vacio.status, 0, "no rompe sin datos");
});
