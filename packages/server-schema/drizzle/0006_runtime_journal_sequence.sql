-- Journal inserts allocate their bigserial cursor through this sequence.
-- Runtime may advance it; reading or resetting it is outside that capability.
GRANT USAGE ON SEQUENCE public.sync_changes_id_seq TO homedash_runtime;
