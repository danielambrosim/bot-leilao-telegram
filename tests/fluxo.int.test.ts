import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { createLeiloeiroRepo } from '../src/leiloeiros/repo';
import { createArrematanteRepo } from '../src/arrematantes/repo';
import { createCodigoEmailService, LIMITES } from '../src/verificacao/codigoEmail';
import { createLocalDocStore, type DocStore } from '../src/docs/store';
import { createPublicacaoRepo } from '../src/publicacoes/repo';
import { createPgSessionStorage } from '../src/bot/sessionStorage';
import { MSG, type SessionData } from '../src/bot/createBot';
import { botao, contato, foto, montarBot, pdf, texto, textosEnviados } from './helpers/botHarness';
import type { BuscarCep } from '../src/util/endereco';
import { buscarHabilitados, gerarCsv } from '../src/exportacao/habilitados';

// Fluxo completo do bot contra Postgres real. Requer TEST_DATABASE_URL (ver README).
export function arquivoFalso(fileId: string): Buffer {
  if (fileId.startsWith('x-')) return Buffer.from(`MZ executavel disfarcado ${fileId}`);
  if (fileId.startsWith('d-')) return Buffer.from(`%PDF-1.4 conteudo-${fileId}`, 'latin1');
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`conteudo-${fileId}`, 'latin1')]);
}

const url = process.env.TEST_DATABASE_URL;
const CHAVE = Buffer.alloc(32, 7).toString('base64');

describe.skipIf(!url)('fluxo de cadastro e habilitação (Postgres real)', () => {
  const pool = createPool(url!);
  let dirDocs: string;
  let ultimoCodigo = '';
  const cepFake: BuscarCep = async (cep) =>
    cep === '29015000'
      ? { logradouro: 'Rua Sete de Setembro', bairro: 'Centro', cidade: 'Vitória', uf: 'ES' }
      : cep === '29900000'
        ? { logradouro: '', bairro: '', cidade: 'Linhares', uf: 'ES' }
        : null;

  const montar = (adaptarDocs: (d: DocStore) => DocStore = (d) => d) => {
    const docs = adaptarDocs(createLocalDocStore(dirDocs, CHAVE));
    return {
      docs,
      ...montarBot({
        leiloeiros: createLeiloeiroRepo(pool),
        arrematantes: createArrematanteRepo(pool),
        codigos: createCodigoEmailService(pool, 'segredo-de-teste-com-mais-de-32-caracteres'),
        mailer: { enviarCodigo: async (_e, c) => void (ultimoCodigo = c) },
        docs,
        publicacoes: createPublicacaoRepo(pool),
        sessionStorage: createPgSessionStorage<SessionData>(pool),
        // Arquivos com assinatura real: PDF para documentos ('d-'), JPEG para fotos, lixo para 'x-'
        baixarArquivo: async (_api, fileId) => arquivoFalso(fileId),
        buscarCep: cepFake,
      }),
    };
  };

  beforeAll(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
  });
  beforeEach(async () => {
    await pool.query('TRUNCATE leiloeiros, arrematantes, sessoes_bot, codigos_email, auditoria, publicacoes RESTART IDENTITY CASCADE');
    await pool.query(`INSERT INTO leiloeiros (slug, nome, termo_texto) VALUES ('colodete','Colodete Leilões','Termo A'), ('outro','Outro Leiloeiro','Termo B')`);
    dirDocs = await mkdtemp(path.join(tmpdir(), 'sbl-docs-'));
  });
  afterAll(async () => {
    await pool.end();
    if (dirDocs) await rm(dirDocs, { recursive: true, force: true });
  });

  async function cadastroCompleto(bot: ReturnType<typeof montar>['bot'], chat = 42) {
    await bot.handleUpdate(texto('/start colodete', chat));
    await bot.handleUpdate(botao('termo:aceito', chat));
    await bot.handleUpdate(texto('Maria da Silva', chat));
    await bot.handleUpdate(texto('Maria@Exemplo.com', chat));
    await bot.handleUpdate(texto(ultimoCodigo, chat));
    await bot.handleUpdate(texto('529.982.247-25', chat));
    await bot.handleUpdate(botao('cnpj:nao', chat));
    await bot.handleUpdate(texto('25/08/1985', chat));
    await bot.handleUpdate(botao('ec:casado', chat));
    await bot.handleUpdate(texto('Empresário', chat));
    await bot.handleUpdate(texto('1234567 sptc/es', chat));
    await bot.handleUpdate(contato(chat));
    await bot.handleUpdate(texto('29015-000', chat));
    await bot.handleUpdate(texto('412, apto 301', chat));
    await bot.handleUpdate(foto(chat));
    await bot.handleUpdate(pdf(chat));
    await bot.handleUpdate(botao('confirmar:sim', chat));
  }

  it('CAD-01: cadastro completo grava arrematante, documentos criptografados e habilitação pendente', async () => {
    const { bot, chamadas, docs } = montar();
    await cadastroCompleto(bot);

    expect(textosEnviados(chamadas).at(-1)).toContain('Cadastro concluído e enviado para Colodete Leilões');
    const { rows: [a] } = await pool.query('SELECT * FROM arrematantes');
    expect(a).toMatchObject({
      nome: 'Maria da Silva', email: 'maria@exemplo.com', cpf: '52998224725', rg_ie: '1234567 SPTC/ES',
      celular: '5527999887766', cep: '29015000', logradouro: 'Rua Sete de Setembro', numero: '412',
      complemento: 'apto 301', bairro: 'Centro', cidade: 'Vitória', uf: 'ES',
      endereco: 'Rua Sete de Setembro, 412 - apto 301, Centro, Vitória/ES, CEP 29015-000',
      estado_civil: 'casado', profissao: 'Empresário', razao_social: null,
    });
    expect(a.email_verificado_em).not.toBeNull();

    const { rows: d } = await pool.query('SELECT tipo, r2_key, mime FROM documentos ORDER BY tipo');
    expect(d.map((x) => [x.tipo, x.mime])).toEqual([
      ['comprovante_residencia', 'application/pdf'],
      ['identidade', 'image/jpeg'],
    ]);
    // Arquivo em disco é cifrado; decifrado bate com o original
    const bruto = await readdir(path.join(dirDocs, 'chat-42'));
    expect(bruto).toHaveLength(2);
    expect((await docs.ler(d[1].r2_key)).toString('latin1')).toContain('conteudo-p-big-');

    const { rows: h } = await pool.query('SELECT status, termo_versao FROM habilitacoes');
    expect(h).toEqual([{ status: 'pendente', termo_versao: 1 }]);
    expect((await pool.query('SELECT count(*)::int AS n FROM auditoria')).rows[0].n).toBe(2);
    // Sessão limpa ao final
    expect((await pool.query(`SELECT dados FROM sessoes_bot WHERE chave='42'`)).rows[0].dados).toEqual({});
  });

  it('cadastro único: segundo leiloeiro só pede o termo', async () => {
    const { bot, chamadas } = montar();
    await cadastroCompleto(bot);
    chamadas.length = 0;
    await bot.handleUpdate(texto('/start outro'));
    await bot.handleUpdate(botao('termo:aceito'));
    expect(textosEnviados(chamadas).at(-1)).toContain('enviado para Outro Leiloeiro');
    expect((await pool.query('SELECT count(*)::int AS n FROM habilitacoes')).rows[0].n).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS n FROM arrematantes')).rows[0].n).toBe(1);
  });

  it('reabrir link de leiloeiro já solicitado mostra status, sem duplicar', async () => {
    const { bot, chamadas } = montar();
    await cadastroCompleto(bot);
    await pool.query(`UPDATE habilitacoes SET status='aprovado'`);
    chamadas.length = 0;
    await bot.handleUpdate(texto('/start colodete'));
    expect(textosEnviados(chamadas)[0]).toContain('aprovado');
  });

  it('CAD-02: código errado 5x bloqueia; código certo depois não passa', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    const certo = ultimoCodigo;
    const errado = certo === '111111' ? '222222' : '111111';
    for (let i = 0; i < LIMITES.maxTentativas; i++) await bot.handleUpdate(texto(errado));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.codigoExpirado);
    // voltou para etapa de e-mail: o código certo agora é tratado como e-mail inválido
    await bot.handleUpdate(texto(certo));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.emailInvalido);
  });

  it('CAD-03: código expirado é recusado', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    await pool.query(`UPDATE codigos_email SET expira_em = now() - interval '1 second'`);
    await bot.handleUpdate(texto(ultimoCodigo));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.codigoExpirado);
  });

  it('limite de reenvio de código por hora', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    for (let i = 0; i < LIMITES.maxEnviosPorHora; i++) {
      await bot.handleUpdate(texto('maria@exemplo.com'));
      await pool.query(`UPDATE codigos_email SET expira_em = now() - interval '1 second'`);
      await bot.handleUpdate(texto('000000')); // força volta à etapa de e-mail (expirado)
    }
    await bot.handleUpdate(texto('maria@exemplo.com'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.limiteEnvios);
  });

  it('CAD-04: CPF com DV inválido ou repetido é recusado', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    await bot.handleUpdate(texto(ultimoCodigo));
    await bot.handleUpdate(texto('11111111111'));
    await bot.handleUpdate(texto('52998224724'));
    expect(textosEnviados(chamadas).slice(-2)).toEqual([MSG.cpfInvalido, MSG.cpfInvalido]);
  });

  it('CPF já usado por outra conta encerra o fluxo sem revelar o dono', async () => {
    const { bot } = montar();
    await cadastroCompleto(bot, 42);
    const outro = montar();
    await outro.bot.handleUpdate(texto('/start colodete', 77));
    await outro.bot.handleUpdate(botao('termo:aceito', 77));
    await outro.bot.handleUpdate(texto('João Souza', 77));
    await outro.bot.handleUpdate(texto('joao@exemplo.com', 77));
    await outro.bot.handleUpdate(texto(ultimoCodigo, 77));
    await outro.bot.handleUpdate(texto('52998224725', 77));
    const ultima = textosEnviados(outro.chamadas).at(-1)!;
    expect(ultima).toBe(MSG.cpfIndisponivel);
    expect(ultima).not.toContain('Maria');
  });

  it('CAD-07: aceita PDF e rejeita tipo/tamanho inválido', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    await bot.handleUpdate(texto(ultimoCodigo));
    await bot.handleUpdate(texto('52998224725'));
    await bot.handleUpdate(botao('cnpj:nao'));
    await bot.handleUpdate(texto('25/08/1985'));
    await bot.handleUpdate(botao('ec:casado'));
    await bot.handleUpdate(texto('Empresário'));
    await bot.handleUpdate(texto('1234567 SPTC/ES'));
    await bot.handleUpdate(texto('27 99988-7766'));
    await bot.handleUpdate(texto('29015000'));
    await bot.handleUpdate(texto('S/N'));
    await bot.handleUpdate(pdf(42, 'application/x-msdownload'));
    await bot.handleUpdate(pdf(42, 'application/pdf', 50 * 1024 * 1024));
    expect(textosEnviados(chamadas).slice(-2)).toEqual([MSG.arquivoInvalido, MSG.arquivoInvalido]);
    await bot.handleUpdate(pdf(42));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirComprovante);
  });

  it('CAD-10/11: sessão sobrevive a "restart" (novo bot, mesmo banco)', async () => {
    const a = montar();
    await a.bot.handleUpdate(texto('/start colodete'));
    await a.bot.handleUpdate(botao('termo:aceito'));
    await a.bot.handleUpdate(texto('Maria da Silva'));
    const b = montar(); // simula processo reiniciado
    await b.bot.handleUpdate(texto('maria@exemplo.com'));
    expect(textosEnviados(b.chamadas).at(-1)).toBe(MSG.codigoEnviado);
  });

  it('botão fora de ordem (clique antigo) é ignorado', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(botao('confirmar:sim'));
    expect(textosEnviados(chamadas)).toHaveLength(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM arrematantes')).rows[0].n).toBe(0);
  });

  it('LGPD: /excluirmeusdados apaga cadastro, habilitações e arquivos', async () => {
    const { bot, chamadas } = montar();
    await cadastroCompleto(bot);
    await bot.handleUpdate(texto('/excluirmeusdados'));
    await bot.handleUpdate(botao('excluir:sim'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.exclusaoFeita);
    for (const t of ['arrematantes', 'documentos', 'habilitacoes']) {
      expect((await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n).toBe(0);
    }
    expect(await readdir(path.join(dirDocs, 'chat-42'))).toHaveLength(0);
  });

  it('LGPD: storage fora do ar cancela a exclusão; o bot pede para tentar de novo e a 2ª tentativa funciona', async () => {
    const ruim = montar((d) => ({ ...d, apagar: async () => { throw new Error('storage fora do ar'); } }));
    await cadastroCompleto(ruim.bot);
    const antes = (await readdir(path.join(dirDocs, 'chat-42'))).length;
    expect(antes).toBeGreaterThan(0);
    await ruim.bot.handleUpdate(texto('/excluirmeusdados'));
    await ruim.bot.handleUpdate(botao('excluir:sim'));
    expect(textosEnviados(ruim.chamadas).at(-1)).toBe(MSG.erroInterno);
    expect((await pool.query('SELECT count(*)::int AS n FROM arrematantes')).rows[0].n).toBe(1);
    expect(await readdir(path.join(dirDocs, 'chat-42'))).toHaveLength(antes);

    const bom = montar();
    await bom.bot.handleUpdate(texto('/excluirmeusdados'));
    await bom.bot.handleUpdate(botao('excluir:sim'));
    expect(textosEnviados(bom.chamadas).at(-1)).toBe(MSG.exclusaoFeita);
    expect((await pool.query('SELECT count(*)::int AS n FROM arrematantes')).rows[0].n).toBe(0);
    expect(await readdir(path.join(dirDocs, 'chat-42'))).toHaveLength(0);
  });

  it('"Meu status" lista por leiloeiro e "Notícias" mostra coletas', async () => {
    const { bot, chamadas } = montar();
    await cadastroCompleto(bot);
    await pool.query(`INSERT INTO publicacoes (fonte,tipo,titulo,url,publicado_em) VALUES
      ('imprensa-leiloes','noticia','Caixa leiloa <592> imóveis','https://imprensaleiloes.com.br/noticias/a','2026-11-17T13:15:00-03:00'),
      ('imprensa-leiloes','edicao','Edição Vol. 1, N. 3','https://imprensaleiloes.com.br/files/x.pdf',NULL)`);
    chamadas.length = 0;
    await bot.handleUpdate(texto('📊 Meu status'));
    await bot.handleUpdate(texto('📰 Notícias de leilões'));
    const [status, noticias] = textosEnviados(chamadas);
    expect(status).toContain('Colodete Leilões: ⏳ em análise');
    expect(noticias).toContain('17/11/2026');
    expect(noticias).toContain('&lt;592&gt;');
    expect(noticias).toContain('Edição Vol. 1, N. 3');
  });

  async function ateCelular(bot: ReturnType<typeof montar>['bot'], chat = 42) {
    await bot.handleUpdate(texto('/start colodete', chat));
    await bot.handleUpdate(botao('termo:aceito', chat));
    await bot.handleUpdate(texto('Maria da Silva', chat));
    await bot.handleUpdate(texto('maria@exemplo.com', chat));
    await bot.handleUpdate(texto(ultimoCodigo, chat));
    await bot.handleUpdate(texto('52998224725', chat));
    await bot.handleUpdate(botao('cnpj:nao', chat));
    await bot.handleUpdate(texto('25/08/1985', chat));
    await bot.handleUpdate(botao('ec:casado', chat));
    await bot.handleUpdate(texto('Empresário', chat));
    await bot.handleUpdate(texto('1234567 SPTC/ES', chat));
  }

  it('celular: recusa contato de outra pessoa e número inválido', async () => {
    const { bot, chamadas } = montar();
    await ateCelular(bot);
    await bot.handleUpdate(contato(42, '+55 27 99999-0000', 999));
    await bot.handleUpdate(texto('1234'));
    expect(textosEnviados(chamadas).slice(-2)).toEqual([MSG.celularDeOutro, MSG.celularInvalido]);
  });

  it('CEP não encontrado: pede cidade/UF, rua e bairro manualmente', async () => {
    const { bot, chamadas } = montar();
    await ateCelular(bot);
    await bot.handleUpdate(texto('27 99988-7766'));
    await bot.handleUpdate(texto('01001-000'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.cepNaoEncontrado);
    await bot.handleUpdate(texto('Vitória ES'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.cidadeUfInvalida);
    await bot.handleUpdate(texto('Serra/es'));
    await bot.handleUpdate(texto('Rua sem bairro'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.logradouroInvalido);
    await bot.handleUpdate(texto('Rua das Acácias, Laranjeiras'));
    await bot.handleUpdate(texto('abc'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.numeroInvalido);
    await bot.handleUpdate(texto('15B'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirIdentidade);
  });

  it('CEP geral de cidade: pede só rua e bairro', async () => {
    const { bot, chamadas } = montar();
    await ateCelular(bot);
    await bot.handleUpdate(texto('27 99988-7766'));
    await bot.handleUpdate(texto('29900-000'));
    expect(textosEnviados(chamadas).at(-1)).toContain('CEP de Linhares/ES');
  });

  it('pessoa jurídica pede CNPJ e Inscrição Estadual', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    await bot.handleUpdate(texto(ultimoCodigo));
    await bot.handleUpdate(texto('52998224725'));
    await bot.handleUpdate(botao('cnpj:sim'));
    await bot.handleUpdate(texto('11.222.333/0001-81'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirRazaoSocial);
    await bot.handleUpdate(texto('Pedra Azul Construções Ltda'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirIe);
    await bot.handleUpdate(texto('isento'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirCelular);
  });

  it('exportação: CSV do leiloeiro só com os dele, filtrado por status', async () => {
    const { bot } = montar();
    await cadastroCompleto(bot);

    expect((await buscarHabilitados(pool, 'colodete', 'aprovado')).linhas).toHaveLength(0);
    expect((await buscarHabilitados(pool, 'outro', 'todos')).linhas).toHaveLength(0);
    const { linhas } = await buscarHabilitados(pool, 'colodete', 'pendente');
    const csv = gerarCsv(linhas);
    expect(csv.split('\r\n')[1]).toContain('Maria da Silva;Física;529.982.247-25;1234567 SPTC/ES;maria@exemplo.com;(27) 99988-7766;29015-000');
    expect(csv.split('\r\n')[0]).toContain('Data de nascimento;Estado civil;Profissão;Razão social;Representante legal');
    expect(csv.split('\r\n')[1]).toContain(';ES;25/08/1985;Casado(a);Empresário;;;Pendente;');
    await expect(buscarHabilitados(pool, 'naoexiste', 'todos')).rejects.toThrow(/não encontrado/);
  });

  it('nascimento: menor de 18 encerra; data inválida pede de novo', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    await bot.handleUpdate(texto(ultimoCodigo));
    await bot.handleUpdate(texto('52998224725'));
    await bot.handleUpdate(botao('cnpj:nao'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirNascimento);
    await bot.handleUpdate(texto('31/02/1990'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.nascimentoInvalido);
    await bot.handleUpdate(texto('01/01/2015'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.menorDeIdade);
    expect((await pool.query(`SELECT dados FROM sessoes_bot WHERE chave='42'`)).rows[0].dados).toEqual({});
  });

  it('estado civil só pelos botões; botão inválido é ignorado', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    await bot.handleUpdate(texto(ultimoCodigo));
    await bot.handleUpdate(texto('52998224725'));
    await bot.handleUpdate(botao('cnpj:nao'));
    await bot.handleUpdate(texto('25/08/1985'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirEstadoCivil);
    await bot.handleUpdate(texto('casado'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirEstadoCivil);
    await bot.handleUpdate(botao('ec:hacker'));
    await bot.handleUpdate(botao('ec:uniao_estavel'));
    expect(textosEnviados(chamadas).slice(-2)).toEqual(['Estado civil: União estável', MSG.pedirProfissao]);
  });

  it('cadastro antigo (sem os novos dados) completa só o que falta ao se habilitar em outro leiloeiro', async () => {
    const { bot, chamadas } = montar();
    await cadastroCompleto(bot);
    // Simula cadastro feito antes da exigência
    await pool.query(`UPDATE arrematantes SET data_nascimento = NULL, profissao = NULL`);
    chamadas.length = 0;
    await bot.handleUpdate(texto('/start outro'));
    await bot.handleUpdate(botao('termo:aceito'));
    expect(textosEnviados(chamadas).slice(-2)).toEqual([MSG.complementoIntro, MSG.pedirNascimento]);
    await bot.handleUpdate(texto('25/08/1985'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirProfissao); // estado civil já existia: pulado
    await bot.handleUpdate(texto('Advogada'));
    expect(textosEnviados(chamadas).at(-1)).toContain('enviado para Outro Leiloeiro');
    const { rows } = await pool.query(`SELECT to_char(data_nascimento,'DD/MM/YYYY') d, estado_civil, profissao FROM arrematantes`);
    expect(rows[0]).toEqual({ d: '25/08/1985', estado_civil: 'casado', profissao: 'Advogada' });
    expect((await pool.query('SELECT count(*)::int AS n FROM habilitacoes')).rows[0].n).toBe(2);
  });

  it('PJ completo: razão social gravada e representante = quem cadastrou', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    await bot.handleUpdate(texto(ultimoCodigo));
    await bot.handleUpdate(texto('52998224725'));
    await bot.handleUpdate(botao('cnpj:sim'));
    await bot.handleUpdate(texto('11.222.333/0001-81'));
    await bot.handleUpdate(texto('Pedra Azul Construções Ltda'));
    await bot.handleUpdate(texto('ISENTO'));
    await bot.handleUpdate(contato());
    await bot.handleUpdate(texto('29015000'));
    await bot.handleUpdate(texto('412'));
    await bot.handleUpdate(foto());
    await bot.handleUpdate(pdf());
    const resumo = textosEnviados(chamadas).at(-1)!;
    expect(resumo).toContain('Razão social: Pedra Azul Construções Ltda');
    expect(resumo).toContain('Representante legal: Maria da Silva (você)');
    await bot.handleUpdate(botao('confirmar:sim'));
    const { linhas } = await buscarHabilitados(pool, 'colodete', 'pendente');
    const csv = gerarCsv(linhas);
    expect(csv).toContain(';Pedra Azul Construções Ltda;Maria da Silva (CPF 529.982.247-25);');
    expect(csv).toContain('Maria da Silva;Jurídica;11.222.333/0001-81;ISENTO;');
  });

  it('upload: arquivo declarado como PDF mas com conteúdo de outro tipo é recusado e nada é gravado', async () => {
    const { bot, chamadas } = montar();
    await bot.handleUpdate(texto('/start colodete'));
    await bot.handleUpdate(botao('termo:aceito'));
    await bot.handleUpdate(texto('Maria da Silva'));
    await bot.handleUpdate(texto('maria@exemplo.com'));
    await bot.handleUpdate(texto(ultimoCodigo));
    await bot.handleUpdate(texto('52998224725'));
    await bot.handleUpdate(botao('cnpj:nao'));
    await bot.handleUpdate(texto('25/08/1985'));
    await bot.handleUpdate(botao('ec:casado'));
    await bot.handleUpdate(texto('Empresário'));
    await bot.handleUpdate(texto('1234567 SPTC/ES'));
    await bot.handleUpdate(contato());
    await bot.handleUpdate(texto('29015-000'));
    await bot.handleUpdate(texto('412'));
    await bot.handleUpdate(foto());
    await bot.handleUpdate(pdf(42, 'application/pdf', 50_000, 'x-')); // "PDF" falso
    await bot.handleUpdate(botao('confirmar:sim'));
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.arquivoAdulterado);
    expect((await pool.query('SELECT count(*)::int AS n FROM arrematantes')).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM documentos')).rows[0].n).toBe(0);
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(path.join(dirDocs, 'chat-42')).catch(() => [])).toHaveLength(0);
    // volta para a etapa do documento: dá para reenviar
    await bot.handleUpdate(foto());
    expect(textosEnviados(chamadas).at(-1)).toBe(MSG.pedirComprovante);
  });
});
