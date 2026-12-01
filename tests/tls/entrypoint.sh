#!/bin/sh
# Entrypoint de `db-test-tls`: genera una CA y el certificado del servidor en
# cada arranque y levanta Postgres con TLS obligatorio.
#
# Las claves privadas nacen y mueren dentro del contenedor: nunca se commitean
# ni tocan el disco del host. A `/out` (tests/tls/out, fuera de git) sólo salen
# dos certificados públicos: `ca.crt`, la CA que firmó al servidor, y
# `otra-ca.crt`, una CA ajena para probar que `verify-full` rechaza.
set -eu

mkdir -p /tls
cd /tls

openssl req -x509 -newkey rsa:2048 -nodes -days 7 \
  -subj "/CN=mcp-postgres-readonly test CA" \
  -keyout ca.key -out ca.crt 2>/dev/null
openssl req -x509 -newkey rsa:2048 -nodes -days 7 \
  -subj "/CN=mcp-postgres-readonly otra CA" \
  -keyout otra-ca.key -out otra-ca.crt 2>/dev/null

# El certificado vale para el nombre `localhost` y nada más: conectarse por
# `127.0.0.1` es el caso de "hostname equivocado" de la suite.
openssl req -newkey rsa:2048 -nodes -subj "/CN=localhost" \
  -keyout server.key -out server.csr 2>/dev/null
printf 'subjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n' > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 7 -extfile server.ext -out server.crt 2>/dev/null
rm ca.key otra-ca.key server.csr

chown postgres:postgres server.key
chmod 600 server.key

# Sin línea `host`: una conexión TCP sin TLS no tiene entrada y se rechaza.
# `local` es para el init del entrypoint oficial y el healthcheck.
printf 'local all all trust\nhostssl all all all scram-sha-256\n' > pg_hba.conf

cp ca.crt otra-ca.crt /out/
chmod 644 /out/ca.crt /out/otra-ca.crt

exec docker-entrypoint.sh postgres \
  -c ssl=on \
  -c ssl_cert_file=/tls/server.crt \
  -c ssl_key_file=/tls/server.key \
  -c hba_file=/tls/pg_hba.conf
