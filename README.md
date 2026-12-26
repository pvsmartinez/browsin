# browsin

Browser headless por linha de comando, feito para um agente de código. Screenshot, DOM, console,
rede, PDF, clique e download — com orçamento de token no default.

```bash
browsin check localhost:5173 --wait 'document.querySelector("#root")?.children.length > 0'
```
```
check http://localhost:5173/
title Fisquin
view  1440x900 @1x · 48 nodes · page 900px tall
net   35 request(s), all ok
logs  clean (+3 log/info/debug)

snap  /tmp/browsin/<sessão>/shots/check.png
size  1440x900px · 28 KB · 1x
```

## Por que existe

Um agente que mexe em interface precisa ver o que fez. As duas opções prontas cobram caro pela
coisa errada:

- **MCP de browser** (Playwright e parentes) — quase 1 GB de Chromium em cache, `npx -y` a cada
  sessão, dezenas de tools ocupando contexto o tempo todo, e uma janela real abrindo na tela.
- **Dirigir o Chrome de verdade**, com as contas do usuário logadas. Certo quando o valor da tarefa
  **é** a sessão dele; errado para "tira um print do meu dev server".

O browsin fica no meio: um `chrome-headless-shell` (sem camada de UI — fisicamente incapaz de
aparecer na tela) com perfil descartável em `/tmp/browsin/<sessão>`, dirigido por CDP cru. 146 MB de RAM,
~700 ms do nada até o PNG.

## Instalação

**Requisitos: macOS (Apple Silicon ou Intel) e Node 22+.** Não há dependência de npm para
instalar: o cliente CDP são duas conexões `net` escritas à mão (`src/ws.mjs`, `cdpHttp`), e os dois
Chromium vêm direto do CDN Chrome-for-Testing do Google. O comando opcional `record stop` usa
`ffmpeg` (`brew install ffmpeg`) para montar GIF/MP4; todo o restante funciona sem ele.

```bash
git clone git@gitlab.com:super-company-git/game-tools/browsin.git && cd browsin
scripts/setup.sh                 # browsers + `browsin` no PATH + skill do agente
```

O `setup.sh` é idempotente — rode de novo depois de um `git pull` — e não muda nenhum arquivo
versionado. Flags: `--shell-only` (195 MB em vez de 550; o `login` passa a usar um Google
Chrome/Chromium já instalado, e fica indisponível sem um), `--force` (rebaixar os browsers),
`--no-browsers` (não baixa os browsers e imprime, numa linha, o comando para rodar uma vez:
`bash <repo>/scripts/install-browsers.sh` — eles vivem num cache que toda versão compartilha),
`--no-link`, `--no-skill`.
Ele instala em `~/.local/bin` (troque com `BROWSIN_BIN_DIR`) e symlinka cada pasta de `skills/` em
`~/.claude/skills/` e `~/.codex/skills/` quando existirem (troque com `BROWSIN_SKILL_DIRS`, separados
por `:`): `browsin` (a ferramenta) e `ui-mocks` (mostrar a tela a uma pessoa antes de construí-la:
mock com dados reais, uma ou várias opções). Um link antigo é trocado; uma pasta de verdade com o
nome de uma skill é de outra pessoa — o setup avisa e não mexe nela.

Só os browsers, sem mexer em PATH nem skill:

```bash
scripts/install-browsers.sh               # ~550 MB em ~/Library/Caches/browsin
scripts/install-browsers.sh --shell-only  # ~195 MB
```

Em **Linux** o CLI roda, mas o instalador não cobre: aponte `BROWSIN_CHROME` para um Chromium que a
máquina já tenha (ou `BROWSIN_BROWSERS` para uma pasta com o `headless-shell`). Não é caminho
testado. **Windows** não é suportado.

| | onde | pra quê |
|---|---|---|
| `headless-shell` | `<cache>/browsin/headless-shell-<versão>` | o default. Sem camada de UI: **não consegue** aparecer na tela |
| `chromium` | `<cache>/browsin/chromium` | só o `login`, que precisa de janela de verdade |

`<cache>` é `~/Library/Caches` no macOS e `$XDG_CACHE_HOME` (ou `~/.cache`) fora dele.

`browsin doctor` diz qual binário está em jogo. Faltando instalação, o browsin cai no Chrome do
sistema como **último recurso** — sempre no perfil descartável, nunca no do usuário — e o `doctor`
grita, porque fallback silencioso parece que funcionou.

Atualizar: `scripts/install-browsers.sh --force`, e depois `test/suite.sh` — a renderização muda
entre versões do Chrome. `BROWSIN_BROWSERS=<dir>` aponta para outra instalação (é assim que a
instalação limpa é testada sem tocar na oficial).

### Projeto que usa Playwright como biblioteca

O instalador também cria `~/Library/Caches/browsin/playwright-compat`: symlinks no layout que o
Playwright espera, para um projeto que use a **biblioteca** (não o MCP) dirigir os mesmos binários
em vez de baixar outro giga:

```bash
export PLAYWRIGHT_BROWSERS_PATH=~/Library/Caches/browsin/playwright-compat
```

Revisão é só nome de diretório para o Playwright, então o shim cobre as que ele costuma pedir; se
pedir uma nova, acrescente na lista do instalador.

## Usar num agente

A ferramenta sozinha não é chamada: o agente precisa saber que ela existe e que texto vem antes de
pixel. `skills/browsin/SKILL.md` é essa parte, e o `setup.sh` já a instala nos diretórios de skill
que encontrar. À mão:

```bash
ln -sfn "$PWD/skills/browsin" ~/.claude/skills/browsin     # Claude Code
```

Em agente sem sistema de skills, aponte o AGENTS.md/CLAUDE.md do projeto para o arquivo, ou cole o
conteúdo. O que não funciona é instalar o CLI e não contar para ninguém.

### Como tool do harness pi

O browsin também se registra como **tool** estruturado no harness
[pi](https://github.com/earendil-works/pi) — chamada com `action` tipado, sem depender do modelo
ler skill primeiro. A integração mora no [pi-workspace-kit](../pi-workspace-kit/) (tools por
workspace + subagentes); este README só documenta o provider do browsin. Nada vem ligado por
default: cada workspace opta via `.pi/tools.json` (descoberto subindo a árvore a partir do cwd,
mesmo gate de confiança de `.pi/extensions`).

```bash
../pi-workspace-kit/scripts/install.sh   # symlinka as extensões do kit em ~/.pi/agent/extensions/
```

Configuração — workspace (`<raiz>/.pi/tools.json`) ou global (`~/.pi/agent/tools.json`):

```json
{
  "tools": {
    "browsin": { "enabled": true, "binary": "browsin", "timeout": 120000 }
  }
}
```

- `"browsin": true` (shorthand) ou `false` (registra mas deixa inativo).
- `/tools list | enable browsin | disable browsin` no pi — toggle por sessão; `--save` persiste.
- Qualquer CLI vira tool com o provider genérico `cli` (veja `../pi-workspace-kit/ext/workspace-tools.ts`).

## Comandos

| | |
|---|---|
| `check <url\|arquivo\|pasta>` | navega, lista problemas, rede e print — uma chamada; com `--fail-on`, vira QA gate (abaixo). Uma pasta é servida por http (`serve`) |
| `open <url\|arquivo>` · `reload [--hard]` · `back` | navegação |
| `snapshot` | **comece aqui**: o que tem na tela, como seletores acionáveis |
| `dom <sel>` | rect, visibilidade, estilos computados, `outerHTML` truncado |
| `text [sel]` | `innerText` do elemento (default `body`), whitespace normalizado; `--limit N` trunca, `--nth N` desempata |
| `js '<expr>'` | avalia na página (promise resolvida, exceção vira erro de verdade) |
| `logs [--all]` | o que a página logou **entre** comandos: console, exceção, rejection, 4xx/5xx e recurso que falhou |
| `network [url]` | toda request com o status code, no nível do protocolo |
| `snap [--clip SEL] [--full] [--jpeg]` | screenshot; default viewport em 1x |
| `pdf [url] [--format a4\|a3] [--landscape]` | imprime honrando `@page` e quebra de página |
| `record film [--seconds N] [--format frames\|mp4\|gif]` | filma a página em tempo real: folha de quadros ou vídeo |
| `record start\|status\|stop\|cancel` | grava os estados de um fluxo em GIF/MP4, sem pôr frames no output |
| `click` · `hover` · `type [--enter]` · `key` · `select` | interação |
| `upload <sel> <arquivo…>` · `download <sel>` | arquivos entrando e saindo |
| `drag <de> <para>` \| `drag <sel> --by dx,dy` | canvas, tldraw, blocos |
| `scroll <y\|top\|bottom\|seletor>` | posiciona a página |
| `viewport [1280x800\|iphone\|ipad\|desktop\|wide]` | persiste entre chamadas |
| `login [url] [--note "motivo"]` | janela **visível** para autenticar à mão, uma vez; com `--note`, abre primeiro uma intersticial explicando ao usuário por que a janela surgiu |
| `serve <pasta> [--port N]` · `serve` · `serve stop` | servidor estático da sessão, sem cache, parado pelo `down` (jogo web abaixo) |
| `perf [url\|pasta] [--seconds 5] [--trace [-o f.json]]` | fps e frame time, taxa de alocação, thread principal; `--trace` salva o trace |
| `status` · `doctor` · `gc` · `down [--fresh\|--all]` | inspeciona / mata (e opcionalmente desloga) |

Seletores aceitam **CSS** ou **`text=Entrar`** — endereçar pelo que o usuário lê, em vez de
adivinhar sopa de classe Tailwind. Os dois atravessam **shadow DOM** e **iframe same-origin**.

Para ler uma página sem screenshot, `text` devolve o `innerText` normalizado (linhas em branco
colapsadas) — muito mais barato em tokens que pixel ou `outerHTML`:

```bash
browsin text                          # página inteira (default: body, cap de 2000 chars)
browsin text 'main article' --limit 400
browsin text '.card' --nth 1          # 2º match, quando o seletor casa com vários
```

### Jogo web (WebGL, Three.js)

```bash
browsin check ./meu-jogo            # serve a pasta (http, sem cache) e abre; canvas conta como mount
browsin perf --seconds 5            # na página atual: 4 linhas
browsin perf ./meu-jogo --trace     # + long tasks, pausas de GC, top self-time; trace salvo p/ DevTools
```

```
perf  5.0s · 298 frames · 59.6 fps · gl Metal Apple M1
frame p50 16.7 · p95 16.8 · p99 33.4 · max 66.7 ms · >25ms 3 (1.2s 2.3s 4.0s) · >50ms 1 (2.3s)
heap  12.3→14.1 MB (peak 18.0) · alloc 3.2 MB/s · gc≈4 · top update particles.js:120 41%, …
main  busy 40% · script 32% · layout 1% · style 2%
```

- **GPU de verdade, por padrão no macOS.** O browser sobe com ANGLE sobre Metal (`--use-angle=metal`,
  headless, sem janela); antes era `--disable-gpu` e o WebGL rodava em SwiftShader — perf 10x pior e
  imagem diferente. `--no-gpu` (ou `BROWSIN_GPU=0`) volta ao SwiftShader; `--gpu` / `BROWSIN_GPU=1`
  liga fora do macOS (flags de Linux são um palpite não testado: `BROWSIN_GPU_FLAGS` as substitui).
  São flags do processo: pedidas num comando cujo browser subiu de outro jeito, ele é **relançado**
  (a página se perde). `status` mostra o que o browser tem (`flags gpu on (metal) · audio muted ·
  cache off`). `check`, `snapshot` e `perf` avisam quando a página usa WebGL em SwiftShader.
- **Áudio mudo** (`--mute-audio`) por padrão; `--audio` / `BROWSIN_AUDIO=1` liga.
- **Cache HTTP desligado** em todo comando (`Network.setCacheDisabled`), e o `reload` já é hard: um
  módulo ES editado aparece no próximo load, qualquer que seja o servidor. `BROWSIN_CACHE=1` religa.
  O que a página buscar sozinha *entre* comandos ainda passa pelo cache — o `serve` manda
  `no-store`, que cobre esse caso também.
- **`serve`**: `node:http`, um processo por sessão, `127.0.0.1`, MIME de jogo (`.mjs`, `.wasm`,
  `.glb`, `.ktx2`…), byte ranges, nunca sai da pasta. Some com `down`/`down --all`, sozinho quando a
  sessão é coletada (o `serve.json` sumiu) ou após o TTL sem request. `check`/`open`/`perf <pasta>`
  o sobem; a porta se mantém entre trocas de pasta.
- **`perf`**: um loop de rAF ao lado do jogo (frame time real), o heap profiler por amostragem
  contando o que o GC já coletou (taxa de alocação, não o vivo) e `Performance.getMetrics`. `gc≈` é a
  contagem de quedas do heap (aproximada); com `--trace` o número exato vem do trace.

### QA gate: `check --fail-on`

Para um `make qa` ou uma esteira que abre rota por rota e precisa de um veredito de máquina:

```bash
BROWSIN_SESSION=qa browsin check localhost:5173/experiments \
  --wait 'document.querySelector("#root")?.children.length > 0' \
  --fail-on errors --json --name experiments --ignore 'favicon\.ico$'
BROWSIN_SESSION=qa browsin down      # no fim da bateria
```

- **Saída:** `0` página limpa · `2` a página falhou o gate (ou nem carregou) · `1` o próprio
  browsin não rodou (flag inválida, browser não subiu). Sem `--fail-on`, `check` sai `0` como sempre.
- **`--fail-on`**: `errors` (= tudo) ou lista com vírgula de `exceptions` (exceção não capturada e
  promise rejeitada), `console` (`console.error` e `console.assert` que falhou), `network` (request com HTTP ≥ 400 ou falha de
  rede, com URL e status; request **cancelada antes da resposta** — `AbortController`, StrictMode do
  React — não conta; resposta 4xx/5xx conta mesmo se a página abortar o corpo)
  e `wait` (o `--wait` nunca ficou verdadeiro).
- **`--settle ms`** (default `1000` com `--fail-on`, `0` sem): depois do mount, observa mais esse
  tempo e então espera as requests ainda em voo terminarem (até `--timeout`, default 15000) — é o
  que pega a API que dá 500 depois do mount e o render que quebra com a resposta. O que ainda está
  em voo no fim (stream, long-poll) vai em `pending` e não reprova.
- **`--ignore REGEX`** (repetível): tira do veredito a request cuja URL casa, ou a exceção/erro de
  console cuja mensagem casa (e o settle não espera por request ignorada); a contagem do que foi
  ignorado vem em `ignored`.
- **`--json`**: um objeto em stdout — `ok`, `target`, `url`, `title`, `failOn`, `wait {expr, ok}`,
  `error` (falha de navegação, ex. `net::ERR_CONNECTION_REFUSED`, senão `null`), `exceptions[{kind,
  message}]`, `consoleErrors[{message}]`, `failedRequests[{method, url, type, status, error}]`
  (`status` `null` quando a falha é de rede, com `error`), `pending[{method, url, type}]`,
  `ignored{exceptions, consoleErrors, failedRequests, pending}`, `requests`, `warnings`, `notes`,
  `dialogs`, `timing{totalMs, settleMs}`, `shot` (caminho do print, `null` com `--no-snap`). Com
  exit `1`, stdout traz `{"ok": false, "error": "…", "fatal": true}`.
- Rotas em sequência numa mesma sessão; `--name <rota>` para um print por rota (senão todas
  sobrescrevem `check.png`). Uma `BROWSIN_SESSION` própria mantém o gate fora do browser da sua
  sessão interativa.

### Filmar um movimento

`record film` filma a página em tempo real (`Page.startScreencast`): o comando fica preso por `--seconds` (3) e
sai com o arquivo pronto. Vem do próprio navegador, então não pede permissão de gravação de tela, não abre
janela e não deixa processo. Quem pede escolhe o que recebe:

```bash
browsin record film --do 'game.attack()'                    # folha de quadros: uma imagem, com o tempo de cada momento
browsin record film --format mp4 -o golpe.mp4               # vídeo, para um modelo que lê vídeo ou para gente
browsin record film --format mp4,frames --clip canvas -o golpe   # os dois da mesma tomada
```

O tempo zero é o disparo do `--do`. `--count` (12) é o número de momentos na folha, `--fps` (30) o do vídeo. A folha
não usa ffmpeg; mp4 e gif usam. A saída diz quantos quadros a página desenhou de verdade: com a máquina ocupada são
poucos, e aí o filme não serve para julgar fluidez (`browsin perf` serve).

### Gravar uma demonstração

`record` é propositalmente orientado a agentes: não filma o tempo de raciocínio entre comandos.
`start` guarda o estado na sessão e captura o primeiro frame; cada comando visual posterior
(`open`, `click`, `type`, `scroll`, `js` etc.) acrescenta um JPEG em disco; `stop` monta o
artefato e devolve apenas path e metadados compactos. Não há daemon ou bytes de imagem no stdout.

```bash
browsin open localhost:5173
browsin record start --name cadastro --fps 12       # default: cap de 5 min
browsin click 'text=Criar conta'
browsin type 'input[name="email"]' aluno@exemplo.com
browsin key Enter --on 'input[name="email"]' --wait 'location.pathname === "/inicio"'
browsin record stop -o out/cadastro.gif --width 960 # MP4: extensão .mp4 ou --format mp4; folha de quadros: .jpg
```

Por default, cada intervalo fica limitado a 1 segundo (`--max-gap`), eliminando as pausas do
modelo; `--max-gap 0` preserva o tempo real. `--max-seconds 0` remove o cap de cinco minutos.
`--keep-frames` preserva os JPEGs; sem ele, ficam só o GIF/MP4 e o sidecar `<saída>.json`.
`record cancel` descarta tudo, e `down` cancela uma gravação ativa. Para o agente, o artefato é o
path impresso: não leia cada frame de volta para a conversa.

## Sessões: um browser por agente

O browsin era um singleton — porta fixa e uma aba só. Dois agentes na mesma máquina brigavam pela
mesma aba: um navegava, o outro tirava print da página errada, e o `down` de um matava o browser do
outro. Agora cada sessão tem porta, perfil, `state.json` e `shots/` próprios:

| chave | quando |
|---|---|
| `BROWSIN_SESSION` | explícito, quando o chamador sabe o que está fazendo |
| `PI_SESSION_ID` | automático dentro do pi — **cada run de subagente tem o seu**, então subagentes paralelos não colidem |
| `CLAUDE_CODE_SESSION_ID` | automático no Claude Code: cada conversa tem a sua — o `login` de uma não vaza para a próxima na mesma aba |
| `TERM_SESSION_ID` | fora do pi e do Claude Code (codex, shells): isola por aba de terminal |
| `default` | sem nenhuma das anteriores — ou com `BROWSIN_DIR` explícito, que é namespace do próprio chamador |

`browsin status` mostra a sua sessão (e lista as outras vivas); `browsin down` derruba só a sua.

### Abas

Uma sessão de browser pode ter várias abas — `target=_blank`, um popup de OAuth. Por default o
próximo comando segue a aba mais recente; `browsin tabs` lista, `browsin tabs use N` fixa uma aba
para os comandos seguintes, `browsin tabs close N` fecha e `browsin tabs auto` volta a seguir a
primeira. O pin vive no `state.json`, então sobrevive entre invocações.

Comandos da mesma sessão são **serializados** por um lock cross-process: disparar dois `browsin` em
paralelo não sobe dois browsers nem faz um ler a página do outro — o segundo espera o primeiro
sair. Sessões diferentes continuam paralelas de verdade. O lock é detectado como obsoleto se o dono
morre (sem travar a sessão para sempre), e `status`/`doctor`/`gc`/`down` nunca o pegam.

A sessão `default` (sem `BROWSIN_SESSION`/`PI_SESSION_ID`) fica no layout plano, com `profile/` e
`state.json` direto em `BROWSIN_DIR` — é o que um chamador que já isola por conta própria (o kit do
pi, um teste, um run de rascunho) sempre teve. Sessões nomeadas ganham subdiretório.

### E não vaza

Uma página aberta continua renderizando sem ninguém olhando: um jogo parado custa de um terço a um
core inteiro de CPU e de 300 MB a 1 GB (a maior parte no processo de GPU, que o RSS não mostra — meça
com `footprint`). Por isso a sessão ociosa **descansa** em três passos (`src/rest.mjs`), pela mão do
janitor e sob o lock da sessão:

0. **sem desenho** (`BROWSIN_STILL_S`, 12 s): só página com `<canvas>` que está ocupando a thread principal. A
   janela é minimizada: rAF e render param, timers e rede seguem. Painel carregando dados não é tocado.
1. **pausa** (`BROWSIN_FREEZE_S`, 60 s): `Page.setWebLifecycleState: frozen`. Timers, rAF e render
   param (CPU → ~0), DOM e estado do JS ficam. O próximo comando retoma e avisa no stderr.
2. **sono** (`BROWSIN_SLEEP_MIN`, 5 min; 20 para navegador emprestado por `lease`; na rodada seguinte se o processo do
   agente que o abriu morreu): o browser sai. Perfil,
   viewport, URL e cookies de sessão ficam; o próximo comando sobe outro e reabre a URL. O estado em
   memória da página se perde.

`--keep-awake` isenta a sessão até o `down` ou 10 min sem comando (`BROWSIN_AWAKE_MIN`), e aí ela dorme; janela de `login` e gravação ativa nunca descansam.

**O browsin lembra o agente do que ele deixou aberto** (`src/remind.mjs`). O estado guarda a conversa que abriu cada
navegador (`owner`). Todo comando avisa, no stderr, dos *outros* navegadores da mesma conversa ociosos há 5 min
(`BROWSIN_REMIND_MIN`), com o comando de fechar; o mesmo aviso só volta depois de 10 min. Para alcançar o agente que
parou de usar o browsin, o harness chama `browsin remind --hook` (hook do Claude Code: JSON no stdin e no stdout). Em
`PostToolUse` ele acrescenta o aviso; em `Stop` e `SubagentStop` segura o fim uma vez, e só por navegador com
`--keep-awake`. Não é instalado sozinho; em `settings.json`, para cada um dos três eventos:

```json
{ "hooks": [{ "type": "command", "command": "browsin remind --hook", "timeout": 5 }] }
```

**Quem escolhe o navegador é o browsin** (`src/lease.mjs`). Nome de sessão é navegador, então um agente que
inventava um nome por tarefa abria um por tarefa: uma conversa deixou 12 de pé sem nunca usar mais de 4 juntos.
`browsin lease -- <comando>` roda o comando num navegador livre da conversa (`pool-<hash>-1…4`): reusa o parado,
abre outro só com todos ocupados, espera no teto e, terminado o comando (erro, sinal ou não), recolhe o navegador
em branco, sem cookie, storage nem `--keep-awake`. A vaga é um lock com pid em `.leases/<vaga>/`, fora do diretório
da sessão, porque `down` e `gc` apagam aquele; `dirty` ao lado diz que o último dono morreu sem limpar, e o próximo
limpa. Navegador emprestado nunca é ceifado pelo `gc`.

**Flags que não ajudam** (medido em 25/12/2026, cena Three.js de ~800 MB, M-series, headless shell 159; `footprint`
e tempo de CPU da árvore). O Chromium vazio pesa 37 MB; o resto é a página. Não mudaram nada além do ruído, ou
pioraram: o pacote das ferramentas (`--disable-background-networking`, `--disable-component-update`,
`--disable-features=…`), `--in-process-gpu`, `--js-flags=--optimize-for-size`, `--force-gpu-mem-available-mb=256` e
`--disable-site-isolation-trials --renderer-process-limit=1` (este segura 439 MB depois de fechar a aba, contra 80).
Duas cenas no mesmo browser: 1588 MB contra 1787 em dois, mesma CPU; não paga perder o isolamento.

Sessão órfã é memória parada, então `launch` roda um coletor antes de subir.
Sessão com browser morto é apagada; sessão ociosa há mais de `BROWSIN_TTL_MIN` (default 60 min) é
derrubada; acima de `BROWSIN_MAX_SESSIONS` (default 8) as mais ociosas são ceifadas. `browsin gc`
roda isso à mão e diz o que fez, e `browsin down --all` derruba todas de uma vez.

O buraco que restava: se o **último** comando que lançou browser morreu com o harness (run do pi,
sessão do Claude, terminal perdido), ninguém mais roda `gc` — e o browser fica de pé para sempre.
O `launch` então cria um **janitor**: um processo Node destacado, um por base (`BROWSIN_DIR`), que
repete o mesmo `gc` num timer (no máximo a cada 10 min) e sai sozinho quando nenhuma sessão
administrada tem browser vivo. Um por base é garantido por lock atômico com pid do dono
(`.janitor-lock` — dono morto é detectado e o lock roubado, como o lock de sessão). Ele nunca
ceifa a sessão de um comando em andamento (o lock de sessão vivo é revalidado no ponto de matar,
fechando a corrida com o snapshot), e antes de qualquer `kill` o pid tem que se provar no `ps`
como o browser do perfil da sessão (`--user-data-dir` exato + mesmo uid) — um pid reutilizado por
processo alheio nunca é morto às cegas, nem por ele nem pelo `gc`. Nunca toca em browser de outro
usuário (a varredura `ps` filtra por uid), herda o `BROWSIN_DIR` do launch que o criou e não
instala nada global. `BROWSIN_JANITOR=off` desliga (a suíte de testes faz isso para ser
hermética); `BROWSIN_JANITOR_INTERVAL_S` muda o intervalo; `BROWSIN_JANITOR_LOG=<arquivo>` loga
as ceifas.

Dois buracos que o coletor cobre e que valem saber: browser que perdeu o `state.json` (varrido por
`ps --user-data-dir` — senão fica imortal) e a sessão `default`, que é o layout plano e por isso
precisa ser coletada pelo `gc` de *outra* sessão (uma sessão nunca derruba o browser que está
usando). Sem o `state.json`, a idade passa a ser o mtime do diretório — foi o que fez o `down`
parar de deixar 200 MB invisíveis para sempre.

O `gc` também varre os bases **irmãos** (`/tmp/browsin*`: os dirs por-run do kit, testes, runs
manuais) e mata browser órfão sob eles, porque o coletor de um `BASE` só vê o próprio base — era
assim que a máquina acumulava `chrome-headless-shell` de dias. Arquivos de base alheio não são
apagados (o kit preserva `shots/` depois de dispor o browser); a carência para um browser recém
subo é `BROWSIN_ORPHAN_GRACE_S` (default 300s).

| variável | para quê |
|---|---|
| `BROWSIN_SESSION` | namespace da sessão (default: `PI_SESSION_ID`, senão `CLAUDE_CODE_SESSION_ID`, senão `TERM_SESSION_ID`, senão `default`) |
| `BROWSIN_DIR` | raiz (default `/tmp/browsin`); sessões nomeadas viram subdiretório, a `default` fica na raiz |
| `BROWSIN_PORT` | porta fixa (default: o Chrome escolhe uma livre; `state.json` guarda qual) |
| `BROWSIN_STILL_S` · `BROWSIN_FREEZE_S` · `BROWSIN_SLEEP_MIN` | descanso da sessão ociosa: para o desenho de canvas (12) · pausa a página (60) · encerra o browser (5). `0` desliga |
| `BROWSIN_REMIND_MIN` | ociosidade para lembrar o agente do navegador aberto (5). `0` desliga |
| `BROWSIN_GPU` (1/0) · `BROWSIN_GPU_FLAGS` | GPU (default on no macOS) e as flags exatas quando ligada |
| `BROWSIN_AUDIO=1` · `BROWSIN_CACHE=1` | som ligado · cache HTTP ligado (default: mudo, sem cache) |
| `BROWSIN_TTL_MIN` · `BROWSIN_MAX_SESSIONS` | coleta: ociosidade e teto de sessões vivas |
| `BROWSIN_POOL_MAX` · `BROWSIN_POOL` | `lease`: navegadores por conversa (4) · nome do grupo (default: o id da conversa) |
| `BROWSIN_JANITOR` (=off desliga) · `BROWSIN_JANITOR_INTERVAL_S` | zelador pós-harness: desliga e intervalo (default 600s) |
| `BROWSIN_CDP_TIMEOUT_MS` | deadline default de **cada mensagem CDP no WebSocket** (60000; `0` espera para sempre). É o único tier que a variável move: não toca `/json/*` de controle (5s; `tabs close` pede 2s), `snap`/`pdf` (180s), o handshake do WebSocket (10s) nem a espera de evento (`once`, 15s ou o `--timeout` do comando). Estourou, o comando sai 1 em vez de pendurar e segurar o lock da sessão |

## Três decisões de projeto

**O orçamento é token, não megabyte.** `snap` sai em 1x por default porque `2560x1600` custa 8x
mais token que `1280x800` e quase nunca responde melhor. E a saída é texto-primeiro: `snapshot`
lista a tela inteira em ~250 tokens onde um print custa ~1500.

**Sem daemon.** O coletor de console/erro roda **dentro da página**
(`Page.addScriptToEvaluateOnNewDocument` → `window.__browsin`). Cada invocação do CLI é um
processo curto que ataca a mesma aba e drena o buffer — não existe processo de fundo guardando
estado, e o que o CDP zera ao desconectar (viewport, coletor) é restaurado no attach a partir do
`state.json` da sessão. `record` preserva essa decisão: os próprios comandos capturam keyframes;
não há gravador residente entre uma ação e outra, e `record film` só existe enquanto o comando roda. (A exceção posterior é o **janitor**: um
processo destacado por base que só repete o `gc` no timer e não guarda estado de sessão nenhum —
sem ele, o browser cujo harness morreu ficava de pé para sempre.)

**Uma resolução de seletor para todos os comandos.** `text=`, shadow DOM e iframe vivem num só
helper injetado (`window.__bq`), que devolve também o **offset do frame** — é o que faz um clique
por coordenada acertar um botão dentro de um iframe. Comando novo herda tudo isso de graça.

## Testes

```bash
test/suite.sh     # suíte de aceitação, incluindo os casos que só quebram em documento real
```

A bateria cobre console/rede/recurso, o QA gate (`check --fail-on`, contra um servidor HTTP de
fixture: 500 tardio, 404, abort, request sem fim, página inalcançável), snapshot, os quatro modos de `snap`, PDF paginado, diálogo
`confirm()`, select, upload, download de blob, drag em canvas, shadow DOM, iframe, sessões
concorrentes (incluindo cold start paralelo), o lock de sessão e a coleta, e todos os caminhos de
erro. É **hermética**: roda num `BROWSIN_DIR`
temporário, então `down --all` e `gc` não tocam no browser que outro agente esteja usando. Rode
antes de mexer em qualquer coisa.

## Armadilhas

- **Esperar é a parte difícil, não capturar.** `open`/`check` já esperam (até 1,5s) o body deixar
  de ser vazio, o que tira muitos SPAs do print em branco sem configuração. Para um marcador
  próprio, `--wait '<expr>'` é sempre melhor; `--no-wait` desliga a espera automática (app
  só-canvas). `check` avisa quando ainda ficou vazio (`body renders no text`).
- **Perfil descartável = deslogado.** Todo app cai na tela de login. É a feature. Para portal
  logado, `browsin login <url>` abre uma janela visível uma vez; o cookie fica no perfil do
  browsin e todo comando headless depois herda. Com `--note "motivo"`, a janela abre primeiro
  numa intersticial explicando ao humano por que surgiu (com botão "Continue to <url>"; sem
  URL, pede pra fechar a janela ao terminar) — útil quando o agente roda sem o usuário
  esperando uma janela na tela:

  ```bash
  browsin login https://app.exemplo.com --note "Preciso que você autentique no painel X para eu continuar a tarefa."
  ```

  O primeiro comando comum depois do `login` fecha a janela visível e relança headless no mesmo
  perfil; a página volta a `about:blank` (o cookie, não a navegação, é o que persiste). O login
  é da sessão: outras não o veem, e `down --fresh`, o TTL de ociosidade ou o teto de sessões vivas
  (`BROWSIN_MAX_SESSIONS`, a mais ociosa sai com o perfil) o apagam. Ambos os
  builds rodam com `--use-mock-keychain` — sem isso o chromium headed cifra o cookie com a chave
  do Keychain e o headless shell não decifra, e o login some no relançamento. A janela é ativada
  por pid (`NSRunningApplication`), porque um processo destacado nasce atrás de tudo.
- **`viewport --dpr` ≠ `snap --dpr`.** O primeiro é o `devicePixelRatio` que a *página* vê (media
  query, `srcset`); o segundo é a densidade do arquivo. O CDP multiplica os dois, então o `snap`
  divide de volta — pedir 1x num viewport @2x não pode render imagem 4x.
- **A fronteira com o Chrome tem prazo.** Página travada num laço de JS, renderer morto ou
  browser que aceita a conexão e não responde são estados que já existiram: sem deadline o `send`
  ficava pendente para sempre, o comando nunca saía e o lock da sessão (liberado no `exit`) ia com
  ele — a sessão inteira parava até o lock vencer. Agora cada **mensagem** CDP tem 60s por default,
  e só esse tier é ajustável (`BROWSIN_CDP_TIMEOUT_MS`, `0` desliga): os outros são fixos e
  escolhidos por custo — `snap`/`pdf` 180s (rasterizam página grande de verdade), `/json/*` de
  controle 5s (`tabs close` pede 2s), handshake do WebSocket 10s, e `once` espera o `--timeout`
  (15s default) porque é espera de fluxo, não de mensagem. Socket fechado no meio rejeita o que
  estava em voo com `CDP socket closed before <método> answered` — mensagens e eventos (`once`)
  pendentes. O comando sai não-zero e o próximo já anda no mesmo browser. `--timeout` continua mandando no que é espera de *fluxo* (mount, `--wait`,
  requests em voo); o deadline do CDP é o piso de cada mensagem, não o teto da operação.
- **Dentro de um sandbox do macOS o Chrome não consegue se sandboxar.** Harness que roda as tools
  sob Seatbelt (`sandbox-exec`) mata os filhos do Chrome com `sandbox initialization failed`, e o
  primeiro comando caía com `CDP socket error before Page.enable answered`. Agora um browser recém
  lançado que perde o socket assim é relançado uma vez com `--no-sandbox`, e a sessão lembra
  (`noSandbox` no `state.json`). `BROWSIN_NO_SANDBOX=1` força desde o início. Fora de sandbox o
  sandbox do Chrome continua ligado.
- **`snap` do viewport não reflui a página.** O print padrão (a área visível) captura sem
  `captureBeyondViewport`, então não dispara `resize` — apps que redesenham no resize (canvas,
  Blockly) ficam intactos. `--clip`/`--full` usam `captureBeyondViewport` para renderizar o que
  está fora da tela, e aí a página é relayoutada uma vez.
- **`logs` drena.** Ler duas vezes não repete. E qualquer comando que age (`click`, `key`, `type`)
  também drena ao reportar.
- **Erro antes de um redirect não some.** `open`, `reload`, `check` e as ações (`click`, `key`,
  `type`, `js`, `upload`, `drag`, `download`, `pdf`) leem exceção e `console.error` do protocolo,
  que sobrevive ao documento: o erro que a página loga antes de se substituir (um bounce de auth,
  o link que o clique seguiu, o form que o Enter enviou) aparece no relatório do próprio comando.
  O resto (warn, log, recurso, http) vem do buffer da página. Só o `logs` lê apenas o buffer — o
  que acontece entre comandos —, e esse morre com o documento.
- **`--clip 'text=…'` pega o menor elemento que contém o texto**, quase sempre menor do que a
  caixa que você quer fotografar. Para print, prefira um seletor CSS do container, ou `--pad`.
- **Descendente não atravessa shadow boundary.** Use o seletor como ele é *dentro* do componente
  (`#shadowbtn`), não um caminho pelo host (`my-widget button`).
- **iframe cross-origin é invisível.** O piercing só alcança `contentDocument` acessível.
- **Chromium só.** Bug de Safari/WebKit ou Firefox não aparece aqui.
- **`state.json` pode sumir com o browser vivo** (`/tmp` limpo, dois `BROWSIN_DIR`). Nesse caso o
  `down` mata pelo dono da porta, o `status` diz `adopted from the port` e o `gc` varre o browser
  órfão pelo `--user-data-dir`. Antes disso o headless shell ficava imortal.
- **Sessão não é browser.** `down` derruba o browser e mantém perfil e `shots/` da sessão (é onde os
  cookies ficam); o coletor só apaga o diretório quando a sessão passa do TTL. Para sumir com tudo
  agora, `down --all --fresh`.

## Licença

MIT — veja [LICENSE](LICENSE).
