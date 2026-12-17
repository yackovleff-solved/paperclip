# SOL-23020 filesystem containment runbook

This runbook prepares a code rollout and operator actions. It does not authorize a live rollout, a host file change, a credential change, or transcript deletion.

## Effective launcher path

The live control-plane health response on 2026-12-17 reported version `2026.1012.0` and commit `9f51db46e6cc7c6a03ad6d856181f7bd8c6e86f2`. That commit is not reachable from the public upstream repository or the Solved fork. The local `/home/egor/paperclip-dev` checkout at `10ab3f5bc2eef625cce32485e126bdec510ab423` is therefore not the deployed source.

The reachable `fork/release/v2026.1012.0` branch has the same affected launcher behavior as the deployed profile. Current fork `master` also has it. The runtime path is:

1. `native-session-executor.ts` derives `PAPERCLIP_RUNNER_EXTERNAL_SANDBOX=1` from a selected remote sandbox target. Agent or environment input cannot set this authority bit.
2. `runnerd-codex-transport.ts` passes the runner home and explicit read-only roots to `createIsolatedCodexAppServerArgs`.
3. `codex-security-config.ts` builds the Codex app-server permission profiles.
4. `codex-app-server-driver-impl.ts` selects `paperclip-runner-external-sandbox` for the default thread.

Before this patch, that profile used `:root=write`. The managed runtime reduced writes to named roots, but it left host root readable. The agent process runs as UID 1000. A file owned by UID 1000 with mode 0600 is readable by that process because mode 0600 isolates other users, not the owning user. The combination of same UID and host-root read permission exposed the files.

The patch gives the external profile the same default-deny filesystem rules as the local workspace profile. It keeps the execution workspace writable. It keeps explicit instruction, skill, executable, network-resource, Git metadata, cache, and launcher roots at their projected access levels. The outer sandbox remains an additional boundary, not a reason to grant host-root reads.

## Regression verification

Run the focused test:

```sh
pnpm --filter @paperclipai/paperclip-runner exec vitest run \
  src/drivers/codex/codex-security-config.test.ts
```

`AC-2` creates synthetic files only. It covers a main config name, backup suffix variants, parent traversal, a workspace symlink, and recursive `rg`. It also verifies workspace read/write, an authorized read-only tool root, and an authorized writable cache root. It does not inspect any real secret tree.

After rollout, start fresh CEO and CTO runs. Confirm that their rendered filesystem profiles contain no `:root` read or write grant. In each fresh run, execute:

```sh
python3 scripts/security/verify-sol-23020-agent-deny.py
```

The verifier opens each reported path with `O_RDONLY|O_NOFOLLOW` and closes an unexpectedly opened descriptor immediately. It never reads content. Expected output is `DENY_CHECK_OK paths=8 contents_read=0`. Any `readable path=` result stops rollout.

Positive post-rollout checks must also cover:

- read/write in the assigned execution workspace;
- read of the materialized agent instructions and selected skills;
- read/write in projected shared caches and Git metadata roots;
- execution of the pinned Codex binary and required shell tools;
- network behavior matching the controller decision.

## Backup quarantine

This action needs the security/production operator approval. Do not run it from an agent task.

The script contains only the six UID-1000 backup paths from the incident report. It excludes the live `config.env` and the already-denied `config.env.bak-sol2192-20260729`.

1. Review the script and approved destination. The default is `/root/sol-23020-quarantine`.
2. Stop new agent launches and confirm no agent process can modify the source directory during the bounded rename window.
3. Run metadata-only inventory:

   ```sh
   sudo scripts/security/quarantine-sol-23020-backups.sh inventory
   ```

4. Check that all six paths, owners, modes, sizes, mtimes, inodes, and devices match the approved incident record. The script reads no content and computes no content hash.
5. Quarantine after approval:

   ```sh
   sudo scripts/security/quarantine-sol-23020-backups.sh quarantine
   ```

The script requires root, rejects symlinks and non-canonical sources, rejects destination collisions, requires a root-owned 0700 destination, and requires one filesystem for atomic rename. It creates a root-owned 0600 metadata manifest. It rolls back already-moved files if a later rename fails. It does not delete a backup.

To roll back before any dependent service change:

```sh
sudo scripts/security/quarantine-sol-23020-backups.sh rollback
```

Rollback refuses occupied source names and unexpected destination objects. It retains metadata manifests. Keep the live config untouched. Identify its service consumers before any separate owner-approved host action.

## Historical LightRAG credential procedure

Use a protected operator process. Never fetch or print a credential in an agent run, issue, pull request, shell trace, or transcript.

1. Bound the incident set to the recorded run ID and the assignment name from the incident report. Do not read raw run logs in this task.
2. Use secret-provider metadata and deployment manifests to list bindings for the LightRAG credential name. Record only consumer identifiers, environment names, secret version IDs, and last-rotation timestamps.
3. Inspect service configuration references, not resolved values. Include Paperclip runtime bindings, LightRAG service authentication, scheduled jobs, and any deployment secret declarations. Stop if ownership is ambiguous.
4. In a protected operator shell, test the historical version against a harmless authenticated metadata/search request. Capture only the HTTP status, request ID, and a redacted success/failure result. Do not capture a header, request command with a token, response body containing data, fingerprint, or value.
5. If the historical version is accepted, create a replacement through the existing secrets provider. Update all identified bindings. Restart or roll out consumers through their normal owner-approved process. Re-test with redacted metadata only.
6. Revoke the historical version after every consumer uses the replacement. Verify that the old version receives the expected authentication rejection and the new version completes one authorized redacted search.
7. If the historical version is already rejected, record that evidence. Do not rotate unrelated credentials without evidence that the remaining transcript exposed them.

## Transcript containment

Use supported Paperclip and provider administrative controls only.

1. Inventory the originating run, replicated transcript objects, exports, observability traces, and provider-side traces by immutable IDs and retention class. Do not fetch raw bodies.
2. Restrict read access to the incident response group before any content operation.
3. Use a supported redact or quarantine operation where available. Retain the run ID, timestamps, actor, reason, byte range or event IDs, and the administrative audit record.
4. If no supported redaction exists, leave audit history intact, keep access restricted, and open a separate operator-owned remediation. Do not delete database rows, files, or provider traces as an improvised workaround.
5. Verify with metadata-only API responses that ordinary agent identities can no longer retrieve the affected transcript and that authorized incident responders retain the required audit record.

## Rollout and rollback

Rollout order:

1. Merge after independent tier-1 and off-family review.
2. Build and deploy the patched runner/control-plane artifact through the normal release process.
3. Start fresh synthetic CEO and CTO runs. Do not reuse sessions.
4. Run the deny and positive checks above.
5. Only then request separate approval for backup quarantine, credential disposition, and transcript containment.

Code rollback is a deployment of the previous known artifact. A rollback restores the vulnerable read boundary, so stop new CEO/CTO runs and keep quarantined backups inaccessible until a corrected build is ready. Backup rollback is independent and must not occur while the vulnerable runtime is serving agent runs.
