# Generate the Root CA private key
openssl genrsa -out rootCA.key 4096

# Generate the self-signed Root CA certificate using the config
openssl req -x509 -new -nodes -key rootCA.key -sha256 -days 3650 \
  -config rootCA.cnf -out rootCA.crt
  