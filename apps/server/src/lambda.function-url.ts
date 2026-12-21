/**
 * The event a Lambda function URL delivers (payload format 2.0) and the result
 * it expects back. Only the fields this server reads are typed.
 */
export interface FunctionUrlEvent {
  version: '2.0';
  rawPath: string;
  rawQueryString?: string;
  cookies?: string[];
  headers?: Record<string, string | undefined>;
  requestContext: {
    domainName: string;
    http: { method: string; sourceIp: string };
  };
  body?: string;
  isBase64Encoded?: boolean;
}

export interface FunctionUrlResult {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
  isBase64Encoded: boolean;
}

const TEXTUAL_CONTENT_TYPE =
  /^(text\/|application\/(json|[\w.+-]*\+json|javascript|x-www-form-urlencoded|xml))/i;

/** The event as the Request the HTTP handler takes. */
export const requestFromFunctionUrlEvent = (
  event: FunctionUrlEvent
): Request => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) {
      headers.set(name, value);
    }
  }
  if (event.cookies?.length) {
    headers.set('cookie', event.cookies.join('; '));
  }
  const host = headers.get('host') ?? event.requestContext.domainName;
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const method = event.requestContext.http.method.toUpperCase();
  const hasBody =
    event.body !== undefined && method !== 'GET' && method !== 'HEAD';
  return new Request(`https://${host}${event.rawPath}${query}`, {
    method,
    headers,
    body: hasBody
      ? event.isBase64Encoded
        ? Buffer.from(event.body as string, 'base64')
        : event.body
      : undefined,
  });
};

/** A JSON-RPC method or tool name: an identifier, never free text. */
const IDENTIFIER = /^[\w./-]{1,64}$/;

/**
 * What to name a request by in the log: its method and path and, for a
 * JSON-RPC call, its method and, for a tool call, the tool. Only values shaped
 * like identifiers are taken, so a person's text never lands in the log, and
 * never the arguments.
 */
export const describeFunctionUrlRequest = (
  event: FunctionUrlEvent
): Record<string, string> => {
  const described: Record<string, string> = {
    method: event.requestContext.http.method.toUpperCase(),
    path: event.rawPath,
  };
  if (event.body === undefined) {
    return described;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      event.isBase64Encoded
        ? Buffer.from(event.body, 'base64').toString('utf8')
        : event.body
    );
  } catch {
    // Not JSON: the method and path are all there is to say.
    return described;
  }
  const message = (Array.isArray(parsed) ? parsed[0] : parsed) as {
    jsonrpc?: unknown;
    method?: unknown;
    params?: { name?: unknown } | null;
  } | null;
  if (
    message?.jsonrpc !== '2.0' ||
    typeof message.method !== 'string' ||
    !IDENTIFIER.test(message.method)
  ) {
    return described;
  }
  described.rpc_method = message.method;
  const tool = message.params?.name;
  if (
    message.method === 'tools/call' &&
    typeof tool === 'string' &&
    IDENTIFIER.test(tool)
  ) {
    described.tool = tool;
  }
  return described;
};

/**
 * The whole response, read to its end, as the result a function URL returns.
 * Reading to the end is what makes an SSE answer to a POST fit here: the
 * stream closes once the last JSON-RPC response is written, so the body is a
 * finite, valid event stream.
 */
export const functionUrlResultFromResponse = async (
  response: Response
): Promise<FunctionUrlResult> => {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') {
      headers[name] = value;
    }
  });
  const cookies = response.headers.getSetCookie();
  const contentType = response.headers.get('content-type') ?? '';
  const bytes = new Uint8Array(await response.arrayBuffer());
  const textual =
    bytes.byteLength === 0 || TEXTUAL_CONTENT_TYPE.test(contentType);
  return {
    statusCode: response.status,
    headers,
    ...(cookies.length > 0 ? { cookies } : {}),
    body: textual
      ? new TextDecoder().decode(bytes)
      : Buffer.from(bytes).toString('base64'),
    isBase64Encoded: !textual,
  };
};
