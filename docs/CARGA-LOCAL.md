# Teste de carga local do cadastro

Mede se o app e o banco aguentam o pico de cadastros do piloto (previsão da Colodete: até 100 por hora). Faz parte do PR D do plano em `docs/ARQUITETURA-MVP-COLODETE.md`.

## Como rodar

```powershell
docker compose -p bot-leilao-telegram -f docker-compose.dev.yml up -d
$env:TEST_DATABASE_URL = "postgres://sbl:sbl_dev@127.0.0.1:5432/sbl_test"
npm run carga:local
```

- Só roda contra `localhost` e só lê `TEST_DATABASE_URL`. **Nunca** usa o `DATABASE_URL` do `.env` (produção). O script apaga o schema do banco apontado.
- `CARGA_ESCALA=0.1` roda tudo em escala menor; `CARGA_ESCALA=2` dobra.
- Sai com código 1 se algum cenário falhar (erro, cadastro faltando ou p95 de mensagem acima de 3 s).

## O que é simulado

Cada pessoa percorre o fluxo completo pelo bot: termo, nome, e-mail com código, CPF, nascimento, estado civil, profissão, RG, celular, CEP, número, foto e PDF (cifrados com AES-256-GCM de verdade) e confirmação (transação que grava arrematante, documentos e habilitação). Pool de conexões igual ao de produção (`max: 10`, `statement_timeout` de 10 s).

| Cenário | O que é |
|---|---|
| `ritmo` | 300 cadastros em ritmo de 300 por hora, comprimido 60x (um a cada 200 ms). O triplo da previsão |
| `rajada` | 30 cadastros começando ao mesmo tempo |
| `estresse` | 100 cadastros começando ao mesmo tempo (3x a rajada; é a previsão de uma hora inteira chegando num único instante) |

## Resultado (10 dez 2026, máquina local, Postgres 17 em Docker)

| Cenário | Cadastros | Erros | p95 por mensagem | Cadastro completo p95 | Pool no pico (fila) |
|---|---|---|---|---|---|
| ritmo | 300/300 | 0 | 16 ms | 125 ms | 2/10 (0) |
| rajada | 30/30 | 0 | 118 ms | 696 ms | 10/10 (20) |
| estresse | 100/100 | 0 | 467 ms | 1,9 s | 10/10 (90) |

Critério definido na arquitetura: erro ou p95 acima de 3 s => rever a infraestrutura. **Nenhum cenário chegou perto.** O passo mais lento é a confirmação final (a transação), com p95 de 472 ms no estresse.

## O que isso quer dizer

- Para até 100 cadastros por hora, **o banco e o app não são o gargalo**. Não há motivo, por este teste, para trocar o plano do Neon ou aumentar o pool.
- Com 100 pessoas começando juntas, o pool de 10 conexões satura e forma fila (até 90 esperando), mas ninguém falha e o pior tempo de resposta fica abaixo de meio segundo. A fila é o primeiro sinal que apareceria se a carga crescesse muito.

## O que este teste NÃO mede (limites honestos)

- **Render dormindo:** o primeiro cadastro após inatividade espera o servidor acordar (cerca de um minuto no plano grátis) e o Telegram pode reenviar a mensagem. Quem cobre isso é o workflow `acordar` (PR C).
- **Rede até o Neon:** aqui o banco está na mesma máquina. Em produção cada consulta soma a latência de rede, e o Neon grátis pode suspender o banco por inatividade (a primeira consulta depois disso é mais lenta). Medir em produção, com cuidado, antes do piloto, é uma etapa à parte.
- **Rede até o Telegram e tempo de digitação das pessoas:** aqui cada mensagem chega sem pausa, o que é mais duro que a realidade.
- **Limite de conexões do Neon:** o plano grátis tem teto de conexões simultâneas; o pool de 10 deve caber, mas conferir no painel do Neon.
- Os arquivos usados são falsos (foto de 150 KB, PDF de 40 KB); fotos reais maiores pesam mais na cifra e no envio ao bucket.
