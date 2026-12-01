#!/bin/sh
# Entrypoint of `db-test-tls`: generates a CA and the server certificate on
# every start and brings Postgres up with mandatory TLS.
#
# The private keys are born and die inside the container: they are never
# committed and never touch the host's disk. Only two public certificates go
# out to `/out` (tests/tls/out, outside git): `ca.crt`, the CA that signed the
# server, and `other-ca.crt`, an unrelated CA to prove `verify-full` rejects.
set -eu

mkdir -p /tls
cd /tls

openssl req -x509 -newkey rsa:2048 -nodes -days 7 \
  -subj "/CN=mcp-postgres-readonly test CA" \
  -keyout ca.key -out ca.crt 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 7 \
  -subj "/CN=mcp-postgres-readonly other CA" \
  -keyout other-ca.key -out other-ca.crt 2>/dev/null

# The certificate is valid for the name `localhost` and nothing else:
# connecting through `127.0.0.1` is the suite's "wrong hostname" case.
openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" \
  -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n' > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 7 -extfile server.ext -out server.crt 2>/dev/null
rm ca.key other-ca.key server.csr

chown postgres:postgres server.key
chmod 600 server.key

# No `host` line: a TCP connection without TLS has no entry and is rejected.
# `local` is for the official entrypoint's init and the healthcheck.
printf 'local all all trust\nhostssl all all all scram-sha-256\n' > pg_hba.conf

cp ca.crt other-ca.crt /out/
chmod 644 /out/ca.crt /out/other-ca.crt

exec docker-entrypoint.sh postgres \
  -c ssl=on \
  -c ssl_cert_file=/tls/server.crt \
  -c ssl_key_file=/tls/server.key \
  -c hba_file=/tls/pg_hba.conf
