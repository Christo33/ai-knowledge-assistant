BEGIN;

CREATE FUNCTION p05_content_hash(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN encode(sha256(convert_to(value, 'UTF8')), 'hex');

ALTER TABLE document_chunks
  ADD COLUMN content_hash CHAR(64) GENERATED ALWAYS AS (p05_content_hash(content)) STORED NOT NULL;
CREATE UNIQUE INDEX documents_id_collection_id_key ON documents(id, collection_id);

CREATE TABLE embedding_models (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider VARCHAR(24) NOT NULL,
  name VARCHAR(128) NOT NULL,
  version VARCHAR(64) NOT NULL,
  dimensions INTEGER NOT NULL CHECK (dimensions BETWEEN 1 AND 3072),
  task_mode VARCHAR(16) NOT NULL CHECK (task_mode IN ('retrieval', 'none')),
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT embedding_models_provider_name_version_key UNIQUE(provider, name, version),
  CONSTRAINT embedding_models_id_dimensions_key UNIQUE(id, dimensions)
);

CREATE TABLE collection_embedding_settings (
  collection_id UUID PRIMARY KEY REFERENCES knowledge_collections(id) ON DELETE CASCADE ON UPDATE CASCADE,
  active_model_id UUID REFERENCES embedding_models(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  target_model_id UUID REFERENCES embedding_models(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  previous_model_id UUID REFERENCES embedding_models(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  rollback_until TIMESTAMP(3),
  similarity_threshold DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (similarity_threshold BETWEEN -1 AND 1),
  CHECK ((previous_model_id IS NULL) = (rollback_until IS NULL))
);

CREATE TABLE document_chunk_embeddings (
  collection_id UUID NOT NULL,
  document_id UUID NOT NULL,
  position INTEGER NOT NULL,
  model_id UUID NOT NULL,
  dimensions INTEGER NOT NULL,
  content_hash CHAR(64) NOT NULL,
  embedding vector NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY(document_id, position, model_id),
  CONSTRAINT chunk_embeddings_document_fk FOREIGN KEY(document_id, collection_id)
    REFERENCES documents(id, collection_id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT chunk_embeddings_chunk_fk FOREIGN KEY(document_id, position)
    REFERENCES document_chunks(document_id, position) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT chunk_embeddings_model_fk FOREIGN KEY(model_id, dimensions)
    REFERENCES embedding_models(id, dimensions) ON DELETE RESTRICT ON UPDATE CASCADE,
  CHECK (vector_dims(embedding) = dimensions AND vector_norm(embedding) > 0)
);

CREATE INDEX chunk_embeddings_collection_model_idx ON document_chunk_embeddings(collection_id, model_id);

CREATE TABLE embedding_jobs (
  collection_id UUID NOT NULL,
  document_id UUID NOT NULL,
  position INTEGER NOT NULL,
  model_id UUID NOT NULL,
  content_hash CHAR(64) NOT NULL,
  status document_job_status NOT NULL DEFAULT 'QUEUED',
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
  available_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  lease_until TIMESTAMP(3),
  lease_token UUID,
  error_code VARCHAR(32),
  PRIMARY KEY(document_id, position, model_id),
  CONSTRAINT embedding_jobs_document_fk FOREIGN KEY(document_id, collection_id)
    REFERENCES documents(id, collection_id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT embedding_jobs_chunk_fk FOREIGN KEY(document_id, position)
    REFERENCES document_chunks(document_id, position) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT embedding_jobs_model_fk FOREIGN KEY(model_id)
    REFERENCES embedding_models(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  CHECK (
    (status = 'RUNNING' AND lease_until IS NOT NULL AND lease_token IS NOT NULL)
    OR (status <> 'RUNNING' AND lease_until IS NULL AND lease_token IS NULL)
  )
);
CREATE INDEX embedding_jobs_queue_idx ON embedding_jobs(status, available_at);
CREATE INDEX embedding_jobs_collection_model_idx ON embedding_jobs(collection_id, model_id, status);

COMMIT;
