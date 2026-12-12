-- R3-19: full-text (lexical) leg of the hybrid vector-store search.
--
-- An expression GIN index over to_tsvector('simple', content): the search
-- queries the same expression (`to_tsvector('simple', content) @@ to_tsquery
-- ('simple', ...)`, services/documents/hybrid-search.ts), so no column is added
-- and the table is not rewritten. 'simple' lowercases and splits on
-- non-letters without stemming, so Portuguese, English and identifiers such as
-- product codes match as written. Built CONCURRENTLY, alone in its migration,
-- so ingestion keeps writing while it builds.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_vsc_content_fts"
    ON "vector_store_chunks" USING gin (to_tsvector('simple', "content"));
