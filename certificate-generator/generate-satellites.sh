#!/bin/bash

# Map hostnames to their static LAN IP addresses
declare -A SATELLITES=(
  ["north"]="10.1.1.101"
  ["east"]="10.1.1.102"
  ["south"]="10.1.1.103"
  ["west"]="10.1.1.104"
)

for HOST in "${!SATELLITES[@]}"; do
  IP=${SATELLITES[$HOST]}
  FQDN="${HOST}.parsec.lan"
  
  # 1. Generate private key for the satellite
  openssl genrsa -out "${HOST}.key" 2048

  # 2. Create SAN extension config
  cat > "${HOST}.cnf" << EOF
[req]
distinguished_name = req_distinguished_name
prompt = no

[req_distinguished_name]
C = US
ST = Wisconsin
L = Menomonie
O = University of Wisconsin-Stout Polytechnic
OU = PARSEC Lab
CN = ${FQDN}

[v3_ext]
authorityKeyIdentifier = keyid,issuer
basicConstraints = CA:FALSE
keyUsage = digitalSignature, nonRepudiation, keyEncipherment, dataEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @alt_names

[alt_names]
DNS.1 = ${FQDN}
DNS.2 = ${HOST}
IP.1 = ${IP}
EOF

  # 3. Generate CSR using the config
  openssl req -new -key "${HOST}.key" -config "${HOST}.cnf" -out "${HOST}.csr"

  # 4. Sign the certificate and explicitly apply [v3_ext]
  openssl x509 -req -in "${HOST}.csr" -CA rootCA.crt -CAkey rootCA.key \
    -CAcreateserial -out "${HOST}.crt" -days 825 -sha256 \
    -extfile "${HOST}.cnf" -extensions v3_ext

  # Clean up temporary CSR and ext files
  rm "${HOST}.csr" "${HOST}.cnf"
done
