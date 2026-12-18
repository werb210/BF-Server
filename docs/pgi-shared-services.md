# PGI shared services v1

BF-Server operates the calendar, delegated mail subscriptions and LinkedIn Ads connection. BI-Server owns BRM identity, firm matching, rep credit, consent, outreach stops and the registration decision. No evidence type here is a registration instruction. No call follows a click. A human must handle replies. Do not enable external conversational agents, generated drafts or personal LinkedIn automation.

## Integration boundary

Checked [BI-Server #649](https://github.com/werb210/BI-Server/issues/649) and BI revision `aba4a5275b668b8307dcb427579b9d8c083b4f67`.

* BI exposes `POST /api/v1/bi/internal/engagement/event` for booked and responded activity. An outreach match is required. It has no general notification, update, cancellation or lead-form contract. Never encode these as email replies. Existing staff meetings in the BI silo keep using the booked path.
* BI exposes `GET /api/v1/bi/linkedin/lender-companies` returning `{ok, companies:[{name,domain}]}`. BF uses its existing short-lived service JWT, a distinct BI_SERVICE_JWT_SECRET, an HTTPS BI_SERVER_URL, no redirects and a 20-second timeout. A failed read aborts the push. Existing marketing event registrations retain their own BI endpoint.
* With the new feed off, the existing PGI page forwards a lead using BI's public `POST /api/v1/crm/lead`, source `us_lenders_quick`, name, email, optional phone, company and rep. This legacy path has no authenticated delivery acknowledgement. With publication on, the feed replaces that submission to avoid sending each lead twice. **BI must implement the consumer and rep-credit handling before enabling publication.** No new BI endpoint is assumed.

On the existing BF service bridge, BI call tasks require an explicit customer request attested by the caller with `requested_callback: true`. Click-driven call prompts are denied even when submitted as generic to-dos. BI must remove the click prompt in its flow worker. The authenticated mail and SMS bridge rejects declared AI sources. BI must enforce template approval and human authorship before submission because BF cannot infer authorship from plain text.

### BF-owned API for BI

Serve only over HTTPS inside the Azure service boundary. Use a separate high-entropy secret of at least 32 characters in Azure Key Vault, exposed as PGI_EVENTS_JWT_SECRET to these two workloads only. Never reuse a general backend, agent, BI service or user JWT key. Require HS256 Bearer tokens with issuer `bi-server`, audience `bf-server`, kind `service`, silo `BI`, scope `pgi:events`, issued-at and expiry within five minutes. A conflicting X-Silo is denied. Disabled routes return 404 and unauthorized delivery calls return 403.

| Method and path | Behavior |
| --- | --- |
| POST /api/pgi/v1/events/claim | No body. Returns an events array of at most 25 leases. |
| POST /api/pgi/v1/events/:id/ack | JSON body containing the lease UUID under `lease`. Returns 204 including repeats of the successful acknowledgement. A stale or invalid lease returns 409. |

Each event has a UUID `id`, `lease`, `lease_until`, `silo`, `source`, `account`, `external_id`, `revision`, `kind`, `occurred_at`, `received_at`, `evidence` and optional staff `resolution` containing email. Times are ISO 8601. The consumer must commit the event ID and its state changes atomically before acknowledging. If delivery fails, leave the lease unacknowledged. Claims retry after 2, 4, 8, 16, 32 and 64 minutes, then move to staff review as dead. Earlier unresolved revisions block later revisions of the same booking. No GET claims work.

| Source | Account and external ID | Kinds and evidence |
| --- | --- | --- |
| linkedin_mail | Provisioned staff LinkedIn person URN and SHA-256 of Internet Message-ID | acceptance_notice or message_notice. Display name and name-only confidence. Staff review required. The time is receipt of the notice. Neither kind proves a substantive reply. |
| microsoft_bookings | Dedicated Bookings organizer and iCalUId shared across staff calendars | created, updated or cancelled. Email and UTC start/end. Missing or changed identity requires review. Use explicit Graph cancellation only. |
| pgi_page | pgi and booking UUID | created, updated or cancelled. Customer name, email, requested callback number only for phone, start, duration in minutes, meeting kind, optional company, campaign, rep and previous booking UUID. Treat submitted attribution as unverified. |
| linkedin_form | Sponsored account URN and lead response ID | lead with form, email, name, company and available campaign ID. Missing email requires review. Submission alone gives no texting or marketing consent. |

BI should reconcile each email against exactly one permitted contact and company, check suppression and existing rep ownership, and hold conflicts for human review. Never register from invitation acceptance, ad impressions or other weak signals. Never put contact data in tracking URLs. Keep evidence in restricted Azure PostgreSQL and exclude it from public reports and application logs.

## Configuration and staging

1. Apply `2027_01_24_pgi_shared.sql` via the existing startup runner in an isolated Azure staging slot. Confirm its ID in schema_migrations. The change adds pgi_events, pgi_mail_consent, a nullable client_bookings.pgi field, a confirmation/cancellation trigger, uniqueness indexes and a LinkedIn grant fingerprint. It does not backfill CRM or registration records.
2. Leave PGI_EVENTS_ENABLED, PGI_MAIL_ENABLED and PGI_ADS_ENABLED unset until each dependency is verified. Each flag requires the literal value `true`. Use only synthetic data and test calendars, no production sends. Verify the consumer handles retries, updates, cancellation, attribution and suppression before switching PGI_EVENTS_ENABLED on.
3. Reuse delegated Graph mail access for active BI-authorized staff. Set PGI_MAIL_ACCOUNTS to a JSON object mapping approved LinkedIn person URNs one-to-one to lowercase connected mailbox addresses. With BI selected, the signed-in staff member opts in using `PUT /api/pgi/v1/mail` with enabled true and their account URN under account. Set enabled false to withdraw. Removing the mapping stops further polling. Enable PGI_MAIL_ENABLED only after verifying that Exchange strips forged Authentication-Results and stamps the receiving result first. The subscription handler validates clientState. Catch-up uses a 48-hour overlap and never goes before consent. Only exact notification senders, direct recipients, matching DKIM and DMARC, and recognized English subjects are processed. This is incomplete evidence. No inbox bodies are delivered.
4. Use the existing Graph calendar application with Exchange access scoped to approved staff. Reserve a dedicated PGI_BOOKINGS_ORGANIZER mailbox, exact PGI_BOOKINGS_SERVICE name and comma-separated PGI_BOOKINGS_STAFF mailbox addresses. The existing calendar worker polls 30 days back to 60 days ahead. Deleted appointments without a visible cancellation need manual reconciliation. The existing website uses `GET /api/booking/slots?team=pgi&kind=teams` and `POST /api/booking` with team pgi, kind teams or phone, name, email, startsAt and optionally company, campaign and rep. A phone appointment requires a number. Rescheduling uses the existing opaque manage token. No PGI contact, call task, automation enrollment or recording is created in BF.
5. BI Admin or Marketing staff review `GET /api/pgi/v1/review`. Post to `/api/pgi/v1/review/:id` with action resolve and a verified email, dismiss an incorrect match, or retry a dead event after investigation. A decision stores the reviewer and time. Treat late or missing notices and uncertain provider outcomes as review cases.

## Advertising

Reconnect LinkedIn Ads through the existing staff OAuth flow. A requested permission list alone cannot activate PGI. The grant fingerprint, expiry, discovered account, configured PGI_AD_ACCOUNT_ID and actual grants must agree. Scope r_ads is required throughout. Advertising permissions grant no personal invitations or messages.

* Reserve comma-separated PGI_FORM_IDS before processing leads and assign each sponsored form to BI in the existing forms settings. Require r_marketing_leadgen_automation and both event and advertising flags. Reserved forms cannot fall through to BF leads or follow-up. The poller rechecks at least the previous 48 hours within existing page limits.
* Use the existing BI-selected `POST /api/linkedin-ads/audiences/companies` and `POST /api/linkedin-ads/audiences/push` with type seed or exclusion. Require rw_dmp_segments. Configure PGI_EXCLUDED_DOMAINS for company exclusions. Use only the BI lender directory and BI-tagged local companies. Retire any historical mixed segment in Campaign Manager before use. New segment keys are account-specific.
* Tag BI contacts pgi_ads_approved only with documented permission for matched audiences. Add pgi_ads_exclude for permitted exclusion membership. Marketing opt-outs and applicable email suppressions override approval, including across duplicate addresses. Refresh both lists after consent changes and before campaign activation. Only hashes of normalized addresses are uploaded. Never upload suppressed identities just to exclude them.
* Set numeric PGI_CAMPAIGN_IDS and PGI_JOB_TITLE_IDS as comma-separated lists. Set PGI_COMPANY_AD_SEGMENT and PGI_EXCLUSION_AD_SEGMENT to the corresponding LinkedIn serving segment IDs after processing. Verify both against Campaign Manager. With rw_ads and rw_dmp_segments, BI Admin or Marketing staff can use `POST /api/linkedin-ads/pgi/target/:id` on a paused campaign with existing location criteria. No budget or activation is requested. With r_ads_reporting, `GET /api/linkedin-ads/pgi/conversions` returns 30-day impression, click and conversion totals for the configured campaigns only.

## Rollback

Pause campaigns externally and stop the BI consumer first. Turn off the three flags and retain reserved form IDs and organizer settings so paused data cannot fall through to BF. Revoke delegated consent or rotate scoped secrets as needed. Existing published page reservations still record cancellations for later reconciliation. Preserve evidence, outstanding leases and meeting mappings. Reconcile outstanding events and calendar changes with BI before switching back. Prefer disabling the integrations over reverting the safety controls. The additive migration can stay in place. Never rewrite the register, delete existing client bookings or replay lead submissions blindly.
