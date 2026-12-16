# Go! Sipal – Cronograma no MS Project

Abre o cronograma de um projeto do Go! Sipal no MS Project e importa as edições ao fechar o arquivo, com revisão antes de gravar.
São duas peças: um userscript (Tampermonkey) e um app de apoio (Sync App).

## Instalação

1. **Userscript** (precisa do Tampermonkey):
   https://raw.githubusercontent.com/luisrigoni/gosipal-msproject-sync/main/gosipal-cronograma-msproject.user.js
   Abrir o link e confirmar a instalação. Atualiza sozinho a partir deste repositório.
2. **Sync App** (Windows, MS Project instalado), instalador ClickOnce, abrir no Edge:
   https://luisrigoni.github.io/gosipal-msproject-sync/GoSipalSync.application
   Ao terminar, o app abre uma vez (ícone na bandeja) e registra o protocolo `gosipal-msp://`.

## Uso

Na aba Cronograma de um projeto, botão **⋯ Project** → **Abrir no Project**. O navegador pergunta se pode abrir o aplicativo
(marque "sempre permitir" para go.sipal.com.br). O Sync App inicia sozinho, abre o cronograma no Project e, quando você
fecha o arquivo, o Go! Sipal mostra as diferenças para você confirmar. O app se encerra sozinho depois de 10 minutos sem uso.

## Sync App

App de bandeja (.NET Framework 4.8). Escuta só em `http://localhost:8765` e controla o MS Project por COM. Não guarda nem envia credenciais.
Não inicia com o Windows: é acionado pelo protocolo `gosipal-msp://`. Arquivos de trabalho em
`%LOCALAPPDATA%\GoSipalMSProject` (apagados após 15 dias).

Cada push em `main` (pastas `src/` e `.github/workflows/`) compila, assina os manifestos e publica no GitHub Pages.
A página `diag.html` do site mostra a identidade do build publicado.

## Certificado de assinatura

Sem segredos configurados, cada build gera um certificado autoassinado novo. Como a identidade do aplicativo inclui a chave
do certificado, uma versão nova não atualiza a instalada: seria preciso reinstalar. Para atualização automática, guarde um
certificado fixo em *Settings → Secrets and variables → Actions*: `SIGNING_PFX_B64` (o .pfx em base64) e `SIGNING_PFX_PASSWORD`.
Nunca coloque o .pfx no repositório. Certificado autoassinado dá identidade estável, mas não confiança ao antivírus ou ao SmartScreen.
