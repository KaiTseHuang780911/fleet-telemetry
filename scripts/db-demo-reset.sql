-- Drops and recreates ONLY the demo database. Destructive, by design.
--     npm run demo:reset
--
-- Then: npm run demo:migrate, and npm run demo:sim to refill it.
--
-- Deliberately a separate file from db-reset.sql rather than a parameter to it.
-- A reset script that takes the database name as a variable is one typo away
-- from dropping `fleet`, which holds six weeks of real GPS that cannot be
-- regenerated. This file names exactly one database and can do nothing else.
--
-- FORCE (Postgres 13+) terminates existing connections rather than failing with
-- "database is being accessed by other users" — the demo API is usually still
-- running when you want this.

\set ON_ERROR_STOP on

DROP DATABASE IF EXISTS fleet_demo WITH (FORCE);
CREATE DATABASE fleet_demo OWNER fleet;

\echo 'fleet_demo recreated empty. Run `npm run demo:migrate`, then `npm run demo:sim`.'
