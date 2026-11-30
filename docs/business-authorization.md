# Business authorization and connection recovery

## What issue #19 establishes

[Issue #19](https://github.com/ckanner/dsh-plugin-chatgpt/issues/19) reports that a Business workspace still cannot connect after plan usage was allowed, while Plus works. The report alone does not identify whether the refusal occurred in browser authorization, the token exchange, model listing, or inference. It also does not establish the scopes actually granted or the selected registration's workspace.

The implementation at `7552df76c165a82ea2148e2ebde696064b86a8ed` had independently reproducible gaps in those paths:

| Gap | Required behavior |
| --- | --- |
| A valid identity grant without `chatgpt.tokens.use.direct` was rejected as a failed sign-in. | Keep the connection, show that plan usage is disabled, and stop model/inference requests. |
| Accounts were keyed by `sub`, and ordinary sign-in always reused an existing client. | Keep registrations separate by verified identity and issued client; offer a distinct action to add an account or workspace. |
| A denied connection had no explicit consent-recovery action. | **Enable ChatGPT plan** reauthorizes the selected registration with the full requested scopes and `prompt=consent`. |
| Every HTTP 403 triggered a token refresh and retry. | Preserve a policy/permission refusal and its diagnostic fields without retrying the same request. |
| ID-token claims were decoded without verifying the signature. | Verify the signature and required claims, and bind returning authorization to the selected identity and client. |

These defects justify the fix independently of the unresolved server-side cause of the reporter's Business refusal. Local tests do not certify acceptance by a real Business workspace.

## Authorization boundaries

OpenAI's [OSS sign-in contract](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) separates verified identity from permission to spend a plan. The returned scopes determine permission; neither a displayed plan name nor the scopes requested by the plugin establish that it was granted. A valid identity-only connection can lack access and refresh tokens. Model requests require the actual direct scope and usable access credentials. A nonrenewable access token can be used until expiry, after which the user must reconnect; a refresh token is only promised when `offline_access` is granted. See the [token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference).

An issued client belongs to the user and workspace selected at registration. Email and `sub` are not workspace identifiers. **Reconnect** keeps that registration; **Add account or workspace** starts a new registration while retaining the current connection until the new identity is validated. A wrong callback client or returning subject must never replace saved credentials. Host identity remains stable across these actions. See [account and session management](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions).

The plugin deliberately does not retain ID tokens for `id_token_hint`: authorization URLs also travel to the DSH settings client. It can send an optional saved email as `login_hint`, and OpenAI may show its account selector during reconnect. This uses the documented returning flow without an ID-token hint; the newly returned ID token is still verified. Access, refresh, and ID tokens are never exposed in the settings status or authorization URL.

Explicit consent recovery uses `prompt=consent`, not an assumed rollout of `force_reconsent`. Ordinary reconnect does not force consent. Permission refusals, exhausted limits, and temporary availability failures retain their own meaning; reauthorization cannot override policy or restore allowance. See [errors and recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery).

## Safe Business reproduction

Run these steps only with an account and workspace you are authorized to use. Keep the existing connection and state directory so the test does not discard registrations or other credentials.

1. Record the plugin version or tested commit, DSH version, and time with time zone. In the Business workspace, have an authorized administrator verify the **specific app's** **Use ChatGPT plan** permission, workspace sharing limit, and the member's relevant usage/credit permissions. Check the member's app limit too. [OpenAI's Business instructions](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites) describe these separate controls. This procedure does not require buying credits or changing organizational policy.
2. In **Settings → Models → ChatGPT**, choose **Add account or workspace**. Complete OpenAI's flow in your browser and choose the intended Business workspace. Do not treat reconnecting a previously registered personal account as a workspace switch.
3. Inspect the resulting connection state. If identity sign-in succeeded but plan usage is disabled, record that outcome. Use **Enable ChatGPT plan** only if you intend to grant that permission, then inspect the new result. A repeated refusal is evidence to diagnose, not a reason to loop OAuth.
4. If plan usage is enabled, check model listing. If it fails, record it as a model-list failure separately from sign-in. If permitted, send one short request with an available model and record whether the failure happens before streaming or during the response. A successful list alone does not prove inference is allowed.
5. Reconnect a saved personal registration and the Business registration in turn, where both are available. Confirm that they keep distinct labels and that a failed or cancelled attempt leaves the prior active connection intact. Stop on a policy refusal rather than retrying the same request.

Share only the version, failing stage, time, whether direct permission was granted, and the displayed HTTP status, error code, and request ID when available. Redact account/workspace names and email from screenshots. Do not attach access, refresh, or ID tokens, Cookies, authorization codes, complete authorization/callback URLs, credential files, or raw network archives. Private support may need workspace details; a public Issue does not need credentials.

## Regression contract

Local fixtures cover permitted Plus/Business grants, identity-only grants, explicit consent recovery, same-subject registrations with different clients, cancellation and overlapping attempts, returning identity/client mismatches, invalid ID-token signatures and claims, scope loss on refresh, and policy errors that must not trigger refresh/retry. Model-list failures remain distinct from terminal session failures. These tests assert client behavior and authorization boundaries; real Business acceptance remains a separate test requiring an authorized account.
