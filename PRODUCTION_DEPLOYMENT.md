# Franklin deployment

## Private review environment

The Render web service `franklin-review` runs on the free plan from
`fix/post-remediation-audit`. Automatic deployment is off. A successful
`/api/health` response shows the HTTP server can answer requests. It does
not establish provider availability, billing readiness or public approval.
The separate `render.yaml` blueprint describes another service on a paid
plan. Reusing the existing private service avoids provisioning it.

## Release checks

1. Build with `npm ci --ignore-scripts` and `npm run build` on the repair branch.
   Run `npm run check:source-sync`, `npm run quality` and `npm run test:unit`.
   Commit generated `public/` and `docs/` copies with their sources.
2. Verify Franklin Mobile 2.0 CI on the exact repair commit. The additional
   private test uses disposable local Supabase Auth, PostgREST, the project
   migrations, a temporary TLS endpoint and separate Chromium and WebKit
   profiles. All accounts and transactions are synthetic. Its subscription
   ledger exists only in memory. No hosted project credentials are needed.
3. For an approved review update, confirm that the review branch is an
   ancestor of the tested commit. Fast-forward it only if its head is
   unchanged. Keep `main` separate.
4. Deploy that commit manually on the existing service. Verify its commit
   identifier, live state, health path, login gate and application errors.
   Unauthenticated requests for application scripts must return 401.
5. If a regression appears, use the last verified private deployment in
   Render. Recheck health, sign-in, a synthetic import and sign-out.
   Application rollback leaves the database and browser workspaces intact.
   Review schema and state compatibility before rolling back.

## Configuration

| Setting | Use |
| --- | --- |
| `NODE_ENV`, `HOST`, `PORT` | Run `npm start` in production mode on `0.0.0.0` with the host-provided port. |
| `APP_ORIGIN` | Exact allowed HTTPS origin. |
| `APP_ACCESS_PASSWORD`, `APP_SESSION_SECRET` | Private entry password and independent session secret. Store in hosting settings only. Rotate the session secret to invalidate existing cookies. |
| `FRANKLIN_SUPABASE_URL` | Allow the same project origin as the public client configuration in the content security policy. The browser requires only a publishable key. |
| `FMP_API_KEY` | Server-side access to licensed market data. Manual import can be tested without it. |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | Server-side parsing when enabled. Test imported JSON separately. |
| `FRANKLIN_REQUIRE_SUBSCRIPTION` | Leave unset for private review. Enabling this without trusted identity and a ledger fails closed on paid API routes. |

Keep passwords, tokens, invoices and customer research out of build logs,
screenshots and repository files. Never place a privileged Supabase key in
the browser. Verify required flags after a host update without printing values.

## Shared devices

Cloud sign-out ends the current device's Supabase session. The separate
private lock closes open tabs on this browser profile and asks the host to
clear the private cookie. If the network fails, keep the browser under
your control until retry succeeds and the login screen returns. Local
workspaces, backups and pending changes remain on the device. Use a separate
browser profile for each person on a shared device.

## Commercial acceptance

- Confirm sign-in, sync, conflicting edits, backup and restore with dedicated
  test identities on two physical devices in the intended hosted environment.
  Include Safari and installed iPhone behavior.
- Check the selected data sources, display rights, applicable approvals,
  hosting capacity and backup recovery for the actual release scope.
- For paid access, bind the verified subscriber to a persistent ledger,
  provider checkout, reconciled events and invoicing. Test declines, renewal,
  cancellation, refunds and account isolation in the provider sandbox. The
  shared gate cannot identify a subscriber.
- Record the tested commit and the acceptance evidence before deciding on
  public release. Keep review deployment and public release approvals separate.
