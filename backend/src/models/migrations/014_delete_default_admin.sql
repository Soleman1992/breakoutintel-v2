-- 014_delete_default_admin.sql
-- Removes the historical seeded account admin@breakoutintel.com (password
-- admin123). No route ever authenticated against it, but a default credential
-- in a production database is unacceptable. Idempotent: safe on every boot.

DELETE FROM users
WHERE email = 'admin@breakoutintel.com';
