# The real task definitions live in package.json — this Makefile is a thin
# wrapper so the familiar `make dev` works for anyone on Linux or macOS reading
# the repo. The project is developed on Windows, where GNU make is not present
# by default; npm is, and Node is a dependency of the web and mobile workspaces
# regardless. See "Deviations from the brief" in the README.

.PHONY: dev all api sim web demo build test lint fmt db-setup db-migrate db-reset psql

dev:        ; npm run dev
all:        ; npm run dev:all
api:        ; npm run dev:api
web:        ; npm run dev:web
# The simulator only ever runs against fleet_demo. See docs/adr/019.
demo:       ; npm run demo:api
sim:        ; npm run demo:sim
build:      ; npm run build
test:       ; npm test
lint:       ; npm run lint
fmt:        ; npm run fmt
db-setup:   ; npm run db:setup
db-migrate: ; npm run db:migrate
db-reset:   ; npm run db:reset
psql:       ; npm run db:psql
