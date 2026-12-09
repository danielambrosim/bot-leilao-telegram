// LGPD: exclusão a pedido do titular apaga o arquivo ANTES de confirmar no banco (nunca sobra arquivo órfão).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { createLocalDocStore, type DocStore } from '../src/docs/store';
import { createArrematanteRepo } from '../src/arrematantes/repo';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('exclusão a pedido do titular (Postgres real)', () => {
  const pool = createPool(url!);
  const repo = createArrematanteRepo(pool);
  let dir: string;
  let docs: DocStore;
  let id: number;

  beforeAll(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
  });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sbl-excl-'));
    docs = createLocalDocStore(dir, Buffer.alloc(32, 7).toString('base64'));
    await pool.query('TRUNCATE arrematantes, auditoria RESTART IDENTITY CASCADE');
    const { rows } = await pool.query(
      `INSERT INTO arrematantes (telegram_chat_id, nome, email, cpf, endereco) VALUES (9, 'Maria', 'm@x.test', '52998224725', 'Rua A') RETURNING id::int AS id`,
    );
    id = rows[0].id;
    const s = await docs.salvar('chat-9', Buffer.from('%PDF-1.4 teste'));
    await pool.query(
      `INSERT INTO documentos (arrematante_id, tipo, r2_key, sha256, mime, tamanho_bytes, expira_em) VALUES ($1,'identidade',$2,$3,'application/pdf',14, now()+interval '1 day')`,
      [id, s.chave, s.sha256],
    );
  });
  afterAll(async () => {
    await pool.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const arquivos = async () => (await readdir(path.join(dir, 'chat-9'))).length;
  const apagar = async (chaves: string[]) => void (await Promise.all(chaves.map((c) => docs.apagar(c))));

  it('falha ao apagar o arquivo cancela a exclusão: o cadastro continua e dá para tentar de novo', async () => {
    await expect(repo.excluir(id, async () => { throw new Error('storage fora do ar'); })).rejects.toThrow('storage fora do ar');
    expect((await pool.query('SELECT count(*)::int AS n FROM arrematantes')).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM documentos')).rows[0].n).toBe(1);
    expect((await pool.query(`SELECT count(*)::int AS n FROM auditoria WHERE acao = 'arrematante.excluido_pelo_titular'`)).rows[0].n).toBe(0);
    expect(await arquivos()).toBe(1);

    await repo.excluir(id, apagar); // segunda tentativa funciona
    expect((await pool.query('SELECT count(*)::int AS n FROM arrematantes')).rows[0].n).toBe(0);
    expect(await arquivos()).toBe(0);
  });

  it('entrega ao storage exatamente as chaves dos documentos do titular', async () => {
    let recebidas: string[] = [];
    await repo.excluir(id, async (chaves) => { recebidas = chaves; });
    expect(recebidas).toHaveLength(1);
    expect(recebidas[0]).toMatch(/^chat-9\//);
  });
});
