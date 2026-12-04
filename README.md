# Aero

Aero is a self-service lab for webhook delivery on Cloudflare. Describe a temporary queue in chat, approve the resource plan, and verify how a test consumer handles successful, transiently failing, and permanently failing events.

[Open the hosted lab](https://cf-ai-aero.shamsuddeenks.workers.dev/)

The reviewer uses **Simulation** by default. Workers AI still interprets the request, and Cloudflare Workflows and Durable Objects still run the state machine. Queue creation and delivery are simulated in that mode. **Live Cloudflare** uses real queues and requires an operator key.

## Try it

1. Open the lab and use the order webhooks example, or ask for a queue with a workload name, retry count, and lifetime. Try omitting the lifetime so the agent has to ask.
2. Review the primary queue, dead-letter queue, retry count, and expiry. Select **Demonstrate a lost provisioning response**, then approve.
3. In the run timeline, confirm that provisioning resumes and reuses the primary queue.
4. Run **Succeed** and **Always fail**. With two retries, the failing event gets three attempts total. In Live Cloudflare the lab matches the event ID against a message read from the actual dead-letter queue.
5. Select **Tear down** to verify cleanup immediately, or allow the sandbox to expire.

## Architecture

```text
Browser -> Worker API -> LabAgent (Durable Object + SQLite) -> Workers AI
                                  |
                              approve revision
                                  |
                         Cloudflare Workflow
                                  |
             create queues -> attach consumer -> verify -> remove
                                  |
          test event -> primary queue -> Worker consumer -> dead-letter queue
```

- **Conversation and policy.** Llama 3.3 extracts a candidate update. If its response fails, Aero makes one fallback call to Llama 3.1 on Workers AI. TypeScript validates the resulting fields and creates a resource plan from a fixed template. The chat route has no provider mutation. The model sees no operator credential.
- **Approval and memory.** The browser's opaque cookie selects an isolated Agent. SQLite stores the bounded conversation, draft, approved revision, resource IDs, and timeline. An approval authorizes a specific revision. Repeated approvals refer to the same Workflow ID.
- **Reconciliation.** Names include an unguessable revision ID. The Workflow first checks for collisions, records a write intent before creation, and uses the same name on retry. A response lost after creation can be recovered by looking up the reserved name. The consumer's script, retry count, and dead-letter target are checked before the run becomes ready.
- **Delivery evidence.** Three fixed test cases use synthetic events with correlation IDs. The consumer records attempts and requests redelivery for intentional failures. Dead-letter status requires a matching record from Cloudflare in live mode.
- **Cleanup.** The Workflow waits for expiry or a teardown request. It removes the primary queue first, then the dead-letter queue, and checks for absence. A terminal cleanup error appears in the timeline with the resource IDs for inspection.

The lab supports one active sandbox per session, zero to three additional retries, and a lifetime of two to 120 minutes. It uses a shared fixture consumer and account-scoped Queues credentials. Run the live adapter in a dedicated test account or one reserved for the lab. The test payload includes only internally generated identifiers and an allowed scenario. Account-wide quotas and a multi-user authorization model are outside this demo's scope.

## Build and deploy

Requires Node.js 22.19+ and a Cloudflare account with Workers AI. The project uses TypeScript for Cloudflare's native Agent and Workflow bindings.

```sh
npm ci
npm run check
npx wrangler login
npm run deploy
```

Wrangler provisions the bindings from [wrangler.jsonc](wrangler.jsonc). If deploying through Workers Builds, import the repository, keep the Worker name `cf-ai-aero`, and deploy with `npm run deploy`.

For local runtime development use `npm run dev` after signing in. Wrangler connects the Workers AI binding to Cloudflare. The integration test substitutes a deterministic model fixture and runs the Agent and Workflow locally without account credentials.

### Enable Live Cloudflare

Create a Cloudflare API token scoped to the sandbox account with **Queues Edit**. Then set these Worker secrets with `npx wrangler secret put <NAME>` or in the Worker dashboard.

| Name | Value |
|---|---|
| `AERO_ACCOUNT_ID` | Sandbox Cloudflare account ID |
| `AERO_QUEUES_TOKEN` | Account-scoped Queues Edit API token |
| `AERO_OPERATOR_KEY` | Independently generated, high-entropy key used by the lab operator |

Enter the operator key under **Operator access** and select live mode before approving. The deployment script name must match `AERO_CONSUMER_SCRIPT` in Wrangler's configuration.

## Verification

```sh
npm run check
npm run test:integration
npm run deploy -- --dry-run --outdir .wrangler/build
AERO_URL=https://your-lab.workers.dev node scripts/smoke.mjs
```

Add `--live` to the smoke command with `AERO_OPERATOR_KEY` set in the environment. The smoke verifies a multi-turn request, stale and concurrent approvals, a lost provisioning response, successful delivery, actual dead-letter matching when live, and teardown. It uses its own browser-session equivalent and synthetic events.

## Assignment

Workers AI supplies the LLM. Cloudflare Agents and Workflows coordinate the run. The browser chat uses Worker Static Assets. Agent SQLite persists conversation and operational state. The [prompt history](PROMPTS.md) records the user prompts used to design and build the project.
