-- 008: índices nas chaves estrangeiras que ainda não tinham (apagar/consultar por pai sem varrer a tabela)
-- Só adiciona: compatível com a versão antiga do app durante o deploy.
CREATE INDEX IF NOT EXISTS documentos_arrematante_idx   ON documentos (arrematante_id);
CREATE INDEX IF NOT EXISTS sessoes_painel_operador_idx  ON sessoes_painel (operador_id);
CREATE INDEX IF NOT EXISTS operadores_leiloeiro_idx     ON operadores (leiloeiro_id);
CREATE INDEX IF NOT EXISTS habilitacoes_decidido_por_idx ON habilitacoes (decidido_por);
CREATE INDEX IF NOT EXISTS termos_versoes_publicado_por_idx ON termos_versoes (publicado_por);
