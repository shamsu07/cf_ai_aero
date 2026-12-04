import { WorkerEntrypoint } from "cloudflare:workers";

export default class FixtureModel extends WorkerEntrypoint {
  fetch() {
    return new Response(null, { status: 404 });
  }

  run(model, { messages, response_format }) {
    const input = messages.at(-1).content;
    if (input.includes("smoke orders") && response_format?.type === "json_schema") {
      return { response: "Invalid structured output" };
    }
    if (model === "@cf/meta/llama-3.1-8b-instruct") {
      return { response: "\x60\x60\x60json\n{\"name\":\"smoke-orders\",\"retries\":2}\n\x60\x60\x60" };
    }
    if (model !== "@cf/meta/llama-3.3-70b-instruct-fp8-fast") throw new Error("Unexpected model");
    const minutes = input.match(/(\d+) minutes/);
    return {
      response: {
        name: input.includes("smoke orders") ? "smoke-orders" : input.includes("order-webhooks") ? "The name is set to order-webhooks" : null,
        retries: input.includes("twice") || input.includes("retries to 2") ? 2 : null,
        ...(minutes ? { ttlMinutes: Number(minutes[1]) } : {}),
        unsupported: false,
      },
    };
  }
}
