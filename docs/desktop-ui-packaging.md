# Empacotamento da UI Electron

O Electron consome a UI Angular de `helena-web-v3`; não existe uma segunda implementação
de frontend para distribuição desktop.

## Pipeline e caminhos

1. `npm run build:package` compila o daemon, chama `build:ui` com
   `--configuration production` e só então roda `electron-builder`.
2. `scripts/build-desktop-ui.mjs` resolve `../helena-web-v3` (ou `HELENA_WEB_DIR`),
   executa o `npm run build` desse checkout e usa o diretório Angular `www` (ou
   `HELENA_WEB_OUTPUT_PATH`).
3. O script verifica `index.html`, a base relativa `./`, referências a JS/CSS existentes e
   rejeita a página de desenvolvimento `/@vite/client`. Apaga somente
   `helena-client-v3/desktop-ui/dist`, recria essa saída gerada e copia os assets de `www`.
4. `electron/main.cjs` abre `desktop-ui/dist/index.html` com `BrowserWindow.loadFile()`.
   O `electron-builder` inclui `desktop-ui/dist/**/*` no `app.asar`.
5. Depois de empacotar, `scripts/verify-desktop-ui.mjs` compara o manifesto e os hashes de todos
   os assets do staging com o `app.asar`; no Linux também extrai o AppImage e repete a verificação
   dentro dele, sem exigir FUSE.

O build ID é o SHA-256 canônico da lista completa de caminhos, tamanhos e hashes dos assets.
`desktop-ui/dist/build-manifest.json` registra esse ID, revisão Git, estado dirty, configuração
e timestamp. O manifesto não contém variáveis de ambiente nem credenciais. O processo Electron
escreve o build ID no log de inicialização.

## Comandos e artefatos

```bash
npm run build:ui
npm run build:package
npm run verify:desktop-package
```

O `build:package` executa a verificação como etapa obrigatória. O AppImage Linux fica em
`helena-client-v3/release/Helena-<versão>.AppImage`; `release/linux-unpacked/resources/app.asar`
é a saída intermediária do Electron Builder. Não execute um AppImage com o mesmo nome encontrado
em outro checkout ou pasta de releases antigos. Compare o caminho e o build ID impresso pelo
empacotador/verificador.

`scripts/build-installer.mjs` também usa a compilação Angular de produção e a mesma verificação
antes de declarar o instalador concluído. Desenvolvimento permanece distinto: `npm start`
carrega o servidor Angular em `127.0.0.1:4200` via `loadURL()`, enquanto produção carrega
os assets empacotados por `loadFile()`.

## Diagnóstico do artefato antigo

Na auditoria de 2026-12-04, o AppImage corrente estava em
`helena-client-v3/release/Helena-0.1.0.AppImage`. O arquivo aberto anteriormente com o nome
`Helena-x86_64.AppImage` estava em `helena-web-v3/release/testing/linux/`, tinha data de
2026-11-27 e não continha manifesto de UI. Os dois nomes/caminhos identificam artefatos diferentes.
As instâncias antigas em execução foram preservadas; não foram encerradas nem apagadas.
