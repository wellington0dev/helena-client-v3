# Helena v3 — auditoria de paridade do Client desktop

**Escopo:** comparação do Client Node/Electron anterior com `helena-client-v3` e a
interface Angular compartilhada (`helena-web-v3`). O daemon continua no Client;
Electron não recebe Node no renderer. Esta matriz descreve o que existe e a
evidência executada, não presume paridade por compilação.

**Estados:** `validado` = caminho ou contrato coberto por teste executado;
`parcial` = implementação atual sem validação completa ponta a ponta;
`não validado` = falta evidência real segura; `fora da UI` = o recurso continua
no daemon/agente, mas não existe controle genérico na UI.

| Capacidade | Client anterior | Interface/serviço atual | Contrato/caminho | Permissões | Estado e evidência | Pendências |
|---|---|---|---|---|---|---|
| Bootstrap e daemon | Processo Node inicia Express, canais e agente | Electron Main inicia/reusa daemon empacotado | Main → `dist-desktop/daemon.mjs`; health e capabilities loopback | Token local; lock do daemon | Validado; smoke AppImage leu status e confirmou porta/API ausentes após encerrar o perfil criado pelo teste | Reuso de daemon existente validado por código e teste de lock; o daemon preexistente não foi encerrado |
| Segurança de renderer | CLI sem renderer Electron | Angular em sandbox; preload restrito | `contextBridge` → IPC Main → API loopback autenticada | Origem do frame principal; token nunca no renderer | Validado por `electron/*.test.cjs` (4 testes) e typecheck | Teste real no AppImage após rebuild |
| API de backend | Client chama API com sessão guardada no daemon | Angular HttpInterceptor usa bridge somente no Electron | `/v1/backend/*` → `session.authedFetch` | Token local IPC + JWT guardado no daemon | Parcial; testes de sessão/proxy cobrem fluxo com fetch de teste | Não executar mutações reais no backend no smoke |
| Login/registro/sessão | Sessão persistida localmente | `Auth` usa `/v1/session/{status,login,register,logout}` | IPC → daemon → SessionManager | Token local; credenciais enviadas ao daemon | Contratos do daemon cobertos; não revalidado manualmente por decisão | Sem pendência de regressão conhecida |
| WhatsApp/Telegram | Adaptadores locais Baileys/grammy, QR e mensagens | Página Channels mostra status e oferece ações/token | `/v1/channels`, `/start|stop|logout`, `/telegram/token` | Token local; token Telegram validado; ações podem tocar contas externas | Testes de controlador/config passam; nenhuma ação externa executada nesta auditoria | Smoke dos serviços conectados depende de fixture/conta autorizada |
| Agente remoto e protocolo | `/ws/agent`, registro de capabilities, foreground/background, ACK/cancel/query, resultado durável | UI acompanha máquinas/status, chat e progresso; não oferece despacho arbitrário de capabilities | daemon `machine-agent` ↔ backend WS `/ws/agent`; frames `register`, `exec`, `exec-background`, `exec-ack`, `cancel`, `operation-query`, resultados/progresso | Pareamento/credencial da máquina; autorização por capability/política | Contratos, replay/outbox, correlação, cancelamento e dispatch desconhecido cobertos por testes | Caminho backend → agente conectado → resultado consumido na UI não exercitado |
| Arquivos do computador | `list_files`, `read_file`, `search_files`, `write_file`, `delete_file`, `grep_files`, `glob_files`, `preview_diff`, `inspect_files`, `download_file` | Sem explorador filesystem genérico no renderer; uploads/downloads usam APIs web/inputs | Backend → agente → `dispatchCapability` → `local-files.ts` | Roots permitidas, paths canônicos, symlink/segredos negados; grants/aprovação; `delete_file` restrito a undo | Fora da UI; testes exercitam operações e guards em diretórios temporários, symlink e traversal | Integração com agente real não validada; sem acesso irrestrito |
| Shell do agente | `shell` foreground/background com streaming | Sem shell direto na UI; automação tipada pode usar `shell.execute`/`shell.run` por comando nomeado | Backend → `/ws/agent` → `runCommandInternal` ou `automation_v1` → `shell-tool.ts` | Política do dono, argv nomeado, sem shell string; timeout/cancelamento | Harness testa argv literal, allowlist, timeout, abort, resultados e redaction; bridge bloqueia fora do contrato | Execução por solicitação real do backend/agent não realizada |
| Ferramentas WhatsApp para agentes | `send_whatsapp_file`, `send_whatsapp_status`, `manage_whatsapp_files`, `manage_whatsapp_file_access` | UI local gerencia canal/status; não oferece envio irrestrito por renderer | Backend → agent WS → dispatch WhatsApp → política local/Baileys | Permissões por operação/pasta; sessão local; envio/postagem têm efeito externo | Payloads e policies cobertos por testes; nenhum envio externo executado | Integração com canal real não validada |
| Automação local | Capacidades nativas e workflows autorizados | Skills/automations UI, grants, previews, aprovação, histórico | `/v1/automation/*` → runtime → ferramentas | Bearer local; grants por capability/resource/risk/action; previews one-shot | 10 testes de API/runtime e contratos; execução real anterior só em workspace descartável | Fluxo de UI no AppImage após rebuild |
| Documentos | ferramentas locais de documentos para agentes | UI compartilhada de documentos é centrada no backend; sem bridge genérica a paths | Capability dispatch no agente; workspace/document links opacos na API local | Workspace isolado, revisão/CAS, token opaco; política de workspace | Testes de ciclo DOCX/XLSX/import/export, links opacos e guards passam | Agente pareado ponta a ponta não testado |
| MCP | `mcp_discover`, `mcp_list_tools`, `mcp_call_tool` no daemon | UI de conexões MCP compartilhada no backend; não fornece acesso arbitrário a Node | `/v1/backend/mcp-connections`; agente executa capabilities pelo WS | Auth da conexão, validação de URL/redirect/SSRF, grants | Testes de cliente/guard e CRUD; sem chamada real a servidor nesta auditoria | Integração contra MCP fixture não validada |
| Eventos e tempo real | EventHub, WS local, upstream de progresso, agent WS | Chat progress, canais, desktop control e notificações assinam bridge | daemon WS `/v1/events` → Main → `helena:event` → Angular | Token local em subprotocol; origem WS recusada | Testes WS auth, snapshot, replay, backoff e delivery passam; subscriptions têm cleanup em serviços avaliados | Smoke visual de evento do AppImage pós-build pendente |
| Notificações | persistência, dedupe, adaptador de SO, ações assinadas e navegação | Notification center Angular e eventos do preload | daemon → Main sanitiza campos; `/v1/notifications`; navegação por rotas fixas | Ação HMAC/opaca; rotas allowlist; body sensível omitido no SO | Testes service/adaptador/evento e rotas passam | Clique real de notificação do SO não testado para evitar efeito externo |
| Configuração/diagnóstico | `/v1/config`, `/v1/machine`, `/v1/doctor`, `/v1/capabilities` | Sem tela técnica geral identificada; configuração de canais tem UI própria | GET via IPC; PATCH config permanece bloqueado na bridge | Bearer local; config valida e grava 0600 | Testes config/doctor passam; bridge restringe esses endpoints a GET | UI de configurações técnicas não existe; não ampliar para PATCH sem requisito/contrato UI |
| Deep link/navegação | rota pendente de notificações | Angular recebe navegação por preload | `pending-route` → `helena:navigate` → rota conhecida | Rotas fixas; origem confiável | Testes de protocolo de notificação; falta smoke final | Deep links de sistema genéricos não constatados como capacidade anterior |
| Seleção/download de arquivos | CLI/agente usa operações controladas, não picker do renderer | Browser input/download padrão; FilePicker é Capacitor/Android | APIs web e `PlatformFiles` nativo Android | Permissões do navegador/OS; não concede daemon filesystem | Desktop UI usa Chromium; build Angular confirmado | UX de seleção não testada visualmente nesta auditoria |
| IPC de abrir URL | abertura de links no shell externo | preload `openExternal` | IPC → HTTPS only → `shell.openExternal` | Origem confiável e protocolo HTTPS | Testado por inspeção; teste de URL permitido/negado precisa constar na suíte | Execução do browser externo não testada |
| Persistência e segredos | config/session/tokens/outbox locais | UI consome respostas sanitizadas; Electron adiciona token local | arquivos 0600/0700; redaction; token não exposto ao renderer | permissões POSIX, SecureStore quando disponível, allowlists | Testes de persistência/redaction/outbox passam | Verificação física de permissões na instalação real não refeita aqui |
| Runner de build/test | npm scripts do Client | `build:ui` invoca Angular em repo irmão; `test` compila UI e roda node:test | `build-desktop-ui.mjs` lê opção nomeada e usa production como default | Não aplicável | `npm test`: 565/565; `typecheck` passou | Sem falha conhecida; build avisa que três SCSS excedem budgets |

## Limites de interpretação

- O daemon mantém mais capacidades que a interface oferece diretamente. Arquivos,
  shell, MCP e ações de canais são ferramentas do agente, mediadas pelo backend,
  política local e grants; não são uma API genérica do renderer.
- E2E backend existente sobe HTTP e WebSocket reais com SQLite `:memory:`, mas
  seu peer é um daemon fake que responde `exec-result`; não prova a execução do
  `machine-agent.ts`, do Electron nem a apresentação visual do resultado.
- Testes com diretório temporário comprovam ferramentas/API isoladas, não uma
  execução real de conta/agent conectado. Ações externas foram deliberadamente
  omitidas.
- A rota `/v1/config` na bridge é somente GET. PATCH pode alterar configuração
  persistente e ainda não há consumidor Angular demonstrado.
- A rota `/v1/notifications` da bridge é somente GET; a operação DELETE do daemon
  limpa notificações e não é necessária pela UI atual.

## Bloqueios para fechar auditoria

### Stage E2E — harness e evidência por nível — 2026-12-04

- **Ambiente:** não iniciado AppImage nem agente pareado. A porta `4510` estava
  ocupada pelo processo
  `/home/wellington/Projetos/helor/helena-bk-v3/dist/main` (PID observado
  `84524`), sem prova de que era um backend descartável/isolado; não conectado,
  alterado ou encerrado. Não há banco local escutando em `5432`/`3306`.
- **Identidade/canais verificados:** pareamento de device usa identidade UUID,
  solicitação/aprovação visual/ativação e credencial `hdev1_`; a autenticação
  do `/ws/agent` aceita a credencial pareada por header, vincula `ownerId`,
  `deviceId`, `connectionId` e capacidades declaradas. O handshake/teste de
  protocolo disponível usa ticket de WS; nenhum device real foi pareado nesta
  tentativa.
- **Autorização existente:** shell passa pela tool do proprietário, política de
  comando seguro/aprovação/grant exato/auto-approve e `RemoteOperationsService`
  com expiração, fencing e estado durável. `POST /machines/:name/exec` é
  intencionalmente `403 direct_exec_disabled`; não foi contornado. `read_file`
  tem dispatch do serviço/gateway e guardrails locais de path, mas não foi
  possível invocá-lo por um fluxo de backend autenticado com agente desktop.
- **Eventos/UI:** o gateway correlaciona `requestId`, `operationId`,
  `activityId`, `runId` e `agentId`; o daemon responde `exec-result`, progresso
  é publicado no canal de atividade/chat progress, e a UI consome eventos via
  `ChatProgress`. Essa cadeia permanece verificada por código/testes separados,
  não por um evento exibido durante esta tentativa.
- **Causa do bootstrap anterior:** `GenkitModule` valida `config/ai.config.json`
  no boot. Os papéis `research`, `audioTranscription`, `audioUnderstanding`,
  `speechGeneration` e `voiceConversation` apontam para provider Google, mas o
  setup E2E apaga `GEMINI_API_KEY`; sem opt-in de laboratório, `compileAiConfig`
  corretamente lança `AiConfigError`. A configuração não é um erro de
  produção: faltava o modo isolado de teste.
- **Correção do harness:** `vitest.config.e2e.ts` agora opta explicitamente por
  `HELENA_LAB_NO_AI=1`. O `GenkitModule` só permite essa rota em
  `NODE_ENV=test` + SQLite, injeta papéis marcados como indisponíveis e um
  Genkit sem plugins; endpoints que exigem IA não passam a funcionar. O setup
  remove chaves herdadas de providers em vez de inventar credenciais. Produção
  continua usando `loadAiRouting()` e validação estrita. O E2E de máquinas
  passou a enviar aceite/hash dos documentos legais atuais exigidos pelo DTO.
- **Nível A — contrato/E2E de backend:** `npm run test:e2e -- --run
  test/machines.e2e-spec.ts` passou **9/9** após a correção. Nest/HTTP/WS e
  SQLite `:memory:` são reais; JWT/tickets, endpoint de pareamento, revogação,
  registro, isolamento entre tenants, ACK/cancelamento e bloqueio de execução
  REST foram exercitados. O executor do WS é fake e devolve resultados
  determinísticos; não executa `machine-agent.ts`, filesystem, shell ou UI.
  Uma execução intermediária após habilitar `HELENA_LAB_NO_AI` falhou 8/9
  porque os fixtures de cadastro omitiram `acceptLegal` e hashes; ajustados os
  fixtures, a repetição passou. Nenhum usuário dessa execução intermediária
  ficou persistido: cada AppModule usa SQLite em memória e fecha no teardown.
- **Nível B — agente/daemon/UI real:** **não executado**. O agente grava
  identidade pareada no perfil indicado por `HELENA_CONFIG_DIR`, mas não há
  launcher de teste end-to-end existente que configure atomicamente backend,
  identidade/credencial, roots permitidas e encerramento do daemon. As rotas
  REST de execução direta são deliberadamente 403; a execução de shell precisa
  atravessar o tool do chat e autorização de comando, não se deve contornar isso
  chamando capability arbitrária. Nenhum resultado/evento foi apresentado na
  UI durante esta execução.
- **Nível C — modelo externo real:** **não executado**. Não foram usadas
  credenciais de modelo. O modo sem IA não valida seleção de ferramentas; para
  homologação real é necessária credencial de teste autorizada e ambiente
  aprovado.
- **Lifecycle/isolamento:** os testes A encerraram o Nest e sockets via
  `afterAll`; SQLite em memória foi descartado. A tentativa não iniciou daemon,
  AppImage, Electron, MCP server nem notificação de SO. O backend na porta 4510
  não foi conectado nem encerrado. O PID observado mudou de `84524` para
  `85039`, filho do mesmo `nest start --watch` (PID `18717`); não atribuo causa
  nem encerrei o serviço. Ao final continuava escutando na 4510. Nenhum processo
  temporário de daemon foi iniciado, e o teste não deixou workspace/fixture.
- **Resultado:** o erro de bootstrap do nível A foi corrigido sem bypass de
  auth/pairing/tools e os contratos passam. Critério de conclusão global
  **não atingido**: falta backend → agente pareado → daemon real → ferramenta
  autorizada → evento/resultado consumido por UI.

### Capacidades pendentes específicas

1. **Nível B — filesystem:** implementar/rodar launcher de integração
   descartável com `HELENA_CONFIG_DIR` temporário, backend em porta aleatória,
   identidade pareada por protocolo real, roots limitadas ao workspace,
   `machine-agent.ts` real e evento real no consumidor de UI. A leitura deve
   vir do backend via fluxo de ferramenta já autorizado; não chamar
   `dispatchCapability` localmente nem usar a rota REST bloqueada.
2. **Nível B — shell:** o contrato de shell atual recebe uma string de comando
   e depende do gate existente de safe-command/approval/grant exato. Usar
   somente comando inofensivo aceito pelo gate no chat, capturando stdout,
   stderr e exit code na UI; provar negativa do gate para comando fora da
   política sem dispatch. Não rebatizar isso como argv-named sem o contrato
   oferecer tal mecanismo.
3. **MCP:** servidor MCP local fixture, capability/grant, resposta e falha
   propagadas pelo protocolo existente. Nenhum MCP externo foi acessado.
4. **Eventos/lifecycle:** dedupe/correlação no mesmo Run, timeout/cancelamento,
   agente indisponível, fechamento de Electron/daemon temporários e ausência de
   processos/portas residuais; registrar IDs e latências sem conteúdo secreto.
5. **Notificação do SO:** não emitida nesta tentativa; falta confirmação visual,
   clique e navegação. Deve usar mecanismo atual e uma notificação local inócua.
6. **Canais externos:** não fazem parte deste teste; permanecem não validados e
   não devem usar contas reais.

### Evidências anteriores que não substituem esta etapa

- Suíte do Client: 565/565; IPC 4/4; teste Angular DesktopBridge 2/2;
  typecheck e integridade dos assets passaram.
- `build:package` e smoke AppImage isolado concluídos no ciclo anterior:
  build ID UI `8165c6db2779986b9287c90f8e8575fa5a0b73280929a9cff756b210bab6cdc9`;
  SHA-256 AppImage
  `ebfcad72471821cd566c3c2d1efccd7373ba60e2671cc724ba74a8b4a1d04c92`.
- Estes resultados são testes locais/empacotamento e não demonstram operação
  remota real nem apresentação de resultado na interface.

## Runner de testes: causa corrigida

Sem `--configuration`, o script calculava
`process.argv[process.argv.indexOf("--configuration") + 1]`. Como `indexOf`
devolve `-1`, o índice resultava em `0`, que é `/usr/bin/node` no `process.argv`
do Node. O Angular recebia esse valor como configuração. O parser agora procura
apenas `--configuration <valor>` ou `--configuration=<valor>` e usa `production`
quando ausente; o build `build:package` confirma também a forma de argumento
explícito usada pelo npm wrapper.
