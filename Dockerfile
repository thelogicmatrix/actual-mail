FROM node:22-alpine
WORKDIR /app

# Dependencies before source, so a code change does not re-run the install.
COPY package.json package-lock.json ./
# --ignore-scripts: no runtime dependency has an install script. npm 10 ignores
# better-sqlite3 13's "gypfile": false and runs node-gyp, which alpine cannot, though the
# package ships its own musl prebuild.
RUN npm ci --omit=dev --ignore-scripts

# src/load/ comes along inside src/ — one package, so one install and one COPY per tree.
COPY src/ ./src/
COPY bin/ ./bin/

# Part 1 is the default. Part 2 is reached with
#   --entrypoint node ... /app/bin/actual-mail-load.js
ENTRYPOINT ["node", "/app/bin/actual-mail.js"]
