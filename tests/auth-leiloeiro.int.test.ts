import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { createLocalDocStore } from '../src/docs/store';
import { createApp } from '../src/http/app';
import { conferirSenha, createAuthPainel } from '../src/painel/auth';
import { createPainelRepo } from '../src/painel/repo';
import { createPainelRouter } from '../src/painel/router';

const url = process.env.TEST_DATABASE_URL;
const SENHA = 'senha-forte-123';
const NOVA = 'NovaSenha-98765';
const H = { 'X-SBL-Painel': '1' };
const sha256 = (t: string) => createHash('sha256').update(t).digest('hex');
/** Todas as combinações de n fatores verdadeiro/falso: 2^n linhas, na ordem da tabela-verdade */
const combinacoes = (n: number) => Array.from({ length: 2 ** n }, (_, i) => Array.from({ length: n }, (_, b) => !!((i >> (n - 1 - b)) & 1)));
const nome = (rot: string[], c: boolean[]) => rot.map((r, i) => `${r}=${c[i] ? 'S' : 'N'}`).join(' ');

describe.skipIf(!url)('autenticação do leiloeiro: login por usuário e recuperação de senha (Postgres real)', () => {
  const pool = createPool(url!);
  const auth = createAuthPainel(pool);
  let dir: string;
  let enviados: Array<{ email: string; link: string }>;

  const app = (extra: { producao?: boolean; painelUrl?: string } = {}) =>
    createApp({
      pool,
      painel: createPainelRouter({
        pool,
        auth,
        repo: createPainelRepo(pool),
        docs: createLocalDocStore(dir, Buffer.alloc(32, 4).toString('base64')),
        producao: extra.producao ?? false,
        painelUrl: extra.painelUrl,
        webDir: path.resolve(__dirname, '../painel-web'),
        enviarRecuperacao: async (email, link) => void enviados.push({ email, link }),
      }),
    });
  const tokenDoLink = (link: string) => link.split('#redefinir/')[1]!;
  const esperarEnvio = async (n: number) => { for (let i = 0; i < 50 && enviados.length < n; i++) await new Promise((r) => setTimeout(r, 10)); };

  /** Cria um operador do leiloeiro "colodete" com as características pedidas e devolve o id */
  async function operador(o: { email?: string; usuario?: string; papel?: 'dono' | 'operador'; ativo?: boolean } = {}) {
    const email = o.email ?? 'dono@colodete.test';
    const id = await auth.criarOperador('colodete', email, SENHA, o.papel ?? 'dono', false, o.usuario);
    if (o.ativo === false) await pool.query('UPDATE operadores SET ativo = false WHERE id = $1', [id]);
    return id;
  }
  async function novoToken(operadorId: number, o: { expirado?: boolean; usado?: boolean } = {}) {
    const token = randomBytes(32).toString('base64url');
    await pool.query(
      `INSERT INTO recuperacoes_senha (token_hash, operador_id, expira_em, usado_em)
       VALUES ($1, $2, now() + make_interval(mins => $3), CASE WHEN $4 THEN now() ELSE NULL END)`,
      [sha256(token), operadorId, o.expirado ? -1 : 30, !!o.usado],
    );
    return token;
  }
  const hashDe = async (id: number) => (await pool.query<{ senha_hash: string }>('SELECT senha_hash FROM operadores WHERE id = $1', [id])).rows[0]!.senha_hash;

  beforeAll(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
  });
  beforeEach(async () => {
    enviados = [];
    dir = await mkdtemp(path.join(tmpdir(), 'sbl-auth-'));
    await pool.query('TRUNCATE leiloeiros, operadores, sessoes_painel, recuperacoes_senha, auditoria RESTART IDENTITY CASCADE');
    await pool.query(`INSERT INTO leiloeiros (slug, nome, termo_texto) VALUES ('colodete','Colodete Leilões','t')`);
  });
  afterAll(async () => {
    await pool.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // Tabela A (2^3 = 8): quem recebe link de recuperação
  // ---------------------------------------------------------------------------
  const ROT_A = ['conta existe', 'ativo', 'é dono'];
  describe.each(combinacoes(3))('A. solicitarRecuperacao [%s]', (...c) => {
    const [existe, ativo, dono] = c as [boolean, boolean, boolean];
    it(`${nome(ROT_A, c)} → ${existe && ativo && dono ? 'gera link' : 'não gera'}`, async () => {
      const id = await operador({ papel: dono ? 'dono' : 'operador', ativo });
      const r1 = await auth.solicitarRecuperacao(existe ? 'dono@colodete.test' : 'ninguem@colodete.test');
      if (existe && ativo && dono) {
        expect(r1?.email).toBe('dono@colodete.test');
        expect(await auth.linkRecuperacaoValido(r1!.token)).toBe(true);
        const { rows } = await pool.query('SELECT token_hash FROM recuperacoes_senha WHERE operador_id = $1', [id]);
        expect(rows).toHaveLength(1);
        expect(rows[0].token_hash).toBe(sha256(r1!.token)); // só o hash fica no banco
        expect(JSON.stringify(rows)).not.toContain(r1!.token);
      } else {
        expect(r1).toBeNull();
        expect((await pool.query('SELECT 1 FROM recuperacoes_senha')).rowCount).toBe(0);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Tabela B (2^6 = 64): redefinir a senha pelo link
  // ---------------------------------------------------------------------------
  const ROT_B = ['link existe', 'não expirou', 'não usado', 'conta ativa', 'é dono', 'senha forte'];
  describe.each(combinacoes(6))('B. redefinirSenha [%s]', (...c) => {
    const [existe, naoExpirou, naoUsado, ativa, dono, forte] = c as [boolean, boolean, boolean, boolean, boolean, boolean];
    const tudoOk = c.every(Boolean);
    it(`${nome(ROT_B, c)} → ${tudoOk ? 'redefine' : 'recusa'}`, async () => {
      const id = await operador({ papel: dono ? 'dono' : 'operador', ativo: ativa });
      const token = existe ? await novoToken(id, { expirado: !naoExpirou, usado: !naoUsado }) : randomBytes(32).toString('base64url');
      await pool.query(`INSERT INTO sessoes_painel (token_hash, operador_id, expira_em) VALUES ($1, $2, now() + interval '1 hour')`, [sha256('sessao-antiga'), id]);
      await pool.query(`UPDATE operadores SET tentativas_falhas = 3, bloqueado_ate = now() + interval '10 minutes' WHERE id = $1`, [id]);
      const antes = await hashDe(id);

      const r1 = await auth.redefinirSenha(token, forte ? NOVA : 'curta1');

      if (tudoOk) {
        expect(r1).toEqual({ ok: true });
        expect(await conferirSenha(NOVA, await hashDe(id))).toBe(true);
        expect(await conferirSenha(SENHA, await hashDe(id))).toBe(false);
        expect(await auth.linkRecuperacaoValido(token)).toBe(false); // uso único
        expect((await auth.redefinirSenha(token, NOVA))).toEqual({ ok: false, motivo: 'link' });
        expect((await pool.query('SELECT 1 FROM sessoes_painel WHERE operador_id = $1', [id])).rowCount).toBe(0); // derrubou sessões
        const { rows } = await pool.query('SELECT tentativas_falhas, bloqueado_ate FROM operadores WHERE id = $1', [id]);
        expect(rows[0]).toEqual({ tentativas_falhas: 0, bloqueado_ate: null }); // desbloqueou
        expect((await pool.query(`SELECT 1 FROM auditoria WHERE acao = 'painel.senha_redefinida'`)).rowCount).toBe(1);
      } else {
        expect(r1.ok).toBe(false);
        expect(await hashDe(id)).toBe(antes); // nada mudou
        expect((await pool.query('SELECT 1 FROM sessoes_painel WHERE operador_id = $1', [id])).rowCount).toBe(1);
        expect((await pool.query(`SELECT 1 FROM auditoria WHERE acao = 'painel.senha_redefinida'`)).rowCount).toBe(0);
        // Senha fraca com link bom não gasta o link: a pessoa corrige e tenta de novo
        if (existe && naoExpirou && naoUsado && ativa && dono && !forte) {
          expect(r1).toEqual({ ok: false, motivo: 'fraca' });
          expect(await auth.linkRecuperacaoValido(token)).toBe(true);
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Tabela C (2^4 = 16): login por usuário ou e-mail
  // ---------------------------------------------------------------------------
  const ROT_C = ['por usuário', 'senha certa', 'ativo', 'sem bloqueio'];
  describe.each(combinacoes(4))('C. login [%s]', (...c) => {
    const [porUsuario, certa, ativo, semBloqueio] = c as [boolean, boolean, boolean, boolean];
    it(`${nome(ROT_C, c)} → ${certa && ativo && semBloqueio ? 'entra' : 'não entra'}`, async () => {
      const id = await operador({ usuario: 'colodete.admin', ativo });
      if (!semBloqueio) await pool.query(`UPDATE operadores SET bloqueado_ate = now() + interval '10 minutes' WHERE id = $1`, [id]);
      const r1 = await auth.login(porUsuario ? 'colodete.admin' : 'dono@colodete.test', certa ? SENHA : 'senha-errada-999');
      expect(r1.ok).toBe(certa && ativo && semBloqueio);
      if (r1.ok) expect(r1.operador.email).toBe('dono@colodete.test');
    });
  });

  // ---------------------------------------------------------------------------
  // Tabela D (2^2 = 4): HTTP /recuperar responde igual e só envia para dono existente
  // ---------------------------------------------------------------------------
  const ROT_D = ['conta existe', 'é dono'];
  describe.each(combinacoes(2))('D. POST /recuperar [%s]', (...c) => {
    const [existe, dono] = c as [boolean, boolean];
    it(`${nome(ROT_D, c)} → resposta idêntica; e-mail ${existe && dono ? 'enviado' : 'não enviado'}`, async () => {
      await operador({ papel: dono ? 'dono' : 'operador', usuario: 'colodete.admin' });
      const r1 = await request(app()).post('/painel/api/recuperar').set(H).send({ usuario: existe ? 'colodete.admin' : 'fantasma' });
      expect(r1.status).toBe(200);
      expect(r1.body).toEqual({ ok: true });
      if (existe && dono) {
        await esperarEnvio(1);
        expect(enviados).toHaveLength(1);
        expect(enviados[0]!.link).toMatch(/\/painel\/#redefinir\/[A-Za-z0-9_-]{40,}$/);
      } else {
        await new Promise((r) => setTimeout(r, 60));
        expect(enviados).toHaveLength(0);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Casos de borda e ponta a ponta
  // ---------------------------------------------------------------------------
  it('fluxo completo: recuperar → link válido → senha fraca não gasta o link → redefinir → link morre → login com a nova', async () => {
    await operador({ usuario: 'colodete.admin' });
    const a = app();
    await request(a).post('/painel/api/recuperar').set(H).send({ usuario: 'COLODETE.ADMIN' }); // maiúsculas valem
    await esperarEnvio(1);
    const token = tokenDoLink(enviados[0]!.link);
    expect((await request(a).post('/painel/api/link-valido').set(H).send({ token })).body).toEqual({ valido: true });
    expect((await request(a).post('/painel/api/redefinir').set(H).send({ token, senha: 'curta1' })).body).toEqual({ erro: 'senha_fraca' });
    expect((await request(a).post('/painel/api/redefinir').set(H).send({ token, senha: NOVA })).status).toBe(200);
    expect((await request(a).post('/painel/api/redefinir').set(H).send({ token, senha: NOVA })).status).toBe(410);
    expect((await request(a).post('/painel/api/link-valido').set(H).send({ token })).body).toEqual({ valido: false });
    expect((await request(a).post('/painel/api/login').set(H).send({ usuario: 'colodete.admin', senha: NOVA })).status).toBe(200);
    expect((await request(a).post('/painel/api/login').set(H).send({ usuario: 'colodete.admin', senha: SENHA })).status).toBe(401);
  });

  it('login antigo por "email" continua funcionando (compatibilidade)', async () => {
    await operador();
    expect((await request(app()).post('/painel/api/login').set(H).send({ email: 'dono@colodete.test', senha: SENHA })).status).toBe(200);
  });

  it('novo pedido (depois da espera) invalida o link anterior; antes da espera é ignorado', async () => {
    await operador();
    const um = await auth.solicitarRecuperacao('dono@colodete.test');
    expect(await auth.solicitarRecuperacao('dono@colodete.test')).toBeNull(); // dentro da espera: nada novo
    expect(await auth.linkRecuperacaoValido(um!.token)).toBe(true);
    await pool.query(`UPDATE recuperacoes_senha SET criado_em = now() - interval '2 minutes'`);
    const dois = await auth.solicitarRecuperacao('dono@colodete.test');
    expect(await auth.linkRecuperacaoValido(um!.token)).toBe(false);
    expect(await auth.linkRecuperacaoValido(dois!.token)).toBe(true);
  });

  it('produção sem painelUrl não monta link com o cabeçalho Host (envenenamento de link)', async () => {
    await operador();
    const r1 = await request(app({ producao: true })).post('/painel/api/recuperar').set(H).set('Host', 'atacante.example').send({ usuario: 'dono@colodete.test' });
    expect(r1.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));
    expect(enviados).toHaveLength(0);
  });

  it('produção com painelUrl usa o endereço oficial, nunca o Host', async () => {
    await operador();
    await request(app({ producao: true, painelUrl: 'https://painel.sblleiloes.com.br/' })).post('/painel/api/recuperar').set(H).set('Host', 'atacante.example').send({ usuario: 'dono@colodete.test' });
    await esperarEnvio(1);
    expect(enviados[0]!.link.startsWith('https://painel.sblleiloes.com.br/painel/#redefinir/')).toBe(true);
  });

  it('usuário: formato inválido e duplicado são recusados pelo banco', async () => {
    await operador({ usuario: 'colodete.admin' });
    await expect(operador({ email: 'a@x.test', usuario: 'AB' })).rejects.toThrow(); // curto demais
    await expect(operador({ email: 'b@x.test', usuario: 'tem espaco' })).rejects.toThrow();
    await expect(operador({ email: 'c@x.test', usuario: 'a@b.com' })).rejects.toThrow(); // '@' reservado ao e-mail
    await expect(operador({ email: 'd@x.test', usuario: 'Colodete.Admin' })).rejects.toThrow(); // duplicado, sem diferenciar maiúsculas
  });

  it('entradas inválidas: sem corpo, tipo errado e CSRF', async () => {
    const a = app();
    expect((await request(a).post('/painel/api/recuperar').set(H).send({})).status).toBe(400);
    expect((await request(a).post('/painel/api/recuperar').set(H).send({ usuario: 123 })).status).toBe(400);
    expect((await request(a).post('/painel/api/recuperar').send({ usuario: 'x' })).status).toBe(403); // sem o cabeçalho
    expect((await request(a).post('/painel/api/redefinir').set(H).send({ token: 1, senha: NOVA })).status).toBe(400);
    expect((await request(a).post('/painel/api/link-valido').set(H).send({})).body).toEqual({ valido: false });
  });

  it('limite de pedidos: o 11º pedido na janela volta 429', async () => {
    const a = app();
    for (let i = 0; i < 10; i++) expect((await request(a).post('/painel/api/recuperar').set(H).send({ usuario: 'x' + i })).status).toBe(200);
    expect((await request(a).post('/painel/api/recuperar').set(H).send({ usuario: 'x11' })).status).toBe(429);
  });

  it('a tela de login serve os arquivos novos sob a CSP estrita', async () => {
    const a = app();
    const pagina = await request(a).get('/painel/');
    expect(pagina.text).toContain('id="form-recuperar"');
    expect(pagina.text).not.toMatch(/\sstyle="/); // atributo style seria bloqueado pela CSP
    expect((await request(a).get('/painel/static/auth.js')).status).toBe(200);
    expect((await request(a).get('/painel/static/auth.css')).status).toBe(200);
  });
});
