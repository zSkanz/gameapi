-- Default statement timeout for every session on this database (5 s), so it also applies
-- when the API connects through PgBouncer in transaction mode (which drops the
-- statement_timeout startup parameter). Migrations and pg_dump override it per session.
-- Needs the database owner; on a managed database where that is not allowed, it is skipped.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET statement_timeout = %L', current_database(), '5s');
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'statement_timeout default not set (not the database owner)';
END $$;
