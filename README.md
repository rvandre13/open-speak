# Open Speak

**Open Speak** é um comunicador de voz **superleve** (Web + Servidor Node.js + opção Desktop Tauri) criado para jogos, inspirado na leveza e simplicidade do TeamSpeak.

## Recursos

- **Ultraleve:** servidor mínimo em Node.js (`ws`) e interface em HTML/CSS/JS puro (zero frameworks pesados).
- **Supressão de Ruído, Teclado e Batidas com IA (RNNoise WASM):**
  - Roda **RNNoise** em `AudioWorklet` fora da thread principal (apenas 112 KB).
  - **Filtro Anti-Batida (2× High-Pass 105 Hz, 24 dB/oitava):** corta batidas na mesa e vibrações do braço do microfone.
  - **Gate Neural Anti-Teclado + Supressor de Impulsos:** usa a probabilidade de voz real da IA para bloquear cliques de teclado mecânico e mouse, mantendo a voz limpa e sem cortes no final das palavras.
  - **Limitador dinâmico** para evitar estouros.
- **Voz em tempo real (WebRTC + Opus):** áudio mono de baixa latência (~40 kbps, FEC e DTX ativados) direto entre os jogadores da mesma sala.
- **Cargos de Administrador e Moderação:**
  - Autenticação via **Token de Administrador** (exibido no console ao subir o servidor ou definido em `ADMIN_TOKEN` / `config.json`).
  - **Server Mute**, **Mover jogador de sala** (ignora senha), **Kick**, **Promover/Remover Admin** e **Remover salas**.
- **Controles pensados para jogos:**
  - Árvore de canais com salas temporárias (senha opcional e limpeza automática ao esvaziar).
  - **VAD** + **Push-to-Talk (PTT)** com tecla configurável.
  - **Volume individual de 0% a 200%** por jogador (salvo por nickname).
  - **Mute (`M`)**, **Deafen (`D`)**, seleção de microfone/saída e **Teste de Microfone (Loopback)**.
  - **App Desktop Tauri (`src-tauri/`)** pronto para compilar com **Push-to-Talk global** (funciona com jogos em tela cheia).

---

## Como rodar localmente

Pré-requisito: **Node.js 20+**

```powershell
cd "c:\Antigravity Projects\Open Speak"
npm.cmd install
npm.cmd start
```

Abra no navegador: `http://localhost:3000`
O **Token de Administrador** aparecerá no terminal ao iniciar.

Para rodar os testes automatizados:

```powershell
npm.cmd test
```

---

## Como subir em um servidor GRÁTIS para testar com amigos

O Open Speak usa quase zero RAM/CPU no servidor (o áudio Opus vai direto P2P entre os amigos via WebRTC). Você tem 3 opções gratuitas excelentes:

### Opção 1 — Mais rápida (10 segundos, zero cadastro): Cloudflare Quick Tunnel
Roda o servidor no seu PC e gera um link **HTTPS** público na hora:
```powershell
cd "c:\Antigravity Projects\Open Speak"
powershell -ExecutionPolicy Bypass -File .\scripts\share-online.ps1
```
Copie o link `https://xxxx.trycloudflare.com` exibido no terminal e mande pros amigos!

### Opção 2 — Servidor 24h na nuvem grátis: **Render.com** (já configurado em `render.yaml`)
1. Suba a pasta `Open Speak` para um repositório no **GitHub**.
2. Acesse [render.com](https://render.com) (plano Free, não pede cartão) → **New +** → **Blueprint** (ou **Web Service**).
3. Conecte seu repositório: o Render detecta automaticamente o [render.yaml](./render.yaml), instala e gera um link fixo `https://open-speak.onrender.com` com HTTPS + WebSocket prontos.
4. O `ADMIN_TOKEN` é gerado automaticamente (você pode ver/alterar na aba **Environment** do Render).
> *Nota do plano grátis do Render:* o servidor hiberna após 15 min sem ninguém conectado e acorda sozinho em ~20–30 segundos quando o primeiro amigo abrir o link.

### Opção 3 — Alternativa Docker grátis: **Koyeb** ou **Fly.io**
O projeto já inclui [Dockerfile](./Dockerfile). Basta conectar o repositório no [Koyeb](https://www.koyeb.com) (plano Hobby/Free) selecionando **Dockerfile**, porta `3000`, e definir a variável `ADMIN_TOKEN`.

---

## Como gerar o App Desktop (`Open Speak.exe` — Push-to-Talk Global + System Tray)

O app desktop em **Tauri v2** (`src-tauri/`) já inclui **ícones oficiais**, **seletor de servidor com favoritos**, **Push-to-Talk global** (funciona em jogos em tela cheia) e **System Tray** (minimiza para a bandeja do Windows sem derrubar a call).

### Opção A — Compilar de graça na nuvem via GitHub Actions (sem instalar nada no PC)
1. Suba a pasta `Open Speak` para um repositório no **GitHub**.
2. Abra a aba **Actions** → **Build Open Speak Desktop (Windows)** → clique em **Run workflow**.
3. Em ~4 minutos, baixe o artefato **Open-Speak-Windows** contendo o `open-speak-desktop.exe` (portátil) e os instaladores `.exe` / `.msi` prontos para enviar aos seus amigos!

### Opção B — Compilar localmente no Windows
1. Instale o Rust via [rustup.rs](https://rustup.rs) (e o *Visual Studio C++ Build Tools*, se ainda não tiver).
2. Instale a CLI do Tauri:
   ```powershell
   cargo install tauri-cli --version "^2"
   ```
3. Compile o aplicativo:
   ```powershell
   cd "c:\Antigravity Projects\Open Speak"
   cargo tauri build
   ```
Os binários e instaladores (~5–8 MB) serão gerados em `src-tauri/target/release/bundle/`.
