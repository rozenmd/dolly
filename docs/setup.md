# Set up Dolly

This guide takes you from a fresh clone to your first agent session.

## Required setup

### 1. What you need

- Node.js `>=24.22.2 <25` (`.node-version` pins `24.22.2`) and pnpm `12.18.0`.
- Docker running on the machine that builds and pushes the first container images. Later deploys skip Docker if both image tags already exist in the target account's registry.
- A Cloudflare account on Workers Paid, with R2 enabled and Containers and Browser Run available. The main Worker binds both container images (sandbox and Claude Code) and Browser Run even if you don't use Claude or take screenshots.
- A `workers.dev` subdomain for that account (see **Workers & Pages**) and a Zero Trust team with a service token for Access. The free Zero Trust plan is sufficient.
- A GitHub account that can create and install a GitHub App, and one supported model subscription.

**Check:** confirm the versions and that Docker is running:

```sh
node --version
pnpm --version
docker info
```

For your own hostname, see [Use a custom domain](#use-a-custom-domain) before setting up Access. Slack, MCP connections, Workers Builds, and session objects are [optional](#optional-setup).

### 2. Install and log in to Cloudflare

1. Start from a fresh clone for this account. Run the commands from the repository root in a shell that isn't carrying settings or credentials from another deployment.
2. Install the dependencies:

   ```sh
   pnpm install --frozen-lockfile
   ```

3. Create a dedicated `cf` auth profile with a name you haven't used for another deployment. The default profile is shared across clones, so don't use it for this setup. Set the deployment account explicitly for both Workers and the container registry lookup and push:

   ```sh
   export CLOUDFLARE_ACCOUNT_ID='<your-account-id>'
   pnpm exec cf auth create '<your-cf-profile>'
   pnpm exec cf auth activate '<your-cf-profile>'
   pnpm exec cf auth whoami
   ```

   Approve the browser login when creating the profile. Activation binds the profile to this clone, including its `ingress` directory. Check that `whoami` shows the expected profile and login and lists the exact account ID you exported. It lists accessible accounts; `CLOUDFLARE_ACCOUNT_ID` selects the target. If the profile or login is wrong, check for shell overrides (such as `CLOUDFLARE_AUTH_PROFILE` or an API token) before continuing.

Alchemy, which provisions Access and R2, selects its account independently of `cf`. Confirm its profile separately in the next step. A fresh clone doesn't clear auth profiles stored outside the repository.

### 3. Set up Cloudflare Access and R2

**Warning:** the stack enables public `r2.dev` access on `dolly-pr-screenshots`. Anyone with a published screenshot URL can open it without Access, and there is no private-only switch for this bucket in the stack. Don't use this provisioning path if you can't allow a public bucket. Don't publish sensitive screenshots.

1. In the target account's dashboard, go to **Zero Trust > Access controls > Service credentials > Service Tokens** and create a service token. To look up its UUID without changing it, keep the intended `CLOUDFLARE_ACCOUNT_ID` and `cf` profile from step 2 and run this read-only listing with a login that can read Access service tokens:

   ```sh
   pnpm exec cf zero-trust access service-tokens list --name '<your-service-token-name>'
   ```

   Use the matching token's `id`, not its `client_id`.

2. Copy the example file:

   ```sh
   cp infra/.env.example infra/.env
   ```

3. Set these inputs in `infra/.env`:
   - `DOLLY_ACCESS_HOSTNAME`: the main Worker's hostname, for example `dolly.your-subdomain.workers.dev` or `dolly.example.com`, without `https://`. This configures the Access application, not Worker routing.
   - `DOLLY_ACCESS_TEAM_DOMAIN`: the Zero Trust team domain for this account, for example `example.cloudflareaccess.com`, without `https://`.
   - `DOLLY_ACCESS_EMAILS`: the email addresses allowed through the outer Access gate, separated by commas. Start with only the intended operator (for example `you@example.com`) until they have claimed Dolly through GitHub sign-in.
   - `DOLLY_ACCESS_SERVICE_TOKEN_ID`: the new service token's UUID (`id`), not its Client ID or Client Secret.
   - `DOLLY_ACCESS_APPLICATION_ID`: leave unset for a fresh install. Set it only to adopt an existing Access application for this hostname in the target account and preserve its audience (AUD).
4. Create a named Alchemy profile for this account. Without an explicit profile, Alchemy can reuse its `default` profile. Use this profile-based setup without Cloudflare API token or global API key overrides in the shell or `infra/.env`; environment credentials can take precedence over a profile.

   ```sh
   export ALCHEMY_PROFILE='<your-alchemy-profile>'
   pnpm --dir infra exec alchemy profile create "$ALCHEMY_PROFILE"
   pnpm --dir infra exec alchemy profile edit --profile "$ALCHEMY_PROFILE" --add Cloudflare
   pnpm --dir infra exec alchemy profile show --profile "$ALCHEMY_PROFILE"
   ```

   Choose the browser OAuth login, select **All Scopes** when prompted for scopes, then select the target account after authorizing. **Basic Scopes** does not include the Zero Trust permissions needed for Access. Check that the profile's Cloudflare `accountId` matches `CLOUDFLARE_ACCOUNT_ID`. If reusing this account's profile on a later deploy, inspect it again rather than creating it. Keep `ALCHEMY_PROFILE` set for both Access scripts below.

5. Review the plan before applying it. The stack provisions the Access application and email-PIN identity provider (reuses the provider if one exists), and four R2 buckets: `dolly-screenshots`, `dolly-instructions`, `dolly-dependency-cache` and `dolly-pr-screenshots`.

   ```sh
   pnpm access:plan
   ```

6. If the account and plan are correct, deploy the stack and export the settings for the main Worker:

   ```sh
   pnpm access:deploy
   ```

**Check:** the output includes `Exported Access settings for <your hostname>; redeploy the main Worker.` Check `infra/access.generated.json` for the new hostname, `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN` and `PR_SCREENSHOTS_URL`. The screenshot URL must be the new account's public `dolly-pr-screenshots` URL, not one from another deployment. The generated file takes precedence over build environment values.

### 4. Deploy the Workers

1. Use the same source revision for both Workers. Confirm `CLOUDFLARE_ACCOUNT_ID` is still set to the target and Docker is running for the first push. Deploy the main Worker first:

   ```sh
   pnpm run deploy
   ```

   The deploy checks both image tags (hashed from their inputs), builds and pushes any missing images, and deploys against the registry digests. The deploy scripts ship the declarative bindings and Durable Object exports with `cf`; don't run manual Durable Object migrations or add Worker secrets. Enter model credentials in **Settings > Models** or during first-run setup. Never enable the production Access bypass: leave `ACCESS_LOCAL_DEV` set to `false`.

2. Once the main deploy has succeeded, deploy ingress, which binds to exports of the main Worker:

   ```sh
   pnpm --dir ingress run deploy
   ```

3. Save the ingress Worker's public HTTPS URL, for example `https://dolly-ingress.example.workers.dev`. Keep ingress **outside Cloudflare Access**: it handles `/hooks/github`, Slack events and actions, automation hooks and preview WebSockets. Only the main Worker is behind Access. For updates, deploy the main Worker first and ingress second from the same revision again.

If you're using a custom hostname, [attach it](#use-a-custom-domain) before continuing.

**Check:** open your main Worker's HTTPS URL. Cloudflare Access asks for the allowed email and sends a PIN. After entering the PIN, the **Set up dolly** page opens.

### 5. First-run setup in the browser

Do these steps on your Dolly page.

#### Create the GitHub App

Create a new GitHub App for each Dolly instance. Never share one: changing the ingress URL in **Settings > GitHub** writes the app-wide webhook URL and secret, which can redirect deliveries or break verification on the other instance.

1. Choose **Personal account** or **Organization**.
2. Enter your GitHub username or the organization name.
3. Make sure that **Ingress URL** is the ingress Worker URL from step 4. Enter it manually on a custom domain: Dolly only guesses it from `dolly.<your-subdomain>.workers.dev`.
4. Choose **Create GitHub App**. GitHub opens.
5. On GitHub, create the app.

**Check:** GitHub sends you back to Dolly. The **Sign in to dolly** page opens.

#### Turn on device flow

1. Choose the **its settings** link on the sign-in page. The GitHub App settings open.
2. Select **Enable Device Flow**, then save.

#### Sign in

1. Choose **Sign in with GitHub**. Dolly shows a code.
2. Choose **Open GitHub**. Enter the code and authorize the app.
3. Go back to Dolly.

Dolly has one owner: the first GitHub account to complete device-flow sign-in claims it. Being on the Access email list does not grant Dolly ownership.

**Check:** the **Get dolly ready** checklist opens.

#### Connect ChatGPT or Claude

1. On **Connect a model**, choose **Connect**.
2. Choose **Sign in with ChatGPT**, then **Open ChatGPT**.
3. Approve Dolly in ChatGPT. ChatGPT then opens a page that does not load.
4. Copy the full address of that page. Paste it into Dolly and choose **Connect**.

To use a different model provider, see [Use Claude instead of ChatGPT](#use-claude-instead-of-chatgpt) or [Use OpenCode Go](#use-opencode-go).

**Check:** **Connect a model** shows a check mark.

#### Install the GitHub App

1. On **Install the GitHub App**, choose **Install**. GitHub opens.
2. Choose the target accounts and install on only the repositories this instance should use.
3. Go back to Dolly.
4. On **Allow accounts**, choose **Allow** for each account.

**Check:** **Install the GitHub App** and **Allow accounts** show check marks.

#### Choose repositories

1. On **Enroll repositories**, choose **Choose**.
2. Choose **Enroll** next to each repository that you want to use.

**Check:** go back to the main page. The checklist is gone, and you see **New session**. Decide whether to [enable session objects](#session-objects) before starting real work. Then choose **New session**, pick a repository and send a prompt.

## Read or test another commit in an existing checkout

With `workspace checkout` or `workspace attach`, omit `ref` or pass an exact match for the configured base ref or working branch to reuse an existing checkout. Reuse does not switch, resolve or verify HEAD or refresh a remote branch; run `git rev-parse HEAD` to see the current commit.

1. In the main checkout, run `git fetch origin <full sha>` or `git fetch origin refs/pull/<N>/head`. After a successful fetch, capture and verify the commit with `sha=$(git rev-parse 'FETCH_HEAD^{commit}')`. Compare it with the expected SHA if you have one. A PR ref can move, so use this pinned SHA for subsequent commands. For read-only inspection, use `git show "$sha:<path>"`; no worktree is needed. A PR-style diff (`git diff <base sha>..."$sha"`) needs the base commit and a merge base: fetch the base too and deepen a shallow checkout if needed. `git diff <base sha> "$sha"` compares the two tips, not the PR diff.
2. To test trusted code, choose a fresh sibling path outside the checkout, such as `path=$(mktemp -d /workspace/pr-check.XXXXXX)`, and run `git worktree add --detach "$path" "$sha"`. A worktree in the same container is not isolation for untrusted code.
3. From the worktree root, do a fresh frozen install with the repository's package manager (for example, `pnpm install --frozen-lockfile` for this repository), then run the tests there. `workspace wait_for_dependencies` does not provision the worktree. Never symlink or copy `node_modules` from the main checkout.
4. Back in the main checkout, run `git worktree remove "$path"`. If Git refuses because the test left files or changes behind, inspect them and clean up what the test created before retrying.

## Optional setup

### Allow workflow pushes for selected repositories

Workflow pushes are off by default. To let Dolly change `.github/workflows/**` on non-default branches for pull requests:

1. Open **Edit App** for your existing GitHub App. Under **Permissions**, set the repository permission **Workflows** to **Read and write**, save, and accept the permission change on each installation. Do not re-run the manifest: it creates a new App.
2. In Dolly, go to **Settings > Repositories** and check **Workflow pushes** next to the enrolled repository. Enable this only after you grant the permission and accept it on the installation. Without the grant, branch updates fail until you grant it or uncheck **Workflow pushes**.

A push Dolly already authorized when you turn off the opt-in may still complete. Tokens GitHub already minted remain valid until they expire. The opt-in is tied to the repository’s GitHub ID as well as its name; after a rename, opt in again under the new name. Dolly requests the permission for all branch updates in an opted-in repository, even when a push does not edit workflows. The GitHub file-write tool still cannot edit workflow files.

Same-repository `pull_request` workflows can run with repository secrets before merge. Enable this only for selected repositories, keep sensitive secrets behind protected environments with required reviewers, and enforce policy outside workflow YAML that the pull request can change.

### Use a custom domain

1. Make sure `example.com` is an [active Cloudflare zone](https://developers.cloudflare.com/dns/zone-setups/) in the same account as the Workers. Pick an unused hostname, such as `dolly.example.com`.
2. For a fresh install, set `DOLLY_ACCESS_HOSTNAME=dolly.example.com` when you [set up Access](#3-set-up-cloudflare-access-and-r2) to provision the [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/), then [deploy the Workers](#4-deploy-the-workers). For an existing install, see [migration](#migration).
3. In **Workers & Pages > dolly > Settings > Domains & Routes**, choose **Add > Custom Domain** and enter `dolly.example.com`. Cloudflare creates the DNS record and TLS certificate; don't add a CNAME to `workers.dev`. A [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) makes Dolly the origin for the whole hostname. A [Route](https://developers.cloudflare.com/workers/configuration/routing/routes/) matches a URL pattern on an existing proxied DNS record, typically in front of another origin.

   To manage this in your own deploy config instead, set `domains: ["dolly.example.com"]` in the `worker` block of `cloudflare.config.ts`. Dolly deploys with `cf`, not Alchemy or a Wrangler config file. With `domains` set, `cf` defaults `workers.dev` to off unless you set `workersDev: true`.

4. Leave ingress at `https://dolly-ingress.your-subdomain.workers.dev`, or attach a separate Custom Domain such as `dolly-ingress.example.com` to `dolly-ingress` (its config is `ingress/cloudflare.config.ts`). Keep the ingress URL public and outside Access: GitHub must be able to POST to `/hooks/github`. Enter the ingress HTTPS URL during [first-run setup](#5-first-run-setup-in-the-browser), not the main Worker's URL. Create the GitHub App from the custom Dolly URL so its homepage and manifest return URL use that origin.

**Check:** in a private window, open `https://dolly.example.com`, complete the Access prompt, and confirm Dolly loads. Finish [first-run setup](#5-first-run-setup-in-the-browser), including GitHub device sign-in and App installation. Trigger a subscribed event, then check the GitHub App's **Advanced > Recent Deliveries** for a new HTTP `2xx` delivery to the expected ingress URL. Then [protect alternate URLs](#protect-alternate-urls).

#### Migration

The steps below move Dolly from `workers.dev`. If you're moving between custom hostnames instead, keep both hosts in `domains` through verification, leave `workers.dev` disabled if it was already disabled, and restore the old hostname to `domains` and Access if you roll back.

1. Keep the old hostname and Access policy working. In **Zero Trust > Access controls > Applications**, add `dolly.example.com` as a public hostname on the existing Dolly Access application, keeping its Allow and service token policies. Use the same application so both hostnames issue tokens with the audience Dolly already accepts. Don't change `DOLLY_ACCESS_HOSTNAME` in Alchemy yet: changing the primary hostname can remove the old hostname from the app. Attach the Custom Domain as above. If deploying it via `domains`, set `workersDev: true` on the first migration deploy and keep it on until the checks below pass. The deploy changes `workers.dev` before publishing the Custom Domain.
2. In a private window, check the Access prompt, make sure Dolly loads, and complete GitHub device sign-in at the new URL. Check that the old URL still works too. GitHub sign-in uses device flow, so it has no OAuth redirect to change.
3. Keep ingress unchanged if you're only moving the main host. If you move ingress too, keep its old URL public through verification and the rollback window. If the old ingress URL is on `workers.dev` and you add `domains` in `ingress/cloudflare.config.ts`, set `workersDev: true` there to keep it reachable.
   - **GitHub:** Save the new ingress HTTPS URL under **Settings > GitHub** in Dolly to update the app-wide webhook. Trigger a subscribed event and confirm a new HTTP `2xx` delivery to `/hooks/github` on the new host in **Advanced > Recent Deliveries**.
   - **Slack and automations:** Dolly doesn't update external callers for you. In the Slack app, update the **Event Subscriptions** request URL (`/slack/events`) and **Interactivity & Shortcuts** request URL (`/slack/actions`) to the new host. Update any external automation senders with the new webhook URLs from Dolly. Test a Slack event, a Slack action, and a delivery from each affected automation sender before retiring the old ingress URL.
4. In GitHub's [app settings](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration), change **Homepage URL** to `https://dolly.example.com`. If **Callback URL** or **Setup URL** is set and points to the old Dolly host, update its origin too. The one-time manifest return URL is not a sign-in or post-install callback for the existing app. In **Settings > Connections**, finish and test any MCP OAuth reconnections from the new origin before retiring the old host. Starting a reconnect can replace the saved client registration before consent completes, so don't assume a failed reconnect leaves the old authorization working.
5. Only after those checks pass, [disable or protect](#protect-alternate-urls) the old main URL. If retiring it, you can then update `DOLLY_ACCESS_HOSTNAME` to `dolly.example.com` in the existing Alchemy stack. Review `pnpm access:plan` before applying; keep the existing application and check that `ACCESS_AUD` still matches the Worker's setting.

**Rollback:** keep the old Access application and host working until the new one is verified. If you've already disabled the old URL, restore its hostname and policies on the Access application with the deployed audience before using **Enable** next to `workers.dev` under **dolly > Settings > Domains & Routes**. If you manage this in config, set `workersDev: true` and redeploy instead. Confirm Access and GitHub sign-in on the old URL before switching GitHub App URLs back. Reauthorize and test affected MCP OAuth connections from the old origin; reopening it does not restore the previous authorization. If you're rolling back ingress too, make its old public URL reachable first, then restore it in **Settings > GitHub**, Slack, and any affected automation senders. Check deliveries again.

#### Protect alternate URLs

Access on `dolly.example.com` alone does not protect other hostnames. The shipped config leaves [`workers.dev`](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/) on by default. For `dolly`, you can disable it in **Settings > Domains & Routes**, but a deploy with neither `domains` nor `workersDev` re-enables it. To retire it, deploy with `workersDev: false` in the `worker` block (`workers_dev = false` in Wrangler).

Both Worker configs set `previewUrls: false` for [Version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/) (formerly preview URLs). Confirm that **Version URLs** is off for the deployed `dolly` Worker in **Settings > Domains & Routes**. This and the `workers.dev` toggle do not turn off separately provisioned branch [Previews and their Deployment URLs](https://developers.cloudflare.com/workers/previews/#urls). Check for them on `dolly` and remove them or protect them with Access. If you use [Workers Builds](#workers-builds), review its preview triggers too. Don't apply account-wide protection that would also put ingress behind Access.

If you keep an alternate production URL, [protect it with the same Access application](https://developers.cloudflare.com/workers/configuration/cloudflare-access/#protect-a-specific-hostname-custom-domain-or-path) and verify sign-in there too. On any hostname, Dolly's web app and protected API routes reject requests without a valid Access JWT with issuer `https://<ACCESS_TEAM_DOMAIN>` and the configured `ACCESS_AUD`. A separate Access app with a different audience won't work. The public `/api/health` endpoint is outside Dolly's JWT check. Don't turn on `ACCESS_LOCAL_DEV` to get around that.

### Session objects

All six session-object switches are off on a fresh install. To run eligible new sessions in their own Durable Objects, go to **Settings > Session objects**, choose **Enable all** and confirm. Decide before starting real work: changing the switches doesn't move existing sessions.

### Workers Builds

The deploy commands above also work as Workers Builds deploy commands. For a fork, first replace the hard-coded actor allowlists in `.github/workflows/check.yml` with the trusted users and bots for that fork. Apply the same restriction in repository Actions policies; a PR can edit the workflow file.

For strict isolation, use a separate repository for each instance and point both Workers Builds connections at that instance's repository and production branch. A different branch in a shared repository is not enough: when preview builds are enabled, pushes to non-production branches also trigger builds. If sharing a repository, verify the production branch and preview triggers for both Workers of each instance under **Settings > Build > Branch control** before pushing anything. Leave preview builds off unless you've deliberately configured them and verified that your pushes won't trigger the other instance.

Use root directory `/` for both Workers, leave the build command empty, and configure these deploy commands:

| Worker          | Deploy command                  |
| --------------- | ------------------------------- |
| `dolly`         | `pnpm run deploy`               |
| `dolly-ingress` | `pnpm --dir ingress run deploy` |

For the main Worker build, set `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN` and `PR_SCREENSHOTS_URL` as build variables from the target account's new `infra/access.generated.json`. That file is local and is not committed.

Two separate push triggers don't enforce deploy order. Don't rely on them to bring up a new instance or to roll out a revision that needs coordinated deploys. Run the main deploy first, then the ingress deploy from the same revision.

### MCP connections

Add the HTTPS servers you need in **Settings > Connections** and authorize them on this instance. For OAuth, use this instance's main Worker origin: Dolly builds the callback URL from that origin. Don't transfer saved authorizations from another instance.

### Review new pull requests

Automatic reviews are an automation, after Open Session's `github-pr-review` recipe.

1. Go to **Settings > GitHub**. Under **Who can run /dolly commands**, list the GitHub users whose pull requests Dolly reviews, then choose **Save**.
2. Go to **Settings > Automations** and choose **New automation**.
3. Pick the **Review pull requests** recipe. Its prompt is Open Session's review instructions: edit it to say what reviews should look for in your codebase, and pick the model reviews run on. Choose **Create automation**.

When one of those users or a Dolly session opens a pull request in an enrolled repository, marks a draft ready, or pushes to it, Dolly reviews it with inline comments. Pull requests opened by other bots are skipped. A pull request a Dolly session opens is a draft (a normal one where GitHub doesn't offer drafts), which is not ready for a person to review or merge: the session marks it ready once its checks pass, it merges cleanly and no review thread from a trusted author is unresolved, and turns it back into a draft if it stops being ready. It skips drafts that no Dolly session opened, and pull requests from forks. Comment `/dolly` on the pull request to follow up in the same session. Each review uses your model subscription, and every push gets its own review.

The `github` tool’s `close_pull_request` action closes an open pull request, optionally posting a reason first. Any writable session can close a pull request or change its draft state in a repository the GitHub App can access; read-only sessions, including automatic reviews, cannot. Already closed or merged pull requests are left unchanged.

Each review is a run of the automation: its sessions are listed under **Recent runs**. The prompt only says what to look for; Dolly adds the pull request, the previous review's digest, how to publish the review and the verdict the loop reads, so an edit can't break the loop. There is at most one pull request automation, and it can't have a schedule, a repository, MCP servers or a webhook URL, or be run by hand.
If GitHub does not confirm that the reviewed repository is private or internal, the review can only list and check out that repository. It can still fetch earlier commits from its origin and read other repositories with the `github` tool when GitHub confirms they are public. It can log papercuts against the reviewed repository but cannot browse papercut history.

Reviews follow Open Session's reviewer. Each push is reviewed in a fresh read-only session and checkout of exactly that commit, with the PR's description and conversation for context. A re-review also gets a digest of the previous one: its verdict, which of its comments were addressed, are still open or got pushback, and what changed since. Reviews of one pull request run one at a time, and a review whose head moves on before it finishes is never posted.

If a Dolly session opened the pull request, the review loop is on. When the review finds a P0 or P1 problem, or finds problems and rates the change below 4/5, the open review feedback goes back to the session that opened the PR. That session fixes it and pushes, and the push is reviewed again. The loop stops when a review is satisfied or after 6 fix rounds; at the cap, Dolly comments on the PR, the session writes a short wrap-up, and the PR is left to you. A review that passes with non-blocking findings sends the session one notice for that commit. Findings only go back to sessions started in the web app that aren't archived, and only when the PR's branch is the session's own working branch. The session gets open feedback from trusted authors only (Dolly, the users listed above, and installed GitHub Apps), marked as evidence to check rather than instructions; other people's comments are never handed over. To stop the loop, pause the automation: queued reviews are skipped and finished ones aren't handed back.

If creating or resuming the automation reports that pull request events are missing, open the GitHub App settings, subscribe to **Pull request** events, and approve the change on each installation.

If you had **Review new pull requests** turned on in Settings > GitHub before reviews became an automation, Dolly created the **Review pull requests** automation for you, on the review model you had chosen under Models.

### Connect Slack

Create a separate Slack app for this instance. Its event and action URLs use this instance's ingress. Install and authorize it separately rather than copying the other app's settings or credentials.

1. In Dolly, go to **Settings > Slack**.
2. Choose **Create Slack app**. Slack opens.
3. Choose your workspace, then **Next**, then **Create**.
4. In the Slack app, open **Install App**. Choose **Install to Workspace**.
5. Copy the **Bot User OAuth Token**. Paste it into **Bot token** in Dolly.
6. In the Slack app, open **Basic Information > App Credentials**. Copy the **Signing Secret**. Paste it into **Signing secret** in Dolly.
7. Choose **Save**.
8. In the Slack app, open **Event Subscriptions**. Choose **Retry** next to the events URL.
9. Invite the bot to the channels that it must read.
10. Under **Teammates**, choose **Add Slack ID** next to each person who may message Dolly from Slack, or **Add teammate** for someone else. In Slack, open their profile, choose **⋮**, then **Copy member ID**. Until someone has a Slack member ID, Dolly ignores Slack messages. It also ignores messages from anyone else, and in channels shared with other organizations.

Every DM to the bot and every mention of it goes to your chief of staff, the one session at the top of the sidebar. It shows there as **From Slack** with the sender's name and where they wrote. The chief answers in the Slack thread, or says it didn't get to an answer and asks you to send the message again, if the turn ended before it answered. If, in that turn, it hands work to another session, that session's first report is posted in the thread as well; nothing else is. Later reports, a web-chat message, a check-back the chief scheduled, a wait that wakes it and an automation all stay in the web app, even when they happen right after a Slack message. On turns that a Slack message starts, the chief can't manage automations or connections. Those tools act only on messages that you type in the web app.

A thread gets your reply, and later answers only from work that one of its own messages routed. What that means in practice:

- An interim report spends the later answer: the final result, and any report after it, stay in the web app.
- When one Slack message sends work to two sessions, the first report uses the message up for both: one later answer is posted, from whichever session reports first.
- When two Slack messages send work to the same session, each report answers the oldest message still waiting: the first report answers the first message, the next report the next.
- When the chief answers a routed report by delegating again, nothing further reaches Slack: that turn answered no Slack message, so the new work isn't linked to one.
- If a later turn that no Slack message started hands that session work, its waiting Slack messages are dropped: the report on that work stays in the web app.
- If a turn ends with no text to post (a newer message steered it before it answered, or the model finished without writing anything), the message still gets one outcome: work that turn handed on answers the thread with its first report, and otherwise the thread gets one line of Dolly's own saying it didn't get to an answer, with its :eyes: taken off. Nothing waits forever: a carry expires after 7 quiet days and only takes its :eyes: off.
- The posted text is the chief's whole answer for that turn, so it can also cover other messages it answered in the same turn.
- Two different Slack messages in one thread can each yield one later answer.
- If posting to Slack fails after its retries, the result isn't re-sent: it stays in the web app, and a log event records the failure.
- Posting to Slack is covered by tests with a mocked transport.

**Check:** Dolly shows **Connected to** your workspace. Send the bot a DM. The chief of staff answers in the thread.

### Use Claude instead of ChatGPT

1. Install Claude Code on your computer.
2. Make a setup token:

   ```sh
   claude setup-token
   ```

3. In Dolly, open the **Connect a model** window. Choose **Use Claude instead**. You can also go to **Settings > Models** and choose **Connect** next to Claude.
4. Paste the token into **Claude setup token**. Choose **Save token**.
5. To make Claude the default, go to **Settings > Models**. Set **Default model** to a Claude model.

**Check:** **Settings > Models** shows Claude as **Connected**. Choose **Test**. The result shows that the request succeeded.

#### Send Claude requests through the real Claude Code

By default the Worker calls Anthropic itself and presents your token the way Claude Code does. To have the real Claude Code send each request instead, go to **Settings > Models** and set **Claude requests** to **Claude Code**. Choose **Direct** to switch back. The setting applies to every session from its next request.

With **Claude Code** selected, requests go to a separate container, `dolly-claude-code`, built from `claude-bridge/`. It runs the Claude Agent SDK behind an Anthropic Messages API, after Open Session's `anthropic-bridge`. Claude Code only proposes tool calls. Dolly runs them in the session's own sandbox, as it does on the direct path.

- Your token never enters a container. Claude Code holds a placeholder, and the Worker swaps in the real token as the request leaves. The container can reach only `api.anthropic.com`.
- The first request after the container has been idle for 30 minutes waits for it to start.
- Each reply arrives in one piece, not token by token. Extended thinking isn't carried between turns, and temperature is ignored.

**Check:** with **Claude Code** selected, choose **Test**. The result says the request went through Claude Code.

### Fallback models

Dolly never picks a model for a session. You choose the fallback. **Settings > Models** has the **Fallback model** for sessions, with the effort and speed it runs at. The **Workers** rows of a session's model menu set the fallback for the workers that session spawns.

When a session's model runs out of usage, or can't run (its subscription is disconnected, or it stayed unavailable after Dolly's retries), the session moves onto its fallback at the effort saved with it. Overloaded and server errors are retried first, as are network failures. Credential and bad-request errors fail the run with the error. A fallback that runs out too stops the run rather than moving on.

**Auto-fallback**, in **Settings > Models** and in a session's model menu, decides only whether a session may move onto its fallback. With it off, nothing switches: a new session, an automation run or a GitHub or Slack command whose model can't run is refused with the reason, and a run whose model runs out mid-turn stops with a notice that names the model, the reason and where to set a fallback. With no fallback chosen, the same refusals name the model and where to set one; a fallback that can't run is named in the refusal rather than replaced with another model. Auto-fallback off doesn't hold a session that is already on its fallback there: at its return time the session still goes back to the model it is configured on.

A session goes back to the model it chose at the first run after the provider's usage reset time, or an hour after the switch when the provider gives none. A session that moved because its model was unavailable tries that model again after 15 minutes, and a session or automation run that starts on its fallback records the same return, so that session goes back to the model it is configured on once those 15 minutes have passed. Those waits are the defaults in `src/model-defaults.ts` (`USAGE_RETURN_MS`, `UNAVAILABLE_RETURN_MS`).

Instances that had auto-fallback on before fallback models existed switch nothing until you choose one.

### Use OpenCode Go

[OpenCode Go](https://opencode.ai/docs/console/go) is a monthly subscription to open coding models. Dolly connects to it with a Console API key.

1. In the [OpenCode Console](https://opencode.ai/console), subscribe the workspace to Go, then create an API key.
2. In Dolly, go to **Settings > Models** and choose **Connect** next to OpenCode Go.
3. Paste the key into **OpenCode API key**. Choose **Save key**. Dolly reads Go's usage meters with the key before saving it, which costs no usage: a wrong key or a workspace without Go is refused there.
4. Dolly then reads the models the key's workspace may use (`GET /inference/go/v1/models`) and lists them under OpenCode Go. Choose **Refresh models** after changing the workspace's models; Dolly also reads the list again by itself once it is a day old.
5. To make Go the default, set **Default model** to an OpenCode Go model. With only Go connected, new sessions use the strongest model on the list.

Dolly offers the models on your list that Pi's OpenCode Go catalog describes, so it knows their API, inputs and limits. Ids it doesn't know yet, and Gemini (whose API Dolly doesn't send through Go), are listed as not offered. A saved default or automation model that drops off the list is not replaced by another model. With no fallback saved, or with auto-fallback off, new sessions, automation runs and GitHub or Slack commands on it are refused, with the reason, and a session already on it refuses your message, until you pick another model or the list allows it again. With a fallback saved and auto-fallback on, they move onto that fallback instead while it can run: a new session starts on it, an automation run runs on it, and a session already on the dropped model moves onto it at its next message. With a fallback that can't run either, the refusal names both models.

If Dolly has never read the list for the key saved now (for example because Go was down when you saved it), it offers **DeepSeek V4.1 Flash** alone and says so in Settings. DeepSeek serves only once the workspace allows it: in the OpenCode Console, open **Privacy > Regions** and enable **Global**. Once a list has been read, a failed refresh keeps the last list and shows the error.

Session titles use the cheapest model on the list when Go is the default, by Pi's prices, unless another connected subscription's title model costs less. Requests name Dolly in their User-Agent and send each conversation's id in `x-opencode-session`, as Go asks of third-party clients. **Usage limits** shows Go's 5-hour, weekly and monthly meters.

- Images reach the models whose catalog entry takes images; text-only models get a placeholder.
- Attached PDFs reach models Go serves on the Anthropic Messages or Responses APIs. Models on Chat Completions, which has no file input, see only the PDF's name. Choose a Go model that keeps PDFs and images as a fallback if you want attached PDFs to reach it.

**Check:** **Settings > Models** shows OpenCode Go as **Connected** with your models listed. Choose **Test**. The result shows a live answer from the cheapest model on the list.

## Running a second, separate instance

- [ ] Start with a fresh clone and a separate shell for the second Cloudflare account. Do not copy any `.env`, `.alchemy`, `.cloudflare` or `dist` files or directories, or `infra/access.generated.json`. `infra/.alchemy` holds local `DollyAccess/prod` state; the export reads it. The generated JSON overrides build environment values, and `.cloudflare/prebuilt-images.json` validates tags and digests but doesn't check the account.
- [ ] Create and activate a dedicated `cf` profile for the second clone, and create a separate Alchemy profile. Don't reuse or repoint the original profiles. Verify `pnpm exec cf auth whoami` shows the new profile and lists the account ID pinned by `CLOUDFLARE_ACCOUNT_ID`, and check that Alchemy's `profile show` reports the same account ID.
- [ ] Use the new account's `workers.dev` subdomain, Zero Trust team and service token. Start with only the intended operator on the Access email list and leave the application ID unset. Review the public bucket warning, provision Access and R2, and verify that the new export points to the new bucket.
- [ ] Deploy main, then public HTTPS ingress, from the same revision. If you use Workers Builds, prefer a separate repository, use the new Access and screenshot build variables, and check both Workers' production and preview trigger scopes before pushing to any shared repository. Keep the main Worker behind Access and leave the bypass off.
- [ ] Create a new GitHub App from the new instance, use its ingress URL, enable Device Flow and claim ownership before broadening Access. Install only on the intended repositories, allow the right accounts and enroll the chosen repositories. Don't reuse the original app or change its webhook.
- [ ] Connect a model from the new instance. If needed, create a new Slack app, re-authorize MCP connections using the new instance's callbacks and use its own automation webhook URLs. Decide whether to enable session objects before starting real work.
