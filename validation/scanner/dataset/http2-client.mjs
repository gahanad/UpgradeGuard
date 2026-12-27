import http2 from 'node:http2';

export function connectWithPriority(url) {
  return http2.connect(url, { priority: { weight: 16 } });
}

export function serverStreamPriority() {
  const server = http2.createServer();
  server.on('stream', (stream) => {
    stream.priority({ weight: 8 });
  });
  return server;
}

export function requestWithIndirectOptions(client) {
  const reqOpts = { priority: { weight: 32 } };
  return client.request({ ':path': '/' }, reqOpts);
}
