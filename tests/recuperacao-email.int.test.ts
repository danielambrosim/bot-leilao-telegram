import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { loadEnv } from '../src/config/env';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { createLocalDocStore } from '../src/docs/store';
import { createApp } from '../src/http/app';
import { createMailer, createResendApiMailer } from '../src/mail/mailer';
import { createAuthPainel, RECUPERACAO_ESPERA_S } from '../src/painel/auth';
import { createPainelRepo } from '../src/painel/repo';
import { createPainelRouter } from '../src/painel/router';

const url = process.env.TEST_DATABASE_URL;
const SENHA = 'senha-forte-123';
const NOVA = 'NovaSenha-98765';
const H = { 'X-SBL-Painel': '1' };
const PAINEL = 'https://painel.sblleiloes.com.br';
const sha256 = (t: string) => createHash('sha256').update(t).digest('hex');
const combinacoes = (n: number) => Array.from({ length: 2 ** n }, (_, i) => Array.from({ length: n }, (_, b) => !!((i >> (n - 1 - b)) & 1)));
const nome = (rot: string[], c: boolean[]) => rot.map((r, i) => `${r}=${c[i] ? 'S' : 'N'}`).join(' ');
const tokenDoLink = (link: string) => link.split('#redefinir/')[1]!;

// ---------------------------------------------------------------------------
// E-mail de recuperação (sem banco): conteúdo, falhas do provedor, ambiente
// ---------------------------------------------------------------------------
describe('e-mail de recuperação de senha: mailer', () => {
  it('Resend: envia para o destinatário certo, com o link, o prazo e sem nenhuma senha', async () => {
    const pedidos: Array<{ url: string; init: RequestInit }> = [];
    const mailer = createResendApiMailer('re_teste', 'SBL <nao-responda@mail.sblleiloes.com.br>', (async (u: string, init: RequestInit) => {
      pedidos.push({ url: u, init });
      return new Response('{"id":"1"}', { status: 200 });
    }) as typeof fetch);
    await mailer.enviarRecuperacaoSenha('sac@colodeteleiloes.com.br', `${PAINEL}/painel/#redefinir/TOKEN123`);
    const corpo = JSON.parse(String(pedidos[0]!.init.body));
    expect(pedidos[0]!.url).toBe('https://api.resend.com/emails');
    expect(corpo).toMatchObject({ from: 'SBL <nao-responda@mail.sblleiloes.com.br>', to: ['sac@colodeteleiloes.com.br'], subject: 'Redefinir a senha do painel SBL' });
    expect(corpo.text).toContain(`${PAINEL}/painel/#redefinir/TOKEN123`);
    expect(corpo.text).toMatch(/30 minutos/);
    expect(corpo.text).toMatch(/uma vez/);
    expect(corpo.text).toMatch(/ignore este e-mail/);
  });

  it('Resend recusa (ex.: domínio não verificado): o erro sobe com o detalhe, sem engolir', async () => {
    const mailer = createResendApiMailer('re_teste', 'a@b.com', (async () =>
      new Response('{"message":"You can only send testing emails to your own email address"}', { status: 403 })) as typeof fetch);
    await expect(mailer.enviarRecuperacaoSenha('x@y.com', 'https://x/#redefinir/t')).rejects.toThrow(/403.*own email/);
  });

  it('o e-mail de código do arrematante continua igual (mesmo mailer, mesma assinatura)', async () => {
    const pedidos: RequestInit[] = [];
    const mailer = createResendApiMailer('re_teste', 'a@b.com', (async (_u: string, init: RequestInit) => {
      pedidos.push(init);
      return new Response('{}', { status: 200 });
    }) as typeof fetch);
    await mailer.enviarCodigo('x@y.com', '123456');
    expect(JSON.parse(String(pedidos[0]!.body))).toMatchObject({ to: ['x@y.com'], subject: 'Seu código de verificação: 123456' });
  });

  it('desenvolvimento sem SMTP: o link aparece no console (nunca é enviado)', async () => {
    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db', TELEGRAM_TOKEN: '123456:' + 'A'.repeat(35), APP_SECRET: 's'.repeat(40), DOCS_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64') };
    await createMailer(loadEnv(base)).enviarRecuperacaoSenha('dono@x.test', 'http://127.0.0.1:3100/painel/#redefinir/T');
    expect(aviso.mock.calls[0]![0]).toContain('http://127.0.0.1:3100/painel/#redefinir/T');
    aviso.mockRestore();
  });
});

describe('PAINEL_URL no ambiente', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/db',
    TELEGRAM_TOKEN: '123456:' + 'A'.repeat(35),
    APP_SECRET: 's'.repeat(40),
    DOCS_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
  };
  const prod = { ...base, NODE_ENV: 'production', SMTP_HOST: 'smtp.x', MAIL_FROM: 'a@b.com' };
  it.each([
    ['https em produção', { ...prod, PAINEL_URL: PAINEL }, true],
    ['http em produção (link de senha sem criptografia)', { ...prod, PAINEL_URL: 'http://painel.sblleiloes.com.br' }, false],
    ['texto que não é URL', { ...prod, PAINEL_URL: 'painel.sblleiloes.com.br' }, false],
    ['ausente em produção (recuperação por e-mail fica desativada, mas sobe)', prod, true],
    ['http em desenvolvimento local', { ...base, PAINEL_URL: 'http://127.0.0.1:3100' }, true],
  ])('%s', (_t, env, aceita) => {
    if (aceita) expect(() => loadEnv(env)).not.toThrow();
    else expect(() => loadEnv(env)).toThrow(/PAINEL_URL/);
  });
});

// ---------------------------------------------------------------------------
// Pedido de recuperação ponta a ponta (Postgres real)
// ---------------------------------------------------------------------------
describe.skipIf(!url)('e-mail de recuperação de senha: rota /recuperar (Postgres real)', () => {
  const pool = createPool(url!);
  const auth = createAuthPainel(pool);
  let dir: string;
  let enviados: Array<{ email: string; link: string }>;

  const app = (extra: { producao?: boolean; painelUrl?: string; enviar?: (email: string, link: string) => Promise<void> } = {}) =>
    createApp({
      pool,
      painel: createPainelRouter({
        pool,
        auth,
        repo: createPainelRepo(pool),
        docs: createLocalDocStore(dir, Buffer.alloc(32, 4).toString('base64')),
        producao: extra.producao ?? true,
        painelUrl: extra.painelUrl,
        webDir: path.resolve(__dirname, '../painel-web'),
        enviarRecuperacao: extra.enviar ?? (async (email, link) => void enviados.push({ email, link })),
      }),
    });
  const esperarEnvio = async (n: number) => { for (let i = 0; i < 50 && enviados.length < n; i++) await new Promise((r) => setTimeout(r, 10)); };
  const pedir = (a: ReturnType<typeof app>, usuario = 'dono@colodete.test') => request(a).post('/painel/api/recuperar').set(H).send({ usuario });

  beforeAll(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
  });
  beforeEach(async () => {
    enviados = [];
    dir = await mkdtemp(path.join(tmpdir(), 'sbl-recmail-'));
    await pool.query('TRUNCATE leiloeiros, operadores, sessoes_painel, recuperacoes_senha, login_falhas, auditoria RESTART IDENTITY CASCADE');
    await pool.query(`INSERT INTO leiloeiros (slug, nome, termo_texto) VALUES ('colodete','Colodete Leilões','t')`);
  });
  afterAll(async () => {
    await pool.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  // Tabela 2^5 = 32: quando o e-mail realmente sai
  const ROT = ['conta existe', 'é dono', 'ativo', 'PAINEL_URL definida', 'pedido recente'];
  describe.each(combinacoes(5))('rota /recuperar [%s]', (...c) => {
    const [existe, ehDono, ativo, comUrl, recente] = c as [boolean, boolean, boolean, boolean, boolean];
    const sai = existe && ehDono && ativo && comUrl && !recente;
    it(`${nome(ROT, c)} → ${sai ? 'envia 1 e-mail' : 'não envia'}`, async () => {
      const id = await auth.criarOperador('colodete', 'dono@colodete.test', SENHA, ehDono ? 'dono' : 'operador');
      if (!ativo) await pool.query('UPDATE operadores SET ativo = false WHERE id = $1', [id]);
      let tokenAnterior: string | null = null;
      if (recente) {
        tokenAnterior = 'token-anterior-' + 'x'.repeat(30);
        await pool.query(`INSERT INTO recuperacoes_senha (token_hash, operador_id, expira_em) VALUES ($1, $2, now() + interval '30 minutes')`, [sha256(tokenAnterior), id]);
      }
      const antes = (await pool.query('SELECT 1 FROM recuperacoes_senha')).rowCount;

      const r = await pedir(app({ producao: true, painelUrl: comUrl ? PAINEL : undefined }), existe ? 'dono@colodete.test' : 'ninguem@colodete.test');
      expect([r.status, r.body]).toEqual([200, { ok: true }]); // a resposta é sempre igual
      await new Promise((ok) => setTimeout(ok, 40));

      if (sai) {
        expect(enviados).toHaveLength(1);
        expect(enviados[0]!.email).toBe('dono@colodete.test');
        expect(enviados[0]!.link.startsWith(`${PAINEL}/painel/#redefinir/`)).toBe(true);
        expect(await auth.linkRecuperacaoValido(tokenDoLink(enviados[0]!.link))).toBe(true);
      } else {
        expect(enviados).toHaveLength(0);
      }
      if (recente && existe && ehDono && ativo) {
        // dentro da espera: nada novo é gerado e o link anterior continua valendo (spam não invalida o link do dono)
        expect((await pool.query('SELECT 1 FROM recuperacoes_senha')).rowCount).toBe(antes);
        expect(await auth.linkRecuperacaoValido(tokenAnterior!)).toBe(true);
      }
    });
  });

  it('spam de pedidos: vários cliques seguidos geram UM e-mail, e o link recebido continua válido', async () => {
    await auth.criarOperador('colodete', 'dono@colodete.test', SENHA, 'dono');
    const a = app({ painelUrl: PAINEL });
    for (let i = 0; i < 6; i++) expect((await pedir(a)).status).toBe(200);
    await esperarEnvio(1);
    await new Promise((ok) => setTimeout(ok, 40));
    expect(enviados).toHaveLength(1);
    expect(await auth.linkRecuperacaoValido(tokenDoLink(enviados[0]!.link))).toBe(true);
  });

  it(`depois de ${RECUPERACAO_ESPERA_S} s o reenvio funciona e invalida o link anterior`, async () => {
    await auth.criarOperador('colodete', 'dono@colodete.test', SENHA, 'dono');
    const a = app({ painelUrl: PAINEL });
    await pedir(a);
    await esperarEnvio(1);
    await pool.query(`UPDATE recuperacoes_senha SET criado_em = now() - make_interval(secs => $1)`, [RECUPERACAO_ESPERA_S + 5]);
    await pedir(a);
    await esperarEnvio(2);
    expect(enviados).toHaveLength(2);
    expect(await auth.linkRecuperacaoValido(tokenDoLink(enviados[0]!.link))).toBe(false);
    expect(await auth.linkRecuperacaoValido(tokenDoLink(enviados[1]!.link))).toBe(true);
  });

  it('se o provedor de e-mail falha, a resposta continua igual e o servidor não cai', async () => {
    await auth.criarOperador('colodete', 'dono@colodete.test', SENHA, 'dono');
    const erro = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await pedir(app({ painelUrl: PAINEL, enviar: async () => { throw new Error('Resend API HTTP 403: domínio não verificado'); } }));
    await new Promise((ok) => setTimeout(ok, 40));
    expect([r.status, r.body]).toEqual([200, { ok: true }]);
    expect(erro).toHaveBeenCalled();
    expect(String(erro.mock.calls[0]!.join(' '))).not.toContain('dono@colodete.test'); // o log não vaza o e-mail da conta
    erro.mockRestore();
  });

  it('ponta a ponta: o link sai pelo Resend (fetch simulado), a pessoa redefine e entra com a senha nova', async () => {
    await auth.criarOperador('colodete', 'dono@colodete.test', SENHA, 'dono');
    const pedidos: Array<{ to: string[]; text: string }> = [];
    const mailer = createResendApiMailer('re_teste', 'SBL <nao-responda@mail.sblleiloes.com.br>', (async (_u: string, init: RequestInit) => {
      pedidos.push(JSON.parse(String(init.body)));
      return new Response('{}', { status: 200 });
    }) as typeof fetch);
    const a = app({ painelUrl: PAINEL, enviar: (email, link) => mailer.enviarRecuperacaoSenha(email, link) });
    await pedir(a, 'DONO@colodete.test'); // maiúsculas valem
    for (let i = 0; i < 50 && !pedidos.length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(pedidos[0]!.to).toEqual(['dono@colodete.test']);
    const token = pedidos[0]!.text.match(/#redefinir\/([A-Za-z0-9_-]+)/)![1]!;
    expect((await request(a).post('/painel/api/redefinir').set(H).send({ token, senha: NOVA })).status).toBe(200);
    expect((await request(a).post('/painel/api/login').set(H).send({ usuario: 'dono@colodete.test', senha: NOVA })).status).toBe(200);
    expect((await request(a).post('/painel/api/redefinir').set(H).send({ token, senha: NOVA })).status).toBe(410); // uso único
  });

  it('operador (não dono) e operador sem e-mail nunca recebem link', async () => {
    await auth.criarOperador('colodete', 'op@colodete.test', SENHA, 'operador');
    await pool.query(
      `INSERT INTO operadores (leiloeiro_id, nome, email, usuario, senha_hash, papel) SELECT id, 'J', NULL, 'joao.colodete', 'h', 'operador' FROM leiloeiros`,
    );
    const a = app({ painelUrl: PAINEL });
    await pedir(a, 'op@colodete.test');
    await pedir(a, 'joao.colodete');
    await new Promise((ok) => setTimeout(ok, 40));
    expect(enviados).toHaveLength(0);
    expect((await pool.query('SELECT 1 FROM recuperacoes_senha')).rowCount).toBe(0);
  });
});
