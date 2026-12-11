-- 010: operador pode ter só usuário (sem e-mail); bloqueio de login por conta+IP; validade da senha temporária
ALTER TABLE operadores ALTER COLUMN email DROP NOT NULL;
-- todo operador precisa de e-mail OU usuário para entrar
ALTER TABLE operadores ADD CONSTRAINT operadores_contato_ck CHECK (email IS NOT NULL OR usuario IS NOT NULL);
-- o responsável (dono) recupera senha por e-mail, então precisa dele
ALTER TABLE operadores ADD CONSTRAINT operadores_dono_email_ck CHECK (papel <> 'dono' OR email IS NOT NULL);
-- senha temporária de convite/“Nova senha” vale por poucos dias (NULL = sem prazo)
ALTER TABLE operadores ADD COLUMN senha_temporaria_expira_em TIMESTAMPTZ;

-- Erros de senha por conta E por IP: quem chuta a senha só trava a si mesmo, não o dono do usuário
CREATE TABLE login_falhas (
  operador_id   BIGINT NOT NULL REFERENCES operadores(id) ON DELETE CASCADE,
  ip            TEXT NOT NULL,
  falhas        INT NOT NULL DEFAULT 0,
  bloqueado_ate TIMESTAMPTZ,
  PRIMARY KEY (operador_id, ip)
);
