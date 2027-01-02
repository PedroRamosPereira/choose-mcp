<div align="center">

<img src="docs/assets/hero.svg" alt="choose-mcp: decisões estruturadas para agentes de IA" width="100%">

<br><br>

[![npm](https://img.shields.io/npm/v/choose-mcp?style=flat-square&labelColor=0b0d0e&color=23282d)](https://www.npmjs.com/package/choose-mcp)
[![Node](https://img.shields.io/badge/node-%3E%3D22-23282d?style=flat-square&labelColor=0b0d0e)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-23282d?style=flat-square&labelColor=0b0d0e)](tsconfig.json)
[![MCP](https://img.shields.io/badge/MCP-stdio-23282d?style=flat-square&labelColor=0b0d0e)](https://modelcontextprotocol.io)
[![License](https://img.shields.io/badge/license-ISC-23282d?style=flat-square&labelColor=0b0d0e)](LICENSE)

Português (BR) · [English](README.en.md)

</div>

`choose-mcp` é um servidor [MCP](https://modelcontextprotocol.io) que expõe uma ferramenta, `choose`. O agente envia um contexto, uma pergunta e um mapa de opções nomeadas; o servidor devolve a opção escolhida, a probabilidade de cada opção e uma flag `uncertain` quando a confiança fica abaixo do limiar configurado.

Dois backends intercambiáveis calculam as probabilidades:

- `llm` funciona com qualquer servidor compatível com OpenAI que retorne logprobs de tokens (Ollama, llama.cpp, vLLM, OpenAI), com fallback por amostragem quando não houver logprobs. Não exige conta extra.
- `typesafe` chama o modelo Jev da TypeSafe, um modelo dedicado a decisão que devolve probabilidades tipadas direto na resposta. Opcional.

O schema da ferramenta, a entrada e a saída são idênticos nos dois backends.

## Início rápido

Você não precisa clonar nem compilar o repositório; o cliente MCP sobe o servidor via `npx`. Escolha um backend:

```bash
# Qualquer LLM compatível com OpenAI (exemplo: Ollama local)
claude mcp add choose -e CHOOSE_LLM_MODEL=qwen2.5:7b-instruct -- npx -y choose-mcp

# Ou o Jev da TypeSafe
claude mcp add choose -e TYPESAFE_API_KEY=sua-chave -- npx -y choose-mcp
```

### Testar a instalação (`doctor`)

Antes de usar no agente, rode o comando `doctor` com as mesmas variáveis de ambiente para conferir se está tudo pronto:

```bash
# Backend llm (exemplo: Ollama local)
CHOOSE_LLM_MODEL=qwen2.5:7b-instruct npx -y choose-mcp doctor

# Backend typesafe (Jev)
TYPESAFE_API_KEY=sua-chave npx -y choose-mcp doctor
```

O comando mostra o motor ativo, faz uma decisão real de exemplo (pode ter custo pequeno em APIs pagas) e explica em palavras simples o resultado ou o próximo passo em caso de falha (sem configuração, servidor fora do ar, chave recusada ou modelo sem probabilidades). Se o modelo recusar `logprobs` e acionar o fallback automático por amostragem, o `doctor` avisa quantas amostras foram usadas. Nenhuma chave de API é exibida na tela.

Rodando a partir do código-fonte, use `npm run doctor`.

### Plugin do Claude Code (servidor + skill)

```text
/plugin marketplace add PedroRamosPereira/choose-mcp
/plugin install choose@choose-mcp
```

O plugin registra o servidor MCP e instala a skill `choose` (`skills/choose/SKILL.md`), que orienta o Claude sobre quando e como chamar a ferramenta. Na instalação, ele pede as configurações do LLM ou a chave da TypeSafe; para alterar depois, rode `claude plugin configure choose`.

### Rodando a partir do código-fonte

```bash
git clone https://github.com/PedroRamosPereira/choose-mcp.git
cd choose-mcp
npm install
npm run build
claude mcp add choose -e CHOOSE_LLM_MODEL=qwen2.5:7b-instruct -- node "$PWD/dist/index.js"
```

### Publicação no Registro oficial de MCP

Os metadados do Registro oficial ficam em `server.json` e no campo `mcpName` do `package.json`. Depois de publicar uma nova versão no npm (com `server.json` atualizado para a mesma versão), publique no Registro com o `mcp-publisher`:

```bash
mcp-publisher login github
mcp-publisher publish
```

## Por que usar

Agentes escolhem entre opções fixas o tempo todo: qual subagente pega uma tarefa, quanto esforço de raciocínio ela exige, qual rascunho ficou melhor ou quais arquivos têm relação com um bug. Quando o LLM decide no meio do próprio texto, você recebe só a resposta final, sem distribuição de probabilidade nem aviso de que a disputa foi apertada.

O `choose` transforma essa escolha em uma chamada tipada:

- A resposta fica restrita às chaves de opções que você enviou.
- Cada opção recebe uma probabilidade numérica.
- Quando a confiança cai abaixo do limiar, a resposta retorna `uncertain: true` para o agente parar e consultar você antes de agir.

## Exemplos

### Escolher o nível de esforço

Rodar toda tarefa com esforço máximo queima tokens e tempo; rodar tudo no mínimo deixa passar bugs difíceis. O orquestrador pode consultar o nível de esforço antes de delegar:

```json
{
  "context": { "task": "Corrigir um erro de digitação no README" },
  "question": "Qual nível de esforço esta tarefa exige?",
  "options": {
    "low": "Tarefa trivial e mecânica, sem raciocínio em várias etapas",
    "medium": "Tarefa comum de código, com algum contexto para ler",
    "high": "Tarefa ambígua, de arquitetura ou depuração difícil"
  }
}
```

```json
{
  "choice": "low",
  "confidence": 0.93,
  "probabilities": { "low": 0.93, "medium": 0.06, "high": 0.01 },
  "uncertain": false
}
```

Troque as opções por nomes de modelos e você tem roteamento de modelo. Quando as probabilidades ficam divididas entre `medium` e `high`, `uncertain: true` evita que o agente escolha o modelo mais barato no chute.

### Rotear uma tarefa

```json
{
  "context": { "task": "Refatorar o módulo de pagamentos", "repository": "api-loja" },
  "question": "Qual agente deve executar esta tarefa?",
  "options": {
    "codex": "Agente focado em refatoração e código backend",
    "claude": "Agente focado em revisão, documentação e texto",
    "none": "Nenhum dos agentes serve para esta tarefa"
  },
  "mode": "single"
}
```

```json
{
  "choice": "codex",
  "confidence": 0.87,
  "probabilities": { "codex": 0.87, "claude": 0.11, "none": 0.02 },
  "uncertain": false
}
```

### Filtrar uma lista

Use `mode: "multi"` quando mais de uma opção pode servir. Cada item é avaliado de forma independente, e os casos de fronteira caem em `doubtful`:

```json
{
  "context": { "goal": "Encontrar arquivos ligados ao bug de login", "bug": "A sessão expira logo após o login" },
  "question": "Este arquivo tem relação provável com o bug?",
  "options": {
    "src/auth/session.ts": "Criação e expiração de sessão",
    "src/auth/middleware.ts": "Valida o cookie de sessão nas requisições",
    "src/ui/Button.tsx": "Componente genérico de botão"
  },
  "mode": "multi"
}
```

```json
{
  "approved": ["src/auth/session.ts", "src/auth/middleware.ts"],
  "probabilities": {
    "src/auth/session.ts": 0.91,
    "src/auth/middleware.ts": 0.54,
    "src/ui/Button.tsx": 0.04
  },
  "doubtful": ["src/auth/middleware.ts"],
  "uncertain": true
}
```

## Como funciona

```text
mode: "single"  (limiar padrão = 0.6)
0.0 ───────────────────────── 0.6 ──────────────── 1.0
│        uncertain: true       │  uncertain: false   │

mode: "multi"   (limiar padrão = 0.6)
0.0 ──────────── 0.4 ──── 0.5 ──── 0.6 ─────────── 1.0
│    rejeitada    │    doubtful     │    aprovada    │
                  └─── uncertain ───┘
                           └───── approved (>= 0.5) ─┘
```

| Modo | O que é perguntado | Uso típico | Saída |
| --- | --- | --- | --- |
| `single` | Uma pergunta `choice` com todas as opções | Roteamento de tarefa, escolha de esforço ou modelo, seleção do melhor rascunho | `{ choice, confidence, runnerUp, margin, probabilities, uncertain }` |
| `multi` | Uma pergunta Sim/Não por opção | Filtrar arquivos, issues ou resultados de busca | `{ approved, probabilities, doubtful, uncertain }` |

No modo `multi`, opções com probabilidade `>= 0.5` entram em `approved`, ordenadas da maior para a menor. Valores perto de `0.5` indicam dúvida: com o limiar padrão de `0.6`, qualquer item estritamente entre `0.4` e `0.6` entra em `doubtful` e liga `uncertain: true`. Um limiar de `0.5` ou menor desativa `doubtful`, da mesma forma que nunca marca dúvida em uma decisão `single` de duas opções (onde a vencedora tem pelo menos `0.5`).

Como cada backend opera:

| | `typesafe` | `llm` |
| --- | --- | --- |
| `single` | Uma pergunta `choice` | Uma chamada em `/v1/chat/completions`, opções rotuladas de `A` a `Z` (até 26), probabilidades lidas dos `top_logprobs` do primeiro token |
| `multi` | Uma pergunta `noul` por opção em uma única requisição | Uma chamada Sim/Não por opção, executadas em paralelo (`CHOOSE_LLM_CONCURRENCY`) |
| Limite de opções | 2 a 255 | `single`: 2 a 26. `multi`: 2 a 255 |
| Calibração | Feita pelo Jev | Ajustada com `CHOOSE_LLM_TEMPERATURE` (veja [Calibração](#calibração)) |

## Configuração

### Escolha do backend

| `CHOOSE_BACKEND` | `TYPESAFE_API_KEY` | `CHOOSE_LLM_MODEL` | Backend ativo |
| --- | --- | --- | --- |
| `typesafe` ou `llm` | qualquer | qualquer | Valor definido |
| (vazio) | definida | qualquer | `typesafe` (mantém instalações antigas funcionando) |
| (vazio) | vazia | definida | `llm` |
| (vazio) | vazia | vazia | Aviso na inicialização via stderr; chamadas retornam erro de configuração |

### Variáveis de ambiente

| Variável | Backend | Padrão | Descrição |
| --- | --- | --- | --- |
| `CHOOSE_BACKEND` | ambos | auto | `typesafe` ou `llm` |
| `CHOOSE_THRESHOLD` | ambos | `0.6` | Confiança mínima antes de marcar `uncertain: true`, entre `0` e `1` |
| `CHOOSE_CACHE_DIR` | ambos | | Diretório para cache em disco de decisões idênticas (desligado quando vazio) |
| `CHOOSE_CACHE_TTL_MS` | ambos | `3600000` | Validade em milissegundos de cada entrada do cache em disco |
| `CHOOSE_ASK_USER` | ambos | `0` | Quando `1`, pede decisão ao usuário via MCP elicitation quando `uncertain: true` no modo `single` (se o cliente declarar suporte) |
| `CHOOSE_ASK_USER_TIMEOUT_MS` | ambos | `30000` | Timeout em milissegundos da rodada de elicitation em clientes `2025-11-25` (evita travamento) |
| `CHOOSE_LOG_PATH` | ambos | | Caminho de arquivo JSONL local para registrar decisões e habilitar a ferramenta `choose_feedback` (desligado quando vazio; aceito direto em `npm run calibrate`) |
| `TYPESAFE_API_KEY` | typesafe | | Chave da API TypeSafe (obrigatória no `typesafe`) |
| `JEV_MODEL` | typesafe | `jev-latest` | Versão do modelo Jev |
| `TYPESAFE_BASE_URL` | typesafe | `https://api.typesafe.ai` | URL base da API TypeSafe |
| `CHOOSE_LLM_MODEL` | llm | | Nome do modelo, ex.: `qwen2.5:7b-instruct` ou `gpt-4.1-mini` (obrigatória no `llm`) |
| `CHOOSE_LLM_BASE_URL` | llm | `http://localhost:11434/v1` | Qualquer URL `/v1` compatível com OpenAI |
| `CHOOSE_LLM_API_KEY` | llm | | Enviada como token Bearer quando definida |
| `CHOOSE_LLM_TEMPERATURE` | llm | `1` | Temperature scaling pós-processamento para calibrar `single` (não é a temperatura de amostragem) |
| `CHOOSE_LLM_SAMPLES` | llm | `0` | Quando `> 0`, estima probabilidades amostrando `N` respostas se a API não devolver logprobs |
| `CHOOSE_LLM_AUTO_SAMPLES` | llm | `5` | Amostras usadas no fallback automático quando a API retorna HTTP 400 recusando `logprobs` (`0` desliga) |
| `CHOOSE_LLM_EARLY_STOP` | llm | `0` | Quando `1`, interrompe a amostragem cedo se as primeiras respostas concordarem ou a maioria já estiver garantida |
| `CHOOSE_LLM_PERMUTATIONS` | llm | `1` | Número de permutações de ordem das opções no modo `single` (tira a média; marca `uncertain: true` se a vencedora mudar entre ordens; custo N× chamadas) |
| `CHOOSE_LLM_CONCURRENCY` | llm | `4` | Chamadas paralelas no modo `multi` |
| `CHOOSE_LLM_PREFIX_WARMUP` | llm | `0` | Quando `1`, finaliza a 1ª opção do modo `multi` antes de abrir o paralelismo para aquecer o cache de prefixo do provedor (meça com `npm run bench:cache`) |
| `CHOOSE_LLM_TIMEOUT_MS` | ambos | `60000` | Timeout por chamada em milissegundos (vale também para o Jev, apesar do nome) |

### Notas sobre o backend `llm`

O backend `llm` espera que `/v1/chat/completions` devolva `logprobs` (`top_logprobs: 20`): modelos OpenAI sem raciocínio, vLLM, llama.cpp e Ollama `>= 0.12.11` (o suporte nessa rota compatível com OpenAI já variou entre versões do Ollama, então confira a sua).

- Modelos de raciocínio (série o, gpt-5) que rejeitam `logprobs` com HTTP 400 ativam automaticamente o fallback por amostragem (`CHOOSE_LLM_AUTO_SAMPLES`, padrão `5`), devolvem `source: "sampling"` com aviso de passos de `1/N` e ficam lembrados em memória durante o processo para não repetir o erro. Defina `CHOOSE_LLM_AUTO_SAMPLES=0` para desativar.
- A massa de probabilidade que o modelo coloca fora dos rótulos permitidos conta como perda de cobertura: reduz `confidence` no modo `single` e puxa a pontuação para `0.5` no modo `multi`, acionando `uncertain` sozinha.
- Se o modelo colocar massa praticamente nula nos rótulos permitidos (por exemplo, um modelo verboso ou com modo thinking ativo), a chamada falha com erro em vez de chutar.
- No modo `multi`, cada opção dispara uma requisição própria levando o `context` inteiro, então `N` opções custam `N` vezes o contexto. Em listas longas, mantenha o `context` enxuto. Servidores com cache de prefixo (vLLM, llama.cpp) absorvem boa parte desse custo porque o contexto vem no início do prompt.
- APIs sem logprobs (como a camada compatível com OpenAI da Anthropic) exigem `CHOOSE_LLM_SAMPLES=N`. A confiança passa a variar em passos de `1/N`: com `N=5` e limiar `0.6`, 3 respostas iguais em 5 passam.

## Calibração

Probabilidade de token não é sinônimo de taxa de acerto calibrada. Modelos ajustados para instrução costumam ser superconfiantes, então um `0.90` pode corresponder a bem menos na prática. O Jev faz essa calibração internamente. No backend `llm`, você ajusta `CHOOSE_LLM_TEMPERATURE`: valores acima de `1` suavizam um modelo superconfiante e valores abaixo de `1` deixam a curva mais incisiva. O ajuste nunca muda a `choice` vencedora, só `probabilities` e `confidence`.

Monte de 50 a 200 decisões reais com o gabarito, um objeto JSON por linha (veja [`scripts/calib.example.jsonl`](scripts/calib.example.jsonl)):

```json
{"context": {"task": "Corrigir um typo"}, "question": "Qual esforço?", "options": {"low": "...", "medium": "...", "high": "..."}, "answer": "low"}
```

Rode o script de calibração:

```bash
CHOOSE_LLM_MODEL=qwen2.5:7b-instruct npm run calibrate -- calib.jsonl
```

Para checar regressões de calibração (usado também no workflow manual `.github/workflows/calibration-guard.yml` com `scripts/calib.golden.jsonl` e `scripts/calib.baseline.json`):

```bash
CHOOSE_LLM_MODEL=qwen2.5:7b-instruct npm run calibrate -- scripts/calib.golden.jsonl --baseline scripts/calib.baseline.json --report calibration-report.md
```

O script consulta cada exemplo uma vez, busca o melhor `T` entre `0.25` e `5.0` por log-verossimilhança negativa e imprime a acurácia, o ECE de 5 faixas antes e depois, o `CHOOSE_LLM_TEMPERATURE` sugerido, uma comparação de ECE com calibração isotônica (PAVA com validação cruzada), uma tabela de conjuntos de predição conformais (`uncertain` quando o conjunto plausível não tem exatamente 1 opção) e a tabela ligando `CHOOSE_THRESHOLD` (`0.5` a `0.9`) ao percentual de decisões automáticas e à acurácia delas. Escolha o menor limiar que entregue a acurácia desejada (ou o corte conformal `1 - q` sugerido para o `alpha` escolhido).

- O `T` encontrado vale apenas para aquele modelo e formato de prompt. Recalibre se um dos dois mudar.
- O ajuste de `CHOOSE_LLM_TEMPERATURE` vale apenas para o modo `single`. Para medir `CHOOSE_THRESHOLD` no modo `multi`, passe um JSONL com `"approved": [...]` (veja [`scripts/calib.multi.example.jsonl`](scripts/calib.multi.example.jsonl)): o script detecta o formato automaticamente (ou use `--mode multi`) e imprime precisão, recall, F1, ECE binário e a tabela de acurácia por limiar.
- Se `T` cair na borda da faixa de busca (`0.25` ou `4.95+`), o script emite aviso: provavelmente faltam exemplos ou o modelo serve mal para a tarefa.

## Configuração por cliente

<details>
<summary>Claude Code</summary>

```bash
claude mcp add choose --scope user -e CHOOSE_LLM_MODEL=qwen2.5:7b-instruct -- npx -y choose-mcp
# ou, com o Jev:
claude mcp add choose --scope user -e TYPESAFE_API_KEY=sua-chave -- npx -y choose-mcp
```

</details>

<details>
<summary>Codex</summary>

```toml
# ~/.codex/config.toml
[mcp_servers.choose]
command = "npx"
args = ["-y", "choose-mcp"]
env = { CHOOSE_LLM_MODEL = "qwen2.5:7b-instruct" }   # ou { TYPESAFE_API_KEY = "sua-chave" }
```

</details>

<details>
<summary>Hermes Agent</summary>

O Hermes não repassa variáveis de ambiente do shell para servidores MCP. Declare-as no bloco `env` de `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  choose:
    command: "npx"
    args: ["-y", "choose-mcp"]
    env:
      CHOOSE_LLM_MODEL: "qwen2.5:7b-instruct"   # ou TYPESAFE_API_KEY: "sua-chave"
```

Depois rode `/reload-mcp` no chat.

</details>

<details>
<summary>OpenBot</summary>

O OpenBot executa os agentes pelas próprias CLIs (Claude Code, Codex e outras). Registre o servidor na CLI usada pelo seu agente, conforme os blocos acima.

</details>

> [!TIP]
> Quando `uncertain: true` volta sem regra definida, o agente para e mostra as opções com as probabilidades. Se quiser deixá-lo prosseguir sozinho, adicione esta regra às instruções dele:
> ```text
> Quando choose retornar uncertain=true, siga com a opção de maior probabilidade e registre isso na resposta.
> ```

## Uso autônomo pelo agente

O ideal é o agente chamar `choose` sempre que surgir uma decisão real, sem você precisar mencionar a ferramenta. Três mecanismos cuidam disso:

1. Instruções do servidor enviadas no handshake do MCP (funciona em qualquer cliente MCP). Clientes como o Claude Code injetam esse texto no prompt de sistema mesmo quando os schemas das ferramentas são carregados sob demanda.
2. A skill `choose` do plugin do Claude Code (`skills/choose/SKILL.md`), que carrega sob demanda com padrões prontos para roteamento, escolha de esforço e filtragem de listas.
3. Uma regra direta nas instruções do seu agente (como `CLAUDE.md` ou `AGENTS.md`):

```text
Antes de delegar uma tarefa, escolher nível de esforço ou modelo, escolher entre resultados ou filtrar uma lista, chame a ferramenta choose em vez de decidir de cabeça. Pule quando só uma opção for razoável.
```

Tanto as instruções do handshake quanto a skill também avisam quando não chamar `choose`: cada chamada consulta outro modelo, então escolhas triviais ou já definidas ficam com o próprio agente.

## Estrutura do projeto

```text
choose-mcp/
├── .claude-plugin/          # Manifestos do plugin e do marketplace do Claude Code
├── .github/workflows/
│   └── testes.yml           # Typecheck e testes em todo PR e push na main (Node 22)
├── .mcp.json                # Registro do servidor MCP usado pelo plugin
├── docs/assets/
│   └── hero.svg             # Cabeçalho e diagrama de arquitetura em ASCII Pure Terminal
├── skills/choose/
│   └── SKILL.md             # Skill: quando e como chamar choose
├── src/
│   ├── doctor.ts            # Comando CLI `doctor`: valida configuração, testa uma decisão e explica falhas
│   ├── index.ts             # Servidor MCP, instruções, schemas Zod, seleção de backend e cliente Jev
│   └── llm.ts               # Backend compatível com OpenAI: logprobs, temperature scaling e fallback por amostragem
├── scripts/
│   ├── calibrate.mjs        # Ajusta CHOOSE_LLM_TEMPERATURE e gera tabela de limiar a partir de JSONL
│   └── calib.example.jsonl  # Exemplo de entrada para calibração
├── test/
│   └── e2e.mjs              # APIs locais simuladas + cliente MCP real via stdio
├── package.json
└── tsconfig.json
```

## Decisões técnicas

- As dependências de runtime ficam em dois pacotes (`@modelcontextprotocol/server` v2 e `zod`), com suporte nativo à revisão MCP `2026-07-28` (`server/discover`, `ttlMs` e `cacheScope`) mantendo compatibilidade com clientes da revisão `2025-11-25`, usando `fetch` e `AbortSignal.timeout` nativos do Node.
- Os backends seguem a mesma assinatura de função, escolhida por um único `if`, sem camada de abstração extra. `src/llm.ts` fica em arquivo separado porque `src/index.ts` conecta o servidor stdio ao ser importado, o que impediria testar `labelMass` e `scale` isoladamente.
- O Zod valida a entrada antes de qualquer chamada externa (2 a 255 opções e limiar entre `0` e `1`). Um `CHOOSE_THRESHOLD` inválido derruba o processo na partida em vez de desativar `uncertain` em silêncio.
- A massa de logprob fora dos rótulos permitidos entra como sinal de incerteza em vez de ser descartada na renormalização, então a saída dispensa campos extras.
- A ferramenta `choose` declara `outputSchema` e retorna `structuredContent` junto do texto JSON, para que clientes validem respostas tipadas.
- Falhas nas APIs voltam ao agente como `isError: true`, permitindo nova tentativa ou aviso ao usuário. Os dois backends usam a mesma função `post()`: timeout por chamada e até duas novas tentativas em HTTP `429` e `5xx` (backoff de `1s` e `2s`). Outros erros e timeouts falham na hora.
- `npm test` roda offline sem custo: `test/e2e.mjs` sobe um servidor HTTP local que simula tanto a API da TypeSafe quanto uma API compatível com OpenAI, conecta um cliente MCP real via stdio e testa os dois modos, os dois backends, temperature scaling, fallback por amostragem, timeout, novas tentativas e casos de erro.

## Publicação no npm

O workflow [`publicar.yml`](.github/workflows/publicar.yml) publica no npm quando uma tag `v*` é criada. Ele para antes de publicar se a tag não bater com a versão do `package.json`, se o commit estiver fora da `main` ou se os testes falharem.

1. Na primeira vez, cadastre o repositório em npmjs.com, em **Settings > Trusted publishing** do pacote: GitHub Actions, usuário `PedroRamosPereira`, repositório `choose-mcp`, workflow `publicar.yml`, com `npm publish` permitido. O cadastro expira se a primeira publicação não acontecer em 2 dias.
2. Suba a versão no `package.json`, no `package-lock.json` e no `.claude-plugin/plugin.json` e junte na `main`.
3. Crie uma release no GitHub com a tag da versão, como `v1.0.2`.

## Licença

[ISC](LICENSE) © Pedro Ramos Pereira
