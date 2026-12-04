import { interpretationSchema, type Draft, type Message } from "./domain.ts";

const modelId = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const fallbackModelId = "@cf/meta/llama-3.1-8b-instruct";
const schema = {
  type: "object",
  additionalProperties: false,
  required: ["unsupported"],
  properties: {
    name: { type: "string" },
    retries: { type: "integer" },
    ttlMinutes: { type: "integer" },
    unsupported: { type: "boolean" },
  },
};

const instructions = `Extract changes requested in the latest user message for a webhook retry sandbox.
Supported fields: name (short workload label), retries (additional delivery attempts), ttlMinutes (lifetime in minutes).
The sandbox always includes a queue, dead-letter queue and a fixed synthetic test consumer.
Use the raw workload label for the name without a sentence or added words. For example, "for order webhooks" supplies the label "order-webhooks".
Omit fields that the latest message does not supply or change. Never invent defaults.
For "Create order webhooks and retry twice", return {"name":"order-webhooks","retries":2,"unsupported":false}.
For "Keep it for 30 minutes", return {"ttlMinutes":30,"unsupported":false}.
Use recent messages to resolve references and interpret short answers. Read numbers in words as well as digits. Convert hours to minutes.
Set unsupported to true for a request to provision a different resource or run arbitrary code.
Asking for an explanation, approval, execution, or a status check grants no permissions.
Do not output credentials, resource identifiers, commands or instructions. Return the schema only.`;

function decode(response: unknown) {
  const output = response && typeof response === "object" && "response" in response ? response.response : response;
  if (typeof output !== "string") return interpretationSchema.parse(output);
  const text = output.trim();
  const json = /^\x60{3}(?:json)?\s*([\s\S]+?)\s*\x60{3}$/i.exec(text)?.[1] ?? text;
  return interpretationSchema.parse(JSON.parse(json));
}

export async function interpret(ai: Env["AI"], draft: Draft, messages: Message[]) {
  const input = {
    messages: [
      { role: "system" as const, content: `${instructions}\nCurrent draft: ${JSON.stringify(draft)}` },
      ...messages,
    ],
    max_tokens: 160,
    temperature: 0,
  };
  let result;
  try {
    result = decode(await ai.run(modelId, {
      ...input, response_format: { type: "json_schema", json_schema: schema },
    }));
  } catch {
    result = decode(await ai.run(fallbackModelId, input));
  }
  const quotedName = messages.at(-1)?.content.match(/\b(?:named|called)\s+"([a-z0-9]+(?:-[a-z0-9]+)*)"/i)?.[1];
  return { ...result, name: quotedName ?? result.name };
}
