# SonicVault Studios

Use a current Node 24 release that includes SQLite serialization. Run `npm ci`, then
`npm run dev`. Use `npm test`, `npx tsc -p api` and `npm run build` before releasing.
The build also checks the full TypeScript project. The tests use isolated databases.

## Database

The API uses SQLite. Locally it saves a development database to `data/studio.sqlite`.
The `sonichaus-studios` project uses a dedicated **private** Vercel Blob store.
Vercel supplies `BLOB_STORE_ID` and authenticates the app with its workload identity.
The production and preview databases use separate keys, `studio/production.sqlite`
and `studio/preview.sqlite`. Each starts from `data/database.json` once. Changing
the seed or deploying a release does not replace an existing database. Keep the same
store attached across deployments. Never commit a live database, password or token.

Each operation opens the current SQLite image. Writers commit with the version
they read, retrying from current data if another writer won. A unique SQLite index
prevents duplicate active bookings for the same date and slot. The API returns an
error on storage failures. Admin sessions expire after 24 hours.

This design reads a database image per operation and replaces the image on writes.
For higher traffic or larger datasets, plan a migration to managed SQL. Take a
private backup before any schema migration. Inspect `/api/health` for the database
identity and creation time.

## Production administrator

Production uses the first administrator email from the initial data and a server-only
`STUDIO_ADMIN_SCRYPT` value. Demo passwords are disabled on Vercel. To rotate the
password, generate a fresh verifier locally with a strong new password from a
password manager. This PowerShell example prompts without echoing the password.

```powershell
$pw = Read-Host 'New password' -AsSecureString
$plain = [System.Net.NetworkCredential]::new('', $pw).Password
$plain | node -e "const c=require('node:crypto'), s=c.randomBytes(16).toString('hex'), p=require('node:fs').readFileSync(0,'utf8').trimEnd(); console.log(s+'.'+c.scryptSync(p,s,64).toString('hex'))"
Remove-Variable plain,pw
```

Save only the verifier to the sensitive production environment variable and
redeploy. Existing sessions expire independently.

## Paystack

On the sonichaus-studios project set PAYSTACK_SECRET_KEY as Sensitive for
Production only. Use the activated merchant's live secret. Never put a payment
secret in a VITE_ variable, source file, test fixture, screenshot or log.
Set the live Paystack webhook to
https://sonichaus-studios.vercel.app/api/paystack/webhook and the return URL to
https://sonichaus-studios.vercel.app/book-session. If a webhook signing secret
is active, set PAYSTACK_WEBHOOK_SECRET to its full value in Sensitive Production.
Without it the endpoint expects the legacy x-paystack-signature. Redeploy after
changing settings. Check /api/settings for paymentMode (configuration only).

Only approved services and packages are eligible. Approve current amounts in
the studio admin after checking prices and deposits. Holds expire after 20 minutes
and are released on the next calendar, verification, booking or admin request.
Review PAYMENT_REVIEW audit entries and the cancelled booking notes for late
payments, then match the SH- reference in Paystack before arranging a new time
or refund. Never treat a browser return alone as proof of payment.

For sandbox testing use only a Paystack test secret in an isolated local or
preview environment. Production rejects test keys and nonproduction rejects
live keys. The local API reads process environment variables. Use the official
[Paystack test guide](https://paystack.com/docs/payments/test-payments/) only
in test mode. The automated checkout tests stub the provider and isolate SQLite.
Inspect the verified receipt, admin calendar and Paystack dashboard after an
authorized live purchase. Never send sample card data to live checkout.

## Deploying

Push to `main` in `Techie-tee/SONICHAUS-PUBLIC_MEDIA` to deploy to
[sonichaus-studios.vercel.app](https://sonichaus-studios.vercel.app).
The Vercel GitHub integration builds the repository root in the `sonichaus` team.
It uses Node 24 and runs `npm run build`. Vercel serves `dist` and routes API
requests to `api/index.ts`.

Check the commit and build status in the
[Vercel deployments dashboard](https://vercel.com/sonichaus/sonichaus-studios/deployments).
After a release, check [/api/health](https://sonichaus-studios.vercel.app/api/health)
and verify that the database ID is unchanged. The previous standalone deployment
has separate storage and credentials and does not receive these updates.
