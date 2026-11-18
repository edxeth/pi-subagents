import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { assert } from "./node.ts";

export async function offlineEndpoint(t: TestContext, stayOffline?: string) {
	const requests: string[] = [];

	const server = createServer((request, response) => {
		requests.push(`${request.method ?? ""} ${request.url ?? ""}`);
		response.writeHead(503).end();
	});

	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());

	if (stayOffline !== undefined)
		t.after(() => assert.deepEqual(requests, [], `${stayOffline} sent a model request that should not leave the test`));
	const address = server.address();
	assert.ok(address !== null && address instanceof Object, "the offline endpoint listens on a TCP port");

	return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}
