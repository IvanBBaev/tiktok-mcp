# The TikTok content-sharing audit

**Who can pass?** A creator-facing product with an original use case and a
working interface can apply. A personal uploader, a team's account manager or a
test-only integration faces rejection even with private posts. The review is
for your product. Installing this server gives you no approval.
[App review, 2026-12-22][review] · [Intended use, 2026-12-22][share]

This playbook covers the 1.0.0 source tree. No portal submission or approval is
claimed. Start with [app setup](SETUP-TIKTOK-APP.md) and adapt the
[operator policy and terms](OPERATOR-POLICY-TEMPLATE.md).

## 1. What the audit changes

Before approval for broader Direct Post visibility, use a private account and
select `SELF_ONLY`. The client is limited to five posting users in a rolling
24 hours. Approval can lift these restrictions. Account-level posting limits
and a client creator cap still apply. Read live options on each attempt.
[Limits, 2026-12-22][share]

## 2. Preconditions

Check these rejection risks before recording anything.

1. **Brand confusion.** Use a distinct name and icon. Omit TikTok and other social network names from the app name. [2026-12-22][review]
2. **Incomplete site.** Show the working product, its purpose and identifiable operator at the submitted URL. [2026-12-22][review]
3. **Hidden policies.** Link active terms and privacy pages directly on that site, visible without opening a menu. [2026-12-22][review]
4. **Excess access.** Explain and demonstrate every selected product and scope. Remove unused access. [2026-12-22][review]
5. **Reposting.** Support original creation. Exclude arbitrary imports copied from other networks. [2026-12-22][share]
6. **Missing controls.** Verify every row below in the actual client. An MCP response alone cannot demonstrate the interface. [2026-12-22][share]
7. **Private or personal use.** “Apps must not be for private or personal use.” [App Review, 2026-12-22][review] Show how a “wide audience” of creators can use the product beyond your own accounts or internal team. Private visibility plus a personal account still fails this eligibility test. [Content Sharing, 2026-12-22][share]

## 3. Direct Post consent matrix

Each source link identifies the guideline checked on that date. The last column
describes what the operator must demonstrate or prevent. Treat a missing client
control as a blocker.

| Requirement and source | Server behavior | Client control or gap |
| --- | --- | --- |
| Current creator and nickname [2026-12-22][share] | The preview queries creator info. | Render the nickname on opening the composer. Refresh on account change. Never rely on cached chat history. |
| Creator unavailable [2026-12-22][share] | API errors surface through the tool. | Stop on a cap or unavailable account and ask the creator to return later. Avoid automatic retries. |
| Video length [2026-12-22][share] | Creator info supplies the limit. Local inspection may return duration. | Measure the actual file or remote video and compare with `max_video_post_duration_sec`. Block unknown or excessive lengths. |
| Editable title and hashtags [2026-12-22][share] | Preview reflects supplied text. | Let the creator edit every preset and regenerate the plan after edits. |
| Audience [2026-12-22][share] | Omitting privacy requests choices. Execution checks the selected value. | Show an initially blank dropdown containing only live options. Never preselect even a single option. |
| Interactions [2026-12-22][share] | Creator restrictions constrain the request. | Start comments, Duet and Stitch unchecked. Grey out unavailable choices. For photos show only comments. Send disable flags for unchecked options. |
| Commercial disclosure [2026-12-22][share] | Two brand flags encode the selection. | Start disclosure off. When enabled allow both choices together. With neither chosen disable publishing and explain why on hover. |
| Commercial labels [2026-12-22][share] | The preview provides `commercial_label`. | Show Promotional content for own-brand only and Paid partnership for another brand or both. |
| Branded visibility [2026-12-22][share] | The server rejects branded content with `SELF_ONLY`. | Allow only public or friends when available. Disable conflicting choices in either selection order and explain the restriction. Never widen visibility silently. |
| Declaration before posting [2026-12-22][share] | The consent line links the music terms and conditionally the branded policy. | Show Music Usage Confirmation for ordinary and own-brand posts. Include Branded Content Policy as well for third-party or combined promotion. Display links above the final action. |
| Media and creative control [2026-12-22][share] | File metadata or URLs identify the source. | Render the actual video or ordered photos. Preserve the original without promotional overlays or watermarks. |
| Express approval before transfer [2026-12-22][share] | A plan binds the chosen payload. Required elicitation gates plan execution. | Avoid `TT_WRITE_MODE=apply` which can skip planning. `TT_ELICITATION=off` skips the dialog and `auto` can proceed without client support. Batch and `run_at` need separate evidence of consent per item and timing. |
| Processing and outcome [2026-12-22][share] | A publish ID enables `tiktok_get_publish_status`. | Tell users visibility may take minutes. Poll until terminal or use verified status events. Show failure or unresolved status explicitly. |
| Credential protection [2026-12-22][share] | Configuration supplies credentials. | Restrict access to the operator. Keep secrets out of distributed code, recordings, prompts and logs. |
| Transfer method [2026-12-22][share] | Local videos use `FILE_UPLOAD`. Hosted sources use `PULL_FROM_URL`. | Restrict local reads with `TT_MEDIA_ROOT`. Verify ownership in the portal before pulling from your domain or URL prefix. Local configuration cannot grant ownership. |

## 4. The demo video

For first approval, record the real integration in the developer portal
**sandbox**. Use a target user. Show the matching domain for web or launch the
mobile app on camera. The portal allows up to five videos of 50 MB each.
[Submission guidance, 2026-12-22][review]

Recommended demo configuration for a client with form elicitation support

```dotenv
TT_WRITE_MODE=plan
TT_ELICITATION=required
```

Use one immediate Direct Post. Keep batch, scheduling and background workers
out of this flow. If the product offers them, demonstrate their consent paths
separately before requesting approval for those features.

1. Open the product, show policy links, connect the sandbox user and explain each requested permission. [2026-12-22][review]
2. Open the composer. Show the current nickname, actual media, duration check, editable caption and empty privacy selector. Select the permitted private option manually. [2026-12-22][share]
3. Show interactions off and restricted controls disabled. Demonstrate commercial labels and the blocked branded/private combination without submitting it. Restore the correct disclosure for the sample. [2026-12-22][share]
4. Read the applicable linked declaration on screen. Reject once and show that no upload occurred. Generate a fresh preview and explicitly approve the exact media and settings. [2026-12-22][share]
5. Show the processing notice and follow the publish ID to the result. If the environment blocks a step, document the limitation and resolve it before submission. [2026-12-22][share]

## 5. Submission checklist

Review the recording for secrets and personal identifiers. Verify the policy
links in a signed-out browser. Explain each permission using a timestamp in the
recording. Check the current portal fields before sending.
[2026-12-22][review]

## 6. After you submit

Keep feedback in the operator's private records. Reproduce a rejection with a
sandbox user, correct the affected flow and record fresh evidence.

## 7. What changes when it passes

Verify the exact approved app, products and scopes. Configure the approved
credentials separately. Reauthorize as needed and fetch fresh creator options.
Keep consent checks enabled and leave existing posts untouched.
[2026-12-22][share]

## 8. Journey log

Copy this table to a private operator workspace. Keep raw portal correspondence,
credentials and account identifiers out of this repository.

| Date | Environment | Products and scopes | Evidence reference | Outcome and follow-up |
| --- | --- | --- | --- | --- |

[review]: https://developers.tiktok.com/docs/en/app-review-guidelines
[share]: https://developers.tiktok.com/docs/en/content-sharing-guidelines
