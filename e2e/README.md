# End-to-end walkthrough

`tests/walkthrough.e2e.ts` runs the release demo against the **built** packages: the CLI, the registry API on PostgreSQL and the web UI. It is not part of `pnpm test`.

```sh
# from the repository root; builds every package first
DATABASE_URL=postgresql://contractpulse:contractpulse@127.0.0.1:5432/contractpulse pnpm e2e

# packages already built
DATABASE_URL=… pnpm --filter @contractpulse/e2e e2e
```

`setup/global-setup.ts` applies the migrations, seeds the `demo` workspace with a test-only token, starts `packages/api/dist/server.js` and `next start` on free ports on 127.0.0.1, and stops both when the run ends. The database must be one the run may write to; each run creates services with its own suffix, so reruns on the same database work.

The steps are described in [docs/architecture.md](../docs/architecture.md#reproduce-it).
