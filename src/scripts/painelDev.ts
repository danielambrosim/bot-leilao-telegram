import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPool } from '../db/pool';
import { migrate } from '../db/migrate';
import { createLocalDocStore } from '../docs/store';
import { createApp } from '../http/app';
import { createAuthPainel } from '../painel/auth';
import { createPainelRepo } from '../painel/repo';
import { createPainelRouter } from '../painel/router';
import { createGestaoRepo } from '../painel/gestao';

// Painel SÓ para desenvolvimento local, sem bot e sem Telegram: npm run painel:dev
// Usa PAINEL_DEV_DATABASE_URL e RECUSA qualquer banco que não seja local (nunca o de produção).
// O link de "Esqueci minha senha" aparece neste terminal (nada é enviado por e-mail).
(async () => {
  const url = process.env.PAINEL_DEV_DATABASE_URL ?? 'postgres://sbl:sbl_dev@127.0.0.1:5432/sbl_dev';
  const host = new URL(url).hostname;
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) throw new Error(`Recusado: "${host}" não é um banco local.`);

  const pool = createPool(url);
  await migrate(pool);
  const auth = createAuthPainel(pool);
  await pool.query(
    `INSERT INTO leiloeiros (slug, nome, termo_texto) VALUES ('colodete', 'Colodete Leilões (teste local)', 'Termo de teste')
     ON CONFLICT (slug) DO NOTHING`,
  );
  const senha = process.env.SENHA_OPERADOR ?? `${randomBytes(6).toString('base64url')}-${randomBytes(2).readUIntBE(0, 2) % 100 + 10}`;
  await auth.criarOperador('colodete', 'dono@colodete.local', senha, 'dono', false, 'colodete.admin');

  const docs = createLocalDocStore(await mkdtemp(path.join(tmpdir(), 'sbl-dev-')), randomBytes(32).toString('base64'));
  const painel = createPainelRouter({
    pool,
    auth,
    repo: createPainelRepo(pool),
    docs,
    gestao: createGestaoRepo(pool),
    producao: false,
    enviarRecuperacao: async (email, link) => void console.log(`\n[e-mail simulado] Para: ${email}\n  Link de recuperação: ${link}\n`),
  });
  const porta = Number(process.env.PORT ?? 3100);
  createApp({ pool, painel }).listen(porta, '127.0.0.1', () => {
    console.log(`Painel local: http://127.0.0.1:${porta}/painel/`);
    console.log('Usuário: colodete.admin   (ou e-mail dono@colodete.local)');
    console.log(`Senha:   ${senha}`);
  });
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
