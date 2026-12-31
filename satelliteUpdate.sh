git pull
git submodule update --init --recursive

# Update server
pushd ./nodejs-canon-control-server
npm install
cp ../../PARSEC/nodejs-canon-control-server/ssl_certs/* ./ssl_certs/
cp ../../PARSEC/nodejs-canon-control-server/.env ./.env
npm run monit
popd

# Run new status server
pushd ./esper-status-server
npm install
pm2 start src/statusServer.js --name esper-status-server -- --enable-control
popd

# Startup deploy agent
pushd ./tools/deploy-agent
pm2 start deploy-agent.mjs --name deploy-agent
popd
