# Roadmap — Open Speak

## Próximas Melhorias (Fila)
- [ ] **Sistema de atualização automática (`tauri-plugin-updater`):** ao iniciar o Open Speak Desktop, verifica automaticamente a última versão no GitHub Releases (`latest.json`), baixa, instala e reinicia o app sozinho sem precisar baixar o instalador novamente.
- [ ] **Atalhos globais extras no Desktop:** atalhos globais para Mutar Mic, Deafen e Trocar de Sala dentro de jogos em tela cheia.
- [ ] **Overlay minimalista in-game:** janelinha transparente opcional no canto da tela mostrando quem está falando.
- [ ] **Qualidade Opus selecionável por sala** (`24` / `40` / `64 kbps`) + indicador de perda de pacotes (`%`).
- [ ] **Whisper (Sussurrar entre canais):** falar rapidamente com líderes de outra sala sem trocar de canal.
- [ ] **Persistência de salas permanentes e banimentos** (JSON/SQLite) no servidor.

---

## Concluído (`v1.1.0`)
- [x] **Logo e ícones oficiais** no app Web, Desktop, bandeja do Windows e instalador.
- [x] **Instalador direto no GitHub Releases** (`Open-Speak-Installer.exe` e `.msi`, sem `.zip`).
- [x] **Bloqueio de instância única** no Desktop (clicar no executável novamente foca a janela já aberta).
- [x] **Sistema de cadastro, login e hierarquia estrita (`Admin > Moderador > Usuário`):** controle de contas e cargos pelo Admin; apenas Admin e Moderador podem mover usuários; Moderador nunca tem poder sobre Admin.
- [x] **Voz em tempo real (WebRTC + Opus)** com indicador de **ping real de voz P2P**, **TURN fallback** e **ICE Restart automático**.
- [x] **Supressão de ruído, teclado e batidas com IA (RNNoise WASM + High-Pass 105 Hz + Gate Neural)**.
- [x] **Interação estilo TeamSpeak:** arrastar-e-soltar usuários entre canais, menu com botão direito, Volume Geral (`0%–200%`), link direto por sala (`?canal=...`), Push-to-Talk global e System Tray.
- [x] **Estabilidade em segundo plano & celular:** Web Worker keepalive, Web Locks, watchdog do `AudioContext` e recuperação automática ao voltar do WhatsApp.
