# Go! Sipal – Sync App (MS Project)

App de bandeja (ClickOnce, .NET Framework 4.8) usado pelo userscript
"Go! Sipal - Cronograma no MS Project". Escuta só em `http://localhost:8765`
e controla o MS Project por COM. Não guarda nem envia credenciais.

Instalação: abrir `https://github.com/luisrigoni/gosipal-msproject-sync/releases/latest/download/GoSipalSync.application`.

Cada push em `main` compila, assina os manifestos (certificado autoassinado em `cert/` (base64),
só para dar identidade estável às atualizações — não confere confiança) e publica um release.
