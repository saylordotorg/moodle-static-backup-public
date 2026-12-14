# Moodle Static Backup

A read-only backup copy of a Moodle site, served when Moodle is down.

Every night a job signs in to Moodle as a read-only service account, copies the included courses to static pages, and publishes the build. A Cloudflare Worker watches the site once a minute. After 60 minutes of failed checks it flips the site's DNS record so the Worker answers with the copy; after 10 healthy minutes it flips back. While the copy is up, readers see course pages, and anything that would write (posts, quiz attempts, web services) gets a plain 503 instead of a fake success.

This is a cleaned copy of Saylor University's working repository, shared as a reference. The history, internal runbook and planning documents are left out, and identifiers are replaced with placeholders.

## Layout

- `build/` - the nightly build job (Python): reads a course list from a Google Sheet, extracts and rewrites pages, applies the privacy gate, publishes to Cloudflare R2, and includes the `static-backup` command line tool.
- `worker/` - the Cloudflare Worker (TypeScript): health check, DNS switcher, routing, sign-in for the copy, staff preview and share links.
- `fake-origin/` - a pretend Moodle used to test the Worker end to end.
- `scripts/` - a payload generator for testing one partner sign-in handoff.

## Before you use it

Replace every placeholder value (all zeros or `your-gcp-project`) in `worker/wrangler.toml`, `build/deploy/env.sh` and the secrets you create in your own Cloudflare and Google Cloud accounts. Nothing in this repo contains a working credential.

## Tests

    cd build && pip install -e '.[test]' && pytest
    cd worker && npm ci && npx vitest run && npx tsc --noEmit

## License

None chosen yet. Add one before you reuse this code.
