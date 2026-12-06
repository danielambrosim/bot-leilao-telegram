import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Pool } from 'pg';

const scrypt = promisify(scryptCb) as (s: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const SESSAO_HORAS = 8;
export const MAX_FALHAS = 5;
export const BLOQUEIO_MIN = 15;

/** Hash de senha com scrypt (nativo do Node). Formato: scrypt$N$r$p$salt$hash */
export async function hashSenha(senha: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(senha, salt, 64, PARAMS);
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('base64')}$${h.toString('base64')}`;
}

export async function conferirSenha(senha: string, armazenado: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = armazenado.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const esperado = Buffer.from(hash, 'base64');
  const calc = await scrypt(senha, Buffer.from(salt, 'base64'), esperado.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: PARAMS.maxmem,
  });
  return calc.length === esperado.length && timingSafeEqual(calc, esperado);
}

/** Política mínima de senha do painel (acesso a CPF e documentos). */
export function senhaForte(senha: string): boolean {
  return senha.length >= 12 && /[a-z]/i.test(senha) && /\d/.test(senha);
}

const sha256 = (t: string) => createHash('sha256').update(t).digest('hex');

export interface Operador {
  id: number;
  leiloeiro_id: number;
  leiloeiro_nome: string;
  leiloeiro_slug: string;
  email: string;
  papel: 'dono' | 'operador';
  nome: string | null;
  /** Senha gerada por outra pessoa: precisa trocar antes de usar o painel */
  senha_temporaria: boolean;
}

export type ResultadoLogin =
  | { ok: true; token: string; operador: Operador }
  | { ok: false; motivo: 'invalido' | 'bloqueado' };

const SELECT_OPERADOR = `
  SELECT o.id::int AS id, o.leiloeiro_id::int AS leiloeiro_id, l.nome AS leiloeiro_nome, l.slug AS leiloeiro_slug,
         o.email::text AS email, o.papel, o.nome, o.senha_temporaria
    FROM operadores o JOIN leiloeiros l ON l.id = o.leiloeiro_id`;

export function createAuthPainel(pool: Pool) {
  // Hash fictício para gastar o mesmo tempo quando o e-mail não existe (evita descobrir e-mails pelo tempo de resposta)
  const hashFicticio = hashSenha(randomBytes(16).toString('hex'));

  async function auditar(operadorId: number | null, leiloeiroId: number | null, acao: string, detalhes?: object) {
    await pool.query(
      `INSERT INTO auditoria (ator_tipo, ator_id, leiloeiro_id, acao, detalhes) VALUES ('operador', $1, $2, $3, $4)`,
      [operadorId, leiloeiroId, acao, detalhes ? JSON.stringify(detalhes) : null],
    );
  }

  /** Conta uma senha errada (login ou troca de senha). Incremento atômico: tentativas em paralelo não passam do limite. */
  async function registrarFalha(operadorId: number): Promise<boolean> {
    const { rows } = await pool.query<{ bloqueou: boolean }>(
      `UPDATE operadores SET
         tentativas_falhas = CASE WHEN tentativas_falhas + 1 >= $2 THEN 0 ELSE tentativas_falhas + 1 END,
         bloqueado_ate = CASE WHEN tentativas_falhas + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE bloqueado_ate END
       WHERE id = $1
       RETURNING coalesce(bloqueado_ate > now(), false) AS bloqueou`,
      [operadorId, MAX_FALHAS, BLOQUEIO_MIN],
    );
    return !!rows[0]?.bloqueou;
  }

  return {
    auditar,

    async login(email: string, senha: string, ip?: string): Promise<ResultadoLogin> {
      const { rows } = await pool.query<{
        id: number; leiloeiro_id: number; senha_hash: string; tentativas_falhas: number; bloqueado: boolean; ativo: boolean;
      }>(
        `SELECT o.id::int AS id, o.leiloeiro_id::int AS leiloeiro_id, o.senha_hash, o.tentativas_falhas,
                coalesce(o.bloqueado_ate > now(), false) AS bloqueado, (o.ativo AND l.ativo) AS ativo
           FROM operadores o JOIN leiloeiros l ON l.id = o.leiloeiro_id
          WHERE o.email = $1`,
        [email.trim().toLowerCase()],
      );
      const op = rows[0];
      // Sempre roda o scrypt (conta inexistente, inativa ou bloqueada): o tempo de resposta não revela nada
      const senhaConfere = await conferirSenha(senha, op?.ativo ? op.senha_hash : await hashFicticio);
      if (!op || !op.ativo) return { ok: false, motivo: 'invalido' };
      if (op.bloqueado) return { ok: false, motivo: 'bloqueado' };

      if (!senhaConfere) {
        const bloqueou = await registrarFalha(op.id);
        await auditar(op.id, op.leiloeiro_id, 'painel.login_falhou', { ip, bloqueou });
        return { ok: false, motivo: bloqueou ? 'bloqueado' : 'invalido' };
      }

      // Zera o contador só se a conta não foi bloqueada por outra tentativa simultânea
      const { rowCount: liberado } = await pool.query(
        `UPDATE operadores SET tentativas_falhas = 0, bloqueado_ate = NULL
          WHERE id = $1 AND (bloqueado_ate IS NULL OR bloqueado_ate <= now())`,
        [op.id],
      );
      if (!liberado) return { ok: false, motivo: 'bloqueado' };
      const token = randomBytes(32).toString('base64url');
      await pool.query(
        `INSERT INTO sessoes_painel (token_hash, operador_id, expira_em) VALUES ($1, $2, now() + make_interval(hours => $3))`,
        [sha256(token), op.id, SESSAO_HORAS],
      );
      await auditar(op.id, op.leiloeiro_id, 'painel.login', { ip });
      const { rows: me } = await pool.query<Operador>(`${SELECT_OPERADOR} WHERE o.id = $1`, [op.id]);
      return { ok: true, token, operador: me[0]! };
    },

    async operadorDaSessao(token: string | undefined): Promise<Operador | null> {
      if (!token || token.length > 100) return null;
      const { rows } = await pool.query<Operador>(
        `${SELECT_OPERADOR} JOIN sessoes_painel s ON s.operador_id = o.id
          WHERE s.token_hash = $1 AND s.expira_em > now() AND o.ativo AND l.ativo`,
        [sha256(token)],
      );
      return rows[0] ?? null;
    },

    /**
     * Troca a própria senha: confere a atual, exige senha forte e derruba as outras sessões.
     * Senha atual errada conta no mesmo limite do login; ao bloquear, derruba todas as sessões
     * (quem tem uma sessão roubada não pode ficar testando a senha).
     */
    async trocarSenha(operadorId: number, atual: string, nova: string, tokenAtual: string | undefined) {
      const { rows } = await pool.query<{ senha_hash: string; leiloeiro_id: number }>(
        'SELECT senha_hash, leiloeiro_id::int AS leiloeiro_id FROM operadores WHERE id = $1',
        [operadorId],
      );
      const op = rows[0];
      if (!op) return { ok: false as const, erro: 'Senha atual incorreta', sessaoEncerrada: false };
      if (!(await conferirSenha(atual, op.senha_hash))) {
        const bloqueou = await registrarFalha(operadorId);
        await auditar(operadorId, op.leiloeiro_id, 'painel.troca_senha_falhou', { bloqueou });
        if (bloqueou) await pool.query('DELETE FROM sessoes_painel WHERE operador_id = $1', [operadorId]);
        return { ok: false as const, erro: 'Senha atual incorreta', sessaoEncerrada: bloqueou };
      }
      if (!senhaForte(nova)) return { ok: false as const, erro: 'A nova senha precisa de 12 caracteres ou mais, com letras e números', sessaoEncerrada: false };
      if (nova === atual) return { ok: false as const, erro: 'A nova senha precisa ser diferente da atual', sessaoEncerrada: false };
      await pool.query(
        'UPDATE operadores SET senha_hash = $2, senha_temporaria = false, tentativas_falhas = 0 WHERE id = $1',
        [operadorId, await hashSenha(nova)],
      );
      await pool.query('DELETE FROM sessoes_painel WHERE operador_id = $1 AND token_hash <> $2', [operadorId, sha256(tokenAtual ?? '')]);
      await auditar(operadorId, op.leiloeiro_id, 'painel.senha_trocada');
      return { ok: true as const };
    },

    async logout(token: string | undefined) {
      if (token) await pool.query('DELETE FROM sessoes_painel WHERE token_hash = $1', [sha256(token)]);
    },

    async criarOperador(leiloeiroSlug: string, email: string, senha: string, papel: 'dono' | 'operador' = 'dono', temporaria = false) {
      if (!senhaForte(senha)) throw new Error('Senha fraca: mínimo 12 caracteres, com letras e números');
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO operadores (leiloeiro_id, email, senha_hash, papel, senha_temporaria)
         SELECT id, $2, $3, $4, $5 FROM leiloeiros WHERE slug = $1
         ON CONFLICT (email) DO UPDATE SET senha_hash = EXCLUDED.senha_hash, senha_temporaria = EXCLUDED.senha_temporaria,
           tentativas_falhas = 0, bloqueado_ate = NULL, ativo = true
         RETURNING id::int AS id`,
        [leiloeiroSlug, email.trim().toLowerCase(), await hashSenha(senha), papel, temporaria],
      );
      if (!rows[0]) throw new Error(`Leiloeiro "${leiloeiroSlug}" não encontrado`);
      return rows[0].id;
    },
  };
}

export type AuthPainel = ReturnType<typeof createAuthPainel>;
