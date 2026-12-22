# Operator privacy and terms template

Replace each bracketed field, remove unused features and add any storage or
analytics your interface introduces. Check the [runtime inventory](../site/privacy.html)
and the [consent matrix](AUDIT.md#3-direct-post-consent-matrix) against your
deployment. Have the finished text reviewed for your jurisdiction before use.

For GDPR disclosures, check [Articles 4 and 12–14](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng).
Identify applicable agreements under the [TikTok Developer Terms](https://t.tiktok.com/legal/page/global/tik-tok-developer-terms-of-service/en).
Check any separate [TikTok Controller to Controller Data Terms](https://ads.tiktok.com/i18n/official/policy/controller-to-controller)
against their scope. The measurement-partner terms concern advertising data.
A Direct Post integration alone does not establish that relationship.

## Privacy notice for [product] · effective [date]

**Who controls your information.** [Operator legal name, address and contact]
is the controller for [purposes determined by the operator]. Contact [privacy
contact or DPO]. [Identify any processors, separate controllers and their roles.]
The software author does not receive runtime data in our self-hosted setup.

**Why we use data.** We use the TikTok account and permissions you authorize
to [describe each enabled feature]. We receive [profile fields, account IDs,
video metadata, statistics and events] from TikTok. You provide [media, text,
audience, disclosures and publication time]. For each use, [state legal basis,
required and optional fields, consequences of withholding them and any automated
decisions]. Our site and network logs collect [fields, purpose and retention].

**Where records are kept.** We store the following under [location and access
controls]. [Describe actual deletion intervals, backup expiry and exceptions.]

| Record | Contents and retention |
| --- | --- |
| `.env` or configured file | App credentials, profile and account identifiers, access and refresh tokens and expiry data until replaced or removed. |
| `schedule.json` | Approved text, paths or signed URLs, settings, profile, account, timing, file identity, digest, status, result and errors. Finished entries age out on a write after 30 days. Idle queues can retain them longer. |
| `journal.ndjson` and `.1` | Attempts, times, IDs, profile, account, mode, digest, title excerpt and outcomes. One previous generation at the default 5 MiB rotation threshold. |
| `webhooks.ndjson` and `.1` | Event content, times, account, digest and matching profile or publication. One previous generation at 1 MiB. Both logs can persist indefinitely without further writes or deletion. |
| Temporary data | `.env.tmp-*`, `schedule.json.*.tmp` can contain pending writes. Credentials, queue and journal use `.lock` directories with `holder.json` containing host, process, time and lock ID. Interrupted operations can leave stale locks (`.lock.stale-*`) and temporary files. |
| Other copies | Original media at [location], optional `~/.tiktok-mcp/run-queue.log`, HTTP proxy logs, chat history and backups follow [each retention period]. |

**Recipients.** TikTok receives authorization requests and the media or URLs,
text and settings you approve. It can fetch media from [hosting provider].
[Describe embed requests, incoming webhooks and remote MCP access if enabled.]
Our AI client [name] sends [prompts, tool inputs, outputs and attachments] to
[model provider, country, purpose, retention and training policy]. [List further
recipients, international transfers and safeguards, or describe local inference.]

**Your choices.** Disconnect through [revocation steps]. To cancel scheduled
work or request deletion, contact [channel]. We verify [method], stop pending
jobs and remove [credentials, queue records, journal, webhook history, temporary
files, external logs and vendor copies] within [time]. Revocation alone leaves
local records and published posts in place. Manage published posts [instructions].
[Explain access, correction, portability, restriction, objection, withdrawal of
consent and how to complain to the competent authority where applicable.]

## Terms for [product] · effective [date]

[Operator] provides [service, eligibility, territory and fees]. Use accounts
you are authorized to manage and content you have rights to publish. Review
the destination, media, text, audience, interactions, music rights, disclosures
and timing before approving a post. [Explain the rights needed to provide the
service, cancellation cutoff and complaint process.]

TikTok processes submissions and may delay, reject or restrict distribution.
Check [status screen] before retrying. [Describe support, suspension, account
closure, refunds, liability, changes, governing law and mandatory consumer
rights.] Contact [support]. See [your privacy notice URL].
