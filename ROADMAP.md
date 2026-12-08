# Roadmap — Open Speak

## 1. Melhorias para Jogatina em Grupo (Concluídas)
- [x] **Servidor TURN gratuito (fallback CGNAT):** pré-configurado em `config.json` + suporte às env vars `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL`.
- [x] **Reconexão automática WebRTC (ICE Restart):** recupera conexões P2P automaticamente se a internet oscilar.
- [x] **Link de convite direto para sala específica:** `?canal=<id>` na URL e botão "Copiar link" / menu botão direito na sala.
- [x] **Volume Geral (Master Volume 0%–200%):** slider direto na barra de voz inferior.
- [x] **Banimento e desbanimento por IP:** disponível para Admin via menu botão direito e painel de banimentos.
- [x] **Interação estilo TeamSpeak:** arrastar-e-soltar usuários entre canais + menu de contexto com botão direito para volume, mute local e moderação.
- [x] **Estabilidade em segundo plano & celular:** Web Worker keepalive, Web Locks, watchdog do `AudioContext` e recuperação automática ao voltar do WhatsApp.

## 2. App Desktop Nativo (`Open Speak.exe` — Tauri v2) (Pronto para Build)
- [x] **Ícones oficiais** (`32x32.png`, `128x128.png`, `256x256`, `icon.ico`, `favicon.svg`).
- [x] **Seletor de servidor + Favoritos** estilo TeamSpeak na tela de conexão.
- [x] **Push-to-Talk global** ativo mesmo em jogos em tela cheia (`src-tauri/src/main.rs`).
- [x] **System Tray (bandeja do Windows)** com menu rápido (Abrir, Mutar Mic, Silenciar Áudio, Sair) e minimização sem encerrar a call.
- [x] **Workflow GitHub Actions** (`.github/workflows/build-desktop.yml`) para compilar o `.exe` e instalador `.msi` gratuitamente na nuvem.
