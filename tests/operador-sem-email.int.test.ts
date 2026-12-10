import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { createLocalDocStore } from '../src/docs/store';
import { createApp } from '../src/http/app';
import { createAuthPainel, hashSenha, MAX_FALHAS, MAX_FALHAS_GLOBAL } from '../src/painel/auth';
import { createGestaoRepo } from '../src/painel/gestao';
import { createPainelRepo } from '../src/painel/repo';
import { createPainelRouter } from '../src/painel/router';

const url = process.env.TEST_DATABASE_URL;
const SENHA = 'senha-forte-123';
const NOVA = 'NovaSenha-98765';
const H = { 'X-SBL-Painel': '1' };
const combinacoes = (n: number) => Array.from({ length: 2 ** n }, (_, i) => Array.from({ length: n }, (_, b) => !!((i >> (n - 1 - b)) & 1)));
const nome = (rot: string[], c: boolean[]) => rot.map((r, i) => `${r}=${c[i] ? 'S' : 'N'}`).join(' ');

describe.skipIf(!url)('operador sem e-mail (login só por usuário): falhas críticas cobertas (Postgres real)', () => {
  const pool = createPool(url!);
  const auth = createAuthPainel(pool);
  let dir: string;

  const app = () =>
    createApp({
      pool,
      painel: createPainelRouter({
        pool,
        auth,
        repo: createPainelRepo(pool),
        gestao: createGestaoRepo(pool),
        docs: createLocalDocStore(dir, Buffer.alloc(32, 4).toString('base64')),
        producao: false,
        webDir: path.resolve(__dirname, '../painel-web'),
      }),
    });

  /** Operador SEM e-mail, só com usuário */
  async function semEmail(slug: string, usuario: string, papel: 'dono' | 'operador' = 'operador', temporaria = false) {
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO operadores (leiloeiro_id, nome, email, usuario, senha_hash, papel, senha_temporaria)
       SELECT id, $2, NULL, $3, $4, $5, $6 FROM leiloeiros WHERE slug = $1 RETURNING id::int AS id`,
      [slug, usuario, usuario, await hashSenha(SENHA), papel, temporaria],
    );
    return rows[0]!.id;
  }
  const dono = (slug = 'colodete', email = 'dono@colodete.test') => auth.criarOperador(slug, email, SENHA, 'dono', false);
  async function logar(identificador: string, senha = SENHA) {
    const ag = request.agent(app());
    const r = await ag.post('/painel/api/login').set(H).send({ usuario: identificador, senha });
    return { ag, status: r.status };
  }

  beforeAll(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
  });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sbl-sememail-'));
    await pool.query('TRUNCATE leiloeiros, operadores, sessoes_painel, recuperacoes_senha, login_falhas, auditoria RESTART IDENTITY CASCADE');
    await pool.query(`INSERT INTO leiloeiros (slug, nome, termo_texto) VALUES ('colodete','Colodete Leilões','t'), ('outro','Outro Leiloeiro','t')`);
  });
  afterAll(async () => {
    await pool.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // Tabela 2^4 = 16: o banco, sozinho (última linha de defesa), aceita só o que é seguro
  // ---------------------------------------------------------------------------
  const ROT = ['tem e-mail', 'tem usuário', 'usuário já existe (outro leiloeiro)', 'papel dono'];
  describe.each(combinacoes(4))('BANCO: convite [%s]', (...c) => {
    const [temEmail, temUsuario, duplicado, ehDono] = c as [boolean, boolean, boolean, boolean];
    const esperado = (temEmail || temUsuario) && !(duplicado && temUsuario) && !(ehDono && !temEmail);
    it(`${nome(ROT, c)} → ${esperado ? 'cria' : 'recusa'}`, async () => {
      await pool.query(
        `INSERT INTO operadores (leiloeiro_id, nome, email, usuario, senha_hash, papel)
         SELECT id, 'x', 'ja@outro.test', 'novo.usuario', 'h', 'operador' FROM leiloeiros WHERE slug='outro' AND $1::boolean`,
        [duplicado],
      );
      let criou = true;
      try {
        await pool.query(
          `INSERT INTO operadores (leiloeiro_id, nome, email, usuario, senha_hash, papel)
           SELECT id, 'Novo', $1, $2, 'h', $3 FROM leiloeiros WHERE slug='colodete'`,
          [temEmail ? 'novo@colodete.test' : null, temUsuario ? 'novo.usuario' : null, ehDono ? 'dono' : 'operador'],
        );
      } catch {
        criou = false;
      }
      expect(criou).toBe(esperado);
    });
  });

  // ---------------------------------------------------------------------------
  // F1 (crítica): estranho não pode travar o operador chutando a senha
  // ---------------------------------------------------------------------------
  describe('F1 bloqueio por conta + IP', () => {
    it('quem erra a senha trava só o próprio IP; o operador de verdade entra do IP dele', async () => {
      await semEmail('colodete', 'joao.colodete');
      for (let i = 0; i < MAX_FALHAS; i++) expect((await auth.login('joao.colodete', `chute-${i}`, 'ip-atacante')).ok).toBe(false);
      expect((await auth.login('joao.colodete', SENHA, 'ip-atacante')).ok).toBe(false); // atacante segue bloqueado, mesmo acertando
      expect((await auth.login('joao.colodete', SENHA, 'ip-joao')).ok).toBe(true); // o João não é afetado
    });

    it('o bloqueio por IP vale por conta: o mesmo IP segue livre em outras contas', async () => {
      await semEmail('colodete', 'joao.colodete');
      await semEmail('colodete', 'ana.colodete');
      for (let i = 0; i < MAX_FALHAS; i++) await auth.login('joao.colodete', `x${i}`, 'ip-1');
      expect((await auth.login('ana.colodete', SENHA, 'ip-1')).ok).toBe(true);
    });

    it('custo residual: vários IPs somando erros ainda bloqueiam a conta inteira (limite global)', async () => {
      await semEmail('colodete', 'joao.colodete');
      const ips = Math.ceil(MAX_FALHAS_GLOBAL / MAX_FALHAS);
      for (let ip = 0; ip < ips; ip++) for (let i = 0; i < MAX_FALHAS; i++) await auth.login('joao.colodete', `x${i}`, `ip-${ip}`);
      expect((await auth.login('joao.colodete', SENHA, 'ip-joao')).ok).toBe(false);
      expect(ips).toBeGreaterThanOrEqual(4); // um único IP não consegue (precisa de 4 ou mais)
    });

    it('login certo zera o contador daquele IP (erros antigos não se acumulam)', async () => {
      await semEmail('colodete', 'joao.colodete');
      for (let i = 0; i < MAX_FALHAS - 1; i++) await auth.login('joao.colodete', `x${i}`, 'ip-1');
      expect((await auth.login('joao.colodete', SENHA, 'ip-1')).ok).toBe(true);
      for (let i = 0; i < MAX_FALHAS - 1; i++) await auth.login('joao.colodete', `y${i}`, 'ip-1');
      expect((await auth.login('joao.colodete', SENHA, 'ip-1')).ok).toBe(true);
    });

    it('"Nova senha" do responsável limpa os bloqueios por IP', async () => {
      await dono();
      const idOp = await semEmail('colodete', 'joao.colodete');
      for (let i = 0; i < MAX_FALHAS; i++) await auth.login('joao.colodete', `x${i}`, '::ffff:127.0.0.1');
      const adm = await logar('dono@colodete.test');
      const r = await adm.ag.patch(`/painel/api/equipe/${idOp}`).set(H).send({ redefinirSenha: true });
      expect((await logar('joao.colodete', r.body.senha)).status).toBe(200);
    });
  });

  it('F2 o bloqueio NÃO revela se o usuário existe (resposta igual para existente e inexistente)', async () => {
    await semEmail('colodete', 'joao.colodete');
    const alvo = request.agent(app());
    const vazio = request.agent(app());
    let a: request.Response | undefined;
    let b: request.Response | undefined;
    for (let i = 0; i < MAX_FALHAS + 2; i++) {
      a = await alvo.post('/painel/api/login').set(H).send({ usuario: 'joao.colodete', senha: `x${i}` });
      b = await vazio.post('/painel/api/login').set(H).send({ usuario: 'fantasma.qualquer', senha: `x${i}` });
    }
    expect([a!.status, a!.body]).toEqual([b!.status, b!.body]);
  });

  // ---------------------------------------------------------------------------
  // F3: usuário que já existe não vira oráculo (mensagem única + limite de tentativas)
  // ---------------------------------------------------------------------------
  describe('F3 convite com usuário já usado', () => {
    it('e-mail repetido e usuário repetido recebem a MESMA mensagem (sem dizer o que existe nem onde)', async () => {
      await dono('colodete', 'dono@colodete.test');
      await semEmail('outro', 'joao.outro');
      await auth.criarOperador('outro', 'fulano@outro.test', SENHA, 'operador');
      const { ag } = await logar('dono@colodete.test');
      const porUsuario = await ag.post('/painel/api/equipe').set(H).send({ nome: 'Espião', usuario: 'joao.outro', papel: 'operador' });
      const porEmail = await ag.post('/painel/api/equipe').set(H).send({ nome: 'Espião', email: 'fulano@outro.test', papel: 'operador' });
      expect(porUsuario.status).toBe(400);
      expect(porUsuario.body).toEqual(porEmail.body);
      const texto = JSON.stringify(porUsuario.body);
      expect(texto).not.toContain('joao.outro');
      expect(texto).not.toContain('Outro Leiloeiro');
    });

    it('limita as tentativas de convite (20 por 15 min) para impedir varredura de usuários', async () => {
      await dono();
      const { ag } = await logar('dono@colodete.test');
      let ultimo = 0;
      for (let i = 0; i < 21; i++) ultimo = (await ag.post('/painel/api/equipe').set(H).send({ nome: 'Teste', usuario: `usuario.${i}.x`, papel: 'operador' })).status;
      expect(ultimo).toBe(429);
    });
  });

  it('F4 usuário de quem foi desativado é liberado para outra pessoa da mesma empresa', async () => {
    await dono();
    const id = await semEmail('colodete', 'maria.colodete');
    await pool.query('UPDATE operadores SET ativo = false WHERE id = $1', [id]); // Maria saiu
    const { ag } = await logar('dono@colodete.test');
    const r = await ag.post('/painel/api/equipe').set(H).send({ nome: 'Outra Maria', usuario: 'maria.colodete', papel: 'operador' });
    expect(r.status).toBe(200);
    expect((await logar('maria.colodete', r.body.senha)).status).toBe(200); // a nova entra
    const { rows } = await pool.query('SELECT usuario::text AS u FROM operadores WHERE id = $1', [id]);
    expect(rows[0].u).toBe(`maria.colodete.off${id}`); // a antiga ficou renomeada, histórico preservado
  });

  describe('F5 senha temporária vence', () => {
    it('vencida: acertar a senha não entra; "Nova senha" do responsável renova', async () => {
      await dono();
      const id = await semEmail('colodete', 'joao.colodete', 'operador', true);
      await pool.query(`UPDATE operadores SET senha_temporaria_expira_em = now() - interval '1 minute' WHERE id = $1`, [id]);
      expect((await logar('joao.colodete')).status).toBe(401);
      const adm = await logar('dono@colodete.test');
      const r = await adm.ag.patch(`/painel/api/equipe/${id}`).set(H).send({ redefinirSenha: true });
      expect((await logar('joao.colodete', r.body.senha)).status).toBe(200);
    });

    it('dentro do prazo entra; e a senha trocada (não temporária) nunca vence', async () => {
      const id = await semEmail('colodete', 'joao.colodete', 'operador', true);
      await pool.query(`UPDATE operadores SET senha_temporaria_expira_em = now() + interval '1 day' WHERE id = $1`, [id]);
      expect((await logar('joao.colodete')).status).toBe(200);
      await pool.query(`UPDATE operadores SET senha_temporaria = false, senha_temporaria_expira_em = now() - interval '30 days' WHERE id = $1`, [id]);
      expect((await logar('joao.colodete')).status).toBe(200);
    });

    it('convite novo já nasce com prazo de 7 dias', async () => {
      await dono();
      const { ag } = await logar('dono@colodete.test');
      const r = await ag.post('/painel/api/equipe').set(H).send({ nome: 'João', usuario: 'joao.colodete', papel: 'operador' });
      const { rows } = await pool.query(`SELECT extract(epoch FROM senha_temporaria_expira_em - now()) / 86400 AS dias FROM operadores WHERE id = $1`, [r.body.id]);
      expect(Number(rows[0].dias)).toBeGreaterThan(6.9);
      expect(Number(rows[0].dias)).toBeLessThanOrEqual(7);
    });
  });

  // ---------------------------------------------------------------------------
  // Convite ponta a ponta e validações (código novo diante do dado novo)
  // ---------------------------------------------------------------------------
  describe('convite sem e-mail', () => {
    it('fluxo completo: convida só com usuário, entra com a senha temporária, é obrigado a trocar e depois usa o painel', async () => {
      await dono();
      const adm = await logar('dono@colodete.test');
      const c = await adm.ag.post('/painel/api/equipe').set(H).send({ nome: 'João Silva', usuario: 'Joao.Colodete', papel: 'operador' });
      expect(c.status).toBe(200);
      const op = await logar('joao.colodete', c.body.senha); // maiúsculas no convite viram minúsculas
      expect(op.status).toBe(200);
      expect((await op.ag.get('/painel/api/equipe').set(H)).status).toBe(403); // bloqueado até trocar
      const troca = await op.ag.post('/painel/api/senha').set(H).send({ atual: c.body.senha, nova: NOVA });
      expect(troca.status).toBe(200);
      expect((await op.ag.get('/painel/api/equipe').set(H)).status).toBe(200);
      expect((await logar('joao.colodete', NOVA)).status).toBe(200);
    });

    it.each([
      ['sem e-mail e sem usuário', { nome: 'X Y', papel: 'operador' }],
      ['responsável sem e-mail', { nome: 'X Y', usuario: 'x.colodete', papel: 'dono' }],
      ['usuário com acento', { nome: 'X Y', usuario: 'joão.colodete', papel: 'operador' }],
      ['usuário com espaço', { nome: 'X Y', usuario: 'joao colodete', papel: 'operador' }],
      ['usuário com @ (imitando e-mail)', { nome: 'X Y', usuario: 'dono@colodete.test', papel: 'operador' }],
      ['usuário curto demais', { nome: 'X Y', usuario: 'ab', papel: 'operador' }],
    ])('recusa com erro de validação (400), nunca 500: %s', async (_t, corpo) => {
      await dono();
      const { ag } = await logar('dono@colodete.test');
      const r = await ag.post('/painel/api/equipe').set(H).send(corpo);
      expect(r.status).toBe(400);
    });

    it('convite com e-mail continua funcionando e a mensagem de repetido é a mesma', async () => {
      await dono();
      const { ag } = await logar('dono@colodete.test');
      expect((await ag.post('/painel/api/equipe').set(H).send({ nome: 'Ana Lima', email: 'ana@colodete.test', papel: 'operador' })).status).toBe(200);
      expect((await ag.post('/painel/api/equipe').set(H).send({ nome: 'Ana Lima', email: 'ana@colodete.test', papel: 'operador' })).status).toBe(400);
    });
  });

  it('I1 promover operador sem e-mail a responsável dá erro de validação (400), não 500', async () => {
    await dono();
    const idOp = await semEmail('colodete', 'joao.colodete');
    const { ag } = await logar('dono@colodete.test');
    const r = await ag.patch(`/painel/api/equipe/${idOp}`).set(H).send({ papel: 'dono' });
    expect(r.status).toBe(400);
    expect((await pool.query('SELECT papel FROM operadores WHERE id = $1', [idOp])).rows[0].papel).toBe('operador');
  });

  it('I2 a lista da Equipe devolve o usuário', async () => {
    await dono();
    await semEmail('colodete', 'joao.colodete');
    const { ag } = await logar('dono@colodete.test');
    const r = await ag.get('/painel/api/equipe').set(H);
    const item = r.body.itens.find((i: { nome: string }) => i.nome === 'joao.colodete');
    expect(item).toMatchObject({ usuario: 'joao.colodete', email: null });
  });

  it('I2b /me devolve o usuário de quem não tem e-mail', async () => {
    await semEmail('colodete', 'joao.colodete');
    const op = await logar('joao.colodete');
    const r = await op.ag.get('/painel/api/me').set(H);
    expect(r.body.operador ?? r.body).toMatchObject({ usuario: 'joao.colodete', email: null });
  });

  it('I3 a tela nunca usa o e-mail sozinho: sempre tem alternativa para quem só tem usuário', async () => {
    const js = await readFile(path.resolve(__dirname, '../painel-web/app.js'), 'utf8');
    const linhas = js.split('\n').filter((l) => /\b(operador|p|d)\.email\b/.test(l));
    expect(linhas.length).toBeGreaterThan(0);
    expect(linhas.filter((l) => !l.includes('usuario'))).toEqual([]);
  });

  it('I4 "Nova senha" para operador sem e-mail obriga a trocar antes de qualquer coisa', async () => {
    await dono();
    const idOp = await semEmail('colodete', 'joao.colodete');
    const adm = await logar('dono@colodete.test');
    const r = await adm.ag.patch(`/painel/api/equipe/${idOp}`).set(H).send({ redefinirSenha: true });
    expect(r.status).toBe(200);
    const op = await logar('joao.colodete', r.body.senha);
    expect(op.status).toBe(200);
    expect((await op.ag.get('/painel/api/equipe').set(H)).status).toBe(403);
  });

  it('I5 operador sem e-mail não recupera sozinho e a resposta não o denuncia', async () => {
    await dono();
    await semEmail('colodete', 'joao.colodete');
    expect(await auth.solicitarRecuperacao('joao.colodete')).toBeNull();
    const r = await request(app()).post('/painel/api/recuperar').set(H).send({ usuario: 'joao.colodete' });
    expect(r.body).toEqual({ ok: true });
  });

  it('I6 responsável de uma empresa NÃO mexe em operador de outra (por id)', async () => {
    await dono();
    const idOutro = await semEmail('outro', 'pessoa.outro');
    const { ag } = await logar('dono@colodete.test');
    const r = await ag.patch(`/painel/api/equipe/${idOutro}`).set(H).send({ ativo: false });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await pool.query('SELECT ativo FROM operadores WHERE id = $1', [idOutro])).rows[0].ativo).toBe(true);
  });

  it('I7 desativar operador derruba a sessão aberta e impede novo login', async () => {
    await dono();
    const idOp = await semEmail('colodete', 'joao.colodete');
    const op = await logar('joao.colodete');
    expect(op.status).toBe(200);
    const adm = await logar('dono@colodete.test');
    await adm.ag.patch(`/painel/api/equipe/${idOp}`).set(H).send({ ativo: false });
    expect((await op.ag.get('/painel/api/me').set(H)).status).toBe(401);
    expect((await logar('joao.colodete')).status).toBe(401);
  });

  it('I8 usuário não pode imitar e-mail (o formato não aceita @)', async () => {
    await expect(semEmail('colodete', 'dono@colodete.test')).rejects.toThrow();
  });
});
