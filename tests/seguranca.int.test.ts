// Regressões da auditoria de segurança (14 falhas): cada teste prova uma correção.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { createLocalDocStore, type DocStore } from '../src/docs/store';
import { createApp } from '../src/http/app';
import { createAuthPainel, MAX_FALHAS } from '../src/painel/auth';
import { createPainelRepo } from '../src/painel/repo';
import { createPainelRouter } from '../src/painel/router';
import { createGestaoRepo } from '../src/painel/gestao';
import { createCodigoEmailService, LIMITES } from '../src/verificacao/codigoEmail';
import { executarManutencao } from '../src/tarefas/manutencao';
import { detectarMime } from '../src/util/arquivo';
import { escapeHtml } from '../src/bot/startPayload';
import { celula } from '../src/exportacao/habilitados';

const SENHA = 'senha-forte-123';
const H = { 'X-SBL-Painel': '1' };

describe('unidades de segurança', () => {
  it('detecta o tipo real do arquivo pela assinatura', () => {
    expect(detectarMime(Buffer.from('%PDF-1.7 ...'))).toBe('application/pdf');
    expect(detectarMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]))).toBe('image/jpeg');
    expect(detectarMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(detectarMime(Buffer.from('<html><script>alert(1)</script>'))).toBeNull();
    expect(detectarMime(Buffer.from('MZ\x90\x00'))).toBeNull();
    expect(detectarMime(Buffer.alloc(0))).toBeNull();
  });
  it('escapeHtml também neutraliza aspas (uso dentro de href)', () => {
    expect(escapeHtml('a" onclick="x')).toBe('a&quot; onclick=&quot;x');
  });
  it('CSV remove \\r isolado (não quebra a linha no Excel)', () => {
    expect(celula('Rua A\rapto 2')).toBe('Rua A apto 2');
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('correções da auditoria (Postgres real)', () => {
  const pool = createPool(url!);
  let dir: string;
  let docs: DocStore;

  const app = () =>
    createApp({
      pool,
      painel: createPainelRouter({
        pool, auth: createAuthPainel(pool), repo: createPainelRepo(pool), docs, producao: false,
        webDir: path.resolve(__dirname, '../painel-web'), gestao: createGestaoRepo(pool),
      }),
    });
  async function logar(email: string, senha = SENHA) {
    const agent = request.agent(app());
    const r = await agent.post('/painel/api/login').set(H).send({ email, senha });
    return { agent, r };
  }

  beforeAll(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
  });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sbl-seg-'));
    docs = createLocalDocStore(dir, Buffer.alloc(32, 5).toString('base64'));
    await pool.query('TRUNCATE leiloeiros, arrematantes, operadores, sessoes_painel, auditoria, codigos_email RESTART IDENTITY CASCADE');
    await pool.query(`INSERT INTO leiloeiros (slug, nome, termo_texto) VALUES ('colodete','Colodete','t')`);
    const auth = createAuthPainel(pool);
    await auth.criarOperador('colodete', 'dono@x.test', SENHA, 'dono');
    await auth.criarOperador('colodete', 'op@x.test', SENHA, 'operador');
  });
  afterAll(async () => {
    await pool.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('login: tentativas em paralelo não passam do limite; senha certa depois é recusada', async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => logar('op@x.test', `errada-${i}-abcdef`)));
    // o bloqueio é por conta + IP: quem errou fica bloqueado, sem trancar a conta para os outros IPs
    const { rows } = await pool.query(`SELECT f.bloqueado_ate > now() AS bloqueado FROM login_falhas f JOIN operadores o ON o.id = f.operador_id WHERE o.email = 'op@x.test'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].bloqueado).toBe(true);
    const { r } = await logar('op@x.test');
    expect(r.status).toBe(401);
    const falhas = (await pool.query(`SELECT count(*)::int AS n FROM auditoria WHERE acao = 'painel.login_falhou'`)).rows[0].n;
    expect(falhas).toBeGreaterThanOrEqual(MAX_FALHAS);
  });

  it('login: conta inexistente, senha errada e bloqueada respondem igual', async () => {
    const a = (await logar('nao-existe@x.test')).r;
    const b = (await logar('op@x.test', 'errada-abcdef-1')).r;
    await pool.query(`UPDATE operadores SET bloqueado_ate = now() + interval '1 hour' WHERE email = 'op@x.test'`);
    const c = (await logar('op@x.test')).r;
    for (const r of [a, b, c]) expect([r.status, r.body]).toEqual([401, { erro: 'invalido' }]);
  });

  it('código de e-mail: palpites em paralelo consomem no máximo o limite', async () => {
    const svc = createCodigoEmailService(pool, 'segredo-de-teste-com-mais-de-32-caracteres');
    const e = await svc.emitir(77, 'a@x.test');
    if (!e.ok) throw new Error('emissão falhou');
    const errado = e.codigo === '111111' ? '222222' : '111111';
    await Promise.all(Array.from({ length: 20 }, () => svc.verificar(77, errado)));
    const { rows } = await pool.query('SELECT tentativas FROM codigos_email WHERE telegram_chat_id = 77');
    expect(rows[0].tentativas).toBe(LIMITES.maxTentativas);
    expect(await svc.verificar(77, e.codigo)).toEqual({ ok: false, motivo: 'bloqueado' });
  });

  it('nova senha derruba as sessões abertas e obriga a troca antes de usar o painel', async () => {
    const vitima = (await logar('op@x.test')).agent;
    expect((await vitima.get('/painel/api/habilitacoes')).status).toBe(200);
    const dono = (await logar('dono@x.test')).agent;
    const { rows } = await pool.query(`SELECT id FROM operadores WHERE email = 'op@x.test'`);
    const r = await dono.patch(`/painel/api/equipe/${rows[0].id}`).set(H).send({ redefinirSenha: true });
    expect((await vitima.get('/painel/api/me')).status).toBe(401); // sessão antiga caiu

    const nova = (await logar('op@x.test', r.body.senha)).agent;
    expect((await nova.get('/painel/api/me')).body.operador.senha_temporaria).toBe(true);
    expect((await nova.get('/painel/api/habilitacoes')).body).toEqual({ erro: 'troca_senha_obrigatoria' });
    expect((await nova.post('/painel/api/senha').set(H).send({ atual: 'errada', nova: 'outra-senha-forte-1' })).status).toBe(400);
    expect((await nova.post('/painel/api/senha').set(H).send({ atual: r.body.senha, nova: 'curta1' })).status).toBe(400);
    expect((await nova.post('/painel/api/senha').set(H).send({ atual: r.body.senha, nova: 'minha-senha-nova-9' })).status).toBe(200);
    expect((await nova.get('/painel/api/habilitacoes')).status).toBe(200);
    expect((await logar('op@x.test', 'minha-senha-nova-9')).r.status).toBe(200);
  });

  it('convite cria login com senha temporária', async () => {
    const dono = (await logar('dono@x.test')).agent;
    const c = await dono.post('/painel/api/equipe').set(H).send({ nome: 'Novo', email: 'novo@x.test' });
    const novo = (await logar('novo@x.test', c.body.senha)).agent;
    expect((await novo.get('/painel/api/config')).status).toBe(403);
  });

  it('manutenção apaga sessões do painel vencidas', async () => {
    await logar('op@x.test');
    await pool.query(`UPDATE sessoes_painel SET expira_em = now() - interval '1 minute'`);
    const r = await executarManutencao(pool, { inserirNovas: async () => 0, ultimas: async () => [] }, { coletar: false });
    expect(r.sessoesPainelRemovidas).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM sessoes_painel')).rows[0].n).toBe(0);
  });

  it('busca trata % e _ como texto, não curinga', async () => {
    const { rows: a } = await pool.query(
      `INSERT INTO arrematantes (telegram_chat_id, nome, email, cpf, endereco) VALUES (1,'Maria','m@x.test','52998224725','Rua A') RETURNING id`,
    );
    await pool.query(`INSERT INTO habilitacoes (arrematante_id, leiloeiro_id, termo_versao) VALUES ($1, 1, 1)`, [a[0].id]);
    const op = (await logar('op@x.test')).agent;
    expect((await op.get('/painel/api/habilitacoes?status=todos&q=%25')).body.itens).toHaveLength(0);
    expect((await op.get('/painel/api/habilitacoes?status=todos&q=_')).body.itens).toHaveLength(0);
    expect((await op.get('/painel/api/habilitacoes?status=todos&q=mar')).body.itens).toHaveLength(1);
  });

  it('documento: PDF sai como download, com CSP sandbox e tipo pela assinatura real', async () => {
    const { rows: a } = await pool.query(
      `INSERT INTO arrematantes (telegram_chat_id, nome, email, cpf, endereco) VALUES (2,'João','j@x.test','11144477735','Rua B') RETURNING id`,
    );
    const s = await docs.salvar('chat-2', Buffer.from('%PDF-1.4 teste'));
    // gravado como imagem (ex.: registro antigo/adulterado): o servidor ignora e usa o tipo real
    await pool.query(
      `INSERT INTO documentos (arrematante_id, tipo, r2_key, sha256, mime, tamanho_bytes, expira_em) VALUES ($1,'identidade',$2,$3,'image/jpeg',14, now()+interval '1 day')`,
      [a[0].id, s.chave, s.sha256],
    );
    const { rows: h } = await pool.query(`INSERT INTO habilitacoes (arrematante_id, leiloeiro_id, termo_versao) VALUES ($1,1,1) RETURNING id`, [a[0].id]);
    const op = (await logar('op@x.test')).agent;
    const r = await op.get(`/painel/api/habilitacoes/${h[0].id}/documentos/identidade`);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.headers['content-disposition']).toMatch(/^attachment;/);
    expect(r.headers['content-security-policy']).toMatch(/^sandbox/);
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });

  it('documento com tipo inválido responde 422 e não é auditado como aberto', async () => {
    const { rows: a } = await pool.query(
      `INSERT INTO arrematantes (telegram_chat_id, nome, email, cpf, endereco) VALUES (3,'Ana','a@x.test','52998224725','Rua C') RETURNING id`,
    );
    const s = await docs.salvar('chat-3', Buffer.from('<html><script>alert(1)</script>'));
    await pool.query(
      `INSERT INTO documentos (arrematante_id, tipo, r2_key, sha256, mime, tamanho_bytes, expira_em) VALUES ($1,'identidade',$2,$3,'image/png',31, now()+interval '1 day')`,
      [a[0].id, s.chave, s.sha256],
    );
    const { rows: h } = await pool.query(`INSERT INTO habilitacoes (arrematante_id, leiloeiro_id, termo_versao) VALUES ($1,1,1) RETURNING id`, [a[0].id]);
    const op = (await logar('op@x.test')).agent;
    expect((await op.get(`/painel/api/habilitacoes/${h[0].id}/documentos/identidade`)).status).toBe(422);
    const { rows } = await pool.query(`SELECT acao FROM auditoria WHERE acao LIKE 'painel.documento%'`);
    expect(rows.map((r) => r.acao)).toEqual(['painel.documento_invalido']);
  });

  it('troca de senha: senha atual errada conta no limite e, ao bloquear, derruba as sessões', async () => {
    const { agent: op } = await logar('op@x.test');
    const { agent: outra } = await logar('op@x.test');
    for (let i = 1; i < MAX_FALHAS; i++) {
      const r = await op.post('/painel/api/senha').set(H).send({ atual: `errada-${i}-abcdef`, nova: 'outra-senha-forte-1' });
      expect(r.status).toBe(400);
    }
    const ultima = await op.post('/painel/api/senha').set(H).send({ atual: 'errada-fim-abcdef', nova: 'outra-senha-forte-1' });
    expect([ultima.status, ultima.body]).toEqual([401, { erro: 'nao_autenticado' }]);
    expect((await op.get('/painel/api/me')).status).toBe(401);
    expect((await outra.get('/painel/api/me')).status).toBe(401);
    expect((await logar('op@x.test')).r.status).toBe(401); // conta bloqueada também para login
    const { rows } = await pool.query(`SELECT detalhes FROM auditoria WHERE acao = 'painel.troca_senha_falhou' ORDER BY id`);
    expect(rows).toHaveLength(MAX_FALHAS);
    expect(rows.at(-1)!.detalhes).toEqual({ bloqueou: true });
  });

  it('troca de senha certa mantém a sessão atual, derruba as outras e zera o contador', async () => {
    const { agent: atual } = await logar('op@x.test');
    const { agent: outra } = await logar('op@x.test');
    await atual.post('/painel/api/senha').set(H).send({ atual: 'errada-abcdef-1', nova: 'outra-senha-forte-1' });
    expect((await atual.post('/painel/api/senha').set(H).send({ atual: SENHA, nova: 'minha-senha-nova-9' })).status).toBe(200);
    expect((await atual.get('/painel/api/me')).status).toBe(200);
    expect((await outra.get('/painel/api/me')).status).toBe(401);
    const { rows } = await pool.query(`SELECT tentativas_falhas FROM operadores WHERE email = 'op@x.test'`);
    expect(rows[0].tentativas_falhas).toBe(0);
  });

  it('troca de papel pelo dono derruba as sessões do alvo', async () => {
    const vitima = (await logar('op@x.test')).agent;
    const dono = (await logar('dono@x.test')).agent;
    const { rows } = await pool.query(`SELECT id FROM operadores WHERE email = 'op@x.test'`);
    expect((await dono.patch(`/painel/api/equipe/${rows[0].id}`).set(H).send({ papel: 'dono' })).status).toBe(200);
    expect((await vitima.get('/painel/api/me')).status).toBe(401);
  });
});
