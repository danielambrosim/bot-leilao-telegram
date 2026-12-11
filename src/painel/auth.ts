import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Pool } from 'pg';

const scrypt = promisify(scryptCb) as (s: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const SESSAO_HORAS = 8;
export const MAX_FALHAS = 5;
/** Erros somados de IPs diferentes que bloqueiam a conta inteira (exige vários IPs, ao contrário do limite por IP) */
export const MAX_FALHAS_GLOBAL = 20;
export const SENHA_TEMP_DIAS = 7;
export const BLOQUEIO_MIN = 15;
export const RECUPERACAO_MIN = 30;
/** Segundos mínimos entre dois pedidos de link para a mesma conta (a tela libera o reenvio em 60 s) */
export const RECUPERACAO_ESPERA_S = 45;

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
  email: string | null;
  usuario: string | null;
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
         o.email::text AS email, o.usuario::text AS usuario, o.papel, o.nome, o.senha_temporaria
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
  async function registrarFalha(operadorId: number, limite = MAX_FALHAS): Promise<boolean> {
    const { rows } = await pool.query<{ bloqueou: boolean }>(
      `UPDATE operadores SET
         tentativas_falhas = CASE WHEN tentativas_falhas + 1 >= $2 THEN 0 ELSE tentativas_falhas + 1 END,
         bloqueado_ate = CASE WHEN tentativas_falhas + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE bloqueado_ate END
       WHERE id = $1
       RETURNING coalesce(bloqueado_ate > now(), false) AS bloqueou`,
      [operadorId, limite, BLOQUEIO_MIN],
    );
    return !!rows[0]?.bloqueou;
  }

  /** Erro de senha no login: conta por IP (bloqueia só quem errou) e soma na conta (limite bem maior) */
  async function registrarFalhaLogin(operadorId: number, ip: string): Promise<boolean> {
    const { rows } = await pool.query<{ bloqueou: boolean }>(
      `INSERT INTO login_falhas (operador_id, ip, falhas) VALUES ($1, $2, 1)
       ON CONFLICT (operador_id, ip) DO UPDATE SET
         falhas = CASE WHEN login_falhas.falhas + 1 >= $3 THEN 0 ELSE login_falhas.falhas + 1 END,
         bloqueado_ate = CASE WHEN login_falhas.falhas + 1 >= $3 THEN now() + make_interval(mins => $4) ELSE login_falhas.bloqueado_ate END
       RETURNING coalesce(bloqueado_ate > now(), false) AS bloqueou`,
      [operadorId, ip, MAX_FALHAS, BLOQUEIO_MIN],
    );
    const global = await registrarFalha(operadorId, MAX_FALHAS_GLOBAL);
    return !!rows[0]?.bloqueou || global;
  }

  return {
    auditar,

    async login(identificador: string, senha: string, ip?: string): Promise<ResultadoLogin> {
      const { rows } = await pool.query<{
        id: number; leiloeiro_id: number; senha_hash: string; tentativas_falhas: number; bloqueado: boolean; ativo: boolean; expirada: boolean;
      }>(
        `SELECT o.id::int AS id, o.leiloeiro_id::int AS leiloeiro_id, o.senha_hash, o.tentativas_falhas,
                coalesce(o.bloqueado_ate > now(), false) OR coalesce(f.bloqueado_ate > now(), false) AS bloqueado,
                (o.ativo AND l.ativo) AS ativo,
                (o.senha_temporaria AND coalesce(o.senha_temporaria_expira_em < now(), false)) AS expirada
           FROM operadores o JOIN leiloeiros l ON l.id = o.leiloeiro_id
           LEFT JOIN login_falhas f ON f.operador_id = o.id AND f.ip = $2
          WHERE o.email = $1 OR o.usuario = $1`,
        [identificador.trim().toLowerCase(), ip ?? ''],
      );
      const op = rows[0];
      // Sempre roda o scrypt (conta inexistente, inativa ou bloqueada): o tempo de resposta não revela nada
      const senhaConfere = await conferirSenha(senha, op?.ativo ? op.senha_hash : await hashFicticio);
      if (!op || !op.ativo) return { ok: false, motivo: 'invalido' };
      if (op.bloqueado) return { ok: false, motivo: 'bloqueado' };

      if (!senhaConfere) {
        const bloqueou = await registrarFalhaLogin(op.id, ip ?? '');
        await auditar(op.id, op.leiloeiro_id, 'painel.login_falhou', { ip, bloqueou });
        return { ok: false, motivo: bloqueou ? 'bloqueado' : 'invalido' };
      }
      // Senha temporária vencida: acerta a senha, mas só entra depois que o responsável gerar outra ("Nova senha")
      if (op.expirada) {
        await auditar(op.id, op.leiloeiro_id, 'painel.login_senha_expirada', { ip });
        return { ok: false, motivo: 'invalido' };
      }

      // Zera o contador só se a conta não foi bloqueada por outra tentativa simultânea
      const { rowCount: liberado } = await pool.query(
        `UPDATE operadores SET tentativas_falhas = 0, bloqueado_ate = NULL
          WHERE id = $1 AND (bloqueado_ate IS NULL OR bloqueado_ate <= now())`,
        [op.id],
      );
      if (!liberado) return { ok: false, motivo: 'bloqueado' };
      await pool.query('DELETE FROM login_falhas WHERE operador_id = $1 AND ip = $2', [op.id, ip ?? '']);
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

    /**
     * Pede recuperação de senha. Só o dono (ativo) recupera sozinho; operador pede ao dono em Equipe.
     * Devolve o token (para montar o link) ou null; quem chama responde IGUAL nos dois casos.
     */
    async solicitarRecuperacao(identificador: string, ip?: string): Promise<{ token: string; email: string } | null> {
      const { rows } = await pool.query<{ id: number; leiloeiro_id: number; email: string }>(
        `SELECT o.id::int AS id, o.leiloeiro_id::int AS leiloeiro_id, o.email::text AS email
           FROM operadores o JOIN leiloeiros l ON l.id = o.leiloeiro_id
          WHERE (o.email = $1 OR o.usuario = $1) AND o.papel = 'dono' AND o.ativo AND l.ativo`,
        [identificador.trim().toLowerCase()],
      );
      const op = rows[0];
      if (!op) return null;
      // Pedido recente (ainda não usado): não gera nem envia outro. Evita encher a caixa do dono de e-mails e
      // impede que spam de pedidos fique invalidando o link que ele acabou de receber.
      const { rowCount: recente } = await pool.query(
        `SELECT 1 FROM recuperacoes_senha WHERE operador_id = $1 AND usado_em IS NULL AND criado_em > now() - make_interval(secs => $2)`,
        [op.id, RECUPERACAO_ESPERA_S],
      );
      if (recente) return null;
      const token = randomBytes(32).toString('base64url');
      // Um pedido novo (depois da espera) invalida o anterior ainda não usado
      await pool.query('UPDATE recuperacoes_senha SET usado_em = now() WHERE operador_id = $1 AND usado_em IS NULL', [op.id]);
      await pool.query(
        'INSERT INTO recuperacoes_senha (token_hash, operador_id, expira_em) VALUES ($1, $2, now() + make_interval(mins => $3))',
        [sha256(token), op.id, RECUPERACAO_MIN],
      );
      await auditar(op.id, op.leiloeiro_id, 'painel.recuperacao_pedida', { ip });
      return { token, email: op.email };
    },

    async linkRecuperacaoValido(token: string): Promise<boolean> {
      if (!token || token.length > 100) return false;
      const { rowCount } = await pool.query(
        `SELECT 1 FROM recuperacoes_senha r JOIN operadores o ON o.id = r.operador_id JOIN leiloeiros l ON l.id = o.leiloeiro_id
          WHERE r.token_hash = $1 AND r.usado_em IS NULL AND r.expira_em > now() AND o.papel = 'dono' AND o.ativo AND l.ativo`,
        [sha256(token)],
      );
      return !!rowCount;
    },

    /** Redefine a senha pelo link: uso único, derruba todas as sessões e desbloqueia a conta. */
    async redefinirSenha(token: string, nova: string): Promise<{ ok: true } | { ok: false; motivo: 'link' | 'fraca' }> {
      if (!token || token.length > 100) return { ok: false, motivo: 'link' };
      // Senha fraca não gasta o link: a pessoa corrige e tenta de novo
      if (!senhaForte(nova)) return { ok: false, motivo: 'fraca' };
      const { rows } = await pool.query<{ operador_id: number; leiloeiro_id: number }>(
        `UPDATE recuperacoes_senha r SET usado_em = now()
           FROM operadores o JOIN leiloeiros l ON l.id = o.leiloeiro_id
          WHERE r.token_hash = $1 AND r.usado_em IS NULL AND r.expira_em > now() AND o.id = r.operador_id
            AND o.papel = 'dono' AND o.ativo AND l.ativo
          RETURNING o.id::int AS operador_id, o.leiloeiro_id::int AS leiloeiro_id`,
        [sha256(token)],
      );
      const r = rows[0];
      if (!r) return { ok: false, motivo: 'link' };
      await pool.query(
        'UPDATE operadores SET senha_hash = $2, senha_temporaria = false, tentativas_falhas = 0, bloqueado_ate = NULL WHERE id = $1',
        [r.operador_id, await hashSenha(nova)],
      );
      await pool.query('DELETE FROM sessoes_painel WHERE operador_id = $1', [r.operador_id]);
      await pool.query('DELETE FROM login_falhas WHERE operador_id = $1', [r.operador_id]);
      await auditar(r.operador_id, r.leiloeiro_id, 'painel.senha_redefinida');
      return { ok: true };
    },

    async logout(token: string | undefined) {
      if (token) await pool.query('DELETE FROM sessoes_painel WHERE token_hash = $1', [sha256(token)]);
    },

    async criarOperador(leiloeiroSlug: string, email: string, senha: string, papel: 'dono' | 'operador' = 'dono', temporaria = false, usuario?: string) {
      if (!senhaForte(senha)) throw new Error('Senha fraca: mínimo 12 caracteres, com letras e números');
      const { rows } = await pool.query<{ id: number }>(
        `INSERT INTO operadores (leiloeiro_id, email, senha_hash, papel, senha_temporaria, usuario, senha_temporaria_expira_em)
         SELECT id, $2, $3, $4, $5, $6, CASE WHEN $5::boolean THEN now() + make_interval(days => $7) END FROM leiloeiros WHERE slug = $1
         ON CONFLICT (email) DO UPDATE SET senha_hash = EXCLUDED.senha_hash, senha_temporaria = EXCLUDED.senha_temporaria,
           senha_temporaria_expira_em = EXCLUDED.senha_temporaria_expira_em,
           tentativas_falhas = 0, bloqueado_ate = NULL, ativo = true, usuario = coalesce(EXCLUDED.usuario, operadores.usuario)
         RETURNING id::int AS id`,
        [leiloeiroSlug, email.trim().toLowerCase(), await hashSenha(senha), papel, temporaria, usuario?.trim().toLowerCase() ?? null, SENHA_TEMP_DIAS],
      );
      if (!rows[0]) throw new Error(`Leiloeiro "${leiloeiroSlug}" não encontrado`);
      await pool.query('DELETE FROM login_falhas WHERE operador_id = $1', [rows[0].id]);
      return rows[0].id;
    },
  };
}

export type AuthPainel = ReturnType<typeof createAuthPainel>;
