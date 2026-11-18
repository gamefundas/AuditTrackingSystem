-- Local docker-compose only: one Postgres holding the audit store and the simulator's two databases.
CREATE DATABASE audit;
CREATE DATABASE compliance;
CREATE DATABASE lms;
