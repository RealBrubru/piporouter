import { OPENAI_DIRECT_MAX_RESPONSE_BYTES } from "../config/runtimeConfig.js";

export class OpenAiResponsePolicyError extends Error {}

export async function fetchIdentityResponse(fetch, url, options, maxBytes = OPENAI_DIRECT_MAX_RESPONSE_BYTES) {
  const { DecoratorHandler } = await import("undici");
  const headers = new Headers(options.headers);
  headers.set("accept-encoding", "identity");

  // Inspect the wire response before fetch sees its headers and constructs decoders.
  const dispatcher = options.dispatcher.compose(dispatch => (request, handler) => {
    return dispatch(request, new class extends DecoratorHandler {
      onResponseStart(controller, status, responseHeaders, statusText) {
        if (status >= 300 && status < 400 && responseHeaders.location !== undefined) {
          controller.abort(new OpenAiResponsePolicyError("OpenAI response redirects are disabled"));
          return;
        }
        const encoding = responseHeaders["content-encoding"];
        if (encoding !== undefined && (typeof encoding !== "string" || encoding.trim().toLowerCase() !== "identity")) {
          controller.abort(new OpenAiResponsePolicyError("Unexpected OpenAI response encoding"));
          return;
        }
        if (Number(responseHeaders["content-length"]) > maxBytes) {
          controller.abort(new OpenAiResponsePolicyError("OpenAI response exceeds size limit"));
          return;
        }
        return super.onResponseStart(controller, status, responseHeaders, statusText);
      }
    }(handler));
  });
  const response = await fetch(url, { ...options, headers, dispatcher, redirect: "error" });
  if (response.redirected) throw new OpenAiResponsePolicyError("OpenAI response redirects are disabled");
  if (!response.body) return response;

  // Defer consumption until the caller reads this response. Retry paths may
  // discard an error body without reading its usage or reporting it as measured.
  let reader;
  let bytes = 0;
  const body = new ReadableStream({
    async pull(controller) {
      reader ??= response.body.getReader();
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        const error = new OpenAiResponsePolicyError("OpenAI response exceeds size limit");
        controller.error(error);
        await reader.cancel(error).catch(() => {});
        return;
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader ? reader.cancel(reason) : response.body.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, response);
}
