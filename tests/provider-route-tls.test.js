import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request as httpsRequest } from "node:https";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { percentile } from "../bin/benchmarks/metrics.js";
import { attestProviderRoute, parseProviderRoutes, ROUTE_ADAPTER, startProviderRouteGateway } from "../lib/provider-route.js";
import { makeLoopbackCertificate } from "./fixtures/provider-route-loopback-certificate.js";

const { key, cert } = makeLoopbackCertificate();
const eventStream = 'data: {"fixture":true}\n\ndata: [DONE]\n\n';

async function tlsFixture(t, respond = (request, reply) => {
  request.resume();
  reply.writeHead(200, { "content-type": "text/event-stream" });
  reply.end(eventStream);
}) {
  const server = createServer({ key, cert }, respond);
  const sockets = new Set();
  const clientSockets = new Set();
  let connectionsStarted = 0;
  let handshakes = 0;
  let requests = 0;
  server.on("connection", socket => {
    connectionsStarted += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("secureConnection", () => { handshakes += 1; });
  server.on("request", () => { requests += 1; });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  return { origin: `https://127.0.0.1:${server.address().port}`, server, sockets, clientSockets, connectionsStarted: () => connectionsStarted,
    stats: () => ({ handshakes, requests }) };
}

async function fixtureGateway(t, fixture, tls = { ca: cert }, routeOverrides = {}) {
  const policy = { provider: "fixture", model: "fixture-model", adapter: ROUTE_ADAPTER, origin: fixture.origin,
    ...routeOverrides };
  const routes = parseProviderRoutes(JSON.stringify([policy]));
  const route = attestProviderRoute(routes, policy, null, { provider: { [policy.provider]: {
    npm: ROUTE_ADAPTER, options: { baseURL: fixture.origin + "/v1" },
    models: { [policy.model]: { name: policy.model } },
  } } });
  const gateway = await startProviderRouteGateway(route, {
    request: (endpoint, options, reply) => {
      const upstream = httpsRequest(endpoint, { ...options, ...tls }, reply);
      upstream.once("socket", socket => {
        if (fixture.clientSockets.has(socket)) return;
        fixture.clientSockets.add(socket);
        socket.once("close", () => fixture.clientSockets.delete(socket));
      });
      return upstream;
    },
    readEnv: name => `fixture-${name.toLowerCase()}`,
    profileId: policy.apiKeyProfile || "",
  });
  t.after(() => gateway.close());
  return gateway;
}

function post(gateway, { model = "fixture-model", authorization = gateway.token, signal } = {}) {
  return fetch(gateway.baseURL + "/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${authorization}` },
    body: JSON.stringify({ model, messages: [], stream: true }),
    signal,
  });
}

async function sampleSequentialRequests(pooled) {
  const cleanups = [];
  const context = { after(fn) { cleanups.unshift(fn); } };
  try {
    const fixture = await tlsFixture(context);
    let peakSockets = 0;
    fixture.server.on("connection", () => { peakSockets = Math.max(peakSockets, fixture.sockets.size); });
    const gateway = await fixtureGateway(context, fixture, pooled ? { ca: cert } : { ca: cert, agent: false });
    const ttfb = [];
    const latency = [];
    for (let index = 0; index < 8; index += 1) {
      const start = performance.now();
      const response = await post(gateway);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/event-stream");
      const reader = response.body.getReader();
      const first = await reader.read();
      ttfb.push(performance.now() - start);
      assert.equal(first.done, false);
      const bytes = [Buffer.from(first.value)];
      for (let part = await reader.read(); !part.done; part = await reader.read()) bytes.push(Buffer.from(part.value));
      latency.push(performance.now() - start);
      assert.equal(Buffer.concat(bytes).toString(), eventStream);
    }
    assert.deepEqual(fixture.stats(), { handshakes: pooled ? 1 : 8, requests: 8 });
    assert.deepEqual(gateway.evidence(), { provider: "fixture", model: "fixture-model", adapter: ROUTE_ADAPTER,
      origin: fixture.origin, sent: 8, accepted: 8, blocked: "" });
    return { ttfb, latency, peakSockets, tlsHandshakesPerJob: fixture.stats().handshakes };
  } finally {
    for (const fn of cleanups) await fn();
  }
}

test("eight sequential gateway requests share one authenticated TLS connection", { timeout: 30_000 }, async t => {
  // Warm up both paths and balance their order in timed CI samples.
  await sampleSequentialRequests(false);
  await sampleSequentialRequests(true);
  if (process.env.BRIDGE_BENCHMARK_PROVIDER_TLS !== "1") return;

  const baseline = [];
  const pooled = [];
  for (let repetition = 0; repetition < 10; repetition += 1) {
    baseline.push(await sampleSequentialRequests(false));
    pooled.push(await sampleSequentialRequests(true));
    pooled.push(await sampleSequentialRequests(true));
    baseline.push(await sampleSequentialRequests(false));
  }
  for (const [mode, samples] of [["one-shot", baseline], ["keep-alive", pooled]]) {
    const summary = {
      mode, platform: process.platform, node: process.version, jobs: samples.length,
      tlsHandshakesPerJob: samples[0].tlsHandshakesPerJob,
      peakSockets: Math.max(...samples.map(item => item.peakSockets)),
    };
    for (const field of ["ttfb", "latency"]) {
      const values = samples.flatMap(job => job[field]);
      summary[field] = { p50Ms: +percentile(values, 0.5).toFixed(2), p95Ms: +percentile(values, 0.95).toFixed(2) };
    }
    t.diagnostic(JSON.stringify(summary));
  }
});

const deadline = { timeout: 10_000 };

async function completeStream(gateway) {
  const response = await post(gateway);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), eventStream);
}

function socketClosed(socket) {
  return socket.destroyed ? Promise.resolve() : once(socket, "close");
}

test("gateway and profile lifetimes own separate idle connections", deadline, async t => {
  const credentials = [];
  const fixture = await tlsFixture(t, (request, reply) => {
    credentials.push(request.headers.authorization);
    request.resume();
    reply.writeHead(200, { "content-type": "text/event-stream" }).end(eventStream);
  });
  const first = await fixtureGateway(t, fixture, undefined, { apiKeyEnv: "FIXTURE_FIRST_TOKEN", apiKeyProfile: "fixture-first" });
  const second = await fixtureGateway(t, fixture, undefined, { apiKeyEnv: "FIXTURE_SECOND_TOKEN", apiKeyProfile: "fixture-second" });

  await completeStream(first);
  await completeStream(second);
  assert.deepEqual(credentials, ["Bearer fixture-fixture_first_token", "Bearer fixture-fixture_second_token"]);
  assert.deepEqual(fixture.stats(), { handshakes: 2, requests: 2 });
  const [firstSocket, secondSocket] = [...fixture.sockets];
  assert.ok(firstSocket && secondSocket);

  const firstClosed = socketClosed(firstSocket);
  await first.close();
  await firstClosed;
  await completeStream(second);
  assert.deepEqual(fixture.stats(), { handshakes: 2, requests: 3 });

  const secondClosed = socketClosed(secondSocket);
  await second.close();
  await secondClosed;
  assert.equal(fixture.sockets.size, 0);
});

test("TLS identity and local request validation stay mandatory", deadline, async t => {
  const fixture = await tlsFixture(t);
  for (const tls of [{}, { ca: cert, servername: "provider-route-mismatch.invalid" }]) {
    const gateway = await fixtureGateway(t, fixture, tls);
    const response = await post(gateway);
    assert.equal(response.status, 502);
    await response.text();
    assert.equal(gateway.evidence().sent, 1);
    assert.equal(gateway.evidence().accepted, 0);
  }
  const gateway = await fixtureGateway(t, fixture);
  for (const options of [{ authorization: "incorrect-fixture-token" }, { model: "unapproved-fixture-model" }]) {
    const response = await post(gateway, options);
    assert.equal(response.status, 403);
    await response.text();
  }
  assert.equal(gateway.evidence().sent, 0);
  assert.equal(fixture.stats().requests, 0);
});

test("a server idle close reconnects once and a failed POST on a reused socket is not replayed", deadline, async t => {
  let handled = 0;
  const fixture = await tlsFixture(t, (request, reply) => {
    handled += 1;
    const ordinal = handled;
    request.resume();
    request.once("end", () => {
      if (ordinal === 3) request.socket.destroy();
      else reply.writeHead(200, { "content-type": "text/event-stream" }).end(eventStream);
    });
  });
  const gateway = await fixtureGateway(t, fixture);
  await completeStream(gateway);
  const [idle] = [...fixture.sockets];
  assert.ok(idle);
  const [idleClient] = [...fixture.clientSockets];
  assert.ok(idleClient);
  const idleClosed = Promise.all([socketClosed(idle), socketClosed(idleClient)]);
  fixture.server.closeIdleConnections();
  await idleClosed;

  await completeStream(gateway);
  const [client] = [...fixture.clientSockets];
  assert.ok(client);
  const clientClosed = socketClosed(client);
  const error = await post(gateway);
  assert.equal(error.status, 502);
  await error.text();
  assert.deepEqual(fixture.stats(), { handshakes: 2, requests: 3 });
  assert.equal(gateway.evidence().accepted, 2);
  assert.equal(gateway.evidence().sent, 3);
  await clientClosed;

  await completeStream(gateway);
  assert.deepEqual(fixture.stats(), { handshakes: 3, requests: 4 });
});

test("aborting a downstream SSE reader releases the active TLS connection", deadline, async t => {
  let handled = 0;
  const fixture = await tlsFixture(t, (request, reply) => {
    handled += 1;
    request.resume();
    reply.writeHead(200, { "content-type": "text/event-stream" });
    if (handled === 1) reply.write('data: {"fixture":true}\n\n');
    else reply.end(eventStream);
  });
  const gateway = await fixtureGateway(t, fixture);
  const controller = new AbortController();
  const response = await post(gateway, { signal: controller.signal });
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: {"fixture":true}\n\n');
  const [streamSocket] = [...fixture.sockets];
  assert.ok(streamSocket);
  const closed = socketClosed(streamSocket);
  const pendingRead = reader.read();
  const abortedRead = assert.rejects(pendingRead, { name: "AbortError" });
  controller.abort();
  await Promise.all([closed, abortedRead]);

  await completeStream(gateway);
  assert.deepEqual(fixture.stats(), { handshakes: 2, requests: 2 });
});

test("closing a gateway releases an active SSE connection without a replay", deadline, async t => {
  const fixture = await tlsFixture(t, (request, reply) => {
    request.resume();
    reply.writeHead(200, { "content-type": "text/event-stream" });
    reply.write('data: {"fixture":true}\n\n');
  });
  const gateway = await fixtureGateway(t, fixture);
  const response = await post(gateway);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  const ended = assert.rejects(reader.read());
  const connectionsClosed = Promise.all([...fixture.sockets].map(socketClosed));
  await gateway.close();
  await Promise.all([ended, connectionsClosed]);
  assert.equal(fixture.sockets.size, 0);
  assert.deepEqual(fixture.stats(), { handshakes: 1, requests: 1 });
});

test("the gateway releases queued and active sockets on close", deadline, async t => {
  const capacityReached = Promise.withResolvers();
  let requestsStarted = 0;
  const fixture = await tlsFixture(t, request => {
    request.resume();
    requestsStarted += 1;
    if (requestsStarted === 8) capacityReached.resolve();
  });
  const gateway = await fixtureGateway(t, fixture);
  const nineValidated = Promise.withResolvers();
  let validated = 0;
  gateway.setUsageLimit(() => {
    validated += 1;
    if (validated === 9) nineValidated.resolve();
    return { ok: true };
  });
  const responses = Promise.allSettled(Array.from({ length: 9 }, () => post(gateway)));
  await Promise.all([capacityReached.promise, nineValidated.promise]);
  assert.equal(gateway.evidence().sent, 8);
  assert.deepEqual(fixture.stats(), { handshakes: 8, requests: 8 });

  const socketsClosed = Promise.all([...fixture.sockets].map(socketClosed));
  await gateway.close();
  assert.ok((await responses).every(result => result.status === "rejected"));
  await socketsClosed;
  assert.equal(fixture.sockets.size, 0);
  assert.equal(fixture.connectionsStarted(), 8);
  assert.deepEqual(fixture.stats(), { handshakes: 8, requests: 8 });
});

test("an aborted queued POST is dropped and released capacity serves a waiting POST", deadline, async t => {
  const capacityReached = Promise.withResolvers();
  const activeReplies = [];
  const fixture = await tlsFixture(t, (request, reply) => {
    request.resume();
    reply.writeHead(200, { "content-type": "text/event-stream" });
    if (activeReplies.length < 8) {
      activeReplies.push(reply);
      if (activeReplies.length === 8) capacityReached.resolve();
    } else reply.end(eventStream);
  });
  const gateway = await fixtureGateway(t, fixture);
  const active = Promise.allSettled(Array.from({ length: 8 }, () => completeStream(gateway)));
  await capacityReached.promise;

  const queued = Promise.withResolvers();
  const nextQueued = Promise.withResolvers();
  let first = true;
  gateway.setUsageLimit(() => {
    (first ? queued : nextQueued).resolve();
    first = false;
    return { ok: true };
  });
  const controller = new AbortController();
  const aborted = assert.rejects(post(gateway, { signal: controller.signal }), { name: "AbortError" });
  await queued.promise;
  controller.abort();
  await aborted;

  const next = completeStream(gateway);
  // Observe the response immediately, including failures before the final await.
  next.catch(() => {});
  await nextQueued.promise;
  assert.equal(gateway.evidence().sent, 8);
  activeReplies[0].end(eventStream);
  await next;
  assert.deepEqual(fixture.stats(), { handshakes: 8, requests: 9 });

  const sockets = [...fixture.sockets];
  const excessClosed = new Promise(resolve => {
    let remaining = sockets.length;
    for (const socket of sockets) socket.once("close", () => { if (--remaining === 2) resolve(); });
  });
  for (const reply of activeReplies.slice(1)) reply.end(eventStream);
  assert.ok((await active).every(result => result.status === "fulfilled"));
  await excessClosed;
  assert.equal(fixture.sockets.size, 2);
  assert.equal(gateway.evidence().sent, 9);
});

test("the gateway rechecks the budget of a queued POST before forwarding", deadline, async t => {
  const capacityReached = Promise.withResolvers();
  const replies = [];
  const fixture = await tlsFixture(t, (request, reply) => {
    request.resume();
    reply.writeHead(200, { "content-type": "text/event-stream" });
    replies.push(reply);
    if (replies.length === 8) capacityReached.resolve();
    if (replies.length > 8) reply.end(eventStream);
  });
  const gateway = await fixtureGateway(t, fixture);
  const active = Promise.allSettled(Array.from({ length: 8 }, () => completeStream(gateway)));
  await capacityReached.promise;

  const queued = Promise.withResolvers();
  let budgetAvailable = true;
  gateway.setUsageLimit(() => {
    queued.resolve();
    return { ok: budgetAvailable };
  });
  const pending = post(gateway);
  pending.catch(() => {});
  await queued.promise;
  budgetAvailable = false;
  for (const reply of replies) reply.end(eventStream);

  const response = await pending;
  assert.equal(response.status, 403);
  await response.text();
  assert.ok((await active).every(result => result.status === "fulfilled"));
  assert.equal(gateway.evidence().sent, 8);
  assert.deepEqual(fixture.stats(), { handshakes: 8, requests: 8 });
});

test("a slow downstream receives the complete SSE body", deadline, async t => {
  const chunk = "data: " + "x".repeat(8_192) + "\n\n";
  const chunkCount = 64;
  const footer = "data: [DONE]\n\n";
  const fixture = await tlsFixture(t, async (request, reply) => {
    request.resume();
    reply.writeHead(200, { "content-type": "text/event-stream" });
    for (let index = 0; index < chunkCount; index += 1) {
      if (!reply.write(chunk)) await once(reply, "drain");
    }
    reply.end(footer);
  });
  const gateway = await fixtureGateway(t, fixture);
  const response = await post(gateway);
  assert.equal(response.status, 200);
  const parts = [];
  for await (const part of response.body) {
    parts.push(Buffer.from(part));
    await delay(1, undefined, { signal: t.signal });
  }
  assert.equal(Buffer.concat(parts).toString(), chunk.repeat(chunkCount) + footer);
  assert.deepEqual(fixture.stats(), { handshakes: 1, requests: 1 });
});

test("the gateway refuses a redirect received on a pooled TLS connection", deadline, async t => {
  let handled = 0;
  const fixture = await tlsFixture(t, (request, reply) => {
    request.resume();
    handled += 1;
    if (handled === 2) {
      reply.writeHead(307, { location: "/unapproved" }).end();
    } else {
      reply.writeHead(200, { "content-type": "text/event-stream" }).end(eventStream);
    }
  });
  const gateway = await fixtureGateway(t, fixture);
  await completeStream(gateway);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await post(gateway);
    assert.equal(response.status, 403);
    await response.text();
  }
  assert.deepEqual(fixture.stats(), { handshakes: 1, requests: 2 });
  assert.equal(gateway.evidence().blocked, "provider_route_redirect_blocked");
});
