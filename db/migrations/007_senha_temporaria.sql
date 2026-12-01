-- 007: senha temporária (gerada pelo convite, "Nova senha" ou CLI) obriga a troca no primeiro acesso
ALTER TABLE operadores
  ADD COLUMN senha_temporaria BOOLEAN NOT NULL DEFAULT false;
