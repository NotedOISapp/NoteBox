# NoteBox Production Deployment Runbook

Status: implementation-ready runbook. It does not certify that external accounts, DNS, billing, credentials, or production resources have been created.

Production owner: DuoTap LLC

## Architecture

Deploy three independently configured Railway services from this repository:

1. `notebox-api` using `services/api/railway.api.json`
2. `notebox-receipt-provider` using `services/api/railway.receipt-provider.json`
3. `notebox-site` using `apps/site/railway.json`

Provision separate Railway PostgreSQL databases and separate AWS resources for staging and production. Never point staging at production data, buckets, OpenAI projects, StoreKit configuration, or Receipt-provider tokens.

The API runs scheduled privacy, export, Receipt, and Perspective recovery workers inside the application process. V1 is therefore pinned to one nonterminal API replica. Do not horizontally scale the API until worker leadership or separate worker services are implemented and verified.

## Domains

- Product/legal/support site: `notebox.duotap.app`
- Production API: `api.notebox.duotap.app`
- Support mailbox: `support@duotap.app`

Create the Railway custom domains, then add only the DNS records Railway provides in the DuoTap DNS account. Confirm TLS and `/health` from an unauthenticated external network.

## Railway service setup

For each service, connect the GitHub repository and set its Railway config-file path to the matching JSON file above. Deploy staging before production.

### API service

Required private variables:

```text
NODE_ENV=production
DATABASE_URL=<Railway PostgreSQL URL>
JWT_ACCESS_SECRET=<at least 32 random characters>
JWT_REFRESH_SECRET=<different value, at least 32 random characters>
FIELD_ENCRYPTION_KEY=<64 hexadecimal characters from 32 random bytes>
CORS_ORIGIN=https://notebox.duotap.app
RATE_LIMIT_WINDOW_MS=900000
RATE_LIMIT_MAX_REQUESTS=100
EXPORT_STORAGE_PROVIDER=s3
S3_BUCKET_NAME=<production private versioned bucket>
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=<least-privilege production IAM key>
AWS_SECRET_ACCESS_KEY=<private Railway variable>
OPENAI_API_KEY=<production project key>
PERSPECTIVE_MODEL=gpt-4o-mini
PERSPECTIVE_MAX_INPUT_TOKENS=12000
RECEIPT_SCAN_PROVIDER_URL=https://<private-provider-domain>/v1/scan
RECEIPT_SCAN_PROVIDER_TOKEN=<same shared token as provider>
RECEIPT_OCR_PROVIDER_URL=https://<private-provider-domain>/v1/extract
RECEIPT_OCR_PROVIDER_TOKEN=<same shared token as provider>
RECEIPT_PROCESSING_TIMEOUT_MS=15000
RECEIPT_PROCESSING_MAX_BYTES=10485760
APPLE_BUNDLE_ID=com.notebox.app
APPLE_APP_ID=<numeric App Store application ID>
APPLE_STOREKIT_ENVIRONMENT=Production
APPLE_SUBSCRIPTION_PRODUCT_IDS=com.notebox.pro.monthly
APPLE_ROOT_CERTIFICATES_PATH=<mounted private certificate file or directory>
APPLE_STOREKIT_ENABLE_ONLINE_CHECKS=true
APPLE_CLIENT_ID=com.notebox.app
APPLE_TEAM_ID=<DuoTap Apple team ID>
APPLE_KEY_ID=<Sign in with Apple key ID>
APPLE_PRIVATE_KEY_PATH=<mounted private .p8 path>
LOG_LEVEL=info
```

`ADMIN_API_KEY` is required only if the internal founding-campaign administration route is intentionally used. Leave the route inaccessible rather than using a placeholder.

The Apple private key and Apple root certificates are file inputs in the current implementation. Store them in a private Railway volume or approved secret-file mechanism, mount them read-only to the paths above, and never commit, paste into logs, or place them in `EXPO_PUBLIC_*` variables.

The API Railway pre-deploy command runs `node dist/db/migrate.js`. Review the migration set before every deployment and take a database backup before production schema changes.

### Receipt provider service

Use `services/api/receipt-provider.env.example` as the variable contract. Set a single random `RECEIPT_PROVIDER_SHARED_TOKEN` of at least 32 characters and use the same value for both API provider tokens.

The service:

- accepts only bearer-authenticated binary POSTs;
- verifies Receipt ID, object version, content length, size, and SHA-256 before processing;
- sends bytes to local ClamAV for synchronous scanning;
- sends authorized OCR requests to Amazon Textract;
- returns only the NoteBox-bound JSON contract;
- does not persist or log Receipt bytes or extracted text.

The container refreshes ClamAV definitions at startup and refuses to start when no usable definitions exist. Alert on definition-update failures and `/health` failures.

### Public site

Deploy `apps/site` and attach `notebox.duotap.app`. The included Privacy Policy and Terms are repository-accurate working copy, but DuoTap LLC must obtain final legal review before public App Store submission.

## AWS setup

Create separate staging and production S3 buckets. For each bucket:

- enable versioning;
- enable Block Public Access;
- enable server-side encryption;
- deny public ACLs and public bucket policies;
- configure backup/retention appropriate to the approved privacy policy;
- enable billing and security alerts.

The API IAM principal needs the repository-documented bucket inspection, versioned read/write, list, and deletion permissions. The Receipt-provider IAM principal needs only `textract:DetectDocumentText` in the selected region. Do not reuse the AWS root account or a broad administrator key in Railway.

## OpenAI setup

Use separate staging and production projects/keys. Configure spend limits and alerts. Do not enable model training with private Note content. Do not claim zero retention unless the active provider agreement supports it. Store the production key only as a private API-service variable.

## Expo EAS and TestFlight

Keep the existing EAS project ID. Configure the production EAS environment with:

```text
EXPO_PUBLIC_APP_ENV=production
EXPO_PUBLIC_API_URL=https://api.notebox.duotap.app
EXPO_PUBLIC_IOS_SUBSCRIPTION_PRODUCT_ID=com.notebox.pro.monthly
```

These are public build-time values; no backend, Apple private, AWS secret, OpenAI, or provider token may use the `EXPO_PUBLIC_` prefix.

Create the TestFlight build only after staging and production smoke tests pass. Lock the App Store price and introductory offer after StoreKit behavior is verified on real devices.

## Monitoring and privacy

- Monitor the three `/health` endpoints and Railway restart state.
- Alert on API 5xx rate, database connection failure, storage initialization failure, Receipt-provider failure, ClamAV definition failure, export failure, deletion failure, and Perspective recovery failure.
- Use metadata-only logs. Never log Note bodies, Add More content, Receipt bytes, OCR text, serialized Perspective Context, AI output, Apple tokens, authorization headers, provider tokens, encryption keys, or object URLs.
- Review Railway log retention and access roles before production data is accepted.

## Rollout and rollback

1. Deploy isolated staging services and run migrations.
2. Run API/mobile typechecks, complete tests, Receipt integration checks, privacy/export/deletion checks, and container health checks.
3. Deploy production infrastructure with no public users.
4. Build TestFlight against production and test with isolated founder/tester accounts.
5. Fix failures on a feature or bugfix branch; do not patch production directly.
6. Create a release branch from verified integrated `main` and rerun the release gate.
7. Submit the verified release candidate to Apple.

For application rollback, redeploy the last verified image. Database migrations are forward-applied; keep application changes backward-compatible with the deployed schema and use a reviewed corrective migration rather than deleting migration history.

## External prerequisites not completed by repository code

- [ ] DuoTap LLC business bank account and business payment method
- [ ] Apple organization enrollment, Paid Apps Agreement, banking, and tax forms
- [ ] Railway Pro workspace and project access
- [ ] AWS business account, MFA, IAM, budgets, S3, and Textract
- [ ] OpenAI production project, billing, limits, and key
- [ ] DNS access and records for both DuoTap subdomains
- [ ] Monitored `support@duotap.app` mailbox
- [ ] Mounted Apple private key and root certificates
- [ ] App Store product, metadata, screenshots, privacy questionnaire, and reviewer notes
- [ ] Basic brand clearance and final legal review
- [ ] Real-device TestFlight verification

Do not mark the app public-release ready until every applicable item is proven with current evidence.
