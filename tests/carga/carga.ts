// Teste de carga LOCAL do cadastro pelo bot: arrematantes simulados percorrem o fluxo completo
// (termo, e-mail + código, CPF, dados, CEP, foto e PDF cifrados, confirmação) contra um Postgres local.
//
// Uso:  TEST_DATABASE_URL=postgres://sbl:sbl_dev@127.0.0.1:5432/sbl_test npm run carga:local
//
// SEGURANÇA: apaga o schema do banco apontado. Por isso só roda contra localhost e só lê TEST_DATABASE_URL,
// nunca o DATABASE_URL do .env (que aponta para produção).
//
// O que mede: o app + o banco com o mesmo pool de produção (max 10, statement_timeout 10 s) e criptografia real
// dos documentos. NÃO mede: rede até o Telegram, Render dormindo, latência até o Neon. Veja docs/CARGA-LOCAL.md.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPool } from '../../src/db/pool';
import { migrate } from '../../src/db/migrate';
import { createLeiloeiroRepo } from '../../src/leiloeiros/repo';
import { createArrematanteRepo } from '../../src/arrematantes/repo';
import { createCodigoEmailService } from '../../src/verificacao/codigoEmail';
import { createLocalDocStore } from '../../src/docs/store';
import { createPublicacaoRepo } from '../../src/publicacoes/repo';
import { createPgSessionStorage } from '../../src/bot/sessionStorage';
import { MSG, type SessionData } from '../../src/bot/createBot';
import { botao, contato, foto, montarBot, pdf, texto, textosEnviados } from '../helpers/botHarness';

const LIMITE_P95_MS = 3000; // critério do doc de arquitetura: erro ou p95 acima de 3 s => rever infraestrutura

const url = process.env.TEST_DATABASE_URL;
if (!url) {
  console.error('Defina TEST_DATABASE_URL (Postgres local). Este script nunca usa o DATABASE_URL do .env.');
  process.exit(2);
}
const host = new URL(url).hostname;
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
  console.error(`Recusado: TEST_DATABASE_URL aponta para "${host}". Só rodo contra localhost (o script apaga o schema).`);
  process.exit(2);
}

function cpfValido(n: number): string {
  const base = String(100_000_000 + n).slice(0, 9).padStart(9, '0');
  const dig = (s: string, peso: number) => {
    let soma = 0;
    for (let i = 0; i < s.length; i++) soma += Number(s[i]) * (peso - i);
    const r = (soma * 10) % 11;
    return r === 10 ? 0 : r;
  };
  const d1 = dig(base, 10);
  const d2 = dig(base + d1, 11);
  return `${base}${d1}${d2}`;
}

// O bot rejeita dígitos no nome; converte o índice em letras (1 -> B, 27 -> BB...).
function letras(n: number): string {
  let r = '';
  do {
    r = String.fromCharCode(65 + (n % 26)) + r;
    n = Math.floor(n / 26);
  } while (n > 0);
  return r;
}

function arquivoFalso(fileId: string): Buffer {
  if (fileId.startsWith('d-')) return Buffer.from(`%PDF-1.4 conteudo-${fileId}`.padEnd(40_000, ' '), 'latin1');
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`conteudo-${fileId}`.padEnd(150_000, 'x'), 'latin1')]);
}

const pct = (v: number[], p: number) => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Cenario {
  nome: string;
  usuarios: number;
  intervaloMs: number; // 0 = todos ao mesmo tempo
  descricao: string;
}

const escala = Number(process.env.CARGA_ESCALA ?? 1);
const cenarios: Cenario[] = [
  { nome: 'ritmo', usuarios: Math.round(300 * escala), intervaloMs: 200, descricao: '300 cadastros em ritmo de 300/h comprimido 60x (1 a cada 200 ms)' },
  { nome: 'rajada', usuarios: Math.round(30 * escala), intervaloMs: 0, descricao: '30 cadastros começando ao mesmo tempo' },
  { nome: 'estresse', usuarios: Math.round(100 * escala), intervaloMs: 0, descricao: '100 cadastros começando ao mesmo tempo (3x a rajada)' },
];

async function main() {
  const pool = createPool(url!);
  const dirDocs = await mkdtemp(path.join(tmpdir(), 'sbl-carga-'));
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);

  const codigos = new Map<string, string>();
  const docs = createLocalDocStore(dirDocs, Buffer.alloc(32, 7).toString('base64'));
  const { bot, chamadas } = montarBot({
    leiloeiros: createLeiloeiroRepo(pool),
    arrematantes: createArrematanteRepo(pool),
    codigos: createCodigoEmailService(pool, 'segredo-de-teste-com-mais-de-32-caracteres'),
    mailer: { enviarCodigo: async (email, codigo) => void codigos.set(email, codigo) },
    docs,
    publicacoes: createPublicacaoRepo(pool),
    sessionStorage: createPgSessionStorage<SessionData>(pool),
    baixarArquivo: async (_api, fileId) => arquivoFalso(fileId),
    buscarCep: async () => ({ logradouro: 'Rua Sete de Setembro', bairro: 'Centro', cidade: 'Vitória', uf: 'ES' }) as never,
  });

  let falhou = false;
  const resumo: string[] = [];

  for (const c of cenarios) {
    await pool.query('TRUNCATE leiloeiros, arrematantes, sessoes_bot, codigos_email, auditoria, publicacoes RESTART IDENTITY CASCADE');
    await pool.query(`INSERT INTO leiloeiros (slug, nome, termo_texto) VALUES ('colodete','Colodete Leilões','Termo A')`);
    codigos.clear();
    chamadas.length = 0;

    const passos: number[] = [];
    const fluxos: number[] = [];
    const porPasso = new Map<string, number[]>();
    let excecoes = 0;
    let maxEspera = 0;
    let maxConexoes = 0;
    const amostra = setInterval(() => {
      maxEspera = Math.max(maxEspera, pool.waitingCount);
      maxConexoes = Math.max(maxConexoes, pool.totalCount);
    }, 20);

    const usuario = async (i: number) => {
      const chat = 1_000_000 + i;
      const email = `carga${i}@exemplo.com`;
      const executar = async (nome: string, upd: ReturnType<typeof texto>) => {
        const t0 = performance.now();
        try {
          await bot.handleUpdate(upd);
        } catch {
          excecoes++;
        }
        const ms = performance.now() - t0;
        passos.push(ms);
        (porPasso.get(nome) ?? porPasso.set(nome, []).get(nome)!).push(ms);
      };
      const inicio = performance.now();
      await executar('inicio', texto('/start colodete', chat));
      await executar('termo', botao('termo:aceito', chat));
      await executar('nome', texto(`Pessoa Carga ${letras(i)}`, chat));
      await executar('email (envia código)', texto(email, chat));
      await executar('código', texto(codigos.get(email) ?? '000000', chat));
      await executar('cpf', texto(cpfValido(i), chat));
      await executar('cnpj?', botao('cnpj:nao', chat));
      await executar('nascimento', texto('25/08/1985', chat));
      await executar('estado civil', botao('ec:casado', chat));
      await executar('profissão', texto('Empresário', chat));
      await executar('rg', texto('1234567 sptc/es', chat));
      await executar('celular', contato(chat));
      await executar('cep', texto('29015-000', chat));
      await executar('número', texto('412, apto 301', chat));
      await executar('foto (cifra+grava)', foto(chat));
      await executar('pdf (cifra+grava)', pdf(chat));
      await executar('confirmar (transação)', botao('confirmar:sim', chat));
      fluxos.push(performance.now() - inicio);
    };

    const t0 = performance.now();
    const tarefas: Promise<void>[] = [];
    for (let i = 1; i <= c.usuarios; i++) {
      tarefas.push(usuario(i));
      if (c.intervaloMs > 0) await dormir(c.intervaloMs);
    }
    await Promise.all(tarefas);
    const duracao = performance.now() - t0;
    clearInterval(amostra);

    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM arrematantes)::int AS arr,
              (SELECT count(*) FROM documentos)::int AS docs,
              (SELECT count(*) FROM habilitacoes WHERE status = 'pendente')::int AS pend`,
    );
    const r = rows[0] as { arr: number; docs: number; pend: number };
    const erroInterno = chamadas.filter((x) => x.method === 'sendMessage' && x.payload?.text === MSG.erroInterno).length;
    const concluidos = textosEnviados(chamadas).filter((t) => t.includes('Cadastro concluído')).length;

    const p95 = pct(passos, 95);
    const ok = excecoes === 0 && erroInterno === 0 && r.arr === c.usuarios && r.docs === c.usuarios * 2 && r.pend === c.usuarios && p95 <= LIMITE_P95_MS;
    if (!ok) falhou = true;

    if (concluidos < c.usuarios) {
      const ultimas = textosEnviados(chamadas).slice(-4).map((t) => t.slice(0, 120).replace(/\n/g, ' '));
      resumo.push(`\n[diagnóstico] só ${concluidos}/${c.usuarios} concluíram. Últimas respostas do bot: ${JSON.stringify(ultimas)}`);
    }
    resumo.push(
      `\n=== ${c.nome}: ${c.descricao}`,
      `resultado: ${ok ? 'OK' : 'FALHOU'}  |  duração ${(duracao / 1000).toFixed(1)} s`,
      `cadastros no banco: ${r.arr}/${c.usuarios}  documentos: ${r.docs}/${c.usuarios * 2}  habilitações pendentes: ${r.pend}/${c.usuarios}  mensagens "concluído": ${concluidos}`,
      `erros: exceções=${excecoes}  "problema ao processar"=${erroInterno}`,
      `latência por mensagem (ms): p50=${pct(passos, 50).toFixed(0)}  p95=${p95.toFixed(0)}  p99=${pct(passos, 99).toFixed(0)}  máx=${Math.max(...passos).toFixed(0)}  (limite p95 ${LIMITE_P95_MS})`,
      `cadastro completo por pessoa (ms): p50=${pct(fluxos, 50).toFixed(0)}  p95=${pct(fluxos, 95).toFixed(0)}  máx=${Math.max(...fluxos).toFixed(0)}`,
      `pool: conexões abertas no pico=${maxConexoes}/10  fila de espera no pico=${maxEspera}`,
      `passos mais lentos (p95 ms): ${[...porPasso].map(([n, v]) => [n, pct(v, 95)] as const).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n, v]) => `${n}=${v.toFixed(0)}`).join(', ')}`,
    );
  }

  console.log(resumo.join('\n'));
  await pool.end();
  await rm(dirDocs, { recursive: true, force: true });
  process.exit(falhou ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
