# Multicanal (WhatsApp): ideia adiada

> Status: **adiado**. O SBL segue **só no Telegram**. Nenhum código nem migração decorre deste documento agora.
> Vocabulário (módulo, interface, seam, adaptador, profundidade) segue a skill `codebase-design` de `mattpocock/skills`.

## Decisão

Daniel decidiu focar no Telegram. O WhatsApp fica para uso futuro. Este documento guarda o desenho já pensado para não perder o trabalho, mas **não é plano de execução**.

- **Nada a fazer no código por causa dele.** A refatoração "fase 1" (separar o núcleo do Telegram) só vale a pena se pagar por si mesma; não será feita só por antecipação.
- **A migração 009 fica livre** para o que vier antes. O `CREATE TABLE identidades_canal` abaixo é apenas rascunho.
- **Nada do Telegram foi acoplado de propósito** a este desenho: o que existe hoje continua valendo.

## Quando reabrir

Só quando houver pelo menos um destes sinais:

1. Um leiloeiro pedir WhatsApp por escrito (demanda real, não hipótese).
2. O piloto no Telegram estiver estável, com pendências de segurança/LGPD do briefing fechadas.
3. Daniel/Colodete responderem as perguntas em aberto (fim do documento).

Primeiro passo ao reabrir: **fase 0** (conta Meta Business e verificação), que leva dias a semanas e não exige código.

---

# Anexo: o desenho (rascunho guardado)

## Objetivo (do desenho)

O leiloeiro escolhe em quais canais recebe habilitações: **só Telegram, só WhatsApp ou os dois**. O arrematante é **uma pessoa**, não "um chat": o mesmo cadastro vale em qualquer canal.

Não existe "migração de usuários". Os dois canais convivem; quem já está no Telegram continua lá, e quem chegar pelo WhatsApp usa o mesmo cadastro (CPF e e-mail).

## O problema hoje

`src/bot/createBot.ts` (809 linhas) mistura **regra de negócio** (etapas do cadastro, validações, termo) com **Telegram** (grammY, teclados, `ctx.reply`, `parse_mode: 'HTML'`, `getFile`). O Telegram também vazou para fora do bot:

| Onde | Acoplamento |
|---|---|
| `db/migrations/001_init.sql` | `arrematantes.telegram_chat_id BIGINT NOT NULL UNIQUE` e `codigos_email.telegram_chat_id` |
| `src/arrematantes/repo.ts` | `buscarPorChat(chatId: number)` |
| `src/verificacao/codigoEmail.ts` | código de e-mail amarrado ao `chatId` |
| `src/painel/router.ts:234` | avisa a decisão com `telegram.sendMessage(chatId, …)` |
| `src/bot/createBot.ts:482` | documentos salvos como `chat-<id>` |
| `src/http/app.ts`, `src/main.ts` | webhook e polling do Telegram |
| `src/bot/startPayload.ts` | `escapeHtml` do Telegram e deep link `?start=` |

## Arquitetura proposta

```mermaid
flowchart LR
  subgraph Canais["Canais (fora do nosso código)"]
    TG["Telegram"]
    WA["WhatsApp<br/>Cloud API (Meta)"]
  end

  subgraph Adaptadores["Adaptadores (um por canal)"]
    ATG["Telegram<br/>grammY, teclados, HTML"]
    AWA["WhatsApp<br/>webhook assinado, botões, templates"]
  end

  PORTA(["Porta do canal<br/>enviar · baixarArquivo"])

  subgraph Nucleo["Núcleo: Habilitação (módulo profundo)"]
    FLUXO["Fluxo do cadastro<br/>etapas, validações, termo"]
    MSGS["Catálogo de mensagens<br/>texto neutro"]
  end

  subgraph Servicos["Serviços compartilhados"]
    ID["Identidades<br/>(canal, id) → arrematante"]
    COD["Código de e-mail"]
    DOCS["Documentos cifrados"]
    NOT["Notificador<br/>escolhe o canal"]
  end

  PAINEL["Painel do leiloeiro<br/>aprova, recusa, escolhe canais"]
  DB[("Postgres")]

  TG --> ATG
  WA --> AWA
  ATG -- "EntradaCanal" --> FLUXO
  AWA -- "EntradaCanal" --> FLUXO
  FLUXO -- "Saída[]" --> PORTA
  PORTA --> ATG
  PORTA --> AWA
  FLUXO --> MSGS
  FLUXO --> ID
  FLUXO --> COD
  FLUXO --> DOCS
  PAINEL --> NOT
  NOT --> PORTA
  ID --> DB
  COD --> DB
  DOCS --> DB
  PAINEL --> DB
```

### A interface do núcleo (a parte que importa)

O núcleo recebe **eventos neutros** e devolve **saídas neutras**. Não conhece grammY nem Meta.

```ts
type Canal = 'telegram' | 'whatsapp';
interface Identidade { canal: Canal; id: string }   // chat_id ou número (wa_id)

type EntradaCanal =
  | { tipo: 'inicio';  de: Identidade; leiloeiro?: string }        // /start slug · "habilitar slug"
  | { tipo: 'texto';   de: Identidade; texto: string; idMensagem: string }
  | { tipo: 'escolha'; de: Identidade; valor: string }             // botão ou item de lista
  | { tipo: 'arquivo'; de: Identidade; ref: string; mime?: string }
  | { tipo: 'contato'; de: Identidade; celular: string };

type Saida =
  | { tipo: 'texto'; texto: string }                               // **negrito** neutro
  | { tipo: 'opcoes'; texto: string; opcoes: { valor: string; rotulo: string }[] }
  | { tipo: 'pedir_contato'; texto: string };

interface Habilitacao { receber(e: EntradaCanal): Promise<Saida[]> }
interface PortaCanal {
  enviar(para: Identidade, saidas: Saida[]): Promise<void>;
  baixarArquivo(ref: string): Promise<Buffer>;
}
```

Por que isso é bom:

- **Módulo profundo:** interface de um método, dezenas de etapas atrás dela.
- **Seam real:** com dois adaptadores (Telegram e WhatsApp) o seam deixa de ser hipotético.
- **Teste uma vez só:** um teste de ponta a ponta do cadastro roda no núcleo com um canal falso, sem grammY e sem a Meta. Cada adaptador tem testes só da sua tradução.
- **Cada canal renderiza do seu jeito:** `opcoes` vira `InlineKeyboard` no Telegram, botões (até 3) ou lista (até 10) no WhatsApp.

## Dados (migração 009, só adiciona)

```sql
-- Uma pessoa, várias identidades (uma por canal)
CREATE TABLE identidades_canal (
  canal          TEXT   NOT NULL CHECK (canal IN ('telegram', 'whatsapp')),
  id_externo     TEXT   NOT NULL,
  arrematante_id BIGINT NOT NULL REFERENCES arrematantes(id) ON DELETE CASCADE,
  criado_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (canal, id_externo)
);
INSERT INTO identidades_canal (canal, id_externo, arrematante_id)
  SELECT 'telegram', telegram_chat_id::text, id FROM arrematantes;

-- Canais que cada leiloeiro habilitou
CREATE TABLE leiloeiro_canais (
  leiloeiro_id BIGINT NOT NULL REFERENCES leiloeiros(id) ON DELETE CASCADE,
  canal        TEXT   NOT NULL CHECK (canal IN ('telegram', 'whatsapp')),
  ativo        BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (leiloeiro_id, canal)
);
INSERT INTO leiloeiro_canais (leiloeiro_id, canal) SELECT id, 'telegram' FROM leiloeiros;
```

Também muda, sem migração de dados:

- `sessoes_bot.chave` passa a ser `canal:id` (sessões expiram em 30 min, então nada a converter).
- `codigos_email` ganha `canal` + `id_externo` (nova tabela ou coluna; a chave hoje é só `telegram_chat_id`).
- `arrematantes.telegram_chat_id` precisa deixar de ser `NOT NULL` (quem nasce no WhatsApp não tem). **Isso afrouxa uma regra existente: combinar antes de aplicar.** A coluna só sai de vez numa migração futura, depois de tudo migrado.
- Documentos: chave `arrematante-<id>` em vez de `chat-<id>`.
- `/excluirmeusdados` apaga todas as identidades, em todos os canais.

## Telegram × WhatsApp: o que muda na prática

| Item | Telegram (hoje) | WhatsApp | Impacto no desenho |
|---|---|---|---|
| Link de entrada | `t.me/bot?start=slug` | `wa.me/<número>?text=habilitar slug`: o texto vem preenchido, **o usuário precisa apertar enviar** | Evento `inicio` vem de um parser de texto |
| Celular | botão "compartilhar contato" | o número **já é** o identificador | Etapa `celular` some no WhatsApp |
| Botões | inline, sem limite prático | até 3 botões ou lista de até 10 itens | Estado civil (5 opções) e lista de leiloeiros viram lista; paginar se passar de 10 |
| Formatação | HTML | `*negrito*`, `_itálico_` | Texto neutro + um renderizador por canal |
| Aviso ao arrematante | livre | **fora da janela de 24 h só com template aprovado pela Meta** | A decisão (aprovado/recusado) sai por template; começar a aprovar cedo |
| Arquivos | `getFile` + token do bot | id da mídia + token, URL de vida curta | Baixar na hora, sem guardar a URL |
| Segurança do webhook | header com segredo | `X-Hub-Signature-256` (HMAC do corpo bruto) | Rota nova com corpo bruto; validar antes de processar |
| Reentrega | `update_id` | a Meta repete se não responder 200 rápido | Responder 200 logo e deduplicar pelo id da mensagem |
| Custo | grátis | templates cobrados por mensagem | Definir quem paga |
| Configuração inicial | BotFather, minutos | conta Meta Business verificada, dias a semanas | **Começar já, em paralelo ao código** |

> Limites de botões, tamanho de mídia, prazo da janela e tabela de preços mudam. Confirmar na documentação vigente da Meta antes de implementar cada item.

## Decisões difíceis de desfazer

**1. Identidades em tabela própria, não uma coluna por canal.** Motivo: terceiro canal (e-mail, SMS) vira uma linha, não uma migração. Evite quando: houver certeza de que serão só dois canais para sempre (não é o caso de produto).

**2. WhatsApp pela API oficial (Cloud API da Meta), nunca por biblioteca não oficial** (WhatsApp Web, Baileys e similares). Motivo: guardamos CPF e documentos de clientes reais; número banido no meio de um leilão é incidente. Evite a API oficial quando: só em protótipo descartável.

**3. Núcleo devolve saídas neutras e cada adaptador renderiza.** Motivo: as regras de formatação são o que mais difere entre os canais. Evite quando: surgir um canal com recurso que não cabe em `texto`/`opcoes`/`pedir_contato`; aí se amplia `Saida`, não se vaza canal para dentro do núcleo.

**4. Vincular cadastros de canais diferentes exige código no e-mail, nunca só o CPF.** Motivo: CPF não é segredo; só o CPF permitiria assumir o cadastro de outra pessoa. O código de e-mail já existe (`codigoEmail.ts`) e prova posse da caixa de e-mail cadastrada.

## Tabela-verdade do desenho (2^6 = 64 situações)

Passei o desenho por todas as combinações de 6 fatores sim/não que decidem o que acontece quando chega uma mensagem num canal: assinatura do webhook válida, mensagem repetida, canal ativo para o leiloeiro, identidade já existe, CPF já cadastrado em outro canal, código de e-mail certo. A ordem de checagem do desenho dá estes resultados:

| Situações | Resultado |
|---|---|
| 32 | assinatura inválida: rejeitar 401, nada processado |
| 16 | mensagem repetida: ignorar com 200 |
| 8 | canal não habilitado: responder aviso |
| 4 | identidade existe: fluxo normal |
| 2 | CPF novo: novo cadastro |
| 1 | CPF em outro canal e código certo: vincular |
| 1 | CPF em outro canal e código errado: recusar |

**Regra que sai disso:** a ordem é assinatura, depois repetida, depois canal ativo, depois identidade. Assinatura vem **antes** da deduplicação, senão um atacante queima ids de mensagem legítimos.

**Furos que a tabela achou (decidir antes da fase 3):**

1. **Canal desativado não estava no desenho.** Definido: quem não tem cadastro recebe aviso e nada é criado; quem já tem cadastro continua podendo usar `/excluirmeusdados` (LGPD não depende de o leiloeiro manter o canal ligado).
2. **CPF e e-mail são `UNIQUE` hoje.** Quem se cadastra no WhatsApp com o CPF que já usou no Telegram estoura violação de unicidade, não um erro amigável. Até a fase 6 o bot deve detectar isso antes do INSERT e responder "você já tem cadastro em outro canal", sem tentar criar.
3. **Vínculo errado precisa de limite.** O código errado reaproveita o contador de `codigoEmail.ts` (tentativas e bloqueio), para não virar adivinhação de código.
4. **16 combinações são impossíveis** (identidade existe e o mesmo CPF está em outro canal): a unicidade de CPF garante que seria a mesma pessoa, então vale o fluxo normal. Não precisam de teste, só de uma constraint que continue valendo.

## Plano em fases (um PR pequeno por fase)

| Fase | O quê | Pronto quando |
|---|---|---|
| **0** (paralela, sem código) | Conta Meta Business, verificação da empresa, número, rascunho dos templates, decidir Cloud API direto ou provedor oficial (BSP) | Número de teste enviando mensagem |
| **1** | **Refatorar sem mudar comportamento:** extrair `Habilitacao` e `PortaCanal`; o Telegram vira o primeiro adaptador. Teste de ponta a ponta do cadastro no núcleo com canal falso | Os 154 testes atuais passam sem editar nenhum; produção idêntica |
| **2** | Migração 009 e repositórios por identidade (`buscarPorIdentidade`); sessão e código de e-mail por `canal:id` | Telegram segue igual; `identidades_canal` preenchida |
| **3** | Adaptador WhatsApp: webhook (verificação + assinatura + deduplicação), envio de texto/botões/lista, download de mídia, templates. Atrás de `WHATSAPP_ENABLED=false` | Cadastro completo no número de teste |
| **4** | Painel: escolher canais por leiloeiro, link e QR por canal, notificador que respeita os canais ativos | Colodete liga o WhatsApp sem deploy |
| **5** | Piloto com a Colodete nos dois canais | Habilitações reais chegando por ambos |
| **6** | Vincular cadastros entre canais (decisão 4) | Arrematante do Telegram entra no WhatsApp sem recadastrar |

**Rollback:** `WHATSAPP_ENABLED=false` volta ao comportamento atual. O Telegram nunca depende do WhatsApp.

**Fase 1 é a maior e a mais arriscada** (82 usos de `ctx.*` em `createBot.ts`). Por isso ela é refatoração pura, com os testes existentes como rede de segurança, antes de qualquer linha de WhatsApp.

## Riscos

- **Prazo da Meta** (verificação de empresa e aprovação de templates) é o caminho crítico, não o código.
- **Identificador do usuário no WhatsApp:** a Meta está introduzindo nomes de usuário e identificadores por empresa, que podem esconder o número em alguns casos. Se o número não vier, a etapa `celular` volta a ser necessária. Verificar na documentação vigente antes da fase 3.
- **Custo recorrente** dos templates, por leiloeiro.
- **Dado pessoal em mais um operador:** a Meta passa a processar as mensagens com CPF e fotos de documentos. Atualizar o termo/LGPD antes do piloto.
- **Regra "uma pessoa, vários canais"** muda a semântica de `UNIQUE (telegram_chat_id)`: hoje a unicidade protege contra duplicata; depois, quem protege é `(canal, id_externo)` mais a checagem de e-mail/CPF já existente.

## Perguntas em aberto (precisam de decisão do Daniel/Colodete)

1. **Número compartilhado do SBL** (um número, todos os leiloeiros; mais simples) ou **um número por leiloeiro** (marca própria, mais custo e burocracia)? Recomendação: compartilhado no piloto.
2. **Cloud API direto** (sem intermediário) ou **provedor oficial (BSP)** para facilitar a conta Meta?
3. Quem **paga** os templates: SBL ou leiloeiro?
4. Arrematante com os dois canais: **avisar nos dois** ou no último usado?
5. A Colodete quer o WhatsApp **além** do Telegram, ou como canal principal?
