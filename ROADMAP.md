# Roadmap — Open Speak

## Próximas Melhorias (Fila)
- [ ] **Servidores com senha de acesso:** opção nas configurações do servidor para definir/alterar uma senha obrigatória ao entrar por qualquer link de convite ou sala do servidor — exceto para o **Admin do aplicativo** (bypass automático). Após validar a senha na primeira entrada, o usuário não precisa digitá-la novamente nas próximas conexões, a menos que a senha do servidor seja alterada.
- [ ] **Atalhos globais de Trocar de Sala** dentro de jogos em tela cheia.
- [ ] **Overlay minimalista in-game:** janelinha transparente opcional no canto da tela mostrando quem está falando.
- [ ] **Qualidade Opus selecionável por sala** (`24` / `40` / `64 kbps`) + indicador de perda de pacotes (`%`).
- [ ] **Whisper (Sussurrar entre canais):** falar rapidamente com líderes de outra sala sem trocar de canal.

---

## Concluído (`v3.0.1`)
- [x] **Correção do atalho antigo "Open Speak" no Menu Iniciar e loop de reinstalação:** adicionados hook NSIS pós-instalação (`src-tauri/nsis/hooks.nsh`) e limpeza automática na inicialização do app para remover automaticamente os atalhos antigos do **"Open Speak"** (Menu Iniciar e Área de Trabalho), a pasta legada `%LOCALAPPDATA%\Open Speak` (que mantinha o executável antigo `v2.8.1`), a entrada duplicada em Aplicativos Instalados e atualizar o cache de ícones do Windows.

## Concluído (`v3.0.0`)
- [x] **Seletor Nativo de Live Estilo Discord (Desktop Windows):** modal dedicado com abas **`Aplicativos / Jogos`** e **`Telas`** mostrando miniaturas ao vivo em Rust (`xcap`), sem precisar abrir a janela padrão do navegador (com botão opcional de fallback se quiser).
- [x] **Áudio da Live SEM ECO da Call (WASAPI Process Loopback nativo):** ao compartilhar um **Aplicativo/Jogo**, captura exclusivamente o som daquele jogo (`INCLUDE_TARGET_PROCESS_TREE`); ao compartilhar **Tela inteira**, captura todo o som do PC excluindo automaticamente o processo do Ricardinho Speak (`EXCLUDE_TARGET_PROCESS_TREE`), eliminando 100% do eco das vozes dos colegas na live!
- [x] **Nitidez instantânea desde o 1º frame:** priorização de codec **H.264** acelerado por GPU, `degradationPreference: 'maintain-resolution'` (nunca derruba para 240p/360p ao iniciar) e injeção de `x-google-start-bitrate`/`min`/`max` + `b=AS:` no SDP para acabar com a imagem borrada no começo da live.

## Concluído (`v2.9.0`)
- [x] **Rebranding completo para Ricardinho Speak + nova identidade visual:** nome atualizado em todo o app Web, Desktop, bandeja do sistema, `/join` e instalador Windows (`Ricardinho-Speak-Installer.exe`), junto com todos os novos ícones PNG e `.ico` multi-resolução (incluindo o instalador NSIS/MSI).
- [x] **Página completa de Edição dos Dados do Servidor (`Servidor & Config.` + botão `✎ Editar Servidor`):** edição ao vivo com prévia visual de **Nome**, **Sigla/Emoji do ícone**, **Cor personalizada do tema**, **Descrição** (exibida na barra do grupo e na página de convite), **Mensagem de boas-vindas** e **Limite de pessoas por sala** (`2` a `50`), além da **Sala AFK Automática**, tudo salvo no PostgreSQL/JSON e sincronizado em tempo real para todos os membros.

## Concluído (`v2.8.1`)
- [x] **Regulagem de volume do som de Mute (Microfone e Áudio):** novo controle deslizante (`0%` mudo até `200%`) em **Configurações → Áudio e Atalhos** com prévia automática ao soltar e botões **`Testar Mic`** / **`Testar Áudio`**.

## Concluído (`v2.8.0`)
- [x] **Compartilhamento de Tela (Live P2P sob demanda — 0% de peso quando desligado):** botão **`Tela`** no dock de voz com seletor de **Resolução** (`480p`, `720p HD`, `1080p FHD`), **FPS** (`15`, `30`, `60 FPS`), opção de **áudio da tela/jogo** e ajuste de qualidade/FPS ao vivo sem derrubar a live.
- [x] **Economia total de CPU/GPU/Servidor:** transmissão P2P direta apenas para quem clicar em **`Assistir`** (badge **`AO VIVO`** na árvore de canais e barra superior), com **zero tráfego de vídeo no servidor Render**, controle de volume independente da live, modo tela cheia (`⛶`) e liberação imediata de memória/GPU ao parar ou fechar.

## Concluído (`v2.7.0`)
- [x] **Função de Alterar Nick (nome de exibição):** novo campo **"Alterar meu nick"** dentro de **Minha Conta** (e atalho rápido `✎` ao lado do seu nome no dock de voz). Permite escolher qualquer nick (2–24 caracteres, incluindo tags de clã como `[CLÃ] Nome`), atualiza em tempo real para todos no servidor/salas/chat, persiste no PostgreSQL/JSON e mantém o login da conta intacto (com botão **"Usar login"** para resetar e exibição `(@login)` para admins).

## Concluído (`v2.6.0`)
- [x] **Botão `X` fecha o app por completo + Minimizar (`_`) envia para os ícones ocultos (bandeja):** clicar no `X` desconecta imediatamente da sala e encerra o aplicativo; clicar em minimizar oculta a janela na bandeja mantendo a call ativa normalmente.
- [x] **Correção definitiva da medição de RAM no Windows 10/11:** substituído `K32GetProcessMemoryInfo` (que caía em `PrivateUsage` / Commit Size no Windows 10, exibindo ~2x mais) por `NtQuerySystemInformation(SystemProcessInformation)` lendo diretamente **`WorkingSetPrivateSize`** — idêntico à coluna **Memória** do Gerenciador de Tarefas.

## Concluído (`v2.5.0`)
- [x] **Conexão automática na nuvem (`https://open-speak.onrender.com`) no App Desktop:** corrigido o padrão que preenchia `localhost:3000` ao criar conta em outros PCs (inclusive migrando automaticamente perfis antigos presos em `localhost:3000` sem sessão ativa).
- [x] **Novas contas iniciam sem entrar automaticamente no `Open Speak Server`:** ao criar conta, o usuário já conecta no sistema e inicia com a barra de servidores vazia + tela inicial limpa orientando a clicar no botão **`+`** para entrar com link/código de convite ou criar o próprio grupo.

## Concluído (`v2.4.0`)
- [x] **Navegar entre servidores sem desconectar da sala atual + entrar na voz apenas ao clicar na sala:** ao abrir o app ou clicar em outro grupo na barra lateral, você visualiza as salas e quem está online em cada uma sem sair da sua call ativa; só conecta na voz ao clicar em uma sala.
- [x] **Indicador de chamada ativa + botão desconectar da voz (`✕`):** barra acima do dock de voz mostrando em qual grupo/sala você está conectado (com clique para voltar ao grupo e botão para sair apenas da call) + indicador verde no ícone do servidor na barra lateral.
- [x] **Janelinha de aviso para nome `"AFK"` reservado:** modal explicativo orientando a ativar a **Sala AFK automática** nas **Configurações do Grupo** (com botão direto para abrir as configurações).

## Concluído (`v2.3.0`)
- [x] **Sala AFK automática nas Configurações do Grupo:** nova aba **`Configurações`** no Admin do Grupo para ativar/desativar a sala **AFK** automática e escolher o tempo em minutos. Ao ativar, a sala **AFK** é criada automaticamente com **microfone e áudio bloqueados** (não podem ser desmutados lá dentro), pode ser movida entre categorias, e criar salas manuais com o nome `"AFK"` fica bloqueado.
- [x] **Detecção automática de inatividade (AFK):** usuários que ficarem com o microfone ou áudio mutado pelo tempo configurado são movidos automaticamente para a sala AFK com anúncio de voz **`"Você foi movido para a sala AFK"`** + janelinha de alerta com botão **Fechar**.
- [x] **Anúncios de voz mais limpos:** removido o `"Conectado"` ao conectar/entrar em servidores; quando alguém é movido por um líder, **somente a pessoa movida** escuta **`"Movido para a sala [nome da sala]"`** (sem tocar `"Conectado"`).

## Concluído (`v2.2.0`)
- [x] **Bloqueio de usuários comuns para criar/mover salas ou pessoas:** apenas Admins e cargos com permissão configurada podem criar/editar/mover salas, categorias ou usuários.
- [x] **Sistema completo de Cargos & aba `Permissões` no Admin do Grupo:** cargo **`Moderador`** pré-existente + criação/edição/exclusão de cargos personalizados com cor, badges na árvore de canais e 5 permissões configuráveis em tempo real (**Criar categorias/salas**, **Mover pessoas**, **Mutar para todos**, **Banimentos** e **Excluir mensagens do chat/lobby**).
- [x] **Exclusão de mensagens do chat/lobby em tempo real** (`🗑`) para cargos autorizados + **botão `Admin` da barra superior oculto para usuários comuns** (visível exclusivamente para o Admin Dono do App).
- [x] **Categoria `Lobby` + sala `Lobby` geradas automaticamente** ao criar um servidor novo (ambas editáveis e apagáveis).

## Concluído (`v2.1.0`)
- [x] **Segunda barra exclusiva do grupo atual** (nome do grupo, status Conectado, online no grupo, `🔗 Copiar link`, `⚙ Admin do Grupo`, `Renomear` e `Excluir Grupo`), deixando a barra superior limpa e dedicada ao app e ao **ADMIN APP**.
- [x] **Exclusão de servidor em tempo real para TODOS os membros** (remove da barra lateral até de quem estava em outro grupo) + **janela de aviso de Link de Convite Expirado** tanto no `/join` quanto dentro do app.
- [x] **Acesso exclusivo do Dono do App ao BD de grupos da comunidade (`Servidores (BD)`)** para listar, entrar ou excluir qualquer servidor, separado do painel de **Líderes (Admin/Moderador + Permissões)** de cada grupo.
- [x] **Drag & Drop completo para reorganizar categorias e salas** (reordenar categorias, reordenar salas, arrastar salas para dentro/fora de categorias com persistência automática no PostgreSQL).
- [x] **Editar configurações de sala + modo Sala Mutada (`MUTADA`)** onde usuários podem permanecer conectados mas o microfone fica bloqueado de habilitar + **possibilidade de apagar o Lobby** em servidores novos criados pela comunidade.

## Concluído (`v2.0.0`)
- [x] **Servidores Individuais estilo Discord:** barra lateral de servidores, qualquer usuário pode criar seu próprio servidor, montar categorias/salas/cargos/permissões/banimentos isolados e compartilhar link de convite exclusivo (`/join?convite=...` e `openspeak://`).
- [x] **Configurações Gerais com abas (`Áudio e Atalhos` + `Telemetria`)** e **barra discreta de telemetria no rodapé** com **Ping de Voz (P2P)**, **CPU (%)** e **Memória RAM** (leitura nativa Win32 no Desktop).

## Concluído (`v1.5.0`)
- [x] **Salas em estilo árvore com Categorias (pastas de organização não comunicáveis)** + salas permanentes persistidas no PostgreSQL/JSON.
- [x] **Correção definitiva de mover usuários no App Desktop** (`dragDropEnabled: false` no Tauri WebView2 + menu `"Mover para sala"` no botão direito).
- [x] **Permissões configuráveis por Moderador** no Painel Admin (mover, mutar no servidor, kickar, banir, remover salas temp., gerenciar categorias/salas fixas).
- [x] **Envio temporário de Imagens e Vídeos no chat** (botão `📎`, colar `Ctrl+V` ou arrastar arquivo; expira automaticamente após 24h com limite de disco).
- [x] **Remoção do `Srv: XXX ms` da barra superior** (mostra apenas o ping real da **`Voz: XX ms`** quando em call).

## Concluído (`v1.4.0` – `v1.4.2`)
- [x] **Vozes Neurais PT-BR (qualidade LivePix)** sem API key e com cache duplo (`/api/tts`), anúncio `"Conectado"` ao entrar na sala e `"[nick] entrou/saiu da sala"` para quem já está na sala.
- [x] **Efeito sonoro local exclusivo** para mutar/desmutar microfone e ligar/desligar áudio (sem fala).
- [x] **Atalhos configuráveis (locais e globais em jogos)** para Microfone, Áudio e PTT — incluindo **`Mouse 3`, `Mouse 4` e `Mouse 5`**.
- [x] **Botão `⬇ Atualizar`** no topo do app desktop + proxy `/api/updates/*` no servidor.

## Concluído (`v1.3.0`)
- [x] **Ícone oficial no instalador Windows (NSIS)** em Português + protocolo nativo **`openspeak://`** com página de convite `/join` (abre direto no App Desktop, igual ao TeamSpeak, com fallback para navegador/celular).
- [x] **Login automático blindado com credenciais salvas localmente** + retry automático para acordar o Render Free sem pedir senha de novo.
- [x] **Sistema de atualização automática (`tauri-plugin-updater`):** checa atualizações no GitHub Releases ao abrir o app, baixa, instala e reinicia automaticamente.
- [x] **Banco de dados PostgreSQL (`DATABASE_URL`)** com fallback local + **Painel Admin completo** (criar contas, buscar, mudar cargos, redefinir senhas, remover contas e gerenciar banimentos persistidos).
- [x] **Auto-login sem tela de login** + **Perfil da Conta** (avatar no topo, informações da conta, troca de senha e Logout funcional).
- [x] **Volume individual local (`0%` mudo até `+200%` ganho)** no menu botão direito para qualquer usuário.
- [x] **Logo oficial, instalador direto no GitHub Releases (`Open-Speak-Installer.exe`), instância única, cadastro/cargos (`Admin > Mod > User`), IA RNNoise anti-ruído/teclado/batidas, ping P2P real, ICE Restart e recuperação mobile.**
