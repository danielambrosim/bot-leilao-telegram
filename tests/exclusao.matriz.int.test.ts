// Tabela-verdade da exclusão LGPD: 7 fatores binários = 2^7 = 128 situações, todas executadas.
//
// Fatores (bit 0 = menos significativo):
//   docs         titular tem 2 documentos
//   habil        titular tem 1 habilitação
//   stFalha      o storage falha ao apagar (qualquer arquivo)
//   jaAusente    um dos arquivos já tinha sumido do storage (tentativa anterior)
//   dbAntes      o banco falha ANTES de apagar arquivos (auditoria)
//   commitFalha  o banco falha no COMMIT, DEPOIS de apagar arquivos
//   outro        existe outro titular com documentos e habilitação (não pode ser tocado)
//
// Invariante central, checada em todos os casos: nunca existe titular apagado com arquivo sobrando.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { createLocalDocStore, type DocStore } from '../src/docs/store';
import { createArrematanteRepo } from '../src/arrematantes/repo';

interface Caso {
  docs: boolean;
  habil: boolean;
  stFalha: boolean;
  jaAusente: boolean;
  dbAntes: boolean;
  commitFalha: boolean;
  outro: boolean;
}

const casos: Caso[] = Array.from({ length: 128 }, (_, m) => ({
  docs: !!(m & 1),
  habil: !!(m & 2),
  stFalha: !!(m & 4),
  jaAusente: !!(m & 8),
  dbAntes: !!(m & 16),
  commitFalha: !!(m & 32),
  outro: !!(m & 64),
}));

const nome = (c: Caso, i: number) =>
  `#${String(i).padStart(3, '0')} ` +
  (Object.entries(c) as [keyof Caso, boolean][]).map(([k, v]) => `${k}=${v ? 1 : 0}`).join(' ');

/** Oráculo: o que DEVE acontecer na primeira tentativa de exclusão. */
function esperado(c: Caso) {
  const storageQuebra = c.stFalha && c.docs && !c.dbAntes; // sem documento, o storage nem é chamado
  const commitQuebra = c.commitFalha && !c.dbAntes && !storageQuebra;
  const sucesso = !c.dbAntes && !storageQuebra && !commitQuebra;
  const arquivosAntes = c.docs ? (c.jaAusente ? 1 : 2) : 0;
  // Só o COMMIT que falha DEPOIS do storage deixa os arquivos apagados com o cadastro intacto (inofensivo).
  const arquivosDepois = sucesso || commitQuebra ? 0 : arquivosAntes;
  return { sucesso, arquivosAntes, arquivosDepois };
}

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('exclusão LGPD: tabela-verdade 2^7 (Postgres real)', () => {
  const pool = createPool(url!);
  const repo = createArrematanteRepo(pool);
  let dir: string;
  let docs: DocStore;
  let leiloeiroId: number;

  beforeAll(async () => {
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
    await pool.query(
      `CREATE FUNCTION falha_injetada() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha injetada'; END $$`,
    );
  });
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'sbl-matriz-'));
    docs = createLocalDocStore(dir, Buffer.alloc(32, 7).toString('base64'));
    await pool.query('TRUNCATE leiloeiros, arrematantes, auditoria RESTART IDENTITY CASCADE');
    const { rows } = await pool.query(`INSERT INTO leiloeiros (slug, nome, termo_texto) VALUES ('matriz','M','t') RETURNING id::int AS id`);
    leiloeiroId = rows[0].id;
  });
  afterEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS t_antes ON auditoria; DROP TRIGGER IF EXISTS t_commit ON arrematantes');
    await rm(dir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await pool.end();
  });

  async function criarTitular(chat: number, comDocs: boolean, comHabil: boolean) {
    const { rows } = await pool.query(
      `INSERT INTO arrematantes (telegram_chat_id, nome, email, cpf, endereco) VALUES ($1,'T','t${chat}@x.test',$2,'Rua') RETURNING id::int AS id`,
      [chat, chat === 9 ? '52998224725' : '11144477735'],
    );
    const id: number = rows[0].id;
    const chaves: string[] = [];
    if (comDocs) {
      for (const tipo of ['identidade', 'comprovante_residencia']) {
        const s = await docs.salvar(`chat-${chat}`, Buffer.from(`%PDF-1.4 ${tipo}-${chat}`));
        chaves.push(s.chave);
        await pool.query(
          `INSERT INTO documentos (arrematante_id, tipo, r2_key, sha256, mime, tamanho_bytes, expira_em) VALUES ($1,$2,$3,$4,'application/pdf',20, now()+interval '1 day')`,
          [id, tipo, s.chave, s.sha256],
        );
      }
    }
    if (comHabil) {
      await pool.query(`INSERT INTO habilitacoes (arrematante_id, leiloeiro_id, termo_versao) VALUES ($1,$2,1)`, [id, leiloeiroId]);
    }
    return { id, chaves };
  }

  const contar = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0].n as number;
  const arquivos = async (chat: number) =>
    (await readdir(path.join(dir, `chat-${chat}`)).catch(() => [])).length;
  const apagarVia = (s: DocStore) => async (chaves: string[]) => void (await Promise.all(chaves.map((k) => s.apagar(k))));

  it.each(casos.map((c, i) => [nome(c, i), c] as const))('%s', async (_nome, c) => {
    const titular = await criarTitular(9, c.docs, c.habil);
    const outro = c.outro ? await criarTitular(8, true, true) : null;
    if (c.docs && c.jaAusente) await docs.apagar(titular.chaves[0]!);

    if (c.dbAntes) await pool.query('CREATE TRIGGER t_antes BEFORE INSERT ON auditoria FOR EACH ROW EXECUTE FUNCTION falha_injetada()');
    if (c.commitFalha) {
      await pool.query(
        'CREATE CONSTRAINT TRIGGER t_commit AFTER DELETE ON arrematantes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION falha_injetada()',
      );
    }
    const storageRuim: DocStore = {
      ...docs,
      apagar: async (k) => {
        if (c.stFalha) throw new Error('storage fora do ar');
        await docs.apagar(k);
      },
    };

    const exp = esperado(c);
    expect(await arquivos(9)).toBe(exp.arquivosAntes);

    // ---- 1ª tentativa (com as falhas injetadas)
    const tentativa = repo.excluir(titular.id, apagarVia(storageRuim));
    if (exp.sucesso) await expect(tentativa).resolves.toBeUndefined();
    else await expect(tentativa).rejects.toThrow();

    const nArrematante = await contar('SELECT count(*)::int AS n FROM arrematantes WHERE id = $1', [titular.id]);
    expect(nArrematante).toBe(exp.sucesso ? 0 : 1);
    expect(await contar('SELECT count(*)::int AS n FROM documentos WHERE arrematante_id = $1', [titular.id])).toBe(
      exp.sucesso || !c.docs ? 0 : 2,
    );
    expect(await contar('SELECT count(*)::int AS n FROM habilitacoes WHERE arrematante_id = $1', [titular.id])).toBe(
      exp.sucesso || !c.habil ? 0 : 1,
    );
    expect(await arquivos(9)).toBe(exp.arquivosDepois);
    // Falha não pode deixar rastro de "excluído" na auditoria (rollback)
    expect(await contar(`SELECT count(*)::int AS n FROM auditoria WHERE acao = 'arrematante.excluido_pelo_titular'`)).toBe(exp.sucesso ? 1 : 0);
    // INVARIANTE: titular apagado => nenhum arquivo dele sobrando
    if (nArrematante === 0) expect(await arquivos(9)).toBe(0);

    // ---- 2ª tentativa, sem falhas: sempre converge para "tudo apagado" (a pessoa só precisa tentar de novo)
    if (!exp.sucesso) {
      await pool.query('DROP TRIGGER IF EXISTS t_antes ON auditoria; DROP TRIGGER IF EXISTS t_commit ON arrematantes');
      await repo.excluir(titular.id, apagarVia(docs));
      expect(await contar('SELECT count(*)::int AS n FROM arrematantes WHERE id = $1', [titular.id])).toBe(0);
      expect(await contar('SELECT count(*)::int AS n FROM documentos WHERE arrematante_id = $1', [titular.id])).toBe(0);
      expect(await arquivos(9)).toBe(0);
      expect(await contar(`SELECT count(*)::int AS n FROM auditoria WHERE acao = 'arrematante.excluido_pelo_titular'`)).toBe(1);
    }

    // ---- O outro titular nunca é tocado, em nenhum cenário
    if (outro) {
      expect(await contar('SELECT count(*)::int AS n FROM arrematantes WHERE id = $1', [outro.id])).toBe(1);
      expect(await contar('SELECT count(*)::int AS n FROM documentos WHERE arrematante_id = $1', [outro.id])).toBe(2);
      expect(await contar('SELECT count(*)::int AS n FROM habilitacoes WHERE arrematante_id = $1', [outro.id])).toBe(1);
      expect(await arquivos(8)).toBe(2);
    }
  });
});
