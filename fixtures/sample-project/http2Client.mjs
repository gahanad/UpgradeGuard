import http2 from 'node:http2';

export function createClient() {
  const client = http2.connect('https://localhost:8443', {
    priority: { weight: 16 },
  });

  client.settings({
    priority: true,
  });

  const req = client.request(
    { ':path': '/' },
    { priority: { weight: 32 } },
  );

  req.priority({ weight: 16 });
  return client;
}

export function createServer() {
  const server = http2.createServer();
  server.on('stream', (stream) => {
    stream.priority({ exclusive: true, weight: 8 });
  });
  return server;
}

// Unrelated object with priority method and field must NOT be flagged
const jobQueue = {
  priority() {
    return 1;
  },
};
jobQueue.priority();
