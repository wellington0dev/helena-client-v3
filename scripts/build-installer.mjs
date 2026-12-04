#!/usr/bin/env node
/**
 * Comando reproduzível para os instaladores desktop (AppImage / NSIS).
 *
 * Build de teste (`--testing`, padrão nos scripts npm) aponta o daemon para
 * https://api.helena.com.de. O arquivo versionado `src/backend-url.json` é
 * temporariamente substituído e SEMPRE restaurado em `finally`: a configuração
 * local de desenvolvimento permanece intacta.
 *
 * Não publica nada: apenas gera o binário em `release/`. Use
 * `npm run release:import` no backend para validar/publicar no catálogo.
 */
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTING_API = 'https://api.helena.com.de';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new Error(`Argumento desconhecido: ${token}`);
    const [key, inline] = token.slice(2).split('=', 2);
    if (['testing', 'allow-cross'].includes(key)) {
      args[key] = inline === undefined ? true : inline !== 'false';
      continue;
    }
    const value = inline ?? argv[++index];
    if (!value || value.startsWith('--')) throw new Error(`Valor ausente para --${key}`);
    args[key] = value;
  }
  return args;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const platform = args.platform;
  if (platform !== 'linux' && platform !== 'windows') {
    throw new Error('--platform deve ser linux (AppImage) ou windows (nsis).');
  }
  if (platform === 'windows' && process.platform !== 'win32' && !args['allow-cross']) {
    throw new Error(
      'NSIS .exe exige runner Windows (ou Wine+NSIS configurado). Este host não é compatível; ' +
        'rode em windows-latest com --allow-cross apenas se a toolchain estiver provada.',
    );
  }

  const testing = args.testing !== false;
  const backendUrl = args['backend-url'] ?? TESTING_API;
  if (!/^https?:\/\//.test(backendUrl)) throw new Error('--backend-url deve ser absoluta (http/https).');

  const configPath = path.join(root, 'src', 'backend-url.json');
  const original = testing ? await readFile(configPath) : null;
  try {
    if (testing) {
      await writeFile(configPath, `${JSON.stringify({ url: backendUrl }, null, 4)}\n`);
      console.log(`Build de teste: daemon apontado para ${backendUrl}`);
    } else {
      console.log('Build local: mantendo src/backend-url.json inalterado.');
    }

    run(process.execPath, ['scripts/build-desktop-daemon.mjs']);
    run(process.execPath, [
      'scripts/build-desktop-ui.mjs',
      '--configuration',
      'production',
    ]);

    const builder = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder');
    const target = platform === 'linux' ? ['--linux', 'AppImage'] : ['--win', 'nsis'];
    run(builder, target);
    run(process.execPath, [
      'scripts/verify-desktop-ui.mjs',
      '--platform',
      platform === 'windows' ? 'windows' : 'linux',
    ]);
  } finally {
    // Nunca deixar a URL de teste vazada para o desenvolvimento local.
    if (original !== null) await writeFile(configPath, original);
  }

  console.log(`\nInstalador gerado em ${path.join(root, 'release')}.`);
  console.log('Próximo passo: node helena-bk-v3/scripts/publish-installer.mjs --file <artefato> ...');
}

main().catch((error) => {
  console.error(`ERRO: ${error.message}`);
  process.exitCode = 1;
});
