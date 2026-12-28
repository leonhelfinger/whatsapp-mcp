# Releasing

Releases use **Semantic Versioning** (`vMAJOR.MINOR.PATCH`). The version in
`package.json` is the source of truth and must match the Git tag. There are no
npm releases.

## Checklist

1. Update `version` in `package.json` and the matching entry in
   `CHANGELOG.md`.
2. Run `npm run typecheck && npm run build && npm test`.
3. Merge the change to `main`, then create an annotated tag:

   ```bash
   git switch main
   git pull --ff-only
   git tag -a v2.0.1 -m "WhatsApp MCP v2.0.1"
   git push origin v2.0.1
   ```

4. The `Release` workflow runs the CI workflow (Node 20/22 test matrix,
   coverage report, Docker Compose smoke test), verifies that the tag matches
   `package.json`, builds `linux/amd64` + `linux/arm64` images, pushes them to
   GHCR and creates the GitHub Release with generated notes.
5. Check the workflow run and the resulting release page.

## Container tags

For a stable tag such as `v2.0.1`, the workflow publishes:

```text
ghcr.io/leonhelfinger/whatsapp-mcp:2.0.1
ghcr.io/leonhelfinger/whatsapp-mcp:2.0
ghcr.io/leonhelfinger/whatsapp-mcp:2
ghcr.io/leonhelfinger/whatsapp-mcp:latest
```

Use a full version or digest in production. `latest` is provided for
convenience and is not generated for pre-release tags. The workflow also
publishes BuildKit SBOM and provenance attestations.

## Pulling the image

```bash
WHATSAPP_MCP_VERSION=2.0.0 docker compose pull
WHATSAPP_MCP_VERSION=2.0.0 docker compose up -d --no-build
```

For a digest-pinned deployment:

```bash
docker pull ghcr.io/leonhelfinger/whatsapp-mcp@sha256:<digest>
```

Set the full reference in an override file or change `image:` in
`docker-compose.yml`.

## npm

`package.json` is marked `"private": true`. This is an application, not an
npm library, and the unscoped `whatsapp-mcp` name is already used by an
unrelated package. Do not run `npm publish`.

## If a release is wrong

Do not move a published tag. Keep the image immutable and publish a patch
release, or mark the GitHub Release as a pre-release and document the issue in
the changelog. If a tag is retagged before publication, coordinate any rerun
manually.
