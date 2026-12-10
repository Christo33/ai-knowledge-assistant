CREATE INDEX document_chunks_simple_fts_idx
  ON document_chunks USING GIN (to_tsvector('pg_catalog.simple'::regconfig, content));
