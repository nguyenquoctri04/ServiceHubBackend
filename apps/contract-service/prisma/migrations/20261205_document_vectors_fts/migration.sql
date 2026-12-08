-- Migration: OS/Cloud-Portable Vietnamese Full-Text Search (Pure PostgreSQL tsvector)
-- Creates IMMUTABLE stored generated column on Node.js-normalized Vietnamese text
-- and a GIN index for fast scoped contract clause & precedent retrieval.

ALTER TABLE document_vectors
  ADD COLUMN IF NOT EXISTS text_search_vector tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(normalized_key, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(normalized_chunk, '')), 'B')
  ) STORED;

CREATE INDEX IF NOT EXISTS document_vectors_fts_gin_idx
  ON document_vectors USING gin (text_search_vector);
