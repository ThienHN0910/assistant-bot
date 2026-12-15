# Operations runbook

## Processes and configuration

Install the Master with `npm ci --omit=dev` and the Worker with `npm ci --prefix agent --omit=dev`. Run `node bot.js` and `node agent/server.js` under their existing PM2 processes. Check both log streams and the dashboard health endpoint after starting. The Master binds its Dashboard to loopback. Use the existing HTTPS reverse proxy for browser access.

Keep Worker Agent on loopback. In the Master Node Registry, keep the Worker public DNS target in `ip` and point `agentUrl` at the local end of the encrypted tunnel. For SSH forwarding, use a separate key with a forced command and a `permitopen` restricted to the Worker Agent address. Pin the Worker SSH host key. Bind the local forward to loopback and supervise it with systemd. Confirm that the Master can read authenticated Worker metrics before closing the old agent port. OCI ingress and host firewall rules both apply.

## Updating the installation

Record the installed revision and verify that the tracked checkout is clean. Back up configuration and state in a private directory. Select the commit that passed CI. Update and check the Worker first, then the Master. Verify Worker health through the tunnel, Dashboard health, and Telegram polling. Keep the previous SHA for rollback. The Telegram `/update` command follows the configured Git branch, so SSH gives more control over a coordinated release.

If a release fails, return the service checkout to the recorded commit, reinstall from its lockfile and restart only that service. Verify its health again. Keep untracked state files at their existing locations.

## Deployment recovery

Upload ZIP files to the configured staging directory before selecting them in Telegram. Archive extraction has compressed and expanded size limits. Deployments require `index.html` or `dist/index.html`. The Registry records an HTTPS readiness failure separately from DNS failure. Once DNS and TLS are available, retry the same project on the same node to verify the existing release.

Duplicate names are rejected. To replace a live site, deploy the candidate under a separate name first. Verify it before moving traffic and retain the previous deployment as a rollback target. In a remote timeout or uncertain origin result, inspect the Worker and its Nginx configuration before removing anything. The Master keeps its reservation so a retry cannot overwrite the original outcome.

## Back up and verify state

Run these from the Master checkout with a private parent directory that you can copy off host over SSH.

```sh
npm run backup -- create "$BACKUP_PATH"
npm run backup -- verify "$BACKUP_PATH"
```

The destination must be new. The snapshot contains any existing Deployment Registry, Node Registry and notes file, with SHA-256 checksums. Treat the snapshot as sensitive because an older Node Registry can contain credentials. Keep separate private copies of each host's environment, generated Nginx configuration and deployed release files. Choose a retention limit suitable for the existing disk.

To restore, verify the snapshot, take a fresh backup of current state, stop the Master and restore the selected files to their configured paths with mode 0600. Ensure the referenced origin files and Nginx configurations exist before restarting. Preserve owned DNS record IDs so removal remains ownership-checked.

## Observability

The Watchdog monitors local resource pressure, Worker metrics and published sites. Remote failures notify Telegram after two failed checks, with a recovery message when reachable again. Recent operational metadata is stored in a rotating `operations.jsonl` next to the Deployment Registry. Telegram entries record acceptance, and Dashboard entries include HTTP status. Arguments, credentials and command output are excluded. The PM2 cache cleanup command can clear diagnostic logs, so collect them first when investigating an incident.
