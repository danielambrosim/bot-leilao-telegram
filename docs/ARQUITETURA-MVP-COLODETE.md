# Arquitetura do MVP para a Colodete Leilões (piloto)

> Status: **proposta** para aprovação do Daniel. Nenhum código foi alterado.
> Decisões abaixo vieram de uma rodada de perguntas com o Daniel (10 dez 2026).

## Objetivo

Colodete usa o SBL no piloto: arrematante se habilita pelo Telegram, a equipe aprova no painel e leva os dados para a plataforma de leilão da Colodete. O MVP precisa funcionar em dia de leilão grande sem dar vexame.

## Decisões já tomadas

| Tema | Decisão | Por quê |
|---|---|---|
| Senha | **O bot nunca pede senha.** A plataforma da Colodete cria a senha ou manda e-mail de ativação | Guardar senha recuperável é risco de LGPD e de reuso de senha em outros sites |
| Entrada na plataforma da Colodete | A plataforma deles **importa planilha**, sem coluna de senha | Foi o que o Daniel informou |
| Exportação | Nova saída **nas colunas do modelo da Colodete**, pronta para importar | A atual é "layout provisório" (`src/exportacao/habilitados.ts`) |
| Painel | O atual já cobre o primeiro dia, mais **endereço próprio**, **login por nome de usuário** e **recuperação de senha só do leiloeiro** (ver seção própria) | Já tem login, aprovação, exportação CSV/ZIP, equipe, auditoria, QR code |
| Cadastro e login | Só usuário e senha do próprio SBL. **Sem Google, sem login social, sem autocadastro** | Contas são criadas pelo leiloeiro; menos superfície de ataque |
| Pico esperado | Até **100 cadastros por hora** | Informado pelo Daniel; vamos testar com 3x isso |
| Cadastro antecipado | Abrir o cadastro dias antes do leilão grande | Tira o pico da véspera |
| Servidor | **Continua grátis**; um agendamento o acorda só em dia de leilão | Evita pagar e evita a espera do primeiro cadastro |

## Visão geral

```mermaid
flowchart LR
  A["Arrematante<br/>Telegram"] --> B["Bot SBL<br/>Render grátis"]
  B --> D[("Neon<br/>Postgres")]
  B --> S[("Bucket sbl-docs<br/>cifrado")]
  F["Equipe Colodete<br/>painel /painel"] --> B
  B --> X["Exportação<br/>formato Colodete"]
  X --> P["Plataforma da Colodete<br/>importa planilha"]
  G["GitHub Actions<br/>acorda em dia de leilão"] --> B
```

O que cruza a fronteira para a Colodete é **uma planilha**, nunca senha.

## Módulos (visão `codebase-design`)

Só uma coisa nova de verdade: o **formato de saída**. Hoje a exportação conhece as colunas. Passa a haver um **layout** como peça trocável:

```ts
interface LayoutExportacao {
  nome: string;                          // 'colodete'
  colunas: string[];                     // cabeçalho exato do modelo deles
  linha(h: LinhaExportacao): string[];   // uma habilitação -> uma linha
}
```

- `gerarCsv(linhas, layout)` recebe o layout. O layout provisório atual vira `layoutPadrao`; o da Colodete é o segundo.
- Dois layouts reais tornam o seam real (um só seria especulação). Isso também serve a outros leiloeiros no futuro, sem tocar no painel.
- Segurança da célula já existe e continua: `celula()` neutraliza `= + - @` (injeção em planilha).

## Servidor acordado em dia de leilão (sem código novo no app)

O Render grátis dorme após 15 min. Solução com o que já existe: um workflow do GitHub que chama `GET /healthz` a cada 10 min.

- **Decisão do Daniel:** não há dia específico de leilão grande; o servidor fica acordado **todos os dias úteis (segunda a sexta)**, **nunca sábado e domingo**. O horário não foi definido: proposta de partida **08:00 às 19:00 (Brasília)**, ajustável numa variável do repositório (`ACORDAR_HORAS`), sem deploy.
- Cron do GitHub é em UTC: segunda a sexta, de 11:00 a 22:00 UTC, a cada 10 min.
- Fora da janela o workflow nem roda. O repositório é público, então os minutos do Actions não são cobrados.
- **Limite honesto:** o agendador do GitHub é best-effort e pode atrasar alguns minutos. Por isso o plano reforça com o cadastro antecipado e, se algum dia falhar demais, o próximo passo é pagar o plano do Render (cerca de US$ 7 por mês).
- Reaproveita o `SBL_URL` já registrado.

## Banco e pico

100 por hora é pouca carga (menos de 2 por minuto). O risco real não é volume, é **latência na primeira requisição**: Render dormindo e Neon acordando.

Teste de carga **local, nunca em produção** (script no repositório, rodado contra o Postgres de desenvolvimento):

- 300 cadastros completos em 1 hora simulada e uma rajada de 30 em 1 minuto.
- Mede: erros, p95 de latência por etapa, uso do pool (hoje `max: 10`, `statement_timeout: 10 s`).
- Critério para mudar infraestrutura: erro ou p95 acima de 3 s. Se passar, **não mexe** no banco.

## Painel: ajustes pequenos

1. **Busca por CPF** na lista de habilitações (só números, validada, sempre filtrada por `leiloeiro_id`).
2. **Contador de pendentes** visível (o endpoint `/resumo` já existe).
3. Papéis ficam `dono` e `operador`.

## Painel: endereço próprio, login por usuário e recuperação de senha

Decisões do Daniel: o painel precisa de endereço próprio com tela de login; sem Google ou outro cadastro externo; login por **nome de usuário** (não só e-mail); recuperação de senha **somente do leiloeiro** (`dono`).

**Endereço próprio** (plano completo na seção "Endereço oficial do painel", abaixo)
- O painel abre num domínio **do SBL**, não da Colodete, apontado por CNAME para o serviço no Render, que emite o HTTPS sozinho.
- O webhook do Telegram continua no endereço `onrender.com`; só o painel muda de endereço.
- Cookie de sessão fica restrito ao novo host.

**Login por nome de usuário**
- Nova coluna `usuario` em `operadores` (único, sem diferença entre maiúscula e minúscula, 3 a 30 caracteres, letras, números, ponto, hífen e sublinhado).
- Migração só adiciona (regra do projeto): `usuario` nasce opcional e os atuais continuam entrando por e-mail durante a transição; o login aceita usuário **ou** e-mail. Só depois de todos terem usuário a coluna vira obrigatória.
- Mesma proteção de hoje: contador de falhas, bloqueio de 15 min, limite por IP, mensagem de erro igual para usuário inexistente e senha errada.
- O e-mail continua cadastrado: é para onde vai a recuperação do `dono`.

**Recuperação de senha, só do `dono`**
- Na tela de login: "Esqueci minha senha" pede o **usuário**. A resposta é sempre a mesma ("se existir, enviamos um e-mail"), para não revelar quem existe.
- Se for `dono`, envia e-mail com link de uso único, válido por 30 minutos. O token fica guardado só como hash, nunca em texto.
- Redefinir a senha **derruba todas as sessões** do dono e zera o bloqueio.
- Pedidos limitados por IP e por usuário.
- **`operador` não tem recuperação sozinho:** o `dono` redefine em Equipe, gerando senha temporária com troca obrigatória no 1º acesso (isso já existe).
- Depende de e-mail saindo de um domínio verificado no Resend (pendência do briefing).

**Fora do escopo, de propósito:** login social, autocadastro, "lembrar de mim" prolongado.

## Plano em PRs (um por vez, cada um com a sua aprovação)

| PR | O quê | Depende de | Pronto quando |
|---|---|---|---|
| A | `LayoutExportacao` + layout da Colodete + testes | **Modelo da planilha da Colodete** (o Daniel vai testar com a Colodete) | A planilha exportada importa sem ajuste manual na plataforma deles |
| B | Painel: busca por CPF e contador de pendentes | nada | Testes de painel verdes; isolamento por leiloeiro testado |
| C | Workflow de acordar o servidor, segunda a sexta | nada | Roda manualmente (`workflow_dispatch`) e acorda o serviço |
| D | Teste de carga local e relatório | nada | Relatório com p95 e erros; decide se infra muda |
| E | Login por usuário (migração 009, só adiciona) | nada | Entra por usuário ou e-mail; testes de bloqueio e de mensagem igual para erro |
| F | Recuperação de senha do `dono` (migração 010) | **E**, e domínio de e-mail verificado no Resend | Link de uso único, sessões derrubadas, `operador` sem o fluxo |
| G | Endereço próprio do painel: registrar o domínio do SBL, DNS, Render e `PAINEL_URL` | O Daniel registrar o domínio | Painel abre em HTTPS em `painel.<dominio-sbl>` e o e-mail sai de `mail.<dominio-sbl>` |

Ordem sugerida: **C, D e E primeiro** (não dependem de ninguém), **F** depois de E e do e-mail verificado, **G** quando o DNS estiver disponível, **A** assim que o modelo chegar, **B** por último. E, F e G são o que mais pesa para a Colodete ter o painel utilizável no piloto.

## Riscos

- **Modelo da planilha da Colodete ainda não chegou.** Bloqueia o PR A.
- Agendador do GitHub pode atrasar (ver acima).
- Documentos de clientes reais: antes do piloto, fechar as pendências de segurança do briefing (bucket privado, `NODE_ENV=production`, aviso LGPD no termo, decisão de retenção antes de liberar `/excluirmeusdados`).
- O `CRON_SECRET` ainda precisa ser colado no Render para a manutenção diária rodar.

## Endereço oficial do painel

**Recomendação: um domínio do próprio SBL, com `painel.` para o painel e `mail.` para os e-mails.** Não usar o domínio da Colodete como endereço principal.

| Opção | Ganha | Perde |
|---|---|---|
| **A. Domínio do SBL** (recomendada) | O Daniel controla o DNS, não depende de ninguém da Colodete. Serve para os próximos leiloeiros sem mudar nada. Também resolve o e-mail de recuperação de senha, que precisa de um domínio verificado | Custa o registro anual e exige renovar sem falha |
| B. Subdomínio da Colodete (`painel.colodeteleiloes.com.br`) | Sem custo, marca da Colodete | Depende de alguém da Colodete criar o DNS e de manter. Amarra o produto a um cliente. Cada leiloeiro novo pediria o mesmo trabalho |
| C. Os dois | A: endereço oficial. B: apelido opcional da Colodete, outro CNAME para o mesmo serviço | Dois endereços para manter; só se a Colodete pedir marca própria |

**Estrutura de endereços** (com `<dominio-sbl>` no lugar do nome escolhido):

| Endereço | Para quê |
|---|---|
| `painel.<dominio-sbl>` | Painel do leiloeiro e da equipe (login, habilitações, exportação) |
| `mail.<dominio-sbl>` | Remetente dos e-mails (código de verificação, recuperação de senha), verificado no Resend |
| `<dominio-sbl>` | Site do produto, se o Daniel quiser apontar o `sbl-site` para lá |
| `sbl-bot-mj6r.onrender.com` | Webhook do Telegram. Não muda |

**Como escolher e criar o domínio** (passos, nesta ordem, todos feitos pelo Daniel porque envolvem cadastro e pagamento):

1. **Escolher o nome.** Em 10 dez 2026, uma consulta ao RDAP do Registro.br mostrou `sbl.com.br` e `sbl.app.br` **já registrados**, e `sistemasbl.com.br`, `sblleiloes.com.br` e `painelsbl.com.br` **sem registro**. Isso é um indício, não garantia: confirmar na tela de registro. Sugestão de partida: `sblleiloes.com.br` (diz o que é).
2. **Registrar no Registro.br** (o órgão oficial dos `.com.br`), com a conta do Daniel e verificação em duas etapas ligada. Confirmar na hora do cadastro se `.com.br` aceita CPF ou se exige CNPJ para esse caso, e o valor anual vigente. Marcar **renovação automática** e usar um e-mail que o Daniel lê.
3. **Escolher onde fica o DNS.** Mais simples: no próprio Registro.br. Alternativa: Cloudflare (grátis), se quiser painel de DNS melhor.
4. **No Render:** serviço `sbl-bot` > Settings > Custom Domains > adicionar `painel.<dominio-sbl>`. O Render mostra o destino do CNAME.
5. **No DNS:** criar `painel` do tipo CNAME apontando para o destino que o Render mostrou. Esperar a verificação; o certificado HTTPS sai sozinho.
6. **No Resend:** adicionar `mail.<dominio-sbl>`, criar os registros que ele pedir (SPF e DKIM) e, por último, um registro DMARC básico. Só depois trocar `MAIL_FROM`.
7. **No app:** variável `PAINEL_URL` com o endereço novo, usada para montar o link de recuperação de senha. Redirecionar o painel do endereço `onrender.com` para o novo.
8. **Se a Colodete quiser marca própria (opção C):** pedir a ela um CNAME `painel` apontando para o mesmo destino e adicionar o segundo domínio no Render.

**Riscos do domínio**
- **Domínio vencer** derruba o painel e a recuperação de senha de todos os clientes. Mitigação: renovação automática, cartão válido, aviso de vencimento num calendário e o domínio registrado no nome de quem é dono do produto.
- **Conta do Registro.br tomada** permitiria sequestrar o painel. Mitigação: verificação em duas etapas e senha exclusiva.
- **Registro `.com.br` pode exigir CNPJ.** Se exigir, usar a empresa do Daniel (se houver) ou um domínio `.com` num registrador comum.
- Nada foi comprado nem registrado até aqui; esta seção é plano.

## Uma aplicação ou duas?

**Decisão: no piloto, o painel e o bot continuam na mesma aplicação**, separados por módulo (`src/bot` e `src/painel`), cada um com seus testes.

Motivos: são até 100 cadastros por hora (sem pressão de escala); os dois usam o mesmo banco, então separar o serviço não separa os dados; dois serviços dobram deploys, variáveis e coisas para vigiar.

**Quando separar:** (1) o painel ter uso pesado, como muitos leiloeiros e exportações grandes disputando CPU com o bot; (2) a Colodete exigir isolamento por política de segurança; (3) o painel precisar de deploys muito mais frequentes que o bot.

**Caminho barato quando chegar a hora:** subir a mesma imagem como dois serviços, com uma variável dizendo qual parte ligar. Vantagem prática: o bot precisa ficar acordado e o painel pode dormir, porque quem espera é uma pessoa no navegador. As migrações já têm trava no banco, então dois serviços subindo juntos não colidem.

## Respostas do Daniel (10 dez 2026)

1. **Modelo da planilha:** "vamos testar essa parte". O PR A espera o modelo chegar; até lá vale o layout provisório.
2. **Endereço próprio:** sim, precisa, com tela de login e recuperação de senha só do leiloeiro, sem login social e com usuário em vez de só e-mail (seção do painel acima).
3. **Dias de leilão:** não existe dia específico; servidor acordado todos os dias, exceto sábado e domingo.

## Perguntas em aberto

1. Qual nome de domínio do SBL registrar (sugestão: `sblleiloes.com.br`) e em nome de quem (CPF do Daniel ou CNPJ)?
2. Horário para manter o servidor acordado: serve 08:00 às 19:00 (Brasília) em dias úteis?
3. O domínio de e-mail para a recuperação de senha (`mail.colodeteleiloes.com.br`) já está verificado no Resend?
4. Os operadores já existentes: qual nome de usuário cada um usa? (o `dono` escolhe na tela de Equipe)
