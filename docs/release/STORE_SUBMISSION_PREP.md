# App Store Submission Preparation

Status: TestFlight preparation draft. This file is not proof of App Store approval, legal review, production deployment, or subscription pricing approval.

NoteBox v1 is iOS-first. Do not reuse this document for Google Play or claim compliance that has not been independently verified.

## Public URLs

- Privacy Policy: https://notebox.duotap.app/privacy
- Terms of Service: https://notebox.duotap.app/terms
- Support: https://notebox.duotap.app/support
- Support email: support@duotap.app

All URLs must be published, TLS-valid, publicly readable, and checked from a device outside the deployment account before TestFlight review.

## App Privacy working inventory

The App Store Connect privacy questionnaire must be completed from the shipping build and current processor contracts. The following is a working inventory, not a substitute for that review.

| Data category | Linked to user | Tracking | Purpose |
| --- | --- | --- | --- |
| Contact information supplied through Sign in with Apple | Yes | No | Authentication and account support |
| Purchase and transaction identifiers | Yes | No | Subscription verification, restore, and entitlements |
| User content: Notes, Add More, People associations, and Perspective selections | Yes | No | Core app functionality and user-requested AI generation |
| Receipt files and extracted text | Yes | No | Attachment storage, security scanning, search, and user-authorized OCR/AI use |
| Internal user and device/session identifiers | Yes | No | Authentication, security, privacy requests, and reliability |
| Sanitized product and operational events | Potentially | No | Reliability, entitlement accounting, and abuse prevention |

### Third-party processing

- Saving a Note is record-only and does not invoke an AI provider.
- When a user deliberately grants the required permissions, reviews Perspective Context, and taps Generate, the exact approved Context is sent to the configured AI provider.
- Selected Context can contain personal information. Do not state that all PII is redacted unless the shipping implementation and evidence prove that claim.
- NoteBox does not opt private content into model training.
- Do not claim zero provider retention unless an applicable provider agreement supports it.
- Receipt security scanning and OCR are separate from Perspective AI authorization and must be disclosed accurately.

The final questionnaire must also be reconciled with `services/api/src/privacy/dataInventory.ts`, account-deletion behavior, production logs, and the final Apple, Railway, AWS, and OpenAI contracts.

## App Review information

Suggested reviewer explanation:

> NoteBox is a private record and perspective app for adults. Users can create Notes, organize related records and Receipts, search their authorized content, and deliberately request AI-generated Perspectives after reviewing the exact Context that will be used. Saving content never automatically invokes AI.

### Authentication

- The review build must use the real Sign in with Apple flow and the configured review/sandbox environment.
- There is no production credential bypass and no hardcoded reviewer password in the repository.
- If Apple requests a demonstration account or special review steps, create them through an approved review-only process and place the instructions in App Store Connect, never in source control.

### Subscription testing

- Product identifier: `com.notebox.pro.monthly`
- Price and introductory offer: finalize after TestFlight
- Display only StoreKit-provided localized price, period, and introductory-offer eligibility.
- Verify purchase, cancellation, renewal state, Restore Purchases, and Manage Subscription on a real iPhone.
- Do not invent a billing date or trial period in app or submission copy.

## Subscription disclosure checks

Before public submission, confirm that the paywall visibly provides:

1. Plan name and localized StoreKit price.
2. Billing period and any Apple-confirmed introductory offer.
3. Auto-renewal and cancellation language approved for the storefront.
4. Restore Purchases and Manage Subscription.
5. Working Terms and Privacy links.

## Account deletion

The app provides in-app account deletion. The implemented flow:

1. Requires recent authentication.
2. Revokes active access and marks deletion pending.
3. Schedules private database and object-storage content for hard deletion.
4. Exposes status through the opaque deletion-status token.
5. Separately attempts Sign in with Apple token revocation.

Do not describe a 30-day grace period; the current implementation does not establish one. Explain that deleting the NoteBox account does not automatically cancel an App Store subscription.

## TestFlight evidence required before public submission

- Release-candidate CI and repository verification pass from the correct release branch.
- Production API, PostgreSQL, S3, Receipt scanning, Textract, and OpenAI integrations pass end to end.
- Sign in with Apple and StoreKit pass on real devices.
- Account export and deletion pass against isolated TestFlight data.
- Privacy, Terms, and Support URLs are live.
- Production logs are reviewed for private-content leakage.
- Final screenshots and metadata match the shipping build.
- DuoTap LLC founder approval, legal copy review, Paid Apps Agreement, banking, and tax setup are recorded outside the repository.
