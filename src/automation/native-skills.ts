import type { AutomationActionKind, AutomationCapability, AutomationRisk } from "./automation-contracts.ts";

/**
 * Skills nativas do Client — INSTRUÇÕES/DADOS, nunca código executável automático.
 * Elas declaram requisitos; a autorização continua sendo da política do proprietário.
 */
export interface NativeAutomationSkill {
    skillId: string;
    name: string;
    description: string;
    version: string;
    platforms: string[];
    requiredCapabilities: AutomationCapability[];
    tools: AutomationActionKind[];
    risk: AutomationRisk;
    requirements: string[];
    instructions: string;
}

export const NATIVE_AUTOMATION_SKILLS: readonly NativeAutomationSkill[] = [
    {
        skillId: "native-file-automation",
        name: "Organização de arquivos",
        description: "Lista, pesquisa, organiza, copia, move e gera inventários em pastas autorizadas.",
        version: "1.0.0",
        platforms: ["linux", "darwin", "win32"],
        requiredCapabilities: ["files.read", "files.write", "files.move"],
        tools: ["files.list", "files.search", "files.duplicates", "files.inventory", "files.mkdir", "files.copy", "files.rename", "files.move", "files.organize"],
        risk: "moderate",
        requirements: ["Uma pasta explícita autorizada pelo proprietário.", "Prévia e aprovação para operações em lote ou com efeito sobre caminhos."],
        instructions: "Trabalhe somente dentro da pasta autorizada. Apresente prévia antes de mover ou renomear vários arquivos. Nunca exclua duplicatas sem confirmação explícita e specific grant.",
    },
    {
        skillId: "native-office-automation",
        name: "Documentos e planilhas",
        description: "Cria e edita DOCX/XLSX no Document Workspace privado, com revisões e IDs opacos.",
        version: "1.0.0",
        platforms: ["linux", "darwin", "win32"],
        requiredCapabilities: ["documents.read", "documents.write"],
        tools: ["documents.create", "documents.report", "documents.edit", "documents.export", "documents.inspect", "documents.list"],
        risk: "moderate",
        requirements: ["workspaceId autorizado.", "Document Workspace local disponível."],
        instructions: "Use IDs lógicos do workspace, nunca caminhos de filesystem. Respeite revisão otimista. Não prometa gráficos ou exportações que o motor local não suporta.",
    },
    {
        skillId: "native-shell-automation",
        name: "Comandos autorizados",
        description: "Executa apenas comandos nomeados previamente pelo proprietário, com argv estruturado.",
        version: "1.0.0",
        platforms: ["linux", "darwin", "win32"],
        requiredCapabilities: ["shell.execute"],
        tools: ["shell.run"],
        risk: "high",
        requirements: ["Comando nomeado na política local.", "Diretório de trabalho autorizado.", "Prévia e aprovação para toda execução."],
        instructions: "Nunca construa linha de comando a partir de texto livre. Use apenas a chave do comando nomeado. Não tente escalar privilégios nem substituir o executor por outra ferramenta.",
    },
    {
        skillId: "native-desktop-automation",
        name: "Desktop de baixo risco",
        description: "Detecta aplicativos, consulta processos e abre apps/arquivos autorizados.",
        version: "1.0.0",
        platforms: ["linux"],
        requiredCapabilities: ["desktop.inspect", "desktop.open_app"],
        tools: ["desktop.apps", "desktop.processes", "desktop.windows", "desktop.open_app", "desktop.open_file"],
        risk: "low",
        requirements: ["Sessão gráfica observada (Wayland/X11).", "Aplicativo nomeado autorizado."],
        instructions: "Não faça automação de teclado, mouse ou captura de tela. Em Wayland, não presuma recursos de X11. Não afirme entrega visual sem confirmação observável.",
    },
    {
        skillId: "native-workflow-automation",
        name: "Workflows locais",
        description: "Compõe etapas tipadas autorizadas com correlação, timeout e política de erro.",
        version: "1.0.0",
        platforms: ["linux", "darwin", "win32"],
        requiredCapabilities: ["workflow.execute"],
        tools: ["workflow.run"],
        risk: "moderate",
        requirements: ["Cada etapa precisa ter sua própria autorização válida.", "Nenhum script embutido, eval ou eval de expressões."],
        instructions: "Descreva etapas como dados tipados. Nunca use eval, Function ou scripts embutidos. Horários e gatilhos persistentes pertencem ao Helena Automations no backend.",
    },
];
