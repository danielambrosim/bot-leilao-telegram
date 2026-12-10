-- 009: login por nome de usuário (opcional, único) e recuperação de senha do dono por link de uso único
ALTER TABLE operadores
  ADD COLUMN usuario CITEXT CHECK (usuario ~ '^[a-z0-9._-]{3,32}$');
CREATE UNIQUE INDEX operadores_usuario_uq ON operadores (usuario) WHERE usuario IS NOT NULL;

-- Só o hash do token fica no banco (como em sessoes_painel). Uso único: usado_em marca o consumo.
CREATE TABLE recuperacoes_senha (
  token_hash  CHAR(64) PRIMARY KEY,
  operador_id BIGINT NOT NULL REFERENCES operadores(id) ON DELETE CASCADE,
  criado_em   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expira_em   TIMESTAMPTZ NOT NULL,
  usado_em    TIMESTAMPTZ
);
CREATE INDEX recuperacoes_senha_operador_idx ON recuperacoes_senha (operador_id);
