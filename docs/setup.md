# Set up Dolly

This guide takes you from a fresh clone to your first agent session.

## 1. What you need

1. Node.js 24.
2. pnpm 12.
3. Docker. Docker must be running when you deploy.
4. A Cloudflare account on the Workers Paid plan, with R2 turned on.
5. A Cloudflare Zero Trust organization. The free plan is sufficient.

**Check:** these commands show a version and do not fail:

```sh
node --version
pnpm --version
docker info
```

## 2. Install and log in to Cloudflare

1. Clone the repository and go into it.
2. Install the dependencies:

   ```sh
   pnpm install --frozen-lockfile
   ```

3. Log in to Cloudflare. A browser window opens. Approve the login there.

   ```sh
   pnpm exec cf auth login
   ```

**Check:** this command shows your account:

```sh
pnpm exec cf auth whoami
```

## 3. Set up Cloudflare Access

1. In the Zero Trust dashboard, go to **Access > Service Auth**. Create a service token.
2. Copy the example file:

   ```sh
   cp infra/.env.example infra/.env
   ```

3. Open `infra/.env` and set these values:
   - `DOLLY_ACCESS_HOSTNAME`: the address of the main Worker, `dolly.<your-subdomain>.workers.dev`. Your `workers.dev` subdomain is on the **Workers & Pages** page of the dashboard.
   - `DOLLY_ACCESS_TEAM_DOMAIN`: your Zero Trust team domain, `<your-team>.cloudflareaccess.com`.
   - `DOLLY_ACCESS_EMAILS`: the email addresses that can open Dolly, separated by commas.
   - `DOLLY_ACCESS_SERVICE_TOKEN_ID`: the ID of the service token from step 1. Use the UUID, not the client ID.
   - `DOLLY_ACCESS_APPLICATION_ID`: leave this commented out, unless you already have an Access application for this hostname. Then set it to that application's UUID.
4. Show the changes before you make them:

   ```sh
   pnpm access:plan
   ```

   The first time, the command asks how to log in to Cloudflare. Choose the browser login, then choose your account.

5. Make the changes:

   ```sh
   pnpm access:deploy
   ```

**Check:** the last line of the output is `Exported Access settings for <your hostname>; redeploy the main Worker.` The file `infra/access.generated.json` exists.

## 4. Deploy the Workers

1. Make sure that Docker is running. If your Cloudflare login has more than one account, set `CLOUDFLARE_ACCOUNT_ID` to the one to deploy to.
2. Deploy the main Worker:

   ```sh
   pnpm run deploy
   ```

   The deploy tags each container image with a hash of its inputs (`Dockerfile` and `container/` for the sandbox, `claude-bridge/` for Claude Code, listed in `scripts/container-images.ts`). It builds and pushes an image to your account's registry only when that tag isn't there yet, then deploys the Worker referencing the digest each tag points to (Cloudflare prepares only digest-pinned images), so a deploy that changes neither image skips Docker. To rebuild both anyway, for example to pick up patched base images and apt packages, bump `revision` in that file and let Workers Builds deploy it: its runner starts without Docker's cache, so it pulls the base images afresh. To publish the bump from your own machine instead, first clear what Docker would reuse, with `docker builder prune --all` and a `docker pull` of each image in the Dockerfiles' `FROM` lines.

3. Deploy the ingress Worker. It receives events from GitHub and Slack, and carries the WebSockets of pages that the `preview` tool screenshots. Deploy it again whenever you update Dolly, after the main Worker.

   ```sh
   pnpm --dir ingress run deploy
   ```

4. Write down the ingress Worker URL from the output. You need it in step 5.

**Check:** open `https://<DOLLY_ACCESS_HOSTNAME>`. The Cloudflare Access login page opens. Enter one of the emails from `DOLLY_ACCESS_EMAILS`, then enter the code that you get by email. The **Set up dolly** page opens.

### Optional: deploy on push with Workers Builds

To redeploy on every push to `main`, connect both Workers to the repository in Workers Builds, with root directory `/` and branch `main`:

| Worker          | Build command | Deploy command                  |
| --------------- | ------------- | ------------------------------- |
| `dolly`         | (empty)       | `pnpm run deploy`               |
| `dolly-ingress` | (empty)       | `pnpm --dir ingress run deploy` |

The build's own API token already has the Containers access the deploy needs, so it needs no extra secret. The first build after an image's inputs change builds and pushes it (about a minute per image); later builds find the tag in the registry and skip both.

`infra/access.generated.json` is never committed, so give the `dolly` build the values from that file as build variables: `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN` and, if set, `PR_SCREENSHOTS_URL`. A Workers Builds deploy without them fails instead of deploying with Access unconfigured.

## 5. First-run setup in the browser

Do these steps on your Dolly page.

### Create the GitHub App

1. Choose **Personal account** or **Organization**.
2. Enter your GitHub username or the organization name.
3. Make sure that **Ingress URL** is the ingress Worker URL from step 4.
4. Choose **Create GitHub App**. GitHub opens.
5. On GitHub, create the app.

**Check:** GitHub sends you back to Dolly. The **Sign in to dolly** page opens.

### Turn on device flow

1. Choose the **its settings** link on the sign-in page. The GitHub App settings open.
2. Select **Enable Device Flow**, then save.

### Sign in

1. Choose **Sign in with GitHub**. Dolly shows a code.
2. Choose **Open GitHub**. Enter the code and authorize the app.
3. Go back to Dolly.

The first GitHub account that signs in owns this Dolly.

**Check:** the **Get dolly ready** checklist opens.

### Connect ChatGPT or Claude

1. On **Connect a model**, choose **Connect**.
2. Choose **Sign in with ChatGPT**, then **Open ChatGPT**.
3. Approve Dolly in ChatGPT. ChatGPT then opens a page that does not load.
4. Copy the full address of that page. Paste it into Dolly and choose **Connect**.

**Codex** in **Settings → Models** is a second way onto the same ChatGPT plan: the sign-in the
Codex CLI uses. Choose **Sign in** next to Codex, open `auth.openai.com/codex/device`, enter the
code Dolly shows and approve it. Codex is stored as its own credential, so both sign-ins can be
connected at once; a **ChatGPT models use** choice appears when they are, and it defaults to
**Sign in with ChatGPT**. OpenAI has been observed to reject Codex requests that come from a
Cloudflare Worker, so **Sign in with ChatGPT** remains the supported way to connect ChatGPT.

To use Claude instead, see [step 7](#7-optional-use-claude-instead-of-chatgpt).

**Check:** **Connect a model** shows a check mark.

### Install the GitHub App

1. On **Install the GitHub App**, choose **Install**. GitHub opens.
2. Choose the accounts and repositories that Dolly can use.
3. Go back to Dolly.
4. On **Allow accounts**, choose **Allow** for each account.

**Check:** **Install the GitHub App** and **Allow accounts** show check marks.

### Choose repositories

1. On **Enroll repositories**, choose **Choose**.
2. Choose **Enroll** next to each repository that you want to use.

**Check:** go back to the main page. The checklist is gone, and you see **New session**. Choose it, pick a repository and send a prompt. This is your first agent session.

### Optional: review new pull requests

Automatic reviews are an automation, after Open Session's `github-pr-review` recipe.

1. Go to **Settings > GitHub**. Under **Who can run /dolly commands**, list the GitHub users whose pull requests Dolly reviews, then choose **Save**.
2. Go to **Settings > Automations** and choose **New automation**.
3. Pick the **Review pull requests** recipe. Its prompt is Open Session's review instructions: edit it to say what reviews should look for in your codebase, and pick the model reviews run on. Choose **Create automation**.

When one of those users or a Dolly session opens a pull request in an enrolled repository, marks a draft ready, or pushes to it, Dolly reviews it with inline comments. Pull requests opened by other bots are skipped. A pull request a Dolly session opens is a draft (a normal one where GitHub doesn't offer drafts), which is not ready for a person to review or merge: the session marks it ready once its checks pass, it merges cleanly and no review thread from a trusted author is unresolved, and turns it back into a draft if it stops being ready. It skips drafts that no Dolly session opened, and pull requests from forks. Comment `/dolly` on the pull request to follow up in the same session. Each review uses your model subscription, and every push gets its own review.

Each review is a run of the automation: its sessions are listed under **Recent runs**. The prompt only says what to look for; Dolly adds the pull request, the previous review's digest, how to publish the review and the verdict the loop reads, so an edit can't break the loop. There is at most one pull request automation, and it can't have a schedule, a repository, MCP servers or a webhook URL, or be run by hand.

Reviews follow Open Session's reviewer. Each push is reviewed in a fresh read-only session and checkout of exactly that commit, with the PR's description and conversation for context. A re-review also gets a digest of the previous one: its verdict, which of its comments were addressed, are still open or got pushback, and what changed since. Reviews of one pull request run one at a time, and a review whose head moves on before it finishes is never posted.

If a Dolly session opened the pull request, the review loop is on. When the review finds a P0 or P1 problem, or finds problems and rates the change below 4/5, the open review feedback goes back to the session that opened the PR. That session fixes it and pushes, and the push is reviewed again. The loop stops when a review is satisfied or after 6 fix rounds; at the cap, Dolly comments on the PR, the session writes a short wrap-up, and the PR is left to you. A review that passes with non-blocking findings sends the session one notice for that commit. Findings only go back to sessions started in the web app that aren't archived, and only when the PR's branch is the session's own working branch. The session gets open feedback from trusted authors only (Dolly, the users listed above, and installed GitHub Apps), marked as evidence to check rather than instructions; other people's comments are never handed over. To stop the loop, pause the automation: queued reviews are skipped and finished ones aren't handed back.

If creating or resuming the automation reports that pull request events are missing, open the GitHub App settings, subscribe to **Pull request** events, and approve the change on each installation.

If you had **Review new pull requests** turned on in Settings > GitHub before reviews became an automation, Dolly created the **Review pull requests** automation for you, on the review model you had chosen under Models.

## 6. Optional: connect Slack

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

## 7. Optional: use Claude instead of ChatGPT

1. Install Claude Code on your computer.
2. Make a setup token:

   ```sh
   claude setup-token
   ```

3. In Dolly, open the **Connect a model** window. Choose **Use Claude instead**. You can also go to **Settings > Models** and choose **Connect** next to Claude.
4. Paste the token into **Claude setup token**. Choose **Save token**.
5. To make Claude the default, go to **Settings > Models**. Set **Default model** to a Claude model.

**Check:** **Settings > Models** shows Claude as **Connected**. Choose **Test**. The result shows that the request succeeded.

### Optional: send Claude requests through the real Claude Code

By default the Worker calls Anthropic itself and presents your token the way Claude Code does. To have the real Claude Code send each request instead, go to **Settings > Models** and set **Claude requests** to **Claude Code**. Choose **Direct** to switch back. The setting applies to every session from its next request.

With **Claude Code** selected, requests go to a separate container, `dolly-claude-code`, built from `claude-bridge/`. It runs the Claude Agent SDK behind an Anthropic Messages API, after Open Session's `anthropic-bridge`. Claude Code only proposes tool calls. Dolly runs them in the session's own sandbox, as it does on the direct path.

- Your token never enters a container. Claude Code holds a placeholder, and the Worker swaps in the real token as the request leaves. The container can reach only `api.anthropic.com`.
- The first request after the container has been idle for 30 minutes waits for it to start.
- Each reply arrives in one piece, not token by token. Extended thinking isn't carried between turns, and temperature is ignored.

**Check:** with **Claude Code** selected, choose **Test**. The result says the request went through Claude Code.

## 8. Fallback models

Dolly never picks a model for a session. You choose the fallback. **Settings > Models** has the **Fallback model** for sessions, with the effort and speed it runs at. The **Workers** rows of a session's model menu set the fallback for the workers that session spawns.

When a session's model runs out of usage, or can't run (its subscription is disconnected, or it stayed unavailable after Dolly's retries), the session moves onto its fallback at the effort saved with it. Overloaded and server errors are retried first, as are network failures. Credential and bad-request errors fail the run with the error. A fallback that runs out too stops the run rather than moving on.

**Auto-fallback**, in **Settings > Models** and in a session's model menu, decides only whether a session may move onto its fallback. With it off, nothing switches: a new session, an automation run or a GitHub or Slack command whose model can't run is refused with the reason, and a run whose model runs out mid-turn stops with a notice that names the model, the reason and where to set a fallback. With no fallback chosen, the same refusals name the model and where to set one; a fallback that can't run is named in the refusal rather than replaced with another model. Auto-fallback off doesn't hold a session that is already on its fallback there: at its return time the session still goes back to the model it is configured on.

A session goes back to the model it chose at the first run after the provider's usage reset time, or an hour after the switch when the provider gives none. A session that moved because its model was unavailable tries that model again after 15 minutes, and a session or automation run that starts on its fallback records the same return, so that session goes back to the model it is configured on once those 15 minutes have passed. Those waits are the defaults in `src/model-defaults.ts` (`USAGE_RETURN_MS`, `UNAVAILABLE_RETURN_MS`).

Instances that had auto-fallback on before fallback models existed switch nothing until you choose one.

## 9. Optional: use OpenCode Go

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
