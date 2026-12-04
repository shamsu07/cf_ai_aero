# AI-assisted development prompt history

The project was designed and implemented with Codex. The user prompts below are in chronological order. Local workspace instructions and tool-generated results are omitted.

## Assignment and initial idea

> I was applying to this job [https://job-boards.greenhouse.io/cloudflare/jobs/8212060?gh_jid=8212060](https://job-boards.greenhouse.io/cloudflare/jobs/8212060?gh_jid=8212060)
>
> and below it showed this:
>
> Optional Assignment: Please share GitHub repo URL for the project here
>
> We plan to fast track candidates who complete an assignment to build a type of AI-powered application([https://agents.cloudflare.com/](https://agents.cloudflare.com/)) on Cloudflare. An AI-powered application should include the following components:
>
> - LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice
> - Workflow / coordination (recommend using Workflows, Workers or Durable Objects)
> - User input via chat or voice (recommend using Pages or Realtime)
> - Memory or state
>
> Find additional documentation here([https://developers.cloudflare.com/agents/](https://developers.cloudflare.com/agents/))
>
> Note: AI-assisted coding is encouraged, but you have to submit prompt history.
>
> So I decided to build a project using cloudflare agents, the project is an infra project where we build a conversational infra provision AI. This is a basic idea, but I need you to refine it, elevate it and let it demonstrate my engineering quality.

Codex proposed a narrow provisioning product around an approved, short-lived QA deployment.

## Name

> why did you chose the name aero?

## Scope review

> still feels basic. Is this enough?

Codex proposed switching the first workload to a temporary webhook queue with delivery verification. The resulting design exercises two independent failure paths. Provisioning can recover after a partial write, and a failed workload event can be verified in a dead-letter queue.

## Implementation request

> Okay build this. I have connected my github to cloudflare, its open in chrome.
>
> If there are codes in this project keep a clean github commit history(from myself as author with short commit messages), proper README.md etc. The code should be clean and should display my engineering skills. Use python as language if needed. Go throguh cloudflare docs for more info.
>
> Let me know once this done.

## Deployment and verification

> give me step by step instruction on what to do or tell what to authorize once you have done rest of the steps so I can approve

> I clicked deploy, you can check now

The user initiated the Cloudflare build. Codex aligned the Wrangler project and consumer names with the Worker selected in the dashboard and verified the hosted simulation with Workers AI.
