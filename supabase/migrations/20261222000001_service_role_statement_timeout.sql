-- The server (service role) computes large donor directories (all history, whole platform):
-- the 8 s inherited from the API gateway cut them off. Browsers never use this role.
alter role service_role set statement_timeout = '30s';
notify pgrst, 'reload config';
notify pgrst, 'reload schema';
