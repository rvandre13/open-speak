# Roadmap — Open Speak

## Próximas Melhorias (Fila)
- [ ] **Atalhos globais extras no Desktop:** atalhos globais para Mutar Mic, Deafen e Trocar de Sala dentro de jogos em tela cheia.
- [ ] **Overlay minimalista in-game:** janelinha transparente opcional no canto da tela mostrando quem está falando.
- [ ] **Qualidade Opus selecionável por sala** (`24` / `40` / `64 kbps`) + indicador de perda de pacotes (`%`).
- [ ] **Whisper (Sussurrar entre canais):** falar rapidamente com líderes de outra sala sem trocar de canal.
- [ ] **Persistência de canais permanentes criados por Admins** no PostgreSQL.

---

## Concluído (`v1.3.0`)
- [x] **Ícone oficial no instalador Windows (NSIS)** em Português + protocolo nativo **`openspeak://`** com página de convite `/join` (abre direto no App Desktop, igual ao TeamSpeak, com fallback para navegador/celular).
- [x] **Login automático blindado com credenciais salvas localmente** + retry automático para acordar o Render Free sem pedir senha de novo.
- [x] **Sistema de atualização automática (`tauri-plugin-updater`):** checa atualizações no GitHub Releases ao abrir o app, baixa, instala e reinicia automaticamente.
- [x] **Banco de dados PostgreSQL (`DATABASE_URL`)** com fallback local + **Painel Admin completo** (criar contas, buscar, mudar cargos, redefinir senhas, remover contas e gerenciar banimentos persistidos).
- [x] **Auto-login sem tela de login** + **Perfil da Conta** (avatar no topo, informações da conta, troca de senha e Logout funcional).
- [x] **Volume individual local (`0%` mudo até `+200%` ganho)** no menu botão direito para qualquer usuário.
- [x] **Logo oficial, instalador direto no GitHub Releases (`Open-Speak-Installer.exe`), instância única, cadastro/cargos (`Admin > Mod > User`), IA RNNoise anti-ruído/teclado/batidas, ping P2P real, ICE Restart e recuperação mobile.**
