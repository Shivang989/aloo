#!/usr/bin/env bash
set -euo pipefail

SHARD_COUNT="${MONGO_SHARD_COUNT:-8}"

for ((i = 0; i < SHARD_COUNT; i++)); do
  host="mongo-${i}:27017"
  rs_name="rs-mongo-${i}"
  echo "[mongo-rs-init] Initializing ${rs_name} on ${host}..."

  mongosh --host "$host" --quiet --eval "
    const rsName = '${rs_name}';
    const hostPort = '${host}';
    let initialized = false;
    try {
      const st = rs.status();
      if (st.ok === 1) {
        print('[mongo-rs-init] ' + rsName + ' already initialized.');
        initialized = true;
      }
    } catch (err) {
      if (err.code !== 94 && !String(err).includes('NotYetInitialized')) {
        throw err;
      }
    }
    if (!initialized) {
      const res = rs.initiate({
        _id: rsName,
        members: [{ _id: 0, host: hostPort }],
      });
      if (res.ok !== 1) {
        throw new Error('rs.initiate failed for ' + rsName + ': ' + JSON.stringify(res));
      }
      print('[mongo-rs-init] ' + rsName + ' initiated.');
    }
    let ready = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const hello = db.hello();
      if (hello.isWritablePrimary === true) {
        ready = true;
        break;
      }
      sleep(1000);
    }
    if (!ready) {
      throw new Error('Timed out waiting for primary on ' + rsName);
    }
    print('[mongo-rs-init] ' + rsName + ' is writable primary.');
  "
done

echo "[mongo-rs-init] All ${SHARD_COUNT} MongoDB replica sets ready."
